import { getDefaultEvaluators, isPlainObject } from '../../config.js';
import { invokeAgyRunner } from '../../execution/runners/agy-runner.js';
import { invokeClaudeRunner } from '../../execution/runners/claude-runner.js';
import { invokeCodexRunner } from '../../execution/runners/codex-runner.js';
import type { RunnerRegistry } from '../../execution/runners/process-runner.js';
import type { ModelSpecConfig } from '../../types.js';
import { buildMaintenancePrompt, type MaintenanceAiInput } from './maintenance-context.js';

export type { MaintenanceAiInput } from './maintenance-context.js';

const isolated: RunnerRegistry = { agy: invokeAgyRunner, claude: invokeClaudeRunner, codex: invokeCodexRunner };
const invalid = '保守用AIの応答を検証できませんでした。';
const unsafeText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFD\p{Bidi_Control}\p{Cs}]|\r(?!\n)/u;
const text = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});
const exact = (v: unknown, fields: string[]): v is Record<string, unknown> =>
  isPlainObject(v) && Object.keys(v).length === fields.length && fields.every(k => Object.hasOwn(v, k));

function writable(input: MaintenanceAiInput) {
  return input.paths.filter(path => !input.selection || input.selection.some(f => f.path === path && f.role === 'edit'));
}

async function ask(input: MaintenanceAiInput, runners: RunnerRegistry, review: boolean) {
  const { config } = input;
  const paths = writable(input);
  const defaults = getDefaultEvaluators(config.evaluators);
  const model: ModelSpecConfig | undefined = review
    ? defaults.find(e => e.required) ?? defaults[0]
    : config.models?.inspector ?? config.models?.scout ?? config.worker;
  if (!model) throw Error('独立レビュー用の評価モデルが設定されていません。');
  if (review && !input.diff.trim()) throw Error('レビューする差分がありません。');
  const { prompt } = buildMaintenancePrompt(input, review);
  const jsonSchema = review ? object({ approved: { type: 'boolean' }, summary: text }) : object({
    summary: text, edits: { type: 'array', maxItems: paths.length ? 24 : 0, items: object({ path: { ...text, enum: paths.length ? paths : input.paths }, selector: text, find: text, text }) },
  });
  const { parsedJson: result, toolCallCount } = await runners[model.provider]({
    model: model.model, effort: model.effort, timeoutMs: model.timeoutMs ?? config.evaluatorTimeoutMs, prompt, jsonSchema,
  });
  if (toolCallCount || !exact(result, ['summary', review ? 'approved' : 'edits']) ||
      typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 4000 || unsafeText.test(result.summary)) throw Error(invalid);
  return { summary: result.summary.trim(), result };
}

export async function assistMaintenance(input: MaintenanceAiInput, runners = isolated) {
  const { summary, result } = await ask(input, runners, false);
  if (!Array.isArray(result.edits) || result.edits.length > 24) throw Error(invalid);
  const edits = result.edits.map((edit: unknown) => {
    if (!exact(edit, ['path', 'selector', 'find', 'text']) && !exact(edit, ['path', 'find', 'text'])) throw Error(invalid);
    const { path, find, text } = edit;
    if (typeof path !== 'string' || !writable(input).includes(path) || typeof find !== 'string' || typeof text !== 'string' ||
        find.length > 65536 || text.length > 65536 || find === text || unsafeText.test(find) || unsafeText.test(text)) throw Error(invalid);
    const selector = Object.hasOwn(edit, 'selector') ? edit.selector : '';
    if (typeof selector !== 'string' || selector.length > 512 || unsafeText.test(selector) || /[\r\n]/.test(selector)) throw Error(invalid);
    return { path, find, text, ...(selector ? { selector } : {}) };
  });
  return { summary, edits };
}

export async function reviewMaintenance(input: MaintenanceAiInput, runners = isolated) {
  const { summary, result } = await ask(input, runners, true);
  if (typeof result.approved !== 'boolean') throw Error(invalid);
  return { approved: result.approved, summary };
}
