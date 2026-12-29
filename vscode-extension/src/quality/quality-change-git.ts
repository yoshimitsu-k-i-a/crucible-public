import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export interface QualityPlan {
  id: string;
  sessionId: string;
  head: string;
  digest: string;
  summary: string;
  files: { path: string; before: string | null; after: string }[];
  commands: string[];
  warnings?: string[];
}

const allowed = /^(?:ESSENTIAL\.md|crucible\.config\.json|(?:docs|documents)\/(?:ontology|rubrics)\/(?!con\.|prn\.|aux\.|nul\.|com\d\.|lpt\d\.)[a-z0-9]+(?:-[a-z0-9]+)*\.md)$/;

function checkFile(root: string, file: QualityPlan['files'][number]) {
  let current = root;
  const target = join(root, file.path);
  for (const part of file.path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat && file.before === null) return;
    if (current === target && stat?.isFile() && stat.nlink === 1 &&
        file.before !== null && readFileSync(current).equals(Buffer.from(file.before))) return;
    if (current === target || !stat?.isDirectory()) throw Error(`The target changed or cannot be read safely. ${file.path}`);
  }
}

/** The preview owns a disposable index and object store. Only the trusted host calls apply after confirmation. */
export async function prepareQualityChange(root: string, input: QualityPlan, valid: () => boolean) {
  const plan = structuredClone(input);
  const { id, sessionId, head, digest, files } = plan;
  if (!/^qc_[a-f0-9]{32}$/.test(id) || !/^[a-zA-Z0-9_-]+$/.test(sessionId) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || !/^[a-f0-9]{64}$/.test(digest) ||
      !files.length || new Set(files.map(f => f.path)).size !== files.length ||
      files.some(f => !allowed.test(f.path) || !f.after.trim() || f.after.includes('\0') ||
        (f.path === 'crucible.config.json' && !plan.commands.some(cmd => cmd.trim())))) {
    throw Error('Invalid quality improvement request.');
  }
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' } as NodeJS.ProcessEnv;
  for (const key of ['DIR', 'WORK_TREE', 'COMMON_DIR', 'INDEX_FILE', 'OBJECT_DIRECTORY', 'ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env['GIT_' + key];
  }
  const git = (args: string[], inputText?: string, extra?: NodeJS.ProcessEnv) => new Promise<string>((ok, fail) => {
    const child = execFile('git', args, { cwd: root, env: { ...env, ...extra }, windowsHide: true, encoding: 'utf8', maxBuffer: 4 << 20 },
      (err, out, stderr) => {
        if (!err) ok(out.replace(/\r?\n$/, ''));
        else if (args[0] === 'config' && args[1] === '--get-regexp' && err.code === 1 && !stderr) ok('');
        else fail(Error(stderr.trim() || err.message));
      });
    child.stdin?.on('error', fail).end(inputText);
  });
  const check = () => { if (!valid()) throw Error('The chat or workspace changed during approval.'); };
  const canonicalRoot = await realpath(root);
  const paths = files.map(f => f.path);
  const base = async () => {
    check();
    const [top, dir, hooks, current] = (await git(['rev-parse', '--path-format=absolute', '--show-toplevel',
      '--absolute-git-dir', '--git-path', 'hooks', 'HEAD'])).split(/\r?\n/);
    if (!top || !dir || !hooks || current !== head || !lstatSync(root).isDirectory() ||
        relative(canonicalRoot, await realpath(top)) || await git(['branch', '--show-current']) !== 'main') {
      throw Error('The request requires the original main revision. Resubmit from the latest revision.');
    }
    // commit-tree cannot honor repository approval hooks. Leave such changes to the normal commit workflow.
    const gates = ['pre-commit', 'prepare-commit-msg', 'commit-msg'];
    if (gates.some(hook => lstatSync(join(hooks, hook), { throwIfNoEntry: false })) ||
        await git(['config', '--get-regexp', '^hook\\..+\\.event$', '^(' + gates.join('|') + ')$'])) {
      throw Error('Commit hooks are configured. Follow the repository workflow to make this change.');
    }
    if (['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']
      .some(marker => lstatSync(join(dir, marker), { throwIfNoEntry: false })) ||
      await git(['diff', '--cached', '--name-only', '--no-ext-diff', head, '--'])) {
      throw Error('A Git operation is in progress or staged changes exist.');
    }
    for (const f of files) checkFile(root, f);
    const attrs = await git(['check-attr', '-z', 'filter', 'ident', 'working-tree-encoding', '--', ...paths]);
    const entries = await git(['ls-files', '-v', '--', ...paths]);
    if (attrs.split('\0').some((v, i) => i % 3 === 2 && v !== 'unspecified' && v !== 'unset') ||
        entries.split('\n').some(line => line && !line.startsWith('H '))) {
      throw Error('Targets with special Git attributes or tracking settings cannot be changed.');
    }
    check();
  };
  await base();
  const tracked = new Map((await git(['ls-tree', head, '--', ...paths])).split('\n').map(line => {
    const [mode, , oid, path] = line.split(/\s+/);
    return [path, { mode, oid }];
  }));
  const tempRoot = resolve(tmpdir());
  const temp = await mkdtemp(join(tempRoot, 'crucible-quality-'));
  const stage = async (preview: boolean) => {
    const options: NodeJS.ProcessEnv = { GIT_INDEX_FILE: join(temp, preview ? 'preview' : 'approved') };
    if (preview) {
      options['GIT_OBJECT_DIRECTORY'] = join(temp, 'objects');
      await mkdir(options['GIT_OBJECT_DIRECTORY']);
      options['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = JSON.stringify(await git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']));
    }
    const run = (args: string[], stdin?: string) => git(args, stdin, options);
    await run(['read-tree', head]);
    for (const f of files) {
      const old = tracked.get(f.path);
      const hash = ['hash-object', '--path=' + f.path, '--stdin'];
      if (f.before === null ? old : !old || !/^100(644|755)$/.test(old.mode!) || await run(hash, f.before) !== old.oid) {
        throw Error(`There are uncommitted changes or the target does not match. ${f.path}`);
      }
      const oid = await run([...hash, '-w'], f.after);
      if (oid === old?.oid) throw Error(`The target has no changes. ${f.path}`);
      await run(['update-index', '--add', '--cacheinfo', old?.mode ?? '100644', oid, f.path]);
    }
    const tree = await run(['write-tree']);
    const diff = await run(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--text', '--no-renames', head, '--']);
    if (!diff) throw Error('Could not verify the diff.');
    return { tree, diff };
  };
  let closed = false;
  const dispose = async () => {
    closed = true;
    if (dirname(temp) === tempRoot) await rm(temp, { recursive: true, force: true });
  };
  try {
    const preview = await stage(true);
    check();
    return {
      diff: preview.diff, dispose,
      apply: async () => {
        if (closed) throw Error('This diff has already closed.');
        closed = true;
        await base();
        const approved = await stage(false);
        if (preview.tree !== approved.tree || preview.diff !== approved.diff) throw Error('The diff does not match the approved changes.');
        check();
        const sha = await git(['commit-tree', approved.tree, '-p', head],
          `Apply approved project quality change\n\nCrucible-Session: ${sessionId}\nCrucible-Quality: ${id} ${digest}\n`);
        await base();
        await git(['merge', '--ff-only', '--no-autostash', '--no-edit', '--no-overwrite-ignore', sha]);
        return sha;
      },
    };
  } catch (err) {
    await dispose();
    throw err;
  }
}
