# Keep verification evidence credible

Use the ordinary Markdown workflow for local iteration. Add a reviewed check revision when the change must not rewrite its own acceptance checks, and a target revision when grading the final committed tree.

These are integrity checks on local files and records. They do not authenticate the reviewer, make commands safe, or provide a sandbox.

## Freeze the contract and its check inputs

Declare literal repository-relative files or directories beneath a criterion:

```md
### Enforce the request limit

The first 100 requests succeed; request 101 returns 429.

Verify: `node --test test/rate-limit.test.mjs`
Protect: `test/`
Protect: `package.json`
Protect: `package-lock.json`
```

Review and commit the spec, assertions, helpers, fixtures, runner configuration, and dependency declarations that define the checks. Protect paths are pooled across the contract. The spec itself is always protected. Directories include their full membership, including ignored additions. Files must be regular files; symlinks, submodules, globs, traversal, and evidence directories are rejected.

Run verification with the reviewed revision:

```sh
codex-spec verify rate-limiter --checks-ref <reviewed-commit>
```

The verifier resolves the revision once and loads the protected path declarations from that commit. It compares file contents, executable bits, and directory membership before and after execution, and again during status. Missing or changed protected inputs block the gate. A mismatch before execution skips all checks. Removing a Protect declaration from the working spec cannot change the pinned manifest. A Protect declaration without a checks revision is invalid.

A legitimate test change needs a new reviewed revision. Do not point at the change's own HEAD merely to erase a mismatch. Use a full commit SHA supplied by trusted CI policy for enforcement. A branch name is convenient locally, but it can move; records retain the resolved SHA.

Protection is only as complete as its declared inputs. Imported helpers, test-runner configuration, dependencies, and executable wrappers matter. Source-wide freshness remains the default; Protect is an additional comparison, not a narrower freshness scope. Ignored dependencies and environment variables remain outside the source fingerprint.

## Grade the final tree

```sh
codex-spec verify rate-limiter \
  --checks-ref <reviewed-commit> --target-ref <final-merge-commit> --gate checks

codex-spec status rate-limiter \
  --checks-ref <reviewed-commit> --target-ref <final-merge-commit> --gate checks
```

Target mode requires HEAD to equal the resolved commit and tracked, staged, and non-ignored untracked inputs to be clean. Generated evidence and verification locks are excluded. The record binds both commit and tree IDs. A changed HEAD or dirty source blocks the gate even when the ordinary content fingerprint still matches.

Run this on the actual merged or merge-queue candidate after conflict resolution. Evidence from a branch tip does not grade a later merge resolution. codex-spec neither merges branches nor configures a merge queue.

The status flags require evidence bound to the requested revisions; they do not rerun checks. Without a target flag, ordinary working-tree verification continues to support uncommitted development.

For stronger CI enforcement, obtain the verifier, reviewed SHA, and workflow policy from protected infrastructure outside the candidate's control. Install dependencies in a controlled environment, verify the final tree, upload evidence, and enforce human review through the PR system. A candidate-owned workflow or verifier can bypass local policy.

## Preserve failures across retries

Every attempt remains in history. Assessment compares runs with identical spec and source digests, verifier/runtime, check definitions, execution budget and failure policy, and pinned revisions/manifests. Both source snapshots must agree. Baseline runs are eligible too.

If a check has both a normal nonzero exit and a pass under those captured inputs, **both gates are blocked** with `Attempt consistency: conflicting`. Another green retry does not clear it, and a review approval cannot override it.

Use `history <feature> --json` or `report <feature>` to inspect attempt IDs and outcomes. Cancellation, timeouts, signals, and execution errors remain distinct; they do not become assertion failures. A timeout followed by a pass is visible but does not create this particular conflict hold. Tests that internally rerun and report only success cannot be detected by the verifier.

A conflict does not automatically mean “flaky assertion.” Services, dependencies, or environment changes may explain it because those inputs are not captured. Investigate the raw logs and fix the cause. A changed captured input starts a new comparison group; history remains. Do not edit irrelevant files, change budgets, remove evidence, or weaken tests just to obtain a new group. CI must retain attempt evidence across retries if it wants this policy across jobs.

There is no automatic quarantine or test deletion. Review any removal or quarantine through the project's normal approval process, explain the lost coverage, and update the pinned revision deliberately. `no-conflict-observed` is an observation, not a reliability score.

## Challenge a check with a negative control

The experimental `control` command tests one supplied mutation against frozen checks:

```sh
codex-spec control rate-limiter \
  --checks-ref <reviewed-commit> --target-ref <passing-commit> \
  --patch controls/allow-101.patch \
  --criterion "Enforce the request limit" --expect "REQUEST_101_MUST_BE_REJECTED"
```

The patch is a reviewed Git diff representing a specific violation. The marker is a literal, distinctive message emitted by the corresponding assertion when that violation is detected. Review both: a generic error string is weak evidence.

The command captures the patch bytes and hash, clones the selected target into a disposable local Git copy, and requires the unmodified target's checks to pass. It then applies the patch and runs the same pinned contract. The live source and its latest acceptance/review pointers are not changed. A separate append-only record contains both runs, revisions, criterion, patch hash, marker, observed checks, and reasons.

| Result | Meaning | Exit |
| --- | --- | --- |
| `CONTROL_DETECTED` | Every failing check maps to the selected criterion and exits normally with the expected marker | 0 |
| `CONTROL_SURVIVED` | The complete checks still pass after a fingerprinted mutation | 1 |
| `CONTROL_INCONCLUSIVE` | Baseline, preparation, protected-input integrity, execution, or expected-failure classification was not established | 2 |

A missing executable, timeout, cancellation, signal, unrelated failing check, changed protected input, or absent marker receives no detection credit. Arbitrary crashes can still mimic a marker; this is an observed declared failure, not an authenticated semantic judgment. Truncated output may omit the marker and make a result inconclusive.

This prototype copies committed Git contents only. It does **not** install or copy ignored dependencies, build output, submodules, or external services. Use self-contained checks or already available external tooling; missing setup is inconclusive. The two executions inherit the process environment, and each has its own `--budget` (10 minutes by default). Clone, patching, snapshots, and cleanup are outside those budgets. A disposable copy separates file edits but is not a security sandbox.

Review the record at `.codex-spec/evidence/<feature>/controls/<id>.json`. Preserve the supplied patch alongside the experiment so it can be reproduced from its hash. Detection does not grant acceptance or set semantic coverage to complete. It supports only the selected violation under the captured conditions.

Run `npm run demo:integrity` from this repository for an executable boundary-control demonstration. The broader [held-out evaluation](evaluation.md) is still needed to measure whether the workflow improves coding outcomes.
