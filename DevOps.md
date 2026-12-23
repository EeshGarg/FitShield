# DevOps

How FitShield is built, verified and kept efficient. Governance lives in
[`CLAUDE.md`](CLAUDE.md); this file is the operational companion to its §7
(active engineering). Where they disagree, `CLAUDE.md` wins.

## Pipelines

| What | Command | Where it runs |
| --- | --- | --- |
| Unit and behaviour tests | `npm test` | locally and in CI (Node 22 and 24) |
| All validators | `npm run validate` | locally and in CI |
| Chrome and Firefox packages | `npm run build` | locally and in CI |
| Engine sync into the extension | `npm run sync` | locally; drift fails validation |
| Android debug APK | `npm run build:android` | locally (after `npm run toolchain:android`) and in CI |
| Real-browser checks | `npm run validate:a11y`, `npm run validate:firefox` | CI always; locally where the browser is allowed to run |

CI is [`.github/workflows/verify.yml`](.github/workflows/verify.yml) and runs on
every push. In CI a skipped or suspended check counts as a failure, so a green
CI run means every gate really ran. The Gate job (Node 22) saves the built
`dist/chrome` and `dist/firefox` with a sha256 manifest, keyed on the inputs that
determine the package; the real-browsers job restores them only if
`.github/ci/dist-checksum.js verify` passes byte for byte, and otherwise rebuilds.
`npm test` fails if a run changes a tracked file (`tools/lib/tree-guard.js`).

## The working loop

1. Make one logical change in its own branch or worktree, owned by one lane
   (`CLAUDE.md` §4).
2. Start its verification (targeted tests, then `npm test`, then CI) in the
   background.
3. While it runs, start the next independent task. Do not wait on a job when
   other work is ready.
4. Return to the result. Fix failures at the root before promoting the change;
   never loosen a test or validator.
5. Merge to `main` only when CI is green. Record the outcome.

Work that has not been run yet is reported as untested. Only a completed run
counts as verification.

## Offloading execution

Heavy deterministic jobs (full test runs, Android builds, static analysis,
reproducibility checks) may run on other machines. The rules:

- Send only an immutable snapshot of committed, public repository state.
  Never send signing material, keystore configuration, release archives or
  anything outside this repository.
- Retrieve results and artifacts, and verify them (exit status, test counts,
  checksums) before relying on them. A job that did not complete is not
  evidence.
- Respect each machine's operating window, memory reserve and thermal limits.
  When no remote machine is available, run locally within the same limits.
  Leave at least 2 GiB of RAM free.

## Browser automation safety

Browser launchers refuse to start while a local suspension marker exists (see
[`tools/README.md`](tools/README.md), "Chromium circuit breaker"). A suspended
check is reported as suspended, never as passed, and fails CI. Tests share one
browser only when they neither write extension state nor rely on a fresh
install. Every spawned browser is killed when its test process exits.

## Storage

- Git holds source, documentation and approved small artifacts. It is not bulk
  storage. Large generated outputs (`dist/`, build intermediates) are
  regenerated, not committed.
- Before deleting anything, confirm it can be regenerated or that another copy
  exists. Published history is never rewritten.
- Agent worktrees are removed once their branch is merged.

## Efficiency

- Measure before optimizing: wall time, CPU, memory, per-file test durations,
  CI job durations, browser launches and rework. Label each number as measured
  or estimated.
- Remove redundant work (duplicate launches, repeated builds, fixed sleeps)
  before raising timeouts.
- Turn repeated manual checks into scripts, tests or validators.
- Put the time saved back into more verification and product improvement.
  Never trade away coverage or a release gate for speed.

## Roles

The operational roles are defined in [`.claude/agents/`](.claude/agents/):
`efficiency-engineer` (cost of builds, tests and agent work), `storage-engineer`
(repository and working-copy size), `git-historian` and `repository-historian`
(prior art and institutional memory), alongside the engineering lanes in
`CLAUDE.md` §4.
