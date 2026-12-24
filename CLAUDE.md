# FitShield — development governance

Authoritative rules for any automated or assisted development session in this
repository. Where any other file disagrees with this one, this file wins.

Machine-readable form: [`development-policy.json`](development-policy.json).
Enforced by `tools/policy-audit.js`, which runs inside `npm run validate` and
`npm test`. If you change a rule here, change it there too — a test fails
otherwise.

---

## Start here (for agents)

FitShield blocks fast-food and delivery sites and apps (browser extension plus
Android app). Local-first, zero dependencies, three permissions.

Repo map:

- `extension/` — the shipped MV3 extension; `fitshield-core.js` engine, `background.js` worker, pages, `_locales/` (83)
- `FS Engine/` — canonical engine source; `npm run sync` copies it and `data/` into `extension/`
- `data/` — curated brand blocklists, recipes, Android package maps
- `android/` — Kotlin app (`app/src/main/java`), WebView UI in `assets/web/`: hand-written `index.html`/`app.js`/`fitshield.css` (plus `block.*`, `theme.js`), the rest copied by `tools/lib/android-web.js`
- `tools/` — validators and generators (`tools/README.md`); `build.js` packages Chrome and Firefox
- `test/` — `node --test` suite; `changelog/` — release notes; `.claude/agents/` — lane definitions

Commands: `npm test` · `npm run validate` · `npm run build` · `npm run sync` ·
`npm run build:android`.

Docs: [`docs/README.md`](docs/README.md) is the index. Then
[`docs/GETTING_STARTED.md`](docs/GETTING_STARTED.md),
[`ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/MAINTAINING.md`](docs/MAINTAINING.md)
and [`docs/GLOSSARY.md`](docs/GLOSSARY.md).

Scope: FitShield is in **active engineering** (§7). 1.0 shipped on every
platform and is the foundation, not the finish: improve correctness, reliability,
usability, accessibility, performance, privacy and maturity across the
extension, the Android app, the engine and the website, inside the product scope
and invariants in §6. The lane map in §4 says who owns which files; agent
definitions are in [`.claude/agents/`](.claude/agents/). Operations (CI,
toolchains, offloaded execution, storage, efficiency) are in
[`DevOps.md`](DevOps.md).

---

## 1. A finding is work

**Severity changes priority. Severity does not change completion requirements.**

A repository-local issue may not be left open because it is non-blocking, medium,
low, editorial, UX, information architecture, cleanup, "probably already fixed",
deferred, follow-up, out of the original scope, raised by a reviewer, or found
late in the session.

If it is safely fixable in this repository it must be **fixed, tested, reviewed
where appropriate, and closed.** The task does not end while such work remains.

### Non-terminal classifications

These words describe *priority or origin*. None of them ends a task:

> verdict · ready · not ready · blocker · high · medium · low · finding ·
> deferred · follow-up · next session · remaining · open · out of scope ·
> recommendation · handoff · probably fixed · needs a decision

### "Probably fixed" is forbidden

An item believed fixed as a side effect of other work is **unverified, therefore
open**. Reproduce it. If it is fixed, add or strengthen the regression test and
close it. If it is not, fix it. There is no "probably".

---

## 2. Terminal verdicts are forbidden

No session, agent, review, or report may conclude with `NOT READY`,
`RELEASE CANDIDATE`, `SKEPTICAL-BUYER READY`, `SHIP` / `DO NOT SHIP`,
`PASS WITH LIMITATIONS`, `FAIL`, `BLOCKED`, `NEEDS ANOTHER PASS`, or any
equivalent, as the outcome of the work.

A discovered defect is an instruction to fix it. A failed scenario is an
instruction to fix it. A missing test is an instruction to add it. A dead control
is an instruction to remove or repair it.

**A reviewer may not end the task.** A reviewer saying "incorrect", "unsafe",
"high severity", or "retest required" has *created work*. Apply the correction and
invoke review again.

---

## 3. Reports are a consequence of completion

A final report may not contain an `OPEN`, `REMAINING`, `DEFERRED`, `FOLLOW-UP`,
`NEXT SESSION`, or `NOT VERIFIED` section for repository-local work that can still
be performed here.

If such an item would appear in the report: **do not write the report.** Assign the
work and continue.

The only unfinished items permitted in a final report are things this machine
physically cannot do. For each one:

1. complete every repository-local prerequisite;
2. automate everything automatable;
3. state the exact external validation step;
4. state why this environment cannot perform it.

Current genuinely-external items are **hardware and people**, not tooling. Two
things that used to sit on this list were never impossible — they were
unattempted, and calling them external was this same failure wearing a different
costume:

- the Android APK builds here (`npm run toolchain:android`) and in CI;
- the computed accessibility tree is verified in a real browser
  (`npm run validate:a11y`), which is most of what "screen-reader validation"
  was standing in for.

What is left: a physical Android device to check the accessibility app-block flow on-device, a person
listening with a screen reader to judge whether the announcements are *useful*
rather than merely present, and a person answering the four questions in
`docs/ACCEPTANCE.md`.

Before writing any item down as external, try it. These never justify leaving
unrelated repository work unfinished.

The project is in active engineering (§7); maturity is measured against
[`docs/MATURITY.md`](docs/MATURITY.md), never declared.

---

## 4. Specialist agents are mandatory

Before substantial work: inspect [`.claude/agents/`](.claude/agents/), build a
lane map, and launch every safe independent lane. Keep writer slots filled as
lanes finish. Run reviewers concurrently where technically safe.

**A coordinator manually performing parallelizable specialist work while an
applicable agent sits idle is a governance violation.**

Lanes are partitioned by **file ownership**, because parallel writers to one file
lose each other's edits. Give every agent an explicit owned-files list and an
explicit do-not-edit list.

| Agent | Owns |
| --- | --- |
| `curated-data-engineer` | `data/**` |
| `localization-engineer` | `extension/_locales/**`; the locale tools `tools/locale-parity.js`, `locale-hybrid-audit.js`, `locale-status.js`, `locale-prune.js` and `locale-source-baseline.json`; `docs/LOCALIZATION.md` |
| `ui-ux-engineer` | page markup, `<style>` blocks, page scripts and layout CSS (`extension/popup.*`, `settings.*`, `warning.*`, `welcome.*`, `whats-new.*`, `diagnostics.*`, `ambient.js`, `i18n.js`, `currency.js`, `recipes.js`, `languages.js`, `fitshield-layout.css`); `extension/icons/**`; `android/app/src/main/res/**` |
| `privacy-security-engineer` | `extension/fitshield-core.js`, `extension/background.js`, the engine support modules (`backup.js`, `preferences.js`, `blocklist.js`, `blocklist-records.js`, `browser-shim.js`), `extension/manifest.json` permissions and wiring, `FS Engine/**` (canonical engine source), Android Kotlin `android/app/src/main/java/**` and `android/app/src/androidTest/**`, `AndroidManifest.xml`, `android/app/build.gradle`, `android/build.gradle` |
| `build-infrastructure-engineer` | `build.js`, `tools/**` (except the locale tools above), `test/**`, `package.json` (except `version`), `.github/**`, `.gitignore`, Gradle wrapper and settings files (`android/gradle.properties`, `android/settings.gradle`, `android/gradlew*`, `android/gradle/wrapper/**`); runs generators for synced and generated copies (`extension/blocklists`, `extension/data`, `android/app/src/main/assets/android-packages.json`, and the copied files in `android/app/src/main/assets/web/`) |
| `release-engineer` | `changelog/**`, version fields (`package.json` `version`, `extension/manifest.json` `version`), and all documentation not listed against another lane: `docs/**` (except `docs/LOCALIZATION.md` and `docs/history/**`), root `DevOps.md`, root `README.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`, `CONSUMERS.md`, `LICENSE`, `DATA_LICENSE.md`, `BRANDING_LICENSE.md`, `android/README.md`, `brand/**` |
| `qa-engineer` | verification of a finished lane's claims; adds new files under `test/**` only (edits to existing tests go to `build-infrastructure-engineer`) |
| `breaker-engineer` | proactive, continuous adversarial testing: breaks the software (hostile inputs; race, restart, clock, quota and storage-failure scenarios; platform quirks), never the repository; adds new failing-case tests and repros under `test/**` only and reports defects to the owning lane |
| `repository-historian` | `docs/history/**` (including `LESSONS.md`): architecture and decision history, institutional continuity |
| `git-historian` | nothing tracked — read-only analysis of commits, regressions, reverts and deleted implementations; hands findings to `repository-historian` and the owning lane |
| `efficiency-engineer` | nothing tracked — measures build, test, runtime, agent and development-machine (RAM, CPU, disk) cost and hands measured proposals to the owning lane |
| `storage-engineer` | nothing tracked — audits repository and working-copy storage; may delete only untracked, regenerable local artifacts after verifying they can be regenerated |

Every file under `docs/` has exactly one owner: `docs/LOCALIZATION.md` belongs to
`localization-engineer`, `docs/history/**` to `repository-historian`, every other
`docs/**` file to `release-engineer`. There
is no separate docs lane. `extension/manifest.json` is written by two lanes
(`privacy-security-engineer` for permissions and wiring, `release-engineer` for
`version`), so the version bump is serialized after any permissions or wiring
change: never edit it concurrently.

Android is assigned as follows: native code and manifest to
`privacy-security-engineer`; the web layer source `android/web-src/**` to
`ui-ux-engineer`, together with the hand-written WebView files in
`android/app/src/main/assets/web/` (`index.html`, `app.js`, `fitshield.css`, `block.html`, `block.js`, `theme.js`). The rest of that folder
(`android-shim.js`, `i18n.js`, `languages.js`, `ambient.js`, `recipes.js`, `icon-128.png`, `data/recipes.json` and `_locales/`) is copied from `extension/`, `data/` and `android/web-src/` by
`tools/lib/android-web.js` during `npm run build:android`; never hand-edit it,
because `npm run validate:android` fails on drift. Full per-lane owned and
do-not-edit lists are in each file under [`.claude/agents/`](.claude/agents/).

### Never run a destructive or repository-wide git command in a lane

`git reset --hard`, `git checkout -- .`, `git clean`, `git stash`, and `git restore` are
**repository-wide**. A lane that runs one does not roll back its own work — it
rolls back every other lane writing concurrently, silently, with no error.

This happened. One lane reset the tree and stashed it; another lane's completed
locale work vanished from disk mid-session. It survived only because the stash
was popped and that lane noticed and re-verified. Nothing warned anyone.

A lane may only:

- write the files it owns;
- `git add` / `git commit` those exact paths;
- read anything.

To undo its own change a lane rewrites the file. If a lane believes the tree is
broken it reports that to the coordinator rather than repairing it — the
coordinator is the only role that can see every lane.


---

## 5. Definition of done

A session ends only when all of the following hold:

- repository-local open findings: **0**
- automated tests: **0 failures**
- validators: **0 errors** (no validator loosened to achieve it)
- Chrome and Firefox packages build
- real-browser checks pass for both Chrome and Firefox
- no known data-loss path
- no dead customer-facing control
- no claim in the product or its docs that the code does not honour

A green suite is necessary, not sufficient. Reason about behaviour.

---

## 6. Working rules

- **Verify, don't trust.** Check claims against the code and the built packages,
  not against documentation or a previous report.
- **Fix root causes.** Do not delete or loosen a failing test to get green. If a
  test is genuinely wrong, explain precisely why before replacing it — and prefer
  rewriting it to assert *behaviour* over source-text greps, which pass while the
  behaviour underneath is broken.
- **No new dependencies.** This project ships with zero. Test harnesses included.
- **Permissions are exactly** `storage`, `declarativeNetRequest`, `alarms`. Never
  add one for convenience.
- **No telemetry, network calls, accounts, or cloud.** Local-first is the product.
- **Never silently reset user data.** Migrations are idempotent, versioned, and
  safe on missing or malformed input.
- **Scope discipline.** FitShield is a blocker and a decision-friction tool. It is
  not a fitness app, calorie tracker, meal planner, or social product. The shipped
  extension and Android app stay in that scope.
- **Workout-tracker exploration.** As of 2026-12-24 the owner authorizes exploring
  a free, open-source, local-first workout tracker (exercises, sets, reps, weight,
  routines, history, personal records) on `rapid-fire/...` experiment branches
  only. It obeys every invariant (no network, telemetry, accounts or dependencies,
  no new extension permissions, no silent data loss) and merges to `main` only on
  an owner decision about where it lives (inside FitShield or a sibling app).

---

## 7. Active engineering

FitShield is not in maintenance mode. 1.0 is a foundation that still needs
substantial refinement, and the work is to find everything that makes the
product feel unfinished, inconsistent or harder to use than it should be, and fix
it. That covers the Android app's architecture, UX, visual consistency, battery
and memory use, permissions and error recovery; engine correctness; platform
compatibility; installation and updates; documentation; and release maturity.

- **Product scope still holds (§6).** New capability is welcome when it makes
  FitShield a better blocker and decision-friction tool. It is never a fitness,
  calorie, meal-planning or social feature, and never relaxes an invariant:
  permissions, no network, no telemetry, no dependencies, no silent data loss.
- **One canonical engine.** `FS Engine/` is the only engine implementation.
  `extension/blocklist.js`, the Android web copies and the public engine mirror
  are generated from it; none may become independently maintained. Improve
  generation, sync and parity tests rather than patching a copy.
- **Never idle on a running job.** While a test, build, CI run or benchmark runs,
  start the next independent piece of work in its own branch or worktree. Work
  that could not yet be tested is reported as untested, never as verified.
- **Commit meaningful units promptly.** One logical change per commit; no empty
  commits, artificial fragmentation or churn. One writer per component (§4).
- **Repeated reasoning becomes a mechanism.** When the same check or fix is done
  by hand twice, turn it into a script, test or validator.
- **Routine reports are not stopping points.** Report, then continue.
- **Adversarial testing is a standing lane.** `breaker-engineer` hunts fault
  lines continuously; a reproduced fault is work for the owning lane (§1).
- **Concurrency is earned.** Add multithreading or parallelism only with a
  measured baseline, before/after numbers, bounded concurrency, cancellation and
  error handling, and regression tests; stay sequential when that is faster or
  more reliable. Findings go in [`docs/PARALLELISM.md`](docs/PARALLELISM.md).
- **Native Linux.** The dev toolchain (`npm test`, `npm run validate`,
  `npm run build`, the Android build) must run natively on Linux and be verified
  there (CI's Linux jobs count; a local Linux run where available), not assumed.
- **Machine health.** Respect the RAM ceiling before heavy runs, prefer bounded
  adaptive concurrency, leave no idle daemons (Gradle, browsers) behind, and keep
  scratch output inside the repo's ignored folders, never beside it.
- **Experiments are isolated and archived.** Alternative architectures live on
  isolated branches with reproducible benchmarks; a finished experiment is
  archived by pushing the branch and then deleting the local copies.
- **Automation surfaces stay local.** CLI, API and MCP access may be added where
  safe and local-only; it never adds network access, telemetry or permissions to
  the product.
- **Architectural debt that blocks more advanced work is prioritised**, not
  deferred.

## 8. Release maturity

Maturity is earned against measurable criteria in
[`docs/MATURITY.md`](docs/MATURITY.md) (stability, correctness, usability,
privacy, performance, recovery), each with the command or evidence that proves
it. A status label (beta, stable, 1.x) changes only when its criteria are met and
evidenced — never to imply progress. Signing keys, user data and production
credentials are never read, copied or committed outside an owner-run signed
release.

