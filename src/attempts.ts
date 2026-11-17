import type { Assessment, Run, StoredResult } from './model.js';
import { passed } from './model.js';
import { history } from './store.js';

export function attemptOutcome(r: StoredResult): string {
  if (r.failure === 'interrupted') return 'cancelled';
  if (r.failure === 'spawn' || r.error !== null) return 'execution-error';
  if (r.failure === 'timeout') return 'timeout';
  if (r.signal !== null) return 'signal';
  return passed(r) ? 'passed' : 'nonzero-exit';
}
function comparisonKey(run: Run): string | null {
  if (!run.spec || !run.before || !run.after || run.error || run.before.digest !== run.after.digest) return null;
  return JSON.stringify({
    spec: run.spec.hash, workspace: run.before.digest, tool: run.toolHash, runtime: run.runtime,
    checks: run.spec.checks.map(c => [c.id, c.argv, c.cwd, c.timeoutMs]),
    execution: run.schemaVersion === 1 ? null : {
      strategy: run.execution.strategy, failurePolicy: run.execution.failurePolicy,
      budgetMs: run.execution.budgetMs, budgetScope: run.execution.budgetScope
    },
    integrity: run.schemaVersion === 3 ? { checks: run.integrity.checks, target: run.integrity.target } : null
  });
}
export async function assessAttempts(root: string, feature: string, current: Run): Promise<Assessment['reliability']> {
  const key = comparisonKey(current);
  if (!key) return { status: 'not-assessed', attempts: [], conflicts: [] };
  const comparable = (await history(root, feature)).filter(run => comparisonKey(run) === key &&
    (run.schemaVersion !== 3 || !run.integrity.violations.length));
  const states = new Map<string, Set<string>>();
  const attempts = comparable.map(run => ({
    id: run.id, startedAt: run.startedAt,
    outcomes: run.results.map(result => {
      const outcome = attemptOutcome(result);
      const seen = states.get(result.id) ?? new Set<string>(); seen.add(outcome); states.set(result.id, seen);
      return { checkId: result.id, outcome };
    })
  }));
  const conflicts = [...states].filter(([, outcomes]) => outcomes.has('passed') && outcomes.has('nonzero-exit')).map(([id]) => id).sort();
  return { status: conflicts.length ? 'conflicting' : 'no-conflict-observed', attempts, conflicts };
}
