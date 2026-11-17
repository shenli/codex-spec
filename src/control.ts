import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SpecError, gateExit, passed, executionStopped, type ControlRecord } from './model.js';
import { hash, parseSpec } from './spec.js';
import { safePath, featureDirectory } from './workspace.js';
import { lock, saveControl, errorMessage } from './store.js';
import { pinChecks, pinTarget, gitText, gitBytes } from './integrity.js';
import { verify, type VerifyOptions } from './engine.js';

export interface ControlOptions {
  checksRef: string; targetRef: string; patch: string; criterion: string; expect: string;
  budgetMs?: number; signal?: AbortSignal; onCheck?: VerifyOptions['onCheck'];
}
export async function control(root: string, feature: string, options: ControlOptions): Promise<ControlRecord> {
  await featureDirectory(root, feature);
  if (!options.expect?.trim() || options.expect.length > 500) throw new SpecError('Control needs an expected failure marker of 1–500 characters');
  const checks = pinChecks(root, feature, options.checksRef), target = pinTarget(root, options.targetRef);
  const spec = parseSpec(gitText(root, ['show', checks.commit + ':.codex-spec/features/' + feature + '/spec.md']), feature);
  const criterion = spec.criteria.find(c => c.title === options.criterion || c.id === options.criterion);
  if (!criterion?.checks.length) throw new SpecError('Select a pinned criterion with automated checks');
  const patchPath = await safePath(root, options.patch);
  if (!(await fs.stat(patchPath)).isFile() || (await fs.stat(patchPath)).size > 1024 * 1024) throw new SpecError('Control patch must be a file no larger than 1 MiB');
  const patch = await fs.readFile(patchPath);
  return lock(root, async () => {
    const record: ControlRecord = {
      schemaVersion: 1, id: randomUUID(), feature, startedAt: new Date().toISOString(), finishedAt: '',
      checksRevision: checks.commit, target, criterionId: criterion.id, criterionTitle: criterion.title,
      expectedMarker: options.expect, patchHash: hash(patch), outcome: 'inconclusive',
      baseline: null, mutant: null, observedChecks: [], reasons: [],
      claim: 'observed-declared-negative-control', environment: 'disposable-git-copy-with-inherited-process-environment'
    };
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-spec-control-'));
    try {
      if (options.signal?.aborted) throw new SpecError('Control cancelled before preparation');
      const candidate = path.join(temporary, 'candidate'), patchCopy = path.join(temporary, 'control.patch');
      await fs.writeFile(patchCopy, patch, { flag: 'wx' });
      gitBytes(root, ['-c', 'core.hooksPath=/dev/null', 'clone', '--no-hardlinks', '--no-checkout', '--', root, candidate]);
      gitBytes(candidate, ['-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', 'checkout', '--detach', target.commit]);
      const execution: VerifyOptions = {
        checksRef: checks.commit,
        ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onCheck ? { onCheck: options.onCheck } : {})
      };
      const baseline = await verify(candidate, feature, execution);
      if (baseline.run?.schemaVersion === 3) record.baseline = baseline.run;
      if (gateExit(baseline, 'checks') !== 0) record.reasons.push('Unmodified target did not establish a passing, current baseline');
      else {
        gitBytes(candidate, ['apply', '--check', '--', patchCopy]);
        gitBytes(candidate, ['apply', '--', patchCopy]);
        const mutant = await verify(candidate, feature, execution);
        if (mutant.run?.schemaVersion === 3) record.mutant = mutant.run;
        if (!record.mutant || mutant.freshness !== 'current' || mutant.integrity.violations.length ||
            executionStopped(record.mutant) || record.mutant.error) {
          record.reasons.push('Mutation did not produce a complete, current run with unchanged protected inputs');
        } else if (record.baseline?.before?.digest === record.mutant.before?.digest) {
          record.reasons.push('Patch did not change fingerprinted inputs');
        } else if (gateExit(mutant, 'checks') === 0) {
          record.outcome = 'survived'; record.reasons.push('The declared checks passed with the supplied mutation');
        } else {
          const failures = record.mutant.results.filter(r => !passed(r));
          const detected = failures.filter(r => criterion.checks.includes(r.id) && r.exitCode !== null && r.exitCode > 0 &&
            r.failure === null && r.error === null && r.signal === null && (r.stdout + '\n' + r.stderr).includes(options.expect));
          if (detected.length && detected.length === failures.length) {
            record.outcome = 'detected'; record.observedChecks = detected.map(r => r.id);
            record.reasons.push('Frozen checks observed the declared failure marker under this mutation; review whether the mutation and marker represent the intended violation');
          } else record.reasons.push('Failure did not exclusively match the selected criterion and expected marker; infrastructure and unrelated failures receive no detection credit');
        }
      }
    } catch (error) { record.reasons.push(errorMessage(error)); }
    finally { await fs.rm(temporary, { recursive: true, force: true }); }
    record.finishedAt = new Date().toISOString();
    await saveControl(root, record);
    return record;
  });
}
