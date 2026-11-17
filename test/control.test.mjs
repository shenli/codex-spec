import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { control, verify, status, gateExit, ControlSchema } from '../.build/index.mjs';
import { fixture, write, git, cli } from './helpers.mjs';
async function setup(t, check = 'import {limit} from "./source.mjs";import assert from "node:assert/strict";assert.equal(limit,100,"BOUNDARY_LIMIT");') {
  const root = await fixture(t, 'Verify: `node check.mjs`\nProtect: `check.mjs`');
  await write(root, 'source.mjs', 'export const limit=100;\n');
  await write(root, 'check.mjs', check);
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'boundary');
  const ref = git(root, 'rev-parse', 'HEAD').trim();
  return { root, ref };
}
async function patch(root, value, file = 'source.mjs') {
  const original = await fs.readFile(path.join(root, file));
  await write(root, file, value);
  const diff = git(root, 'diff', '--', file);
  await write(root, file, original);
  // Ignore only this supplied experiment artifact; the clone receives its captured bytes.
  await fs.appendFile(path.join(root, '.git/info/exclude'), '\nmutation.patch\n');
  await write(root, 'mutation.patch', diff);
}
const options = ref => ({ checksRef: ref, targetRef: ref, patch: 'mutation.patch', criterion: 'Expected outcome', expect: 'BOUNDARY_LIMIT' });
test('a declared boundary mutation fails frozen checks, preserves the source and acceptance pointer, and records bounded evidence', async t => {
  const { root, ref } = await setup(t);
  const accepted = await verify(root, 'example', { checksRef: ref, targetRef: ref });
  assert.equal(gateExit(accepted), 0);
  await patch(root, 'export const limit=101;\n');
  const before = git(root, 'status', '--porcelain');
  const result = await control(root, 'example', options(ref));
  assert.equal(result.outcome, 'detected', result.reasons.join());
  assert.equal(result.observedChecks.length, 1);
  assert.equal(result.baseline.results[0].outcome, 'passed');
  assert.equal(result.mutant.results[0].outcome, 'failed');
  assert.equal(result.claim, 'observed-declared-negative-control');
  assert.equal(result.target.commit, ref); assert.equal(result.checksRevision, ref);
  assert.equal(await fs.readFile(path.join(root, 'source.mjs'), 'utf8'), 'export const limit=100;\n');
  assert.equal(git(root, 'status', '--porcelain'), before);
  const current = await status(root, 'example');
  assert.equal(current.run.id, accepted.run.id); assert.equal(current.coverage.semantic, 'not-assessed');
  const stored = JSON.parse(await fs.readFile(path.join(root, '.codex-spec/evidence/example/controls', result.id + '.json'), 'utf8'));
  assert.deepEqual(ControlSchema.parse(stored), result);
});
test('vacuous checks let the mutation survive and receive no detection credit', async t => {
  const { root, ref } = await setup(t, 'console.log("always green")');
  await patch(root, 'export const limit=101;\n');
  const r = await control(root, 'example', options(ref));
  assert.equal(r.outcome, 'survived'); assert.deepEqual(r.observedChecks, []);
});
test('a control that weakens protected checks is inconclusive and not executed', async t => {
  const { root, ref } = await setup(t);
  await patch(root, 'console.error("BOUNDARY_LIMIT");process.exit(1);', 'check.mjs');
  const r = await control(root, 'example', options(ref));
  assert.equal(r.outcome, 'inconclusive'); assert.deepEqual(r.observedChecks, []);
  assert.equal(r.mutant.results.length, 0); assert.equal(r.mutant.skipped[0].reason, 'integrity');
});
test('an unrelated runtime failure or wrong marker does not count as detection', async t => {
  const { root, ref } = await setup(t);
  await patch(root, 'throw new Error("missing external service");\nexport const limit=100;\n');
  let r = await control(root, 'example', options(ref));
  assert.equal(r.outcome, 'inconclusive'); assert.deepEqual(r.observedChecks, []);
  await patch(root, 'export const limit=101;\n');
  r = await control(root, 'example', { ...options(ref), expect: 'DIFFERENT_ASSERTION' });
  assert.equal(r.outcome, 'inconclusive');
});
test('timeouts, cancellation, and failed baselines remain inconclusive', async t => {
  const { root, ref } = await setup(t, 'process.exit(1)');
  await patch(root, 'export const limit=101;\n');
  let r = await control(root, 'example', options(ref));
  assert.equal(r.outcome, 'inconclusive'); assert.equal(r.mutant, null);
  const c = new AbortController(); c.abort();
  r = await control(root, 'example', { ...options(ref), signal: c.signal });
  assert.equal(r.outcome, 'inconclusive'); assert.equal(r.baseline, null);
  const other = await setup(t);
  await patch(other.root, 'console.error("BOUNDARY_LIMIT");setInterval(()=>{},1000);\nexport const limit=100;\n');
  r = await control(other.root, 'example', { ...options(other.ref), budgetMs: 200 });
  assert.equal(r.outcome, 'inconclusive'); assert.deepEqual(r.observedChecks, []);
});
test('unmapped failing checks make a control inconclusive even with a matching selected failure', async t => {
  const { root } = await setup(t);
  await fs.appendFile(path.join(root, '.codex-spec/features/example/spec.md'), '\n### Other criterion\n\nVerify: `node other.mjs`\nProtect: `other.mjs`\n');
  await write(root, 'other.mjs', 'import {limit} from "./source.mjs";process.exit(limit===100?0:1);');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'other');
  const ref = git(root, 'rev-parse', 'HEAD').trim();
  await patch(root, 'export const limit=101;\n');
  const r = await control(root, 'example', options(ref));
  assert.equal(r.outcome, 'inconclusive'); assert.deepEqual(r.observedChecks, []);
});
test('CLI control exits distinguish detected, survived, inconclusive, and invalid arguments', async t => {
  const { root, ref } = await setup(t);
  await patch(root, 'export const limit=101;\n');
  const args = ['control', 'example', '--checks-ref', ref, '--target-ref', ref, '--patch', 'mutation.patch', '--criterion', 'Expected outcome', '--expect', 'BOUNDARY_LIMIT', '--json'];
  let r = cli(root, ...args); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'detected');
  r = cli(root, ...args.slice(0, -2), 'WRONG', '--json');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(cli(root, 'control', 'example').status, 2);
  await patch(root, 'export const limit=100; // harmless\n');
  r = cli(root, ...args); assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'survived');
});
