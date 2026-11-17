# Verification integrity

Keep protected acceptance inputs and experimental observations separate from implementation and human approval.

## Pin reviewed inputs

Under a criterion, declare the files/directories that define its checks:

```md
### Reject request 101

Verify: `node --test test/rate-limit.test.mjs`
Protect: `test/`
Protect: `package.json`
Protect: `package-lock.json`
```

Protect paths are literal, repository-relative, and pooled across the contract. The spec is automatically protected. Include assertions, fixtures, imported test helpers, runner configuration, and dependency declarations. No globs, traversal, symlinks, submodules, or generated evidence paths.

Commit and review those inputs, then run:

```sh
node .agents/skills/spec-driven-development/scripts/codex-spec.mjs \
  verify rate-limiter --checks-ref <reviewed-commit>
```

The path list comes from the pinned spec. Missing/changed files, modes, or directory membership (including ignored additions) block verification. Removing a working-copy Protect line cannot weaken the pin. Protect without a checks revision is invalid. A legitimate check change requires a new reviewed revision; never select a new pin just to clear a failure.

A full SHA supplied by trusted CI policy is stronger than a movable branch name. The tool records the resolved SHA but does not authenticate its review or protect itself against a malicious writer.

## Verify the merge result

Add `--target-ref <final-commit>` to verify and status. HEAD must equal that revision, with tracked/staged/non-ignored untracked source clean. Generated evidence and locks are excluded. Use the actual merged/merge-queue commit after conflict resolution. Evidence from a branch tip cannot grade a later merge.

`status --checks-ref <sha> --target-ref <sha>` requires existing evidence bound to those revisions; it does not execute checks. Ordinary verification without a target continues to support uncommitted development.

## Investigate conflicting attempts

Status and reports show all comparable attempts. A check that both passes and exits nonzero on identical captured inputs blocks both gates. Green retries and review approvals cannot override the hold.

Inspect `history <feature> --json` and logs. Cancellation, timeouts, signals, and execution errors are distinct outcomes, not assertion failures. A conflict may involve uncaptured dependencies/services/environment; it is not an automatic diagnosis of a flaky test. Do not alter unrelated files, budgets, evidence, or assertions to escape a comparison group. Fix the cause and explain the change. Retain CI evidence across retry jobs.

Do not delete or quarantine a test merely because it is flaky. Follow the project's review policy, document lost coverage, and deliberately update any reviewed check pin. Internal retries inside a test suite remain outside the verifier's visibility.

## Test a representative violation

```sh
node .agents/skills/spec-driven-development/scripts/codex-spec.mjs \
  control rate-limiter --checks-ref <reviewed-commit> --target-ref <passing-commit> \
  --patch controls/allow-101.patch --criterion "Reject request 101" \
  --expect "REQUEST_101_MUST_BE_REJECTED"
```

Review the patch and distinctive assertion marker. The prototype runs a passing target baseline, applies the supplied Git diff, and runs frozen checks in a disposable clone. It does not edit the live source or replace its latest verification/approval.

- Detected (exit 0): all failing checks map to the selected criterion and exit normally with the expected marker.
- Survived (exit 1): the complete checks pass after the mutation.
- Inconclusive (exit 2): setup/baseline failure, timeout, cancellation, signal, protected-input change, unrelated failure, or missing marker.

The copy contains committed Git files only. No ignored dependencies/build products are copied or installed. Use self-contained checks or available external tools; missing setup is inconclusive. Processes inherit the environment and permissions; a disposable copy is not a security sandbox. Each of the two verification phases has its own execution budget; preparation and cleanup are outside it.

Records are in `.codex-spec/evidence/<feature>/controls/<id>.json`. Preserve the patch for reproducibility. Marker matching can be misleading and requires review. Report only the observed representative violation; detection neither proves complete correctness nor grants acceptance.

Keep runtime/E2E observations and code review distinct in the handoff: which behavior actually ran, which diff was inspected, and what still needs a person. An agent's review is never a human approval.
