import { isPlainObject } from '../../config.js';
import { AUDIT_JSON_SCHEMA, VisualEvaluationUnavailableError } from '../../execution/runners/process-runner.js';
import type { VisualComparison } from '../../types.js';

export function reviewAuditSchema(views: number): Record<string, unknown> {
  if (!views) return AUDIT_JSON_SCHEMA;
  return {
    ...AUDIT_JSON_SCHEMA,
    required: [...AUDIT_JSON_SCHEMA.required as string[], 'visualComparisons'],
    properties: {
      ...AUDIT_JSON_SCHEMA.properties as Record<string, unknown>,
      visualComparisons: {
        type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['view', 'verdict', 'observation'],
          properties: { view: { type: 'integer' }, verdict: { type: 'string', enum: ['PASS', 'FAIL', 'UNSURE'] }, observation: { type: 'string' } },
        },
      },
    },
  };
}

export function parseVisualComparisons(raw: unknown, count: number): VisualComparison[] {
  if (!Array.isArray(raw) || raw.length !== count) {
    throw new VisualEvaluationUnavailableError(`Expected ${count} visual comparisons for the rendered candidate.`);
  }
  return raw.map((v, i) => {
    if (!isPlainObject(v) || v['view'] !== i + 1 ||
        (v['verdict'] !== 'PASS' && v['verdict'] !== 'FAIL' && v['verdict'] !== 'UNSURE') ||
        typeof v['observation'] !== 'string' || !v['observation'].trim()) {
      throw new VisualEvaluationUnavailableError(`Invalid or missing visual comparison for view ${i + 1}.`);
    }
    return { view: i + 1, verdict: v['verdict'], observation: v['observation'].trim() };
  });
}
