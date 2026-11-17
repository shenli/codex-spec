import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SpecError, type CurrentRun, type Snapshot, type Spec } from './model.js';
import { hash, parseSpec, protectedPath } from './spec.js';
import { safePath, isMissing } from './workspace.js';

export const gitBytes = (root: string, args: string[]): Buffer => execFileSync('git', args, {
  cwd: root, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
});
export const gitText = (root: string, args: string[]): string => gitBytes(root, args).toString('utf8');
export function resolveCommit(root: string, ref: string): string {
  if (!ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) throw new SpecError('Use a Git commit or ref');
  try {
    return gitText(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  } catch { throw new SpecError('Cannot resolve Git commit: ' + ref); }
}
const generated = (p: string): boolean => p === '.codex-spec/evidence' || p.startsWith('.codex-spec/evidence/') ||
  p === '.codex-spec/.verify.lock' || p.startsWith('.codex-spec/.verify.lock/');
const covered = (name: string, paths: string[]): boolean => paths.some(p => name === p || name.startsWith(p + '/'));
export function pinChecks(root: string, feature: string, ref: string): NonNullable<CurrentRun['integrity']['checks']> {
  const commit = resolveCommit(root, ref), specPath = '.codex-spec/features/' + feature + '/spec.md';
  let source: string;
  try { source = gitText(root, ['show', commit + ':' + specPath]); }
  catch { throw new SpecError('The checks revision must contain the feature spec: ' + specPath); }
  const spec = parseSpec(source, feature);
  if (!spec.protectedPaths.length) throw new SpecError('The pinned spec must declare at least one Protect path');
  const paths = [...new Set([specPath, ...spec.protectedPaths.map(p => protectedPath(p))])].sort();
  const files: Snapshot['files'] = {};
  for (const row of gitText(root, ['ls-tree', '-r', '-z', commit]).split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t'), name = row.slice(tab + 1), [mode, kind, object] = row.slice(0, tab).split(' ');
    if (!covered(name, paths)) continue;
    if (kind !== 'blob' || !['100644', '100755'].includes(mode!)) throw new SpecError('Protected inputs must be regular files: ' + name);
    files[name] = { hash: hash(gitBytes(root, ['cat-file', 'blob', object!])), kind: 'file', executable: mode === '100755' };
  }
  for (const p of paths) if (!Object.keys(files).some(n => covered(n, [p]))) throw new SpecError('Protect path is absent from the pinned revision: ' + p);
  return { commit, paths, files };
}
export function pinTarget(root: string, ref: string): NonNullable<CurrentRun['integrity']['target']> {
  const commit = resolveCommit(root, ref);
  return { commit, tree: gitText(root, ['rev-parse', commit + '^{tree}']).trim() };
}
async function currentProtected(root: string, paths: string[]): Promise<Snapshot['files']> {
  const files: Snapshot['files'] = {};
  async function visit(name: string): Promise<void> {
    if (files[name]) return;
    const absolute = await safePath(root, name, true);
    let stat;
    try { stat = await fs.lstat(absolute); } catch (e) { if (isMissing(e)) return; throw e; }
    if (stat.isDirectory()) {
      for (const child of (await fs.readdir(absolute)).sort()) await visit(path.posix.join(name, child));
    } else if (stat.isFile()) files[name] = { hash: hash(await fs.readFile(absolute)), kind: 'file', executable: Boolean(stat.mode & 0o111) };
    else throw new SpecError('Unsupported protected input: ' + name);
  }
  for (const p of paths) await visit(p);
  return files;
}
export function targetViolations(root: string, target: NonNullable<CurrentRun['integrity']['target']>): string[] {
  const violations: string[] = [];
  if (resolveCommit(root, 'HEAD') !== target.commit) violations.push('HEAD differs from the required target commit ' + target.commit);
  const dirty = new Set([
    ...gitText(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--']).split('\0'),
    ...gitText(root, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--']).split('\0'),
    ...gitText(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')
  ].filter(p => p && !generated(p)));
  if (dirty.size) violations.push('Target tree has uncommitted inputs: ' + [...dirty].sort().join(', '));
  return violations;
}
export async function integrityViolations(root: string, integrity: CurrentRun['integrity']): Promise<string[]> {
  const violations = [...integrity.violations];
  if (integrity.checks) {
    try {
      const current = await currentProtected(root, integrity.checks.paths), expected = integrity.checks.files;
      for (const name of [...new Set([...Object.keys(expected), ...Object.keys(current)])].sort()) {
        if (JSON.stringify(current[name]) !== JSON.stringify(expected[name])) violations.push('Protected input differs: ' + name);
      }
    } catch (error) { violations.push(error instanceof Error ? error.message : String(error)); }
  }
  if (integrity.target) violations.push(...targetViolations(root, integrity.target));
  return [...new Set(violations)];
}
export function comparableSpec(spec: Spec, version: number): unknown {
  if (version === 3) return spec;
  const { protectedPaths: _paths, ...legacy } = spec;
  return legacy;
}
