import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { verify, status, gateExit, recordReview, parseSpec, history } from '../.build/index.mjs';
import { fixture, write, contract, git, cli, specPath } from './helpers.mjs';
const body = 'Verify: `node check.mjs`\nProtect: `check.mjs`';
const commit = root => { git(root, 'add', '.'); git(root, 'commit', '-qm', 'change'); return git(root, 'rev-parse', 'HEAD').trim(); };
test('Protect accepts literal files and directories; malformed or escaping paths fail closed', () => {
  assert.deepEqual(parseSpec(contract(body + '\nProtect: `test/`'), 'example').protectedPaths, ['check.mjs', 'test']);
  for (const p of ['../test', '/test', '.', 'test/*', '.git/config', '.codex-spec/evidence/a', 'test/../a']) {
    assert.throws(() => parseSpec(contract('Verify: `node check.mjs`\nProtect: `' + p + '`'), 'example'));
  }
  assert.throws(() => parseSpec(contract('Protect: test'), 'example'));
});
test('pinned inputs require a revision and cannot be weakened by editing the contract or check', async t => {
  const root = await fixture(t, body), pin = git(root, 'rev-parse', 'HEAD').trim();
  assert.equal((await verify(root, 'example')).acceptance, 'invalid');
  let a = await verify(root, 'example', { checksRef: pin });
  assert.equal(gateExit(a), 0); assert.equal(a.integrity.checks, 'pinned');
  assert.equal(a.run.integrity.checks.commit, pin);
  await write(root, 'check.mjs', 'console.log("weakened")');
  a = await verify(root, 'example', { checksRef: pin });
  assert.equal(gateExit(a, 'checks'), 1); assert.equal(a.run.results.length, 0);
  assert.equal(a.run.skipped[0].reason, 'integrity'); assert.match(a.reasons.join(), /Protected input differs: check.mjs/);
  await write(root, specPath, contract('Verify: `node check.mjs`'));
  a = await verify(root, 'example', { checksRef: pin });
  assert.equal(a.run.results.length, 0); assert.match(a.reasons.join(), /spec.md/);
});
test('protected directories detect ignored additions, deleted files, executable changes, and symlinks', async t => {
  const root = await fixture(t, 'Verify: `node checks/test.mjs`\nProtect: `checks`');
  await write(root, 'checks/test.mjs', 'console.log("ok")');
  await write(root, '.gitignore', git(root, 'show', 'HEAD:.gitignore') + 'checks/extra.mjs\n');
  const pin = commit(root);
  assert.equal(gateExit(await verify(root, 'example', { checksRef: pin })), 0);
  await write(root, 'checks/extra.mjs', 'ignored');
  assert.equal((await status(root, 'example')).integrity.violations.length, 1);
  await fs.rm(path.join(root, 'checks/extra.mjs'));
  await fs.chmod(path.join(root, 'checks/test.mjs'), 0o755);
  assert.equal((await status(root, 'example')).integrity.violations.length, 1);
  await fs.rm(path.join(root, 'checks/test.mjs'));
  assert.equal((await status(root, 'example')).integrity.violations.length, 1);
  await fs.symlink('../check.mjs', path.join(root, 'checks/test.mjs'));
  assert.equal(gateExit(await verify(root, 'example', { checksRef: pin }), 'checks'), 1);
});
test('checks changing protected inputs during execution remain blocked after restoration', async t => {
  const root = await fixture(t, body);
  await write(root, 'check.mjs', 'import fs from "node:fs";fs.appendFileSync("check.mjs","\\n// changed");');
  const pin = commit(root), original = await fs.readFile(path.join(root, 'check.mjs'));
  const a = await verify(root, 'example', { checksRef: pin });
  assert.equal(a.checks, 'passed'); assert.equal(gateExit(a, 'checks'), 1);
  await write(root, 'check.mjs', original);
  assert.equal((await status(root, 'example')).integrity.violations.length, 1);
});
test('required pins fail closed and status never silently follows a moved ref', async t => {
  const root = await fixture(t, body), pin = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'branch', 'reviewed', pin);
  await verify(root, 'example', { checksRef: 'reviewed' });
  await write(root, 'source.txt', 'new'); const next = commit(root);
  git(root, 'branch', '-f', 'reviewed', next);
  let a = await status(root, 'example', { checksRef: 'reviewed' });
  assert.match(a.reasons.join(), /required checks revision/);
  a = await verify(root, 'example', { checksRef: pin });
  assert.equal(gateExit(a, 'checks'), 0);
  assert.equal(a.run.integrity.checks.commit, pin);
  assert.equal((await verify(root, 'example', { checksRef: 'missing-ref' })).acceptance, 'invalid');
});
test('target mode requires exact HEAD and clean tracked, staged, and untracked source inputs', async t => {
  const root = await fixture(t), target = git(root, 'rev-parse', 'HEAD').trim();
  let a = await verify(root, 'example', { targetRef: target });
  assert.equal(gateExit(a), 0); assert.equal(a.run.integrity.target.commit, target);
  for (const stage of [false, true]) {
    await write(root, 'new.txt', 'new');
    if (stage) git(root, 'add', 'new.txt');
    a = await verify(root, 'example', { targetRef: target });
    assert.equal(a.run.results.length, 0); assert.match(a.reasons.join(), /uncommitted inputs/);
    if (stage) git(root, 'reset', '-q', 'HEAD', '--', 'new.txt');
    await fs.rm(path.join(root, 'new.txt'));
  }
  await write(root, 'source.txt', 'change'); const next = commit(root);
  a = await verify(root, 'example', { targetRef: target });
  assert.equal(a.run.results.length, 0); assert.match(a.reasons.join(), /HEAD differs/);
  a = await verify(root, 'example', { targetRef: next });
  assert.equal(gateExit(a), 0);
  assert.equal(gateExit(await status(root, 'example', { targetRef: target }), 'checks'), 1);
});
test('a merge resolution is tested on its final commit, and branch evidence cannot pass its gate', async t => {
  const root = await fixture(t, body);
  await write(root, 'value.txt', 'good');
  await write(root, 'check.mjs', 'import fs from "node:fs";process.exit(fs.readFileSync("value.txt","utf8")==="good"?0:1);');
  const pin = commit(root);
  git(root, 'branch', 'other', pin);
  await write(root, 'left.txt', 'left'); const left = commit(root);
  await verify(root, 'example', { checksRef: pin, targetRef: left });
  git(root, 'checkout', '-q', 'other');
  await write(root, 'right.txt', 'right'); commit(root);
  git(root, 'checkout', '-q', '--detach', left);
  git(root, 'merge', '--no-commit', '--no-ff', 'other');
  await write(root, 'value.txt', 'bad'); const merged = commit(root);
  assert.equal(gateExit(await status(root, 'example', { targetRef: merged }), 'checks'), 1);
  const a = await verify(root, 'example', { checksRef: pin, targetRef: merged });
  assert.equal(a.freshness, 'current'); assert.equal(a.checks, 'failed');
  assert.equal(a.run.integrity.target.commit, merged); assert.equal(gateExit(a, 'checks'), 1);
});
test('same-input fail/pass conflicts survive retries and cannot be approved', async t => {
  const root = await fixture(t);
  await write(root, 'check.mjs', 'import fs from "node:fs";const p=".codex-spec/evidence/attempt";const seen=fs.existsSync(p);fs.writeFileSync(p,"yes");process.exit(seen?0:1);');
  let a = await verify(root, 'example');
  assert.equal(a.checks, 'failed');
  a = await verify(root, 'example');
  assert.equal(a.checks, 'passed'); assert.equal(a.freshness, 'current');
  assert.equal(a.reliability.status, 'conflicting'); assert.equal(a.reliability.attempts.length, 2);
  assert.equal(gateExit(a, 'checks'), 1); assert.equal(gateExit(a), 1);
  await assert.rejects(recordReview(root, 'example', 'approve', 'Reviewer', 'looks good'), /conflicting/);
  a = await verify(root, 'example');
  assert.equal(a.reliability.status, 'conflicting'); assert.equal(a.reliability.attempts.length, 3);
  assert.equal((await history(root, 'example')).length, 3);
  assert.match(cli(root, 'status', 'example').stdout, /conflicting/);
  await write(root, 'check.mjs', 'console.log("fixed deterministic check")');
  a = await verify(root, 'example');
  assert.equal(a.reliability.status, 'no-conflict-observed'); assert.equal(gateExit(a), 0);
});
test('timeouts and cancellation are visible attempts without inventing an assertion conflict', async t => {
  const root = await fixture(t, 'Verify: `node check.mjs`\nTimeout: 200ms');
  await write(root, 'check.mjs', 'import fs from "node:fs";const p=".codex-spec/evidence/attempt";if(!fs.existsSync(p)){fs.writeFileSync(p,"yes");setInterval(()=>{},1000)}');
  let a = await verify(root, 'example'); assert.equal(a.run.results[0].failure, 'timeout');
  a = await verify(root, 'example');
  assert.equal(gateExit(a), 0); assert.equal(a.reliability.status, 'no-conflict-observed');
  assert.ok(a.reliability.attempts.some(a => a.outcomes.some(o => o.outcome === 'timeout')));
});

test('empty revision options cannot silently disable an explicitly requested integrity constraint', async t => {
  const root = await fixture(t);
  for (const flag of ['--checks-ref', '--target-ref']) assert.equal(cli(root, 'verify', 'example', flag, '').status, 2);
  assert.equal((await verify(root, 'example', { checksRef: '' })).acceptance, 'invalid');
  assert.equal((await verify(root, 'example', { targetRef: '' })).acceptance, 'invalid');
});
