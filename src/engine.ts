import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ReviewSchema, SpecError, incomplete, passed, type Assessment, type CurrentRun, type Review, type Check, DEFAULT_BUDGET_MS, executionStopped } from './model.js';
import { hash } from './spec.js';
import { readSpec, snapshot, safePath, changedFiles, featureDirectory } from './workspace.js';
import { lock, locked, startRun, finishRun, loadRun, loadReview, saveReview, errorMessage } from './store.js';
import { executeChecks } from './scheduler.js';
import { provenance, fingerprintedLockfiles } from './provenance.js';
import { pinChecks, pinTarget, integrityViolations, comparableSpec, resolveCommit } from './integrity.js';
import { assessAttempts } from './attempts.js';

const runtime = () => ({ node: process.version, platform: process.platform, arch: process.arch });
const toolHash = async () => hash(await fs.readFile(fileURLToPath(import.meta.url)));
function empty(feature: string): Assessment {
  return { feature, acceptance: 'unverified', checks: 'pending', freshness: 'missing', review: 'not-required',
    reasons: [], run: null, decision: null, baseline: null, changes: [], integrity: { checks: 'unconfigured', target: 'workspace', violations: [] },
    reliability: { status: 'not-assessed', attempts: [], conflicts: [] }, coverage: { mapping: 'unknown', semantic: 'not-assessed' } };
}
export interface IntegrityOptions { checksRef?: string; targetRef?: string; }
async function assess(root: string, feature: string, checkLock: boolean, requiredRefs: IntegrityOptions = {}): Promise<Assessment> {
  const a = empty(feature);
  try {
    const spec = await readSpec(root, feature), missing = incomplete(spec), required = spec.criteria.some(c => c.review !== null);
    a.review = required ? 'pending' : 'not-required';
    a.coverage.mapping = missing.length ? 'incomplete' : 'complete';
    if (checkLock && await locked(root)) {
      a.acceptance = 'blocked'; a.reasons.push('Verification is in progress or its lock needs recovery'); return a;
    }
    const saved = await loadRun(root, feature);
    if (!saved) { a.reasons.push('Run verify to collect evidence'); return a; }
    const { run } = saved; a.run = run;
    if (run.error || !run.spec || !run.before || !run.after) throw new SpecError(run.error ?? 'Incomplete run evidence');
    const expected = run.schemaVersion === 1 && incomplete(run.spec).length ? [] : run.spec.checks;
    const skipped = run.schemaVersion !== 1 ? run.skipped : [];
    if (skipped.some((r, i) => r.id !== expected[run.results.length + i]?.id)) throw new SpecError('Skipped evidence does not match the declared checks');
    if (run.schemaVersion !== 1 && skipped.length && run.execution.stopReason === null && !incomplete(run.spec).length && !(run.schemaVersion === 3 && run.integrity.violations.length)) throw new SpecError('Skipped checks need an execution stop reason');
    if (run.results.length + skipped.length !== expected.length ||
      run.results.some((r, i) => {
        const c = expected[i]!;
        return r.id !== c.id || JSON.stringify(r.argv) !== JSON.stringify(c.argv) || r.cwd !== c.cwd || r.timeoutMs !== c.timeoutMs;
      })) throw new SpecError('Evidence does not cover the declared checks');
    // A matching hash must also carry the exact compiled contract, not altered mappings.
    if (run.spec.hash === spec.hash && JSON.stringify(run.spec) !== JSON.stringify(comparableSpec(spec, run.schemaVersion))) throw new SpecError('Evidence contract mismatch');
    a.checks = missing.length ? 'pending' : run.results.some(r => !passed(r)) ? 'failed' :
      skipped.length || (!run.results.length && run.spec.checks.length) ? 'pending' : run.results.length ? 'passed' : 'none';
    const current = await snapshot(root, feature);
    a.changes = changedFiles(run.before, current);
    const fresh = run.spec.hash === spec.hash && run.before.digest === current.digest && run.after.digest === current.digest &&
      run.toolHash === await toolHash() && JSON.stringify(run.runtime) === JSON.stringify(runtime());
    a.freshness = fresh ? 'current' : 'stale';
    if (run.schemaVersion === 3) {
      a.integrity = { checks: run.integrity.checks ? 'pinned' : 'unconfigured',
        target: run.integrity.target ? 'commit' : 'workspace', violations: await integrityViolations(root, run.integrity) };
    }
    if (requiredRefs.checksRef !== undefined && (run.schemaVersion !== 3 || run.integrity.checks?.commit !== resolveCommit(root, requiredRefs.checksRef))) {
      a.integrity.violations.push('Evidence does not use the required checks revision');
    }
    if (requiredRefs.targetRef !== undefined && (run.schemaVersion !== 3 || run.integrity.target?.commit !== resolveCommit(root, requiredRefs.targetRef))) {
      a.integrity.violations.push('Evidence does not use the required target commit');
    }
    a.reasons.push(...a.integrity.violations);
    a.reliability = await assessAttempts(root, feature, run);
    const decision = await loadReview(root, feature);
    if (decision?.runId === run.id && decision.runHash === saved.hash) {
      a.decision = decision; a.review = decision.decision === 'approve' ? 'approved' : 'rejected';
    }
    if (!fresh) { a.review = required ? 'pending' : 'not-required'; a.decision = null; a.acceptance = 'stale'; a.reasons.push('Spec, workspace, runtime, or verifier changed; rerun verification'); return a; }
    if (a.integrity.violations.length) { a.acceptance = 'blocked'; return a; }
    if (a.reliability.status === 'conflicting') {
      a.acceptance = 'blocked';
      a.reasons.push('Identical fingerprinted inputs produced passing and nonzero-exit results; investigate the conflicting attempts instead of retrying until green');
      return a;
    }
    if (run.results.some(r => r.failure === 'spawn' || r.error !== null)) {
      a.acceptance = 'invalid'; a.freshness = 'invalid';
      a.reasons.push('A check could not execute reliably; inspect its error and rerun verification');
      return a;
    }
    if (executionStopped(run) && !missing.length) { a.acceptance = 'blocked'; a.reasons.push('Verification stopped: ' + (run.schemaVersion !== 1 ? run.execution.stopReason : 'interrupted') + '; rerun the complete verification'); return a; }
    if (run.mode === 'baseline') { a.acceptance = 'blocked'; a.reasons.push('Baseline recorded; implement the change and run verify again'); return a; }
    if (missing.length) { a.acceptance = 'blocked'; a.reasons.push('Add Verify or Review: ' + missing.map(c => c.title).join(', ')); return a; }
    if (a.review === 'rejected') { a.acceptance = 'changes-requested'; a.reasons.push('The recorded review requests changes'); }
    else if (a.checks === 'failed') { a.acceptance = 'blocked'; a.reasons.push('Fix the failing checks, then rerun verify'); }
    else if (a.review === 'pending') { a.acceptance = 'needs-review'; a.reasons.push('Automated work is complete; the declared human review remains'); }
    else a.acceptance = 'ready';
    const baseline = await loadRun(root, feature, 'baseline');
    if (baseline?.run.mode === 'baseline' && baseline.run.spec?.hash === spec.hash && baseline.run.before &&
      baseline.run.before.digest !== run.before.digest && baseline.run.error === null) {
      const recovered = run.results.filter(passed).filter(r => baseline.run.results.some(b =>
        b.id === r.id && b.exitCode !== null && b.exitCode > 0 && b.signal === null && b.failure === null && b.error === null)).map(r => r.id);
      if (recovered.length) a.baseline = { runId: baseline.run.id, recovered };
    }
  } catch (error) {
    a.acceptance = 'invalid'; a.freshness = 'invalid'; a.reasons.push(errorMessage(error));
  }
  return a;
}
export const status = (root: string, feature: string, requiredRefs: IntegrityOptions = {}): Promise<Assessment> => assess(root, feature, true, requiredRefs);
export interface VerifyOptions extends IntegrityOptions {
  baseline?: boolean; signal?: AbortSignal; onCheck?: (check: Check) => void;
  budgetMs?: number; failurePolicy?: 'continue' | 'fail-fast';
}
export async function verify(root: string, feature: string, options: VerifyOptions = {}): Promise<Assessment> {
  if (process.platform === 'win32') throw new SpecError('Verification requires macOS/Linux for process-group cleanup');
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS, failurePolicy = options.failurePolicy ?? 'continue';
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 86400000) throw new SpecError('Budget must be 1ms to 24h');
  if (!['continue', 'fail-fast'].includes(failurePolicy)) throw new SpecError('Failure policy must be continue or fail-fast');
  await featureDirectory(root, feature);
  return lock(root, async () => {
    const run: CurrentRun = {
      schemaVersion: 3, id: randomUUID(), feature, mode: options.baseline ? 'baseline' : 'verify',
      startedAt: new Date().toISOString(), finishedAt: '', toolHash: await toolHash(), runtime: runtime(),
      spec: null, before: null, after: null, results: [], error: null,
      skipped: [], provenance: provenance(), integrity: { checks: null, target: null, violations: [] },
      execution: { strategy: 'sequential', failurePolicy, budgetMs, budgetScope: 'check-execution', stopReason: null }
    };
    await startRun(root, feature, run.id, run.startedAt);
    try {
      run.spec = await readSpec(root, feature);
      if (options.checksRef !== undefined) run.integrity.checks = pinChecks(root, feature, options.checksRef);
      else if (run.spec.protectedPaths.length) throw new SpecError('Protect declarations require --checks-ref with the reviewed revision');
      if (options.targetRef !== undefined) run.integrity.target = pinTarget(root, options.targetRef);
      run.integrity.violations = await integrityViolations(root, run.integrity);
      run.before = await snapshot(root, feature);
      run.provenance.dependencies.fingerprintedLockfiles = fingerprintedLockfiles(run.before);
      const directories: string[] = [];
      for (const check of run.integrity.violations.length ? [] : run.spec.checks) {
        const dir = await safePath(root, check.cwd);
        if (!(await fs.stat(dir)).isDirectory()) throw new SpecError('Directory is not a folder: ' + check.cwd);
        directories.push(dir);
      }
      if (run.integrity.violations.length) run.skipped = run.spec.checks.map(c => ({ id: c.id, reason: 'integrity' }));
      else if (!incomplete(run.spec).length) {
        const scheduled = await executeChecks(run.spec.checks, directories, { ...options, budgetMs, failurePolicy });
        run.results = scheduled.results; run.skipped = scheduled.skipped;
        run.execution.stopReason = scheduled.stopReason;
      } else run.skipped = run.spec.checks.map(c => ({ id: c.id, reason: 'incomplete' }));
      run.after = await snapshot(root, feature);
      run.integrity.violations = await integrityViolations(root, run.integrity);
      if (options.signal?.aborted && run.execution.stopReason === null) run.execution.stopReason = 'cancelled';
    } catch (error) { run.error = errorMessage(error); }
    run.finishedAt = new Date().toISOString();
    await finishRun(root, run);
    return assess(root, feature, false);
  });
}
export async function recordReview(root: string, feature: string, decision: 'approve' | 'reject', reviewer: string, note: string): Promise<Assessment> {
  // A local declaration, never an authenticated identity or automatic agent approval.
  return lock(root, async () => {
    const a = await assess(root, feature, false);
    const saved = await loadRun(root, feature);
    if (!saved || !a.run || a.freshness !== 'current' || a.run.mode !== 'verify') {
      throw new SpecError('Review requires a completed, current verification run');
    }
    if (decision === 'approve' && (a.integrity.violations.length || a.reliability.status === 'conflicting')) {
      throw new SpecError('Cannot approve integrity violations or conflicting check attempts');
    }
    if (decision === 'approve' && (a.checks === 'failed' || a.checks === 'pending' || executionStopped(a.run))) {
      throw new SpecError('Cannot approve incomplete or failing checks');
    }
    const review: Review = ReviewSchema.parse({
      schemaVersion: 1, id: randomUUID(), runId: saved.run.id, runHash: saved.hash, feature,
      decision, reviewer, note, recordedAt: new Date().toISOString(), source: 'local'
    });
    await saveReview(root, review);
    return assess(root, feature, false);
  });
}
