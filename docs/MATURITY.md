# FitShield maturity criteria

_At a glance: what a status label (beta, stable, 1.x) must evidence before it
changes, and what is evidenced today. Defined by [`CLAUDE.md`](../CLAUDE.md)
section 8. Where this file and `CLAUDE.md` disagree, `CLAUDE.md` wins. Accurate
as of 1.0.2 (2026-12-28)._

A label changes only when every criterion that applies to the platform is met and
the evidence below has been produced for the exact build. A label is never changed
to imply progress. An unmet criterion is work to do, not a verdict.

## Today's labels

The Android app's versionName is **1.0.2** in the source (1.0 shipped as versionCode 10, the
1.0 upload artifact; 1.0.2 is prepared, not yet published, and will need versionCode 11), and its UI labels itself **preview**: an "Android preview" badge, a
"preview quality" note, "How to test this preview" and a footer mention in
`android/app/src/main/assets/web/index.html`. That label stays until the
"Android: graduating from preview" criteria below are met and evidenced
(CLAUDE.md section 8). The extension (Chrome and Firefox) has no maturity label.
Which build Google Play is serving is not recorded in the repository. Chrome and
Firefox packages are built from the same 1.0 tree.

## Criteria

Commands are in `package.json`; tests are under `test/`. "CI" is
`.github/workflows/verify.yml` (jobs `gate`, `real-browsers`, `android`).

### Stability

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Test suite | 0 failures | `npm test`; CI `gate` |
| Validators | 0 errors, none loosened | `npm run validate`; CI `gate` |
| Worker resilience | Service worker survives restart, suspension, failed storage and failed rule updates without losing state | `test/resilience.test.js`, `test/property-worker.test.js`, `test/passes-concurrency.test.js` |
| Android crash-free | No crash on launch, rotation, or app-block flow on a physical device | Human/device step: a physical Android device (CLAUDE.md section 3) |

### Correctness

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Matching | No false block of an unrelated host, no missed brand host, adversarial inputs included | `test/matching.test.js`, `test/matching-adversarial.test.js`, `test/property-matching.test.js`, `test/blocking.test.js` |
| Rules | Generated declarativeNetRequest rules are well-formed and within limits | `test/dnr-rules.test.js` |
| Data | Datasets, aliases, countries, categories, Android packages validate | `npm run validate:datasets`, `validate:aliases`, `validate:countries`, `validate:categories`, `validate:android-packages`; `test/blocklist-quality.test.js` |
| Stats and passes | Statistics count only observable events; passes expire absolutely | `test/stats-semantics.test.js`, `test/android-stats-honesty.test.js`, `test/passes.test.js`, `test/schedule.test.js` |
| Engine parity | Generated copies match the canonical `FS Engine/`; no independently maintained copy | `npm run validate:sync`, `test/engine-bundle.test.js`, `test/extension-synced.test.js`, `test/surface-parity.test.js`, `npm run validate:android` |
| Docs honesty | No claim the code does not honour | `npm run validate:docs`, `validate:links`, `test/docs-claims.test.js`, `test/doc-links.test.js` |

### Usability

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| No dead control | Every customer-facing control does what it says | `test/ui-hardening.test.js`, `test/android-controls.test.js`, `test/page-scripts.test.js` |
| Layout | Layout contract holds on every page | `test/layout-contract.test.js` (needs Chromium; see the note on browser checks below) |
| Understandable | A person can install, set up, block, and pass a block without help | Human step: the four questions in [`ACCEPTANCE.md`](ACCEPTANCE.md) |

### Accessibility

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Computed accessibility tree | 0 audit errors in a real browser | `FS_CHROMIUM_ALLOWED=1 npm run validate:a11y` (locally); CI `real-browsers`; `test/accessibility.test.js` |
| Contrast of accent-derived text | 4.5:1 on any user-picked accent, extension and Android | `test/accent-contrast.test.js` |
| Announcements | Announcements present and ready | `FS_CHROMIUM_ALLOWED=1 npm run validate:announce` (locally), `test/announcement-readiness.test.js` |
| Useful to a screen-reader user | Announcements judged useful, not merely present | Human step: a person listening with a screen reader (CLAUDE.md section 3) |
| Android flow | Accessibility app-block flow works with TalkBack | Human/device step: a physical Android device |

### Privacy

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Permissions | Exactly `storage`, `declarativeNetRequest`, `alarms` | `test/security.test.js`, `test/package-integrity.test.js`, `npm run validate:extension` |
| No network, telemetry, accounts | None in any shipped file | `test/security-verification-*.test.js`, `test/security.test.js`, `test/android-no-vpn.test.js` |
| Android release | No `INTERNET` permission, no VPN, no debug logging in release | `test/android-release-hardening.test.js`, `test/android-no-vpn.test.js`, `npm run validate:android` |
| Dependencies | Zero | `test/package-integrity.test.js` |

### Performance

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Deterministic budgets | Package bytes, file and rule counts, storage and rule-replace calls inside the stated budgets (no wall-clock) | `test/performance-budgets.test.js` (`FS_PERF_REPORT=1` prints values) |
| Android cost | Idle poll and service cost bounded | `test/android-performance.test.js` |
| Battery and memory on device | Measured idle drain and memory on a physical device | Human/device step: not recorded in the repository today |

### Recovery

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Backup | Export then import restores state; malformed input never corrupts or silently resets | `test/backup.test.js`, `test/property-backup.test.js`; Android: `test/android-bridge-results.test.js`, `test/android-release-hardening.test.js` (canonical import table, export via document picker, failures reported) |
| Config | Missing or malformed configuration falls back safely | `test/config-reliability.test.js`, `test/preferences.test.js` |
| Migrations | Idempotent, versioned, safe on missing or malformed input | `test/install-upgrade.test.js`, `test/core-schema.test.js`; [`STORAGE.md`](STORAGE.md); Android `PrefsMigration.kt` (schema version, never deletes; on-device upgrade remains a human/device step) |

### Installation and updates

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| Chrome and Firefox packages | Both build; contents correct | `npm run build`, `test/package-integrity.test.js`, `test/build-gate.test.js`, `npm run verify:unpacked` |
| Firefox install | Package installs in real Firefox and blocks a real brand | `npm run validate:firefox`; CI `real-browsers`; `test/firefox-gate.test.js` |
| Upgrade | An upgrade from a prior stored state keeps user data | `test/install-upgrade.test.js` |
| Android build | Debug APK builds | `npm run build:android`; CI `android` |
| Android release | Bundle built with an explicit, never-reused versionCode (next is 11) | `npm run bundle:android -- --versionCode=<n>`; `test/play-release.test.js`; [`PLAY_1.0_RESUBMISSION.md`](PLAY_1.0_RESUBMISSION.md) |
| Store acceptance | Listing and update accepted by the store | Owner confirmation or the store listing; never claimed before |

### Android: graduating from "preview"

All of these, plus every Android-applicable row above, must be evidenced for the
exact build before the preview label is removed.

| Criterion | Threshold | Evidence |
| --- | --- | --- |
| On-device accessibility flow | Opt-in accessibility service detects a blocked app, shows the block screen, and Not now, unlock and re-block are loop-safe on a physical device | Human/device step: physical Android device (CLAUDE.md section 3); `test/android-block.test.js` covers the logic |
| Crash/ANR-free | No crash or ANR on launch, rotation, backgrounding and the block flow on every supported API level | Human/device step per API level; `npm run build:android` and CI `android` for the build |
| Localized UI incl. the disclosure | The accessibility disclosure and every control string exist in all 83 locales. Not met: the Android WebView UI now reads the shared catalog, but the new `android*` keys exist in English only and the system-settings service description is English only | `npm run validate:locales`, `validate:hybrids`, `validate:android` (copied locales do not drift) |
| TalkBack-usable controls | Every control has a name, role and focus order; announcements useful | Human step: a person with TalkBack; `npm run validate:a11y` covers the shared markup |
| Battery budget | Idle drain and poll cost within a stated, measured budget | `test/android-performance.test.js` (deterministic); measured device drain is a human/device step, not recorded today |
| Upgrade from 0.56 data | Stored 0.56 data survives upgrade to the current build | `test/install-upgrade.test.js`, `test/android-release-hardening.test.js`; on-device upgrade is a human/device step |
| Label honesty | The preview label is removed only in the change that records this evidence | `test/docs-claims.test.js`, review against CLAUDE.md section 8 |

## Current status by platform

States only what is evidenced today. Unmet items are work. "Not recorded"
means the repository has no evidence either way.

| Platform | Evidenced today | Work to evidence |
| --- | --- | --- |
| Chrome / Chromium (extension) | Package builds; unit, property, rule, security and package tests are part of `npm test`. | The real-browser accessibility audit and layout and security checks need automated Chromium; they cannot run on this development machine while Chromium automation is suspended there, and run in CI `real-browsers`. Usability and screen-reader human steps. |
| Firefox desktop (extension) | Package builds; `npm run validate:firefox` installs it and blocks a real brand (CI `real-browsers`); accessibility audit. | Human usability and screen-reader steps. |
| Firefox for Android (extension) | Same package as Firefox desktop. | On-device check of the `declarativeNetRequest` path on real hardware: not recorded. |
| Android app (native, versionName 1.0.2 prepared; 1.0 was versionCode 10, UI labelled "preview") | Debug APK builds locally and in CI `android`; release-hardening, no-VPN, controls, performance, stats-honesty and package tests. First contact with a real device is in changelog 0.56. | On-device check of the accessibility app-block flow; battery and memory measurements; TalkBack check; Play serving status not recorded. |
| Engine (`FS Engine/`) | Canonical source; `npm run validate:sync` and the parity tests fail on drift in generated copies. | Keep every generated copy and the public engine mirror deterministic and parity-tested. |

## Human and device steps

Three items are genuinely outside this repository's automation
([`CLAUDE.md`](../CLAUDE.md) section 3): a physical Android device for the
accessibility app-block flow, a person listening with a screen reader, and a
person answering the four questions in [`ACCEPTANCE.md`](ACCEPTANCE.md).
Everything else above is a command that can be run.
