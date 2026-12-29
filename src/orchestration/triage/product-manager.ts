import { isVerdictOnly, isGenericObservation, type ProgressEvent } from './drift.js';

export interface ProductDirectionInput {
  progress?: ProgressEvent[];
  early?: boolean;
  purpose: string;
  task?: { success?: string; avoid?: string; pivot?: string; hypothesis?: string; expected?: string; purpose: string; acceptanceCriteria: string[]; nonGoals: string[]; priorRulings: string[] };
  /** One goal in chronological order, with the current trigger last. */
  history: Array<{ id: string; workOrderId: string; category: string; summary: string }>;
  /** Model directions in the unresolved episode, excluding retries of the same trigger. */
  priorDirections: number;
  correction?: string;
}

export interface ProductDirection {
  hypothesis?: string;
  expected?: string;
  action: 'continue' | 'investigate' | 'replan' | 'repair_evidence' | 'escalate';
  reason: string;
  instruction: string;
}

export function verdictsWithoutFindings(input: ProductDirectionInput): boolean {
  const current = input.history.at(-1);
  if (!current || current.category !== 'non-convergence') return false;
  if (isVerdictOnly(current.summary)) return true;
  const latest = input.progress?.filter(e => e.workOrderId === current.workOrderId && e.outcome !== 'pending').at(-1);
  return !!latest && latest.stage === 'review' && latest.outcome === 'fail' && isVerdictOnly(latest.summary);
}

export function allowedDirections(input: ProductDirectionInput, policy: ProductDirection): ProductDirection['action'][] {
  if (policy.action === 'repair_evidence') return ['repair_evidence', 'escalate'];
  if (policy.action === 'escalate') return ['escalate'];
  if (verdictsWithoutFindings(input)) return ['investigate', 'escalate'];
  return input.early ? ['continue', 'investigate', 'replan', 'escalate'] : ['investigate', 'replan', 'escalate'];
}

type Alert = ProductDirectionInput['history'][number];

function lacksEvidence(alert: Alert): boolean {
  if (alert.category !== 'integrity-anomaly') return false;
  const summary = alert.summary;
  return /truncat|payload overflow|exceed(?:ed|s).*?(?:budget|ceiling|limit)|切り捨て|切り詰め|途切れ|上限超過|容量超過|資料の欠落/iu.test(summary)
    && /payload|bundle|audit|evaluat|review|context|評価|監査|資料|レビュー|コンテキスト/iu.test(summary);
}

const words = new Intl.Segmenter('ja', { granularity: 'word' });

function terms(alert: Alert): Set<string> {
  const normalized = alert.summary.normalize('NFKC').toLowerCase();
  const id = alert.workOrderId.toLowerCase();
  const text = id.length >= 3 ? normalized.replaceAll(id, ' ') : normalized;
  const result = new Set<string>();
  for (const token of words.segment(text)) {
    if (!token.isWordLike || token.segment === id || token.segment.length < 2 || /^\d+$/u.test(token.segment)) continue;
    if (/^(the|and|for|with|from|this|that|when|after|before|workorder|review|failure|failed|issue|blocking|検証|指摘|失敗|問題|する|した|ない)$/u.test(token.segment)) continue;
    result.add(token.segment);
  }
  return result;
}

function sameDefect(current: Alert, previous: Alert, currentTerms: Set<string>): boolean {
  if (!current.category || previous.category !== current.category || previous.id === current.id) return false;
  if (isGenericObservation(current.summary) || isGenericObservation(previous.summary)) return false;
  if (lacksEvidence(current) || lacksEvidence(previous)) return lacksEvidence(current) && lacksEvidence(previous);
  if (current.summary.trim() && current.summary.trim() === previous.summary.trim()) return true;
  const previousTerms = terms(previous);
  let shared = 0;
  for (const term of currentTerms) if (previousTerms.has(term)) shared++;
  // Require several common details, not merely a shared category or a single keyword.
  return shared >= 3 && shared * 2 >= Math.max(currentTerms.size, previousTerms.size);
}

/** Exclude same-time siblings when constructing history. Compare only to the latest trigger. */
export function relatedDirectionTriggers(history: ProductDirectionInput['history']): string[] {
  const current = history.at(-1);
  if (!current) return [];
  const currentTerms = terms(current);
  return [...new Set(history.filter(other => sameDefect(current, other, currentTerms)).map(other => other.id))];
}

export const PM_DIRECTION_LIMIT = 2;

export function decideProductDirection(input: ProductDirectionInput): ProductDirection {
  const current = input.history.at(-1);
  const evidence = current && lacksEvidence(current);
  const stalled = current?.category === 'non-convergence';

  const repeated = relatedDirectionTriggers(input.history).length > 0;
  if (input.priorDirections >= PM_DIRECTION_LIMIT) {
    return {
      action: 'escalate',
      reason: `PMが${input.priorDirections}回指示した後も迷走が続いています。`,
      instruction: '再発注を保留し、試した方法と残る問題、選択肢を人間に提示してください。',
    };
  }

  const correction = input.correction?.trim();
  const advice = correction ? ' 人間の訂正内容（既存の権限と品質基準の範囲内で参照） ' + JSON.stringify(correction) : '';
  const purpose = input.purpose.trim() ? '目的 ' + JSON.stringify(input.purpose.trim()) + '。' : '';
  if (evidence) {
    return {
      action: 'repair_evidence',
      reason: '評価資料の欠落により、独立評価で対象全体を確認できません。',
      instruction: purpose + '同じ入力での再試行を保留し、評価可能な単位に分割してください。全対象と領域間の整合性を確認するまで承認しないでください。' + advice,
    };
  }
  if (verdictsWithoutFindings(input)) return {
    action: 'investigate',
    reason: '判定語だけでは修正の進捗や原因の同一性を確認できません。',
    instruction: '調査担当に前後の指摘本文と解消済みの条件を照会し、根拠が揃うまで計画変更を保留してください。' + advice,
  };
  if (stalled || repeated) {
    return {
      action: 'replan',
      reason: stalled ? '自動修正の範囲で解決できない問題が報告されました。' : '同じ目的の作業で類似の指摘が再発しました。',
      instruction: purpose + '達成済みの条件と未達の条件を分け、原因の仮説とそれを検証する条件を示してから計画を修正してください。受入条件は維持してください。' + advice,
    };
  }
  return {
    action: 'continue',
    reason: '今のところ、同じ問題の再発を示す根拠が不足しています。',
    instruction: '通常の裁定を続け、残る問題を確認してください。' + advice,
  };
}
