# FitShield Roadmap

Living documentation of where FitShield is and where it's heading. This file is
meant to evolve with the project — update it whenever direction changes. It
avoids speculative promises: it names the kinds of work in scope, not features or dates.

_Last updated: 2026-12-28 (1.0.2 is prepared, not yet published)_

## Current version

**1.0.2 — Keeps what you saved.** See [1.0.2.md](1.0.2.md). A patch release:
saved settings are no longer overwritten or erased (damaged backup values,
too-broad custom sites, two pages saving at once, the custom alternative limit),
with block page and Android fixes. The catalog is unchanged at 2,500 brands
across 111 markets in 21 curated categories, answered by 88 alternatives.
Permissions are unchanged. It is prepared, not yet published: store uploads are
not done and the signed Android bundle is not built.

**1.0.1 — Safer defaults, honest failures.** See [1.0.1.md](1.0.1.md). The first
release after 1.0: a broad correctness, reliability and privacy pass on the
blocking engine, the extension pages and the Android app (corrupt data cannot
disable blocking, failed saves are reported and reverted, clock and pass
hardening), opt-in daily pass limits, optional passphrase-encrypted backups, and
a catalog correction that leaves it at 2,500 brands across 111 markets in 21
categories, answered by 88 alternatives. Permissions are unchanged. It is tagged
`1.0.1` and
[released on GitHub](https://github.com/EeshGarg/FitShield/releases/tag/1.0.1)
(2026-12-27). It has not been uploaded to any store, and no store approval is
claimed.

**1.0 — Google Play compliance.** See [1.0.md](1.0.md). Google Play
rejected 0.56 because the Android app used `VpnService`, which is not a permitted
use case. 1.0 removes it, with the boot receiver and the `INTERNET` and
`RECEIVE_BOOT_COMPLETED` permissions. The Android app now blocks food-delivery and
fast-food **apps** only (opt-in AccessibilityService, foreground package name
only); it **no longer blocks websites** — the Chrome and Firefox extension does,
and is unchanged. App blocking, schedules, the pause timer, categories, per-app
allow, the keep-alive, 83 locales, export/import and stored data are unchanged.
The catalog is unchanged: 2,505 brands across 111 markets, in 21 curated
categories, answered by 88 alternatives. After 1.0 the project returned to active engineering
(next section). 1.0.1 changed the catalog (2,505 to 2,500 brands); see
[1.0.1.md](1.0.1.md).

Changes made on `main` since 1.0.2 are listed in [UNRELEASED.md](UNRELEASED.md); no
release has been cut for them.

FitShield is available on
[Google Play](https://play.google.com/store/apps/details?id=com.FitShield.UshaCorporation);
versionName 1.0 / versionCode 10 is the Android 1.0 upload artifact; 1.0.2
will use versionCode 11, and that bundle has not been built or uploaded (no
1.0.1 bundle was built).
1.0.1 is tagged `1.0.1`, and its Chrome and Firefox zips are attached to the
[GitHub Release](https://github.com/EeshGarg/FitShield/releases/tag/1.0.1).

## Previous version

**0.57 — Less machinery behind the same product.** See [0.57.md](0.57.md). The
release before 1.0, and deliberately boring from the outside: every feature,
screen and stored setting is unchanged. Underneath, the service worker stopped
parsing 814 KB of blocklist JSON on every wake-up to discover it had nothing to
do, a slider drag stopped rebuilding ~2,500 blocking rules per input event, an
unchanged rule set stopped being rewritten, Settings stopped building ~25,000 DOM
nodes for two collapsed lists, and Android's two-second poll stopped running while
the app is off screen. Seven real defects were fixed along the way, including a
pause length Android accepted and then refused to honour, a custom-site validator
that confirmed blocks it was not performing, and an "Open anyway" that did not
cover a brand's alias domains.

**Apple/Safari support was removed.** It was experimental, needed macOS and Xcode
to finish, and could never be verified on the hardware it targeted. FitShield
targets Chromium browsers, Firefox and Android. Historical release notes still
mention Safari, because they were accurate when written.

The catalog is unchanged by this release: 2,505 brands across 111 markets,
in 21 curated categories, answered by 88 alternatives.

## Earlier version

**0.56 — Contact with a real phone.** See [0.56.md](0.56.md). FitShield ran on
real Android hardware for the first time, and seven defects that no test could
see were found and fixed — the worst of them broke unrelated sites on any
network without working IPv6. Two controls that did nothing now work, the pause
countdown survives a rotation, and the decisions behind all of it are executed by
the suite rather than inferred from source.

## Earlier version

**0.55 — The block succeeded. Now what?** See [0.55.md](0.55.md). Highlights:

- **The block page became a decision, not a dashboard:** why the page was
  interrupted, how much pause is left, one alternative with *Show another* and
  Closest / Fastest / No cooking / Microwave filters, and three ways out.
- **Scoped passes** replace the all-or-nothing switch — a scope plus a duration,
  every one carrying an absolute expiry that survives restarts, worker
  suspension, sleep and clock changes. No "just this once", because the blocking
  layer cannot observe a single visit and FitShield will not add a navigation
  listener to fake one.
- **88 executable alternatives** (46 full recipes + 42 quick fixes) rebuilt from
  24 sketches, with structured quantities, separate hands-on and elapsed time,
  equipment, allergens, substitutions and storage — matched deterministically
  and locally against the blocked brand, your kitchen and your time.
- **Honest statistics:** seven counters that each name something FitShield can
  actually observe. "Calories avoided" and "blocked visits × meal cost" are gone.
- **Real categories everywhere.** The block page and the stats read a brand's
  curated category instead of an internal rule bucket, and a one-time repair
  removes the mislabeled `fastfood` / `custom` rows from existing profiles.
- **One schedule control in Settings** (presets + the multi-window editor)
  instead of two controls fighting over the same setting.
- **One brand, one switch.** Brands whose country domains were split across the
  two blocklists — so that "Fast food sites" off unblocked delivery platforms —
  now sit entirely in one. 26 brands, 191 records.
- **30 sites are no longer blocked** because you cannot order food from them:
  couriers, a messenger, a fitness app, general marketplaces and corporate
  head-office pages. The catalog is 2,505 brands across 111 markets, in 21
  curated categories.

## Active engineering (after 1.0)

1.0 is a foundation, not a finished product. Work now is refinement inside the
product scope and invariants (`CLAUDE.md` sections 6 and 7); what a status label
must evidence is in [`docs/MATURITY.md`](../docs/MATURITY.md). No feature or date
is promised here. The kinds of work in scope:

- **Correctness:** engine behaviour, decisions, schedules and passes, migrations,
  and every claim the product and docs make.
- **Android maturity:** architecture, error recovery, permissions flow, and
  behaviour across Android versions and devices.
- **UX consistency:** one visual and interaction language across popup,
  settings, block page and the Android app.
- **Performance and battery:** worker wake-ups, rule updates, memory, and the
  Android service's cost while idle.
- **Accessibility:** keyboard, focus, announcements, contrast, reduced motion.
- **Engine parity:** one canonical engine in `FS Engine/`; generated copies,
  sync and parity tests kept deterministic so no copy drifts.
- **Install and update robustness:** upgrade paths, restore and import, store
  and policy compliance.
- **Data and translation quality:** the `needs_review` app tail, delisted-app
  re-verification, wrong-country metadata, and translation fixes.

The 1.0 Play resubmission is recorded in
[PLAY_1.0_RESUBMISSION.md](../docs/PLAY_1.0_RESUBMISSION.md). On-device
verification of the accessibility app-block flow, and of Firefox for Android's
`declarativeNetRequest` path, needs real hardware.

## Earlier milestone detail (0.53 Android steps)

- **Native Android APK — shipped in steps.**
  - *Step 1 (UI first, done):* WebView shell on the shared `fitshield.*` platform
    abstraction (`platform/storage/i18n/blocking/stats`), reusing the real web UI
    building blocks; polished preview screen; installable debug APK. Neutral
    Private DNS messaging (no detection/pressure; historical, the VPN and its
    Private DNS messaging were removed in 1.0).
  - *Step 1b (visual + feature parity, done):* full FitShield look on mobile —
    the living `ambient.js` gradient background, translucent Aero/One-UI glass
    panels, animated gradient title + savings sheen, and press-tilt tiles (all
    reduced-motion aware). Feature parity: currency picker (reusing `currency.js`),
    most-blocked **categories + countries** (recorded on-device via a per-host
    `meta` map in the generated asset, same primary-market heuristic as the
    extension), full theme colour customization + corner radius, searchable
    language picker, settings **import** via the document picker (export already
    shipped), an optional Buy Me a Coffee link, and a one-time welcome overlay.
    Verified on-device (Samsung, Android 14).
  - *Step 2 (enforcement — connection filtering, done; **removed in 1.0**: Google Play does not permit `VpnService` for this use case):* blocking worked by
    **TLS SNI / HTTP Host at the connection layer**, not DNS (`Tun2Filter.kt`).
    FitShield routes all traffic through a local userspace filter, reads the
    destination host the client sends in the clear, **resets** blocked connections
    (DoorDash, Uber Eats, …) and transparently relays everything else via
    `protect()`ed sockets. This works **with strict Private DNS / NextDNS on** —
    DNS is never intercepted or altered, so the encrypted provider is completely
    untouched (verified on-device: delivery/fast-food blocked, normal browsing +
    internet unaffected, no visited hostnames logged). No HTTPS block page (that
    would need MITM, which FitShield refuses) — blocked sites simply fail to
    connect. Remaining: IPv6 handling (currently dropped to force IPv4), an
    optional in-app block confirmation, and broader device/network testing. See
    [`docs/ANDROID.md`](../docs/ANDROID.md).
  - *Step 3 (native app blocking, done):* an **AccessibilityService** shows a
    native FitShield intervention screen (`BlockActivity`) when a blocked
    delivery/fast-food *app* is opened — (historical 0.53 note: the VPN it complemented was removed in
    1.0; this app blocking is what remains). The app→brand mapping is a new **generated dataset**
    (`data/android/*-apps.json` + blocklists → `data/generated/android-packages.json`,
    deterministic, validated: no orphans/dupes, packageStatus rules, drift) — no
    duplicated metadata, built to scale to thousands of packages. The block screen
    reuses the shared design system (`fitshield.css`), i18n, stats, recipes and
    Aero glass, with a reflection timer, per-category toggles, schedule awareness
    and temporary unlock. Verified on-device: detection → block, loop-safe
    Not-now/unlock/re-block, non-blocked apps ignored, VPN coexisted (removed in 1.0). See
    [`docs/ANDROID.md`](../docs/ANDROID.md) §3b.

## Carried-forward themes

- **Finish category localization.** English defines all 37 category keys — the 21
  the data uses plus 16 retired ids kept so existing lifetime stats keep a proper
  name. 18 locales are missing at least one of the 21 current keys, and those
  render the English name rather than a raw id, because both runtimes fall back
  to English. Translation, not coverage, is the gap: of the 82 non-English
  locales, 39 translate every current category name they carry and 43 translate
  some. Extend native translations to the rest, and to the Android block screen's
  category copy.
- **Continue country coverage.** 111 markets are represented across the curated
  brands today. Extend to confident major regional chains and broaden delivery
  coverage where it can be verified. Maintain ISO 3166-1 alpha-2 standards; never
  invent unsupported regions.

## Ideas not planned (kept for history)

These were candidates before 1.0. They were set aside when 1.0 closed its feature
list and are not planned; any of them would have to justify itself against the
product scope and invariants before being taken up. Optional stats time-range
framing belonged here too:

- Localized recipe content.
- Richer metadata fields (normalized brand, parent company, confidence) if and
  when they earn their place — kept clean, avoiding schema bloat.
- Per-brand notes surfaced on the block screen.
- Export formats beyond JSON (e.g. a human-readable summary).

*Shipped in 0.55, previously listed here:* the optional weekly on-device recap
(popup, no network, no telemetry, dismissible).

## Long-term vision

FitShield stays a **local-first, privacy-respecting** mindfulness tool for food
delivery and fast-food ordering:

- **No telemetry. No cloud storage. Everything stays on the device.**
- Curated, correct data over sheer quantity.
- Fast popup, fast stats, fast search — performance is a feature.
- Works the same on Firefox and Chromium from a single source tree.
- Documentation (this folder) grows into the project's complete historical
  record, so each release is cheap to document and easy to look back on.

After 1.0 the project is under active engineering: depth, polish and
maturity first.

## Completed milestones

- **1.0** — Removed `VpnService` and the connection filter, the boot receiver and
  the `INTERNET` / `RECEIVE_BOOT_COMPLETED` permissions for Google Play policy
  compliance; Android blocks apps only.
- **0.56** — First contact with real hardware (Galaxy S24 Ultra, Android 16 /
  One UI 8.5): seven device-only defects fixed, including IPv6 connections being
  accepted and reset on networks without IPv6 (which broke unrelated browsing),
  two dead controls — always-allow domains and custom URLs — wired into the
  filter, a pause countdown that restarted on every rotation, an "Open anyway"
  that unlocked the app but not the connection filter, and a launcher icon
  clipped by the mask. The 0.56 ↔ versionCode 8 pair.
- **0.55** — The moment after the block: a single-decision block page, scoped
  temporary passes with absolute expiry, an 88-entry executable alternatives
  catalog with deterministic local matching, seven observable statistics
  (calorie and prevented-order claims removed), friction presets, multi-window
  per-weekday schedules, kitchen preferences, custom alternatives, a local
  weekly recap, preview mode, a local reporting flow, curated brand categories
  on the block page and in the stats, one schedule control in Settings instead
  of two, one blocklist switch per brand instead of a split across both, and 30
  non-ordering sites removed from the catalog (2,505 brands / 111 markets / 21
  categories).
- **0.54** — Play groundwork: app-coverage research down to a 38-brand
  `needs_review` tail (1,545 verified packages / 1,474 brands *at that release*;
  verified `no_app` and `shared_app` terminal statuses), 10 corrupted blocklist
  imports removed, engine/extension/android repo separation, and the release
  **signing configuration** — not a signed build. The 0.54 ↔ versionCode 1 pair
  is reserved, not uploaded.
- **0.53** — Native Android app (preview): WebView UI on the `fitshield.*`
  abstraction, TLS-SNI/HTTP-Host connection filter (Private-DNS-safe), opt-in
  AccessibilityService app blocking with a parity block screen, 870 verified
  app→package mappings, edge-to-edge One UI styling, Play Store groundwork
  (API 35, release signing config, debug-gated logging, launch document pack).
- **0.52** — Most-blocked insights (primary-country heuristic), fast-food country
  coverage 14 → 56, localized food categories, Data & Settings backup,
  validation-gated build with a `tools/` audit suite, `CONTRIBUTING.md`,
  changelog & roadmap infrastructure.
- **0.51** — Local stats panel, currency-aware savings, Firefox + Chromium from
  one source tree, redesigned Settings, onboarding, backup & restore, extension
  icon.
- **0.50** — Recipe suggestions on the block page; fixed a blocklist entry that
  silently disabled all blocking.
- **0.49** — Localization: 80+ display languages and a searchable picker, all UI
  moved into the standard browser i18n system.
