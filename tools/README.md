# FitShield developer tools

Developer-only validators, generators, and packagers for the curated datasets,
localization, documentation, and build assets. **Nothing here is bundled into the
extension** — these files are not in `build.js`'s file list, so they never affect
popup startup, memory, or blocking. They use Node built-ins only (no
dependencies).

## Run everything

```bash
npm test                # the test suite (tools/run-tests.js: console + .test-results/ record)
npm run validate        # node tools/validate-all.js — all 19 audits
```

`validate` exits non-zero if any audit reports an error; warnings never fail a
build. `build.js` runs it automatically before packaging.

## Validators (all 19 run by `npm run validate`)

| Command | Tool | Checks |
| --- | --- | --- |
| `npm run validate:datasets` | `validate-datasets.js` | JSON validity, required fields, field types, duplicate domains, hostname shape (IDN-aware), unknown fields, schema keys |
| `npm run validate:alternatives` | `alternatives-audit.js` | recipe/quick-fix schema, ingredient and step sanity, equipment and dietary tags, time estimates, category coverage |
| `npm run validate:aliases` | `alias-audit.js` | malformed/duplicate aliases, alias↔primary collisions, www-variant warnings |
| `npm run validate:countries` | `country-audit.js` | ISO 3166-1 alpha-2 codes, unknown/duplicate codes, region↔country consistency |
| `npm run validate:categories` | `category-audit.js` | category id format, localized-name (`catLabel*`) coverage, orphaned display names |
| `npm run validate:android` | `android-audit.js` | the manifest requests exactly the four allowed permissions; no `VpnService`, `INTERNET`, boot receiver, Android data fork or analytics in the manifest or Kotlin sources |
| `npm run validate:android-packages` | `validate-android-packages.js` | package-map schema, orphaned brands, duplicate brand/package, `packageStatus`, determinism, drift |
| `npm run validate:locales` | `locale-parity.js` | identical key sets, empty messages, `$name$` placeholders, positional-placeholder parity, duplicate keys, unreferenced keys (warning) |
| `npm run validate:hybrids` | `locale-hybrid-audit.js` | strings that are neither translated nor English but a mangled mix (`"Take one минута."`, `"блокироватьing"`); `--apply` removes them so they fall back to English |
| `npm run validate:policy` | `policy-audit.js` | development governance: CLAUDE.md and development-policy.json agree, every required agent definition is registered, no instruction file re-introduces a terminal verdict or a deferral bucket, and the acceptance report cannot claim completion while its local queue is non-empty |
| `npm run validate:docs` | `changelog-validator.js` | manifest↔package version sync, `changelog.json` current entry, `changelog/<version>.md` + `ROADMAP.md` presence |
| `npm run validate:assets` | `assets-check.js` | manifest keys, referenced icons exist, required runtime files/dirs present |
| `npm run validate:extension` | `extension-audit.js` | the staged package is closed — every manifest, page, and runtime reference resolves — and its API surface stays inside the three declared permissions: the shipped sources are grepped for `chrome.gcm`, `chrome.identity.getProfileUserInfo`, `chrome.system` and six more, each of which would either exceed `storage`/`declarativeNetRequest`/`alarms` or break the no-network, no-telemetry promise outright |
| `npm run validate:sw` | `service-worker-audit.js` | the worker's `importScripts` targets exist and the engine functions it calls are present in the bundle |
| `npm run validate:sync` | `sync-audit.js` | `extension/`'s committed artifacts (engine bundle, blocklists, recipes, changelog) match canonical `FS Engine/` + `data/`, so the folder loads unpacked; stale copy → `npm run sync` |
| `npm run gen:parity` | `gen-logic-parity.js` | writes the JS engine's answers (schedule parsing and window, pass-limit evaluate/append/request, integer clamping) to `android/logic/src/main/resources/parity-cases.txt`, which `LogicTests.kt` replays against the Kotlin functions; `--check` fails when the file is stale |
| `npm run validate:a11y` | `browser-a11y-audit.js` | loads the built package in Chromium and reads the **computed accessibility tree** (`Accessibility.getFullAXTree`) — the tree a screen reader consumes, not the DOM. Every control has a name, no unresolved i18n key reaches a label, nothing focusable is hidden from assistive technology, and no heading level is skipped. Warns and skips when no browser is installed; set `FS_CHROME` to point at one. |
| `npm run validate:announce` | `announcement-audit.js` | reads the accessibility tree in ORDER — what a screen reader is handed, not just whether a name exists. Checks reading order, that a label and its value announce as one statement, that the countdown speaks on milestones only and says what it is counting, that the pause ending is announced, that sliders carry their unit, and that no decorative glyph is inside a name. |
| `npm run validate:links` | `check-doc-links.js` | every relative link and `#anchor` in the repository's Markdown resolves (GitHub heading slugs, case-exact paths); archived `docs/history/` and old `changelog/*.md` are not scanned as sources, but links into them are checked |
| `npm run validate:firefox` | `firefox-audit.js` | installs the built Firefox package in real Firefox over WebDriver BiDi, then asks for a blocked site and asserts the browser redirects to the block page — event page booting, dynamic rules installing, Firefox matching one, block page rendering, all in one check. Also fails on any console error or unresolved i18n key. Warns and skips without Firefox; set `FS_FIREFOX`. |

## Generators (write committed artifacts)

| Command | Tool | Writes |
| --- | --- | --- |
| `npm run sync` | `sync-extension.js`, then `update-doc-counts.js` | `extension/`'s runtime artifacts **and** the Android web assets (`sync-extension.js`), then the counted figures in the acceptance report (`update-doc-counts.js`). Run after editing `FS Engine/`, `data/` or the set of audits or test files. |
| `npm run docs:counts` | `update-doc-counts.js` | rewrites the audit count and test-file count in `docs/history/SKEPTICAL_BUYER_ACCEPTANCE_REPORT.md` from the real data (`lib/doc-counts.js`). `--check` only reports drift and exits 1 without writing. Run on its own when only the report needs refreshing. |
| `npm run toolchain:android` | `provision-android-toolchain.js` | fetches JDK 17 + the Android SDK (platform 36, build-tools 36) into `~/.fitshield-toolchain`, outside the repo. Nothing system-wide is changed and nothing is committed; `build-android.js` finds it and hands Gradle its own environment. Idempotent — anything already present is left alone. |
| `npm run capture` | `capture-surfaces.js` | screenshots every surface into `dist/acceptance/` — both palettes, at the sizes where layouts break. Shrinks human acceptance from installing a build and clicking through twice to opening one folder; the judgement calls it supports are listed in `docs/ACCEPTANCE.md`. |
| `npm run capture:docs` | `capture-surfaces.js --docs` | the five screenshots used by `CONSUMERS.md` into `docs/assets/screenshots/` (light theme, English). Needs `dist/chrome` (`node build.js`) and a Chromium. |
| `npm run icon:android` | `make-android-icon.js` | renders the Android adaptive-icon foreground and monochrome layers from the brand master `brand/fitshield-f-512.png` — the same artwork that goes to the Play listing. Finds the ink by bounding box rather than a hand-typed offset, drops the master's opaque white field to transparency, and scales the letter into the 72dp safe zone so no launcher mask clips it. A test re-runs it and compares bytes, so the committed icon cannot drift from the artwork. |
| `npm run generate:alternatives` | `build-alternatives.js` | `data/recipes.json` from the `data/alternatives/*.json` parts |
| `npm run generate:android-packages` | `generate-android-packages.js` | `data/generated/android-packages.json` → the bundled package map |
| `npm run port:android-apps` | `port-android-apps.js` | mirrors every enabled brand into the app files, preserving confirmed package IDs |

Generated files are validated against their source, so forgetting to regenerate
fails `npm run validate` and `npm test` rather than shipping silently.

## Packagers and helpers

| Command | Tool | Does |
| --- | --- | --- |
| `npm run build` | `../build.js` | validation-gated `dist/chrome/`, `dist/firefox/`, and the store zips |
| `npm run build:android` | `build-android.js` | stages `dist/android/` and builds a debug APK when the SDK + Gradle are present; `--bundle --versionCode=N` builds the signed release AAB (needs the local, gitignored `android/keystore.properties`) and refuses a bundle whose manifest carries a forbidden permission or service |
| (CI and `build-android.js`) | `gradle-retry.js` | `node tools/gradle-retry.js <dir> -- <command...>` runs a Gradle command with a bounded retry (3 attempts, 15 s then 45 s backoff) that fires only when the output shows a dependency-resolution or network failure and no compile, test or build-script failure; the decision is the pure `classifyFailure`/`decide` in `lib/gradle-retry.js`. `build-android.js` uses it for the Gradle build. |
| `npm test` | `run-tests.js` | runs `node --test` with two reporters: spec to the console, TAP to `.test-results/last.tap` on every run. A failing run (non-zero exit or any `not ok`) is also copied to `.test-results/failed-<UTC stamp>.tap`, keeping the newest 10 (`lib/failure-history.js`). It ends by printing the 15 slowest test files (`lib/file-durations-reporter.js` writes `.test-results/file-durations.json`; the figure is the sum of a file's top-level test durations). Extra arguments go to `node --test`, e.g. `npm test -- test/schedule.test.js`. `FS_TEST_RESULTS_DIR` moves the directory. File concurrency is chosen from CPUs and free RAM (`lib/test-concurrency.js`, printed at start); `FS_TEST_CONCURRENCY=<n>` overrides it and `--dry-run` prints the choice without running. See `docs/PARALLELISM.md`. |
| `npm run test:affected` | `affected-tests.js` | picks the test files a change could affect, so a machine that cannot run the whole suite does not hand-select them. `node tools/affected-tests.js [--base <ref>] [--list|--run] [--explain]` reads `git diff --name-only <base>...HEAD` (default `origin/main`) plus uncommitted and untracked files, then selects by static analysis of the test sources: tests naming a changed file or its directory, tests that scan a tree containing it (`readdirSync`, `walk`, `build.FILES`), tests that load a changed helper or module transitively, changed tests, and the always-run core (`docs-claims`, `governance`, `test-isolation`, `tools`). It deliberately over-selects. `--run` hands the list to `run-tests.js` (adaptive concurrency); `--explain` prints why each file was chosen. |
| `npm run bench:hotpaths` | `bench-hotpaths.js` | millisecond micro-benchmarks of the product's hot paths (rule generation, blocklist parse, custom-list normalisation, locale parse, Android package match). Evidence for `docs/PARALLELISM.md`; asserts nothing. |
| `npm run bench:history` | `bench-history.js` | deterministic micro-benchmarks (engine match over the shipped blocklists, backup parse/normalise round-trip, `cleanText`, cold load of `extension/fitshield-core.js`; fixed seed, warm-up, median and p95) appended as one JSON line per run to the untracked `.local/bench/history.jsonl` (commit sha, Node version, os/arch, CPU model; no hostname, user or paths). `-- --compare [N]` prints the change against the median of the last N runs (default 5) and flags any metric more than 15% slower; `-- --fail-on-regress` exits 1 on a flag (otherwise exit 0); `--dir <path>` redirects the file, `--no-write` measures only. One run takes about 15 s. |
| `npm run check` / `npm run check:quick` | `mutation-test.js` | mutation testing of the blocking engine: plants one small bug at a time (relational, logical, boolean, small-number boundary, `+`/`-`, negated `if`) in `FS Engine/*.js` and the decision functions of `extension/fitshield-core.js`, and reports every mutant the tests let through. `check:quick` is a deterministic 40-mutant sample. See [Mutation testing](#mutation-testing). |
| `npm run verify:unpacked` | `verify-unpacked.js` | loads a built package and proves the engine blocks a real brand |
| `npm run locales:status` | `locale-status.js` | translation coverage per locale; `--todo <locale>` writes a worklist |
| `npm run locales:prune` | `locale-prune.js` | finds (and removes) unreachable locale keys: those no source file references, and those English has dropped but translations still carry |

Gradle daemon residency: `android/gradle.properties` sets `org.gradle.daemon.idletimeout=600000` (10 min, down from Gradle's 3 h) and `kotlin.compiler.execution.strategy=in-process`, so a finished build leaves one ~0.9 GB JVM for 10 minutes instead of two (~1.4 GB) for 3 hours. Set `FS_GRADLE_STOP_AFTER=1` to run `gradlew --stop` right after the build (a cold daemon costs ~20 s on the next one).

## Mutation testing

`node tools/mutation-test.js --help` lists the options (`--files`, `--functions`, `--jobs`, `--min-free-gib`, `--sample`, `--shard i/N`, `--baseline-timeout`, `--timeout-factor`, `--min-timeout`, `--budget`, `--real-browser`, `--fail-under`, `--list`).

- **Isolation.** The working tree is never written. Each worker mutates its own copy under the OS temp directory (tracked and unignored files only; in a snapshot without git, a walk that honours the root `.gitignore`), removed on exit, SIGINT and SIGTERM. A file held open by another process, or not permitted, is skipped with a warning; the run stops only if a mutation target, a selected test or something either loads is among them.
- **Engine bundle.** Some tests require `FS Engine/`, others load the generated `extension/blocklist.js`, so an engine mutant is applied to the source and the bundle is rebuilt in the copy with `build.bundleEngine()`, as `npm run sync` does.
- **Test selection.** The `affected-tests.js` mapping picks the files; if it finds only its always-run core, a default set is used (`DEFAULT_TESTS` in the tool). Each mapped file first runs once, unmutated, recording V8 block coverage; if one fails, the targets that map to it are reported and not mutated (exit 2). A mutant then runs only the mapped files that executed the mutated code, plus files that evaluate source text and name its function (coverage cannot trace those); `--all-selected` runs every mapped file. A survivor with no tests means no mapped test executes that code. A mutant stops at its first failing test.
- **Limits.** At most CPUs - 2 workers. Before every test run starts, free memory must be above 2.5 GiB (`--min-free-gib`) plus 1 GiB per running worker; otherwise it waits and retries. No browser is launched (`--real-browser` opts in).
- **Nothing waits for ever.** Every test child has stdin closed and a hard timeout that kills its whole process tree (`taskkill /T /F`, then the child itself; POSIX: every descendant), and its result is taken even if something still holds its output open. One file's clean run may take 15 minutes (`--baseline-timeout`); a longer one stops the run and is named. A mutant may take 3 x the clean run of its tests (at least 30 s); a mutant that times out counts as detected. The run has a wall-clock budget of 12 hours (`--budget`, `FS_MUTATION_BUDGET_MIN`), after which the partial report is written and the exit status is 3. A file still running after a minute is named in the log.
- **Shards.** `--shard i/N` with `i` counted from 1, or the environment variables a job runner sets: `SHARD_INDEX` counted from 0 (0 to `SHARD_COUNT` - 1) and `SHARD_COUNT` (1 to 64), so `SHARD_INDEX=0` is `--shard 1/N`. `--shard` wins; a missing or out-of-range variable is an error (exit 2), never a full run. Every shard runs the baseline and its own disjoint part of the mutants, writes its own report and ends its log with one `shard-result` line. `node tools/mutation-merge.js [--report out.json] <report or log>...` combines them; it exits 1 if a shard or mutant is missing and 2 if the inputs are from different runs.
- **Time.** `check:quick` is a smoke run by sample size, not by duration: its mapped tests still run once each, and a surviving mutant runs every test that executes it (56 minutes at `--jobs 2` on a busy 24-CPU Windows machine).
- **Reading the result.** `.test-results/mutation/report.json` (ignored by git) and a summary with the score per file and function. The score is (killed + timed out) / (killed + timed out + survived). A survivor is either a missing test or a mutation that cannot change behaviour.

## Module form

Every audit is also a module: `require("./tools/alias-audit")()` returns a
`Reporter` (`.name`, `.errors`, `.warnings`, `.notes`) without exiting, which is
how the test suite drives them.

## Layout

```
tools/
  lib/
    report.js   # Reporter class + CLI runner
    snapshot-files.js # file list of a source snapshot without git (.gitignore rules)
    load.js     # paths, loaders, locale dirs, ISO country set,
                # country→region map, isApexDomain()
    packaged-files.js # which files of a copied directory may be packaged
    failure-history.js # failure records for `npm test` (run-tests.js)
    test-concurrency.js # file-concurrency choice for `npm test` (pure)
    doc-counts.js # counted figures (audits, test files) shared by the
                  # writer and test/docs-claims.test.js
  validate-all.js               # runs the 19 audits above
  validate-datasets.js  alternatives-audit.js  alias-audit.js
  country-audit.js      category-audit.js      locale-parity.js
  locale-hybrid-audit.js  policy-audit.js
  changelog-validator.js  assets-check.js      extension-audit.js
  service-worker-audit.js  sync-audit.js       android-audit.js
  browser-a11y-audit.js    provision-android-toolchain.js
  capture-surfaces.js      make-android-icon.js
  firefox-audit.js         announcement-audit.js
  check-doc-links.js
  validate-android-packages.js
  sync-extension.js     build-alternatives.js
  generate-android-packages.js
  port-android-apps.js
  build-android.js      verify-unpacked.js
  gradle-retry.js
  locale-status.js      locale-prune.js
  update-doc-counts.js
```

## Adding a check

1. Add it to the relevant audit (or create a new `*.js` that exports a function
   returning a `Reporter`).
2. If new, register it in `validate-all.js` and add a `package.json` script.
3. Reference data (ISO codes, region map, locale dirs) lives in `lib/load.js` —
   update it there so every tool stays consistent.
4. `test/validator-contract.test.js` feeds each documented rule a deliberately
   broken probe; add one there so the rule cannot quietly stop being enforced.

See [`../CONTRIBUTING.md`](../CONTRIBUTING.md) for how to add brands, countries,
categories, recipes, and locales.

## Chromium circuit breaker

Chromium automation fails closed. `tools/lib/cdp.js` starts Chrome, Chromium or Edge only when `FS_CHROMIUM_ALLOWED=1` is set; the Linux CI jobs that run Chrome checks (`gate`, `real-browsers`) set it. It also refuses while a suspension is in force, even with `FS_CHROMIUM_ALLOWED=1`: the marker file `~/.fitshield-chromium-suspended` (override the path with `FS_CHROMIUM_SUSPEND_FILE`; its first line is the reason) or a truthy `FS_CHROMIUM_SUSPENDED`. `launch()` throws an error with `code = "CHROMIUM_SUSPENDED"` before any spawn. Locally the browser audits report `SUSPENDED (...)` and `validate-all` tallies them separately from ordinary skips; browser tests `t.skip` with the same text. With `CI` set a suspension fails instead. To lift a suspension, verify the remediation and delete the marker; a launch still needs `FS_CHROMIUM_ALLOWED=1`. Firefox is unaffected.

## SBOM

`npm run sbom` (`tools/sbom.js`) writes a CycloneDX 1.5 JSON SBOM to `dist/sbom/fitshield.cdx.json` (build output, gitignored; `--out <file>` overrides). It is generated, not hand-written: the first-party extension and Android app, every Gradle plugin and library declared in `android/app/build.gradle`, `android/build.gradle`, `android/logic/build.gradle` and `android/settings.gradle` (plugin versions resolved from the root build file), the Gradle wrapper version and `distributionSha256Sum` when present, the bundled data (`LicenseRef-FitShield-Data-License`, `DATA_LICENSE.md`) and the brand assets (`LicenseRef-FitShield-Branding-License`, `BRANDING_LICENSE.md`). It fails if `package.json` declares any npm dependency. Licences are recorded only where the repo states them; Gradle components say "licence: not recorded in repo". Output is deterministic: sorted, LF, serial number derived from a content hash, timestamp from the last commit date. `test/sbom.test.js` re-parses the Gradle files independently so the SBOM cannot drift.
