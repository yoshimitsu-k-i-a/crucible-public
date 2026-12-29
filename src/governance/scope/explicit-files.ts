import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeRelPath, globToRegExp, SAFE_SLUG_PATTERN } from '../../config.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';

function checkedPath(root: string, relative: string): string {
  let current = root;
  for (const part of relative.split('/')) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Symbolic links are not allowed in explicit file constraints.');
    }
  }
  return current;
}

// The persisted user message is the request boundary. A heading never borrows
// a task ID from another message, even when that message is a confirmation.
const taskId = /^(?:ID|Task ID)\s*[:：]\s*(.*)$/i;
const fileHeading = /^(?:対象ファイル|Target files)(?:\s*[:：]\s*(.*))?$/i;

function label(line: string): string {
  return line.trim().replace(/^(?:#{1,6}|[-*+])\s+/, '').replace(/^(\*\*|__)(.+?)\1/, '$2').trim();
}

// Only trim a contiguous prose suffix. Never stop scanning at the first
// sentence: a later path must still pass the normal scope checks.
function isRequirementLine(line: string): boolean {
  const text = label(line).replace(/^・/, '');
  if (/^(?:実装要件|要件|共通条件|Requirements|Common conditions)[:：]$/i.test(text)) return true;
  if (/[\\/:`*?<>|\[\]{}"]/.test(text)) return false;
  return (/[ぁ-んァ-ン一-龯]/.test(text) && text.endsWith('。') && !text.replace(/(\d)\.(?=\d)/g, '$1').includes('.'))
    || /^[A-Za-z][\w,()'-]*(?: +[\w,()'-]+)+\.$/.test(text);
}

function issuanceOrder(intro: string): 'ordered' | 'clear' | undefined {
  for (const sentence of intro.split(/[。\n.!?！？]/).reverse()) {
    if (/発行順(?:序|番)?(?:の指定)?(?:を解除(?:してください|します|する)?|は自由|は任意|は不問)\s*$/.test(sentence)) return 'clear';
    if (/(?:以下|次|記載|指定|この)の?順(?:番|序)?で.*?発行(?:し[、,]|(?:してください|して下さい|して|すること|するように|します|する)?\s*[:：]?\s*$)/.test(sentence)) return 'ordered';
    if (/\b(?:not|never|don['’]t|no need|avoid)\b/i.test(sentence)) continue;
    if (/\b(?:clear|remove) (?:the )?issuance order\b/i.test(sentence)) return 'clear';
    if (/\bissue\b.*\bin (?:the )?(?:following |listed |specified )?order\b/i.test(sentence)) return 'ordered';
  }
  return undefined;
}

function parseFileRequest(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  const tasks = new Map<string, string[] | null>();
  let order: ReturnType<typeof issuanceOrder>;
  const described = new Set<string>();
  let current: string | undefined;
  let hasFiles = false;
  const invalid = new Set<string>();
  const unowned: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = label(lines[i]!);
    const declaration = taskId.exec(text);
    if (declaration) {
      if (!tasks.size) {
        const intro = lines.slice(0, i).join('\n');
        order = issuanceOrder(intro);
      }
      current = declaration[1]!.trim().replace(/^`([^`]+)`$/, '$1');
      if (tasks.has(current)) invalid.add(current);
      tasks.set(current, null);
      continue;
    }
    const header = fileHeading.exec(text);
    if (!header) {
      if (current && text) described.add(current);
      continue;
    }
    hasFiles = true;
    const files = header[1] ? [header[1]] : [];
    while (i + 1 < lines.length) {
      const line = lines[i + 1]!.trim();
      const next = label(line);
      if (taskId.test(next) || fileHeading.test(next) || (!line && files.length)) break;
      i++;
      if (line) files.push(line);
    }
    while (files.length > 1 && isRequirementLine(files[files.length - 1]!)) files.pop();
    const paths = files.map(s => s.replace(/^(?:[-*+] +|・)/, '').replace(/^`([^`]+)`$/, '$1'));
    if (!current || !SAFE_SLUG_PATTERN.test(current)) {
      unowned.push(paths);
    } else if (!paths.length || tasks.get(current) !== null) {
      invalid.add(current);
    } else {
      tasks.set(current, paths);
    }
  }
  return { tasks, described, hasFiles, invalid, unowned, order };
}

// Compare literal sets. Preserve case and path segments so normalization
// cannot turn a different or unsafe path into a match.
function fileListKey(files: readonly string[]): string {
  return JSON.stringify([...new Set(files.map(file => file.trim().replace(/\\/g, '/')))].sort());
}

export function chatTargetFiles(root: string, sessionId: string, id: string, issued?: (id: string) => boolean): string[] | undefined {
  const file = checkedPath(root, '.crucible-runtime/chat-sessions/' + assertSafeSessionId(sessionId) + '.json');
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const session = JSON.parse(readFileSync(file, 'utf8'));
  if (session.id !== sessionId || !Array.isArray(session.messages)) throw new Error('Invalid bound chat session.');

  // Replay only the requested ID. Other IDs can neither release a pending
  // constraint nor overwrite a previously resolved request.
  let state: 'unknown' | 'declared' | 'ordinary' | 'pending' | string[] = 'unknown';
  let hasConstraints = false;
  const outstanding = new Set<string>();
  // Keep the lists that caused this ID to be held, even if another ID later
  // claims one of them. Only a matching declaration for this ID can release it.
  const heldForTask = new Set<string>();
  let predecessors: string[] = [];
  for (const message of session.messages) {
    if (message.role !== 'user' || typeof message.markdown !== 'string') continue;
    const request = parseFileRequest(message.markdown);
    const wasPending = state === 'pending';
    hasConstraints ||= request.hasFiles;
    if (request.unowned.length) {
      for (const list of request.unowned) {
        if (!list.length) continue;
        const key = fileListKey(list);
        outstanding.add(key);
        if (wasPending) heldForTask.add(key);
      }
      if (state === 'ordinary' || state === 'declared') state = 'pending';
    } else if (outstanding.size) {
      for (const [owner, list] of request.tasks) {
        if (list && !request.invalid.has(owner)) outstanding.delete(fileListKey(list));
      }
    }

    const files = request.tasks.get(id);
    if (files !== undefined) {
      // A clarification for one task does not replace the original sequence.
      if (issued && request.order === 'clear') predecessors = [];
      if (issued && request.order === 'ordered' && request.tasks.size > 1) {
        const ids = [...request.tasks.keys()];
        predecessors = ids.slice(0, ids.indexOf(id)).filter(key => SAFE_SLUG_PATTERN.test(key));
      }
      if (request.unowned.length || request.invalid.has(id)) {
        state = 'pending';
      } else if (files) {
        if (heldForTask.size && !heldForTask.has(fileListKey(files))) continue;
        heldForTask.clear();
        state = files;
      } else if (request.hasFiles) {
        // Do not widen an existing binding when only a sibling supplies a list.
        if (!Array.isArray(state)) state = 'pending';
      } else if (state === 'unknown' || state === 'declared') {
        if (outstanding.size) state = 'pending';
        else state = request.described.has(id) ? 'ordinary' : 'declared';
      }
    }

    // Capture outstanding lists on every route into a hold, including when
    // the list came first. Later unowned lists are additional candidates.
    if (!wasPending && state === 'pending') {
      for (const key of outstanding) heldForTask.add(key);
    }
  }
  if (state === 'pending' || ((state === 'unknown' || state === 'declared') && hasConstraints)) {
    throw new Error('Use the exact unique task ID before each user file list (ID: <task-id>). Resend the ID and the complete original file list together.');
  }
  const missing = issued && predecessors.find(key => !issued(key));
  if (missing) throw new Error(`Issue "${missing}" before "${id}" as requested. Correct any issuance error first. Do not add a runtime dependency.`);
  return Array.isArray(state) ? state : undefined;
}

export function restrictToFiles(root: string, files: readonly string[], grants: readonly string[]): string[] {
  if (!Array.isArray(files) || !files.length) throw new Error('Explicit target files cannot be empty.');
  const rules = grants.map(globToRegExp);
  const paths = files.map(raw => {
    const file = assertSafeRelPath(raw, 'target file');
    if (/[\\/]$/.test(raw.trim()) || /[\x00-\x1f:*?"<>|\[\]{}`]/.test(file) ||
        file.split('/').some(p => /[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)) ||
        /^\.crucible-runtime(?:\/|$)/i.test(file) || !rules.some(re => re.test(file)) ||
        lstatSync(checkedPath(root, file), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Invalid explicit target file or outside selected scope. Check user paths and logical subscopes.');
    }
    return file;
  });
  return [...new Set(paths)].sort();
}
