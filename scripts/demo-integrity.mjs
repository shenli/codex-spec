#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const tool = fileURLToPath(new URL('../bin/codex-spec.mjs', import.meta.url));
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-spec-integrity-')));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = async (name, value) => {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await fs.writeFile(path.join(root, name), value);
};
function run(args, expected) {
  const r = spawnSync(process.execPath, [tool, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  if (r.status !== expected) throw Error(args.join(' ') + '\n' + r.stdout + '\n' + r.stderr);
  const result = JSON.parse(r.stdout);
  console.log(args[0] + ': ' + (result.outcome ?? result.acceptance) +
    (result.reliability ? '; attempts: ' + result.reliability.status : ''));
  return result;
}
git('init', '-q'); git('config', 'user.name', 'Demo'); git('config', 'user.email', 'demo@example.invalid');
await write('.gitignore', '.codex-spec/evidence/\n.codex-spec/.verify.lock/\nmutation.patch\n');
await write('.codex-spec/features/rate-limiter/spec.md', '# Rate limiter\n\n## Acceptance criteria\n\n### Reject request 101\n\nThe first 100 requests succeed and request 101 is rejected.\n\nVerify: `node acceptance.mjs`\nProtect: `acceptance.mjs`\n');
const implementation = 'export const allowed = count => count <= 100;\n';
await write('implementation.mjs', implementation);
const assertions = 'import assert from "node:assert/strict";import {allowed} from "./implementation.mjs";\nfor(let i=1;i<=100;i++)assert.equal(allowed(i),true,"FIRST_100_MUST_PASS");\nassert.equal(allowed(101),false,"REQUEST_101_MUST_BE_REJECTED");\n';
await write('acceptance.mjs', assertions);
git('add', '.'); git('commit', '-qm', 'Reviewed boundary checks and passing target');
const pin = git('rev-parse', 'HEAD').trim();
console.log('1. Verify the clean target with pinned checks');
run(['verify', 'rate-limiter', '--checks-ref', pin, '--target-ref', pin], 0);
await write('implementation.mjs', implementation.replace('100', '101'));
const mutation = git('diff', '--', 'implementation.mjs');
await write('implementation.mjs', implementation);
await write('mutation.patch', mutation);
console.log('\n2. Challenge the assertions with an off-by-one mutation');
const result = run(['control', 'rate-limiter', '--checks-ref', pin, '--target-ref', pin,
  '--patch', 'mutation.patch', '--criterion', 'Reject request 101', '--expect', 'REQUEST_101_MUST_BE_REJECTED'], 0);
if (result.outcome !== 'detected') throw Error('Expected the boundary mutation to be detected');
console.log('Only this declared violation was detected; complete semantic coverage is not claimed.');
console.log('\n3. Weakened checks cannot grade the implementation');
await write('acceptance.mjs', 'console.log("always green");\n');
const weakened = run(['verify', 'rate-limiter', '--checks-ref', pin], 1);
if (weakened.run.results.length) throw Error('Changed protected checks must not execute');
await write('acceptance.mjs', assertions);
console.log('\n4. Retrying an unchanged intermittent failure does not erase it');
await write('.codex-spec/features/retries/spec.md', '# Retry observation\n\n## Acceptance criteria\n\n### Stable result\n\nVerify: `node retry.mjs`\n');
await write('retry.mjs', 'import fs from "node:fs";const p=".codex-spec/evidence/retried";const seen=fs.existsSync(p);fs.writeFileSync(p,"yes");process.exit(seen?0:1);\n');
run(['verify', 'retries'], 1);
const retry = run(['verify', 'retries'], 1);
if (retry.checks !== 'passed' || retry.reliability.status !== 'conflicting') throw Error('Expected a green attempt held by prior failure');
console.log('\nSource and evidence retained in ' + root);
