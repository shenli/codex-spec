# Verification integrity

A developer can tell whether checks changed, whether the exact intended commit was verified, and whether a green rerun conflicts with earlier evidence. A negative control records a bounded observation using frozen checks in a disposable copy.

## Constraints

Keep spec.md as the only hand-edited contract. Pinning detects declared file changes; it is not a sandbox or authenticated approval. Preserve workspace freshness by default and keep execution sequential.

## Acceptance criteria

### Frozen verification inputs cannot be silently weakened

Protect declarations and the spec are compared to a pinned Git commit before executing commands and after execution. Changed, removed, added, or symlinked protected files block verification. Status can require a specific pin.

Verify: `node --test test/integrity.test.mjs`

### Evidence is bound to the final target commit

Target verification requires the requested commit at HEAD and a clean tracked and non-ignored source tree. Later commits and merge resolutions require fresh verification. Status can require the expected target commit.

Verify: `node --test test/integrity.test.mjs`

### A green rerun does not erase conflicting evidence

Comparable runs expose raw attempt outcomes. A passed and nonzero-exit result for the same check and fingerprinted inputs block both gates, even after more successful retries. Cancellation and infrastructure errors remain distinct.

Verify: `node --test test/integrity.test.mjs`

### Negative controls cannot obtain credit by changing the checks

The control runs in a disposable copy, requires a passing baseline, preserves the frozen spec and test inputs, and requires the declared criterion's check to fail with the expected marker. Surviving mutations and infrastructure failures are distinguished. The original workspace and acceptance pointer remain unchanged.

Verify: `node --test test/control.test.mjs`

### Evidence remains readable and portable

New schema records retain v1 and v2 readers. Terminal reports show integrity and retry limitations explicitly. The bundled runtime matches TypeScript.

Verify: `npm run check:bundle`
