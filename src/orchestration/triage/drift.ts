export interface ProgressEvent {
  id: string;
  workOrderId: string;
  at: string;
  stage: 'review' | 'verify' | 'plan' | 'implementation';
  outcome: 'pass' | 'fail' | 'pending';
  summary: string;
  /** Confirmed conditions only. Missing means that the outcome was not measured. */
  achieved?: string[];
}

export interface DriftSignal { signal: string; reason: string }

/** A result label or review mode contains no information about the underlying defect. */
export function isVerdictOnly(summary: string): boolean {
  const value = summary.normalize('NFKC').trim().toLowerCase().replace(/[_-]/g, ' ');
  return !value || /^(?:(?:zero context|blind|audit|independent|code)\s+)?(?:review\s*[:：]?\s*)?(?:fix|changes? requested|request changes|needs? changes|reject(?:ed)?|blocked|fail(?:ed|ure)?|pass(?:ed)?|approve(?:d)?|要修正|修正要求|不合格|合格)(?:\s*\((?:zero context|blind|audit|review)\))?[.!。]?$/u.test(value);
}

const descriptions = {
  reversal: '計画の記述が以前の案に戻りました。',
  insufficient: 'レビューの不合格が続いています。判定語だけでは指摘内容の同一性や進捗を判定できません。',
  repeat: '直近2回の不合格レビューで指摘文が一致しました。原因の同一性は未確認です。',
  chain: '直近2回の不合格レビューで指摘文が異なります。',
  verification: '検証が連続して失敗しました。',
  implementation: '実装が連続して失敗しました。',
};

export function isGenericObservation(summary: string): boolean {
  return isVerdictOnly(summary) || Object.values(descriptions).includes(summary.trim())
    || /^(?:実装が連続して失敗|検証が連続して失敗|計画が以前の案に戻り|同じレビュー指摘が再発|修正後もレビューが通りません|WorkOrder .* reached .* review feedback rounds|Review produced \d+ blocking findings|Review did not approve |Decoupled (?:impl|review) loop exhausted)/iu.test(summary.trim());
}

function observation(signal: keyof typeof descriptions): DriftSignal {
  return { signal, reason: descriptions[signal] };
}

/** Evaluate a chronological prefix only. A signal asks for a decision, never for approval. */
export function detectDrift(events: readonly ProgressEvent[]): DriftSignal | null {
  const last = events.at(-1);
  if (!last || last.outcome === 'pass') return null;
  const prior = events.slice(0, -1);
  if (prior.some(e => e.id === last.id)) return null;
  if (last.stage === 'plan') {
    const plans = prior.filter(e => e.workOrderId === last.workOrderId && e.stage === 'plan');
    if (plans.length >= 2 && plans.at(-2)?.summary === last.summary && plans.at(-1)?.summary !== last.summary) {
      return observation('reversal');
    }
    return null;
  }
  if (last.outcome !== 'fail') return null;
  const same = prior.filter(e => e.stage === last.stage && e.workOrderId === last.workOrderId && e.outcome !== 'pending');
  const previous = same.at(-1);
  if (previous?.outcome !== 'fail') return null;
  const known = previous.achieved;
  if (known && last.achieved?.some(condition => !known.includes(condition)) &&
      known.every(condition => last.achieved?.includes(condition))) return null;
  if (last.stage === 'review') {
    if (isVerdictOnly(last.summary) || isVerdictOnly(previous.summary)) return observation('insufficient');
    return observation(last.summary.trim() === previous.summary.trim() ? 'repeat' : 'chain');
  }
  return observation(last.stage === 'verify' ? 'verification' : 'implementation');
}
