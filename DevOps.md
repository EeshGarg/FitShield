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
| Real-browser checks | `npm run validate:a11y`, `npm run validate:firefox` | CI always; locally with `FS_CHROMIUM_ALLOWED=1` for the Chromium checks (Firefox needs no opt-in), and only where Chromium is not suspended |

CI is [`.github/workflows/verify.yml`](.github/workflows/verify.yml) and runs on
every push. In CI a skipped or suspended check counts as a failure (the one
exception is the docs-only path below), so a green CI run means every gate
really ran. The Gate job (Node 22) saves the built
`dist/chrome` and `dist/firefox` with a sha256 manifest, keyed on the inputs that
determine the package; the real-browsers job restores them only if
`.github/ci/dist-checksum.js verify` passes byte for byte, and otherwise rebuilds.
`npm test` fails if a run changes a tracked file (`tools/lib/tree-guard.js`).

### Docs-only pushes

The Verify workflow starts with a cheap `Classify changes` job (plain git, `actions/checkout` only). If a push changed only documentation or reporting files (`docs/**`, `changelog/**`, `brand/**` text, `competitors/**`, `reports/**`, and any `*.md` outside `extension/`, `android/`, `FS Engine/` and `data/`), the full matrix is skipped. Only the `Docs and governance (docs-only change)` job runs, with the docs-claims, doc-links, doc-counts, governance, test-isolation and extension-synced tests plus the workflow self-check. In that case Gate (Node 22 and 24), Real browsers and Android debug APK show as skipped. That is expected. Do not read it as a missing run.

The `Verified` job always reports and is the single check to merge on. It passes when `Classify changes` succeeded and either the docs job passed with the three full jobs skipped, or all three full jobs passed with the docs job skipped.

Pull requests, manual dispatches and any push where the diff cannot be computed (force-push, all-zero or missing `before` sha, empty diff, shallow history) always run everything. A `*.md` under `extension/` or `android/` counts as code. The classifier is `.github/ci/classify-changes.js`, and its table test is in `test/ci-workflow.test.js`.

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

## Machine health and concurrency

- Check free RAM against the machine's ceiling before a heavy run (full test
  suite, browsers, Gradle); when it is exceeded, run single targeted tests and
  let CI run the rest.
- Concurrency is bounded and adaptive. Adding parallelism needs a measured
  baseline, before/after numbers, cancellation and error handling and regression
  tests; keep it sequential when that is faster or more reliable. Results are
  recorded in [`docs/PARALLELISM.md`](docs/PARALLELISM.md).
- Leave no idle daemons behind (Gradle, Kotlin, browsers, watchers); Gradle
  residency is bounded in `android/gradle.properties`.
- Scratch output stays inside the repo's ignored folders, never beside the
  working copy. `/reports/` and `/competitors/` are ignored, local working notes.

## Native Linux

The toolchain (`npm test`, `npm run validate`, `npm run build`,
`npm run build:android`) must run natively on Linux. CI's Linux jobs are the
verification; where a Linux environment is available locally, run the same
commands there. Path, line-ending and case-sensitivity assumptions that only
hold on Windows are defects.

## Experiments and automation surfaces

- Alternative architectures are explored on isolated branches with reproducible
  benchmarks. A finished experiment is archived by pushing the branch, verifying
  it on the remote, then deleting the local copies.
- Safe CLI, API and MCP automation surfaces may be added where they are
  local-only. They never add network access, telemetry or permissions to the
  product.
- Architectural debt that blocks more advanced work is prioritised.

## Roles

The operational roles are defined in [`.claude/agents/`](.claude/agents/):
`breaker-engineer` (proactive adversarial testing),
`efficiency-engineer` (cost of builds, tests, agent work and machine health), `storage-engineer`
(repository and working-copy size), `git-historian` and `repository-historian`
(prior art and institutional memory), alongside the engineering lanes in
`CLAUDE.md` §4.
