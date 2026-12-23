# Engineering lessons

_At a glance: what building FitShield taught, organised as lessons rather than as
a commit log. Each one names the problem, the root cause, the fix, the evidence
and what still enforces it. **Historical and not maintained** for anything but
the "Current applicability" lines, which were checked against the repository when
this file was written. For what FitShield does today use the
[README](../../README.md) and [ARCHITECTURE.md](../../ARCHITECTURE.md)._

Source material: the git history of this repository (232 commits, 2026-05-22 to
2026-11-30, 14 tags, 42 deleted-file events), the release notes in
[`changelog/`](../../changelog/README.md), the other files in this folder, and
`git show` on the commits cited. Hashes are short commit ids. Numbers appear
only where a commit message or release note states them; where the history has no
measurement, the lesson says so.

## Index

| # | Lesson | Classification |
| --- | --- | --- |
| 1 | A restricted API cannot be argued past store policy | store-compliance |
| 2 | Say what a removal cost, in the release notes | store-compliance, docs |
| 3 | Make a removed capability fail closed | store-compliance, testing |
| 4 | Block by redirect, and prove the redirect came from you | blocking-policy, privacy |
| 5 | One brand, one switch, one category | blocking-policy |
| 6 | Not everything on a brand's domain is a place to order from | blocking-policy |
| 7 | Passes: serializing a writer does not serialize the other writer | engine |
| 8 | A user's explicit revoke outranks an in-flight grant | engine |
| 9 | One canonical engine, copied by a tool | engine, build |
| 10 | A master switch that defaults off disables everything under it | Android |
| 11 | Two notifications on one id destroy each other | Android |
| 12 | Only a real phone finds device defects, and dropping a route is not a fix | Android |
| 13 | "Impossible here" was "not attempted here" | agent-process, build |
| 14 | A gate that skips is a gate that passes | testing, build |
| 15 | Harnesses die when the browser moves | testing |
| 16 | Audit the computed accessibility tree, in a real browser | a11y |
| 17 | Hybrid machine translations are worse than English | i18n |
| 18 | The audit that counts English as translation | i18n |
| 19 | Right-to-left and `lang` were never set | i18n, a11y |
| 20 | Reproducible zips | build |
| 21 | A privacy promise was broken by a field nobody read | privacy |
| 22 | A dead control with a safety consequence | privacy, testing |
| 23 | Data-loss and migration defects the suite could not see | data-loss |
| 24 | Fail closed on corrupt or downgraded storage | data-loss, engine |
| 25 | Judge a CSP by what it allows | privacy, security |
| 26 | Claims in docs must be machine-checkable | docs, testing |
| 27 | A finding is work: governance as data | agent-process |
| 28 | Parallel lanes and one file, or one repository | agent-process |
| 29 | Tests that touch the real tree race the real tree | testing, agent-process |
| 30 | Windows will not rename a directory someone has open | build, testing |
| 31 | Deleted functionality and failed approaches | failed-approaches |
| 32 | Measured performance work: stop doing work you do not need | engine |
| 33 | Measure the DNR rule cap and browser matching before multiplying rules | blocking-policy, engine, testing |
| 34 | Wait for a signal, not a clock | testing |
| 35 | Share a browser only for read-only checks | testing, build |

---

## 1. A restricted API cannot be argued past store policy

- **Finding.** Android 0.56 blocked websites with an on-device `VpnService`.
  Google Play rejected versionCode 8: "Use of VpnService is not a permitted use
  case."
- **Original problem.** The only system-wide way a third-party app can see
  hostnames is a VPN-style tunnel. FitShield used one purely to read the TLS SNI
  or HTTP `Host` and drop connections. No traffic left the phone, and Play still
  does not accept it: the API is allowed for VPN apps and a short list of named
  exceptions.
- **Root cause.** The design depended on a capability whose permitted use is a
  policy question, not a technical one, and the decision was made before the
  store had spoken. The alternatives (device owner, Private DNS provider,
  reading screen content through accessibility) each trade one policy problem for
  another (`changelog/1.0.md`).
- **Solution.** 1.0 removed the service, the connection filter, the rule engine,
  the boot receiver, the generated host-rules asset and its generator, and the
  `INTERNET` and `RECEIVE_BOOT_COMPLETED` permissions. Android keeps app blocking
  through the opt-in AccessibilityService; the extension still blocks websites.
- **Evidence.** `47d6697` (removal), `02d1c8a` (versionCode 10, regression
  list), `changelog/1.0.md`, `docs/PLAY_1.0_RESUBMISSION.md`. The 42 deleted-file
  list shows the Kotlin files going: `FitShieldVpnService.kt`, `Tun2Filter.kt`,
  `IpPacket.kt`, `RuleEngine.kt`, `HostMatch.kt`, `BootReceiver.kt`,
  `RestoreNotice.kt`.
- **Current applicability.** Enforced by `test/android-no-vpn.test.js`, by
  `tools/android-audit.js` and by `tools/build-android.js`, which per `47d6697`
  fail if a VpnService, `INTERNET` or boot permission returns, including in the
  built bundle manifest.
- **Measured improvement.** None to report; this was a compliance change with a
  functional cost (lesson 2). `47d6697` records `npm test` 1259/1259 and
  `validate` 18/18 for the removal commit.
- **Classification.** store-compliance, Android.
- **Transferability.** Before building on a restricted platform capability, read
  the store policy for that exact API and prototype the submission path, not just
  the feature. Treat "technically works on my device" as no evidence of
  publishability. Keep the capability behind one seam so removal is a deletion,
  not a rewrite.

## 2. Say what a removal cost, in the release notes

- **Finding.** Removing the VPN deleted user-visible features. The 1.0 notes list
  every one.
- **Original problem.** A compliance fix tends to be written up as "removed
  VpnService" with the losses implied.
- **Root cause.** Release notes written from the engineer's goal rather than the
  user's loss.
- **Solution.** `changelog/1.0.md` has a "Regressions: what the Android app can no
  longer do" section: no website blocking on Android, no country or category site
  filters, no custom URLs or always-allow domains, no domain tester, no restart
  after reboot, fewer statistics, one main switch now controlling app blocking
  (with the upgrade effect spelled out). It also records a "What did not change"
  section and what the release does *not* claim (no physical-device re-run).
- **Evidence.** `02d1c8a`, `changelog/1.0.md`; the same pattern in `e83dc45`
  ("tell users what stopped being blocked, and make the counts fail loudly").
- **Current applicability.** Convention, partly machine-checked:
  `tools/changelog-validator.js` and `test/docs-claims.test.js` check counts and
  claims; the content of a regression list is a review matter.
- **Measured improvement.** None.
- **Classification.** docs, store-compliance.
- **Transferability.** A removal release should carry three lists: lost, kept,
  and not verified. A user whose list changes after an update deserves to find it
  explained (`8334203`).

## 3. Make a removed capability fail closed

- **Finding.** After the VPN came out, the tree has to stay without it.
- **Original problem.** Rejected permissions return through merges, copied
  manifests and "restore" commits, and the first signal would be another store
  rejection.
- **Root cause.** Policy compliance was a property of one commit, not of the
  build.
- **Solution.** Make the audit and the build refuse: both inspect the source
  manifest and the built artifact manifest.
- **Evidence.** `47d6697`; `test/android-no-vpn.test.js`; `tools/android-audit.js`.
  `d18290e` shows the same discipline for logging: the audit's claim "debug-gated"
  had checked one call and now counts the verbose log sites.
- **Current applicability.** Enforced (see 1).
- **Measured improvement.** None recorded.
- **Classification.** store-compliance, testing.
- **Transferability.** For every store rule you have been burned by, add a check
  on the *shipped artifact*, not the source, so a rejected capability cannot
  reach the upload step.

## 4. Block by redirect, and prove the redirect came from you

- **Finding.** The extension blocks by a `declarativeNetRequest` dynamic rule that
  redirects `main_frame` navigations to `warning.html`; the worker derives the
  rules from the catalog and the user's settings and never stores them. The block
  page is a web-accessible resource, which made it navigable by any website.
- **Original problem.** A site could not frame the page, but it could navigate to
  `chrome-extension://<id>/warning.html?site=...` as a top-level document. Every
  provenance check passed it. Measured in Chrome 149: four such navigations moved
  `stats.totals.interruptions` from 2 to 6 and wrote a brand into
  `blockedByDomain`, so the brand being blocked could author the user's own
  statistics.
- **Root cause.** The check asked "is this our page?" when the question was "did
  we redirect here?".
- **Solution.** The worker mints a random 128-bit token into the redirect URL. A
  block page touches durable state only when its URL carries the current token
  (unreadable to a website: it cannot read dynamic rules or
  `chrome.storage.session`). On a cold session the token is adopted from the
  persisted rules. `preview` is read from the sender's URL, not the message body;
  every handler requires an own, unframed surface; `grantPass` takes the tab from
  the sender.
- **Evidence.** `4af0d37`; `3164f48` (a retired token is refused and the page
  says `staleSurface`, which a forgery cannot earn); `test/security.test.js`,
  `test/security-verification.test.js`; ARCHITECTURE.md "Provenance token".
  Firefox proof in `900671b`: Firefox refuses navigation to a non-web-accessible
  extension page, so the check works by being blocked and asserting the redirect.
- **Current applicability.** Enforced by the two security test files and by
  `tools/firefox-audit.js`. `background.js` still issues `staleSurface`.
- **Measured improvement.** Re-ran the four forged navigations after the fix:
  interruptions stayed at 2 (`4af0d37`).
- **Classification.** blocking-policy, privacy, security.
- **Transferability.** If a privileged page must be reachable from the web,
  authenticate the *path that led to it*, with an unguessable per-session value
  the web cannot read, rather than the page's own origin.

## 5. One brand, one switch, one category

- **Finding.** The popup offers two switches that map to two blocklist files.
  Brands had their domains split across the files arbitrarily.
- **Original problem.** Turning "Fast food sites" off unblocked 27 delivery
  platforms (a user lost local Wolt and kept `wolt.com`); turning "Delivery" off
  left McDonald's Korea blocking. 26 brand stems, 191 records.
- **Root cause.** The bucket was where a record was imported from, not what the
  brand is. Keying the first fix on the domain stem missed brands that straddled
  under two names (HEYTEA as `xicha.com` and `heytea.com`, nine brands in all).
  Correcting one row's category also created a new split in a sibling row.
- **Solution.** The bucket follows what the brand *is*: platforms selling other
  people's food are delivery, chains selling their own are fast food with their
  actual category. A sweep fixed 32 more brands whose rows disagreed on category
  (mostly a real category against the `fast_casual` generator placeholder). A
  generator default tuple carried by 100 rows (`sandwiches/burgers/salads`) was
  cleared.
- **Evidence.** `04e5c8b`, `57683f8`, `83c9dd2`, `b3cda1f`; guards in
  `test/catalog-verification.test.js` ("no stem in both files", both switches
  verified in both directions through the real worker); `tools/alias-audit.js`,
  `tools/category-audit.js`.
- **Current applicability.** Enforced by the catalog tests and the alias and
  category audits.
- **Measured improvement.** `57683f8`: coverage delta measured host by host
  against the previous commit, 2,508 to 2,512 blockable hosts, one deliberate
  removal, five deliberate additions, zero collateral. Rules 2,538 to 2,508 in
  `04e5c8b`.
- **Classification.** blocking-policy, data.
- **Transferability.** When a UI toggle maps to a data partition, test the toggle
  end to end through the real runtime in *both* directions, and diff coverage
  mechanically before and after any bulk edit so collateral is a number, not a
  hope.

## 6. Not everything on a brand's domain is a place to order from

- **Finding.** Blocking a delivery or franchise apex can break unrelated things.
- **Original problem.** `line.me` is the LINE messenger (Login, web client) and was
  blocked because LINE MAN delivers food. Other false positives: a fitness app,
  parcel carriers and marketplaces (blocking package tracking), franchisor
  corporate sites, holding companies, same-city courier platforms. The rule had
  been applied to some brands and not others (`pickndrop.co.ke` blocked while
  `sendyit.com`, same class and country, was not).
- **Root cause.** No stated membership test, so each import applied its own.
- **Solution.** The test is "is this a surface where you order food". Thirty
  records failing it were removed, with the check that the real brands still
  block (`lineman.co.th`, `eatfit.in`, `jumiafood.com`, `bhc.co.kr`,
  `minorfood.com`). Orphaned Android mappings were pruned with them, because a
  removal is not finished while something still points at the brand; `courier`
  joined the retired-category list so users keep a localized name in lifetime
  statistics.
- **Evidence.** `04e5c8b`, `57683f8` (mislabelled `lawson108.com`, `willys.com`,
  `minorfood.com`, two orphaned app mappings). `changelog/1.0.md` names the four
  hand-rechecked brands.
- **Current applicability.** Enforced by the catalog guards ("no non-ordering
  surface blocked while its food arm still is", an empty courier category).
- **Measured improvement.** 30 false-positive records removed in `04e5c8b`.
- **Classification.** blocking-policy, false-positives.
- **Transferability.** Write down the inclusion test for a blocklist and add a
  guard per class of exclusion; sample a "sibling in same country" for every
  removal to catch inconsistent application.

## 7. Passes: serializing a writer does not serialize the other writer

- **Finding.** Concurrent writes erased temporary passes, twice, the second time
  after the first fix.
- **Original problem.** `grantPass` read the whole pass list, appended one and
  wrote it back with nothing serializing it. Two block pages granting together
  stored one pass; three stored one; the same brand in two tabs granted twice,
  stored once. The user sat through the pause on both tabs and was re-blocked at
  once on one of them, while "Temporary passes used" counted a pass that did not
  exist. The first fix (`21dd436`) serialized `grantPass` and was marked done.
- **Root cause.** `refreshBlockingState` reads settings including passes, spends
  time installing about 2,500 rules, then writes `passes` back from the snapshot
  taken before that wait, on a different chain, and every grant ends by queueing
  one. The racing writer was on the path every grant took. A comment above it
  claimed the opposite.
- **Solution.** Both writes re-read inside the pass chain.
- **Evidence.** `21dd436` (5 of 6 new tests fail without the fix), `3164f48`
  (found by an independent lane; "the erasure was not fixed, it had moved"),
  `test/passes-concurrency.test.js`. `background.js` keeps a `passChain`.
- **Current applicability.** Enforced by `test/passes-concurrency.test.js`.
- **Measured improvement.** Reproduced in real Chromium against the built package
  (counts above); no latency figure.
- **Classification.** engine, data-loss.
- **Transferability.** For a read-modify-write on shared state, find every
  writer of that key, not every caller of the function you are fixing. An
  independent reviewer who attacks the fix, not the symptom, is what found it.

## 8. A user's explicit revoke outranks an in-flight grant

- **Finding.** "End all passes" could be undone by a grant that started before it.
- **Original problem.** After serialization, a grant queued behind the revoke
  still landed in the list the revoke had just emptied. Changing a setting then
  pressing "End all passes" answered ok and the pass was back seven seconds later.
- **Root cause.** Ordering was not the order the user expressed; they pressed the
  button knowing a grant was under way.
- **Solution.** `grantPass` records when it started and stands down if a revoke
  was issued after that. A related test was loosened rather than satisfied in
  `3164f48` (a source-text grep on the exact call), and the author recorded why:
  the grep broke on a branch while the guarded behaviour was intact.
- **Evidence.** `9d5fec7`, `3164f48`, `b27ce0c`.
- **Current applicability.** Enforced by `test/passes.test.js` and
  `test/passes-concurrency.test.js`.
- **Measured improvement.** None recorded.
- **Classification.** engine.
- **Transferability.** Define an authority order for user intent (explicit
  revoke beats automation) and test the interleaving, not just each operation.
  Prefer behavioural assertions to source-text greps (CLAUDE.md section 6).

## 9. One canonical engine, copied by a tool

- **Finding.** The matching engine lives once, in `FS Engine/`, with data in
  `data/`, and `npm run sync` copies both into `extension/`.
- **Original problem.** In the first months the root of the repo was the
  extension, the engine was a single `blocklist.js`, and Android had its own
  rules. Duplicated constants drifted (16 byte-identical declarations in
  `popup.js` and `settings.js`; clamping that handled only the minimum in the
  pages and both ends in the core).
- **Root cause.** No single owner for the matching and normalization logic.
- **Solution.** `3eb37a9` split `engine/` from `extension/` and kept the zip layout
  byte-stable; `350ef7a` made the engine data-free and modular (`hostnames.js`,
  `entries.js`, `metadata.js`, `loader.js`, `index.js`) with a documented API,
  ships one classic script via a deterministic bundler, and proves the bundle has
  the same API as `require('FS Engine')` in `test/engine-bundle.test.js`.
  `e7372c5` moved pure shared logic into `fitshield-core.js`.
- **Evidence.** The commits above; `test/engine-bundle.test.js`,
  `test/extension-synced.test.js`, `tools/sync-audit.js`,
  `tools/sync-extension.js`; the three-commit FS-engine repository history
  confirms the engine was published as a standalone package (API, data contract
  and matching semantics in its README).
- **Current applicability.** Enforced: edits to synced copies fail
  `npm run validate:sync` and `test/extension-synced.test.js`.
- **Measured improvement.** `350ef7a`: zip layout unchanged at 112 entries;
  tests 73 to 77 after the real generated bundle was run through the background
  pipeline.
- **Classification.** engine, maintainability, build.
- **Transferability.** Make one directory the source, generate every copy, and
  put a drift test on each copy. Ship an engine with no data so it can be
  verified in plain Node.

## 10. A master switch that defaults off disables everything under it

- **Finding.** On a fresh install every food app opened normally.
- **Original problem.** On a Galaxy S24 Ultra (Android 16) with the accessibility
  service granted, DoorDash, Uber Eats and Grubhub launched straight through.
- **Root cause.** `AppBlockPolicy.appBlockingEnabled` defaulted false while all
  seven `appBlock*` categories beneath it defaulted true, and the web UI drew
  `!!s.appBlockingEnabled` as off. Present since the file was written; not a
  regression.
- **Solution.** Default true in both Kotlin places and the UI. The default grants
  nothing by itself: the accessibility service, which only the user can enable
  after the in-app disclosure, is the gate. The rule is recorded in
  ARCHITECTURE.md: preferences default on, permissions are the only gate.
- **Evidence.** `79f9b62`; `test/android-controls.test.js` asserts the default in
  the policy, every category branch and the UI.
- **Current applicability.** Enforced. After 1.0 the main Enable switch maps to
  `appBlockingEnabled` (`47d6697`).
- **Measured improvement.** Verified end to end on the signed release APK with
  nothing toggled by hand (commit message).
- **Classification.** Android, blocking-policy.
- **Transferability.** Defaults across layers must agree; test the *rendered*
  state against the *effective* state. A feature that looks broken usually needs
  the one missing step surfaced where users look.

## 11. Two notifications on one id destroy each other

- **Finding.** `RestoreNotice` and the keep-alive service both posted id 2.
- **Original problem.** Starting the keep-alive erased the prompt that tells a
  user protection did not come back after a reboot, and `dismiss()` cancelled a
  live foreground notification.
- **Root cause.** Each class was self-consistent; the invariant lived nowhere.
- **Solution.** Distinct ids, and a guard that fails if any two Kotlin `NOTIF_ID`
  values match.
- **Evidence.** `d18290e`; `test/android-controls.test.js` (the NOTIF_ID check).
- **Current applicability.** Enforced. (Restore notice itself left in 1.0.)
- **Measured improvement.** None.
- **Classification.** Android.
- **Transferability.** Shared namespaces (notification ids, intent actions,
  storage keys) need a cross-file uniqueness test.

## 12. Only a real phone finds device defects, and dropping a route is not a fix

- **Finding.** The first run on hardware found seven defects the suite had
  missed, and two "known non-blockers" were defects wearing the label.
- **Original problem.** Launcher icon clipped by the mask and a grey placeholder
  before it; always-allow and custom URLs stored and never consulted; pause
  countdown restarting on rotation; "Open anyway" not telling the filter; "[object
  Object]" printed for ingredients and 64 of 88 alternatives hidden by a silent
  `slice(0, 24)`. On an IPv6-only carrier `Tun2Filter` returned on `version != 4`
  while the tunnel routed `::/0`, so the user had no working internet while
  FitShield was on.
- **Root cause.** Code that had never met the platform's real conditions (rotation,
  IPv6-only networks, reboots, OEM service rules).
- **Solution.** Fix each on device (`f0b89ae`); parse IPv6 instead of dropping
  the route, because removing `::/0` would have let blocked brands through over
  IPv6 (`8609de9`). Make pure Kotlin executable in the suite: `test/helpers/
  kotlin-runner.js` compiles and runs it with the JDK and compiler the Android
  build already downloads, with no new dependency.
- **Evidence.** `f0b89ae`, `8609de9`, `79f9b62`, `docs/history/DEVICE_DEBUG_HANDOFF.md`
  (a 0.56-era record; its VPN sections are history).
- **Current applicability.** The VPN-specific parts are gone with lesson 1. The
  kotlin-runner approach and the on-device checks remain; the 1.0 accessibility
  flow has not been re-run on a physical phone (the one repository-external item
  in `changelog/1.0.md`).
- **Measured improvement.** None as numbers.
- **Classification.** Android.
- **Transferability.** Keep a device checklist per release. Do not "fix" a
  connectivity fault by weakening the guarantee the feature exists to give. Run
  platform-neutral Kotlin in the same test runner as the rest.

## 13. "Impossible here" was "not attempted here"

- **Finding.** Two of four items listed as externally impossible were only
  unattempted.
- **Original problem.** The Android APK was documented as unbuildable on the dev
  machine, and screen-reader validation was listed as outside reach.
- **Root cause.** A missing JDK and SDK were treated as a property of the task.
  The a11y tree was not tried.
- **Solution.** `npm run toolchain:android` fetches JDK 17 and SDK platform 35 to
  `~/.fitshield-toolchain` with no PATH or registry edit and no project
  dependency; the computed accessibility tree audit (lesson 16) covers most of
  "screen-reader validation". What remains is hardware and people: a physical
  device and a listener.
- **Evidence.** `4132252` (82 Gradle tasks executed, debug and release APKs build,
  `lintVitalRelease` passes), `289307f`, `2f0d340`; CLAUDE.md section 3 states this
  explicitly.
- **Current applicability.** Enforced as policy by `tools/policy-audit.js` and
  documented in CLAUDE.md section 3 ("Before writing any item down as external,
  try it").
- **Measured improvement.** From "cannot build" to a full clean build.
- **Classification.** agent-process, build.
- **Transferability.** Before declaring a task impossible, state the exact
  missing prerequisite and try to provision it reproducibly into a known
  location.

## 14. A gate that skips is a gate that passes

- **Finding.** CI could print PASS over audits that never ran.
- **Original problem.** Two of 18 audits drive a real browser and both
  warn-and-pass when the browser is absent. A run on an image with no browser
  looked identical to one that proved something. Later `validate-all` counted a
  Safari audit that said "is not staged" among the passes because its skip
  detector matched only "is not built". `findChrome()` listed Chrome only, so a
  machine with Brave or Edge skipped about 18 browser tests and both a11y audits
  while still printing PASS.
- **Root cause.** "Warn" and "ran" were not distinguished.
- **Solution.** `.github/ci/run-validate.js` requires zero errors *and* positive
  evidence that every audit ran (reusing the `assess()` functions). The skip
  pattern covers both phrasings and `test/validate-all-skip.test.js` holds it
  against every warning `tools/` emits, in both directions. `findChrome()` accepts
  any Chromium.
- **Evidence.** `f13867d`, `d18290e`, `d4f5c3d`; `test/validate-all-skip.test.js`.
- **Current applicability.** Enforced.
- **Measured improvement.** `d4f5c3d`: audits that truly ran went from 16 of 19 to
  19 of 19 and skipped tests from 61 to 1. `d18290e`: each fix mutation-tested
  (reverting the defect fails the guard).
- **Classification.** testing, build.
- **Transferability.** Treat "skipped" as failure unless explicitly allowed, and
  test the skip detector against real emitted messages. Mutation-test guards by
  reverting the fix.

## 15. Harnesses die when the browser moves

- **Finding.** Real-browser checks silently stopped running after browser updates.
- **Original problem.** Chrome 137 removed `--load-extension`; the switch is still
  parsed and ignored, so checks reported "extension did not load" and blamed the
  package. Firefox 139 required `-remote-allow-system-access`. Earlier,
  `resolveExtensionId` accepted any candidate whose page was more than 300 bytes,
  and Chrome's "extension not installed" error page is 42,205 characters, so the
  wrong candidate won depending on drive-letter case.
- **Root cause.** The harness measured pages instead of asking the browser, and
  nothing alerted when the whole class went dark.
- **Solution.** Use `Extensions.loadUnpacked` (and drop
  `--disable-extensions-except`, which breaks it); ask the extension for
  `chrome.runtime.id` and require equality (`2ae6eae`); one CDP launcher with
  `{profileDir, extraArgs}` instead of a forked copy; per-method deadlines
  (a flat 30 s intermittently failed `Accessibility.getFullAXTree` on a
  232-control page under the parallel suite); poll instead of a fixed 60 ms
  settle. The harnesses used to live in a scratch directory that the OS deleted
  between sessions, so they moved into `tools/lib/` (`cdp.js`, `bidi.js`). A
  Firefox 153 WebDriver BiDi client was written because its DevTools routes 404.
- **Evidence.** `d4f5c3d`, `2ae6eae`, `900671b`, `b776df8`; `tools/lib/cdp.js`,
  `tools/lib/bidi.js`.
- **Current applicability.** Enforced by `npm run validate`, the a11y and Firefox
  audits and their tests.
- **Measured improvement.** See lesson 14.
- **Classification.** testing, build.
- **Transferability.** A check that cannot be re-run is not a check: keep
  harnesses in the repo. Pin intermittent checks to causes, because a flaky gate
  teaches people to re-run instead of reading.

## 16. Audit the computed accessibility tree, in a real browser

- **Finding.** DOM-attribute checks are a proxy for what assistive technology
  receives.
- **Original problem.** An `aria-label` on a role that forbids naming is dropped;
  a `<label>` for a missing id contributes nothing; a control inside
  `aria-hidden` vanishes from the tree while staying in the tab order. Names
  existing is also not enough: "Site" and "doordash.com" announced as two
  unrelated strings mean nothing when a two-column layout was what paired them.
- **Root cause.** Checks ran against markup, not against
  `Accessibility.getFullAXTree`.
- **Solution.** `tools/browser-a11y-audit.js` drives the built package and reads
  the computed tree (every control named, no unresolved i18n key, nothing
  focusable hidden from AT, no skipped heading level). `tools/announcement-audit.js`
  reads it in order: reading order, label and value pairing, countdown
  milestones, the pause ending being announced, sliders carrying their unit,
  decorative glyphs kept out of names. Both are proven to fire (an injected
  unnamed icon button and an `h1` to `h5` jump are reported).
- **Evidence.** `b776df8`, `16e4d76`, `d4f5c3d`.
- **Current applicability.** Enforced by `npm run validate:a11y` and
  `test/announcement-readiness.test.js`, `test/accessibility.test.js`.
- **Measured improvement.** `b776df8`: 272 named controls across six surfaces; no
  unnamed control, no hidden focusable, no skipped level.
- **Classification.** a11y, testing.
- **Transferability.** Two audit pitfalls: the first draft flagged real pantry
  words ("chicken", "microwave") as unresolved keys because it matched shape; it
  now matches the actual message catalog. And virtual time coalesced
  `setInterval`, so the audit reported that a correct countdown never announced;
  observe the shipped page in real time. It still needs a person to judge whether
  announcements are *useful*.

## 17. Hybrid machine translations are worse than English

- **Finding.** 294 strings in 9 locales were neither translated nor English.
- **Original problem.** A word-level find-and-replace over English source
  produced the block page title "Take one минута.", "Уключыць fast food сайт
  блакіравацьing", and an Odia string with "search" spliced into a word.
- **Root cause.** Mechanical replacement of words rather than whole messages.
- **Solution.** Remove the corrupted entries (those keys fall back to English)
  and add `tools/locale-hybrid-audit.js`, which fails the build if the pattern
  returns. The detector keys on English *function* words, not any Latin text, so
  real translations that keep "URL" or "DoorDash" are untouched. A later pass
  added three decidable checks: an English word in a non-Latin script, 174 stray
  pipes in Odia, and English suffixes welded onto a stem ("блокироватьing").
- **Evidence.** `496aa25`, `f2a163f`, `b552077`, `dbe8e8a` (29 keys rendering as
  raw names).
- **Current applicability.** Enforced by `npm run validate` (locale tools),
  `test/locales.test.js`.
- **Measured improvement.** 294 mangled strings removed in `496aa25`; `f2a163f`
  closes 978 strings that were never translations.
- **Classification.** i18n.
- **Transferability.** Ship a fallback and prefer it to a poor translation.
  Audit for a class of damage with a decidable rule, and prove the detector on
  the corrupt text.

## 18. The audit that counts English as translation

- **Finding.** The locale audits reported a clean corpus while shipping 978
  strings that were not translations.
- **Original problem.** `englishCopies` needed two words and an English function
  word, so "Bakery" or "Restaurant" were invisible. 761 entries in 39 locales were
  English filed as a translation (a Bulgarian category list ended "Bakery ·
  Grocery · Restaurant"). 3,545 language names equalled the endonym already
  printed beside them ("עברית · עברית"). Dead keys survived every prune because
  a comment named them. Android used its own resolver and labelled 29 of 37
  categories "Fast food".
- **Root cause.** The detector's blind spots; 82 standing coverage warnings
  trained people to ignore the channel a real warning would use.
- **Solution.** Script decides ("Pizza" can be German, never Russian); the
  reference scan strips comments (string- and regex-aware) and reads the Android
  web assets; coverage became a measurement rather than 82 warnings; Android now
  uses the shared namer and keys.
- **Evidence.** `f2a163f`, `tools/locale-status.js`, `tools/locale-prune.js`.
- **Current applicability.** Enforced by the locale tools and `test/locales.test.js`.
- **Measured improvement.** 82 standing warnings replaced by three real error
  classes; `appDescription` translated to 83 of 83 closing a store listing that
  showed English for 33 locales.
- **Classification.** i18n.
- **Transferability.** A permanent warning is a hidden failure; convert accepted
  conditions to a measurement and keep the warning channel for defects.

## 19. Right-to-left and `lang` were never set

- **Finding.** Six RTL locales shipped and nothing set `dir`.
- **Original problem.** Arabic laid out left to right; `lang` was hardcoded "en",
  so a screen reader announced Japanese and Arabic in an English voice. Settings
  also scrolled sideways at narrow widths (scrollWidth 412 vs a 360 viewport).
- **Root cause.** Localization was treated as string replacement.
- **Solution.** `i18n.js` stamps `dir` and `lang` from the active locale; physical
  CSS properties became logical; grid items got `min-width: 0` semantics and the
  Export/Import pair stopped being pinned to two columns. The narrow-width
  override had to follow the base rule because a media query adds no specificity.
- **Evidence.** `496aa25`, verified in a real browser (ar, he, fa, ur compute
  `rtl`; en and ja stay `ltr`).
- **Current applicability.** Enforced by layout and locale tests
  (`test/layout-contract.test.js`, `test/locales.test.js`).
- **Measured improvement.** scrollWidth 412 to 347 against a 360 viewport.
- **Classification.** i18n, a11y.
- **Transferability.** Set `lang` and `dir` from the active locale, use logical
  CSS, and test at a narrow viewport in a real browser.

## 20. Reproducible zips

- **Finding.** Two builds of identical sources differed by 232 bytes.
- **Original problem.** `zipDir` stamped `new Date()` into every entry (one per
  local header and one per central-directory header) and sorted entries with
  `localeCompare`, which varies by machine locale. Nobody could rebuild a
  published artifact and prove it matched. Related defects: package closure was
  verified for `warning.html` only while `settings.html` loads six more scripts
  (deleting `preferences.js` left a dead options page and a green build);
  `dist/` accumulated every past release; `build:android` exited 0 on a failed
  Gradle run.
- **Root cause.** The build was written to produce a zip, not to be a function of
  its inputs.
- **Solution.** Fixed timestamps (honouring `SOURCE_DATE_EPOCH`, otherwise the DOS
  epoch, encoded via UTC getters), codepoint sorting, closure derived from every
  staged page, stale zips swept, failed Gradle exits 1 and a bare `gradlew` is no
  proof of a JDK.
- **Evidence.** `71a0082`; `build.js`; `test/build-gate.test.js`,
  `test/package-integrity.test.js`.
- **Current applicability.** Enforced by those tests and `npm run build`.
- **Measured improvement.** Two clean builds now produce byte-identical Chrome and
  Firefox zips (a Safari zip then existed too). `ef8004d` also dropped 17% of
  both packages.
- **Classification.** build, reproducibility.
- **Transferability.** Fixed timestamps, deterministic ordering, and a
  byte-for-byte test; derive closure checks from the real graph, not from one
  page.

## 21. A privacy promise was broken by a field nobody read

- **Finding.** Settings said the "what brought you here?" answer "is never
  saved", and it was.
- **Original problem.** The answer was written onto the pass record as `reason`,
  so continuing to a site left `{domain, exact timestamp, why I gave in}` on
  disk, by default, never read back and with no control to delete it.
- **Root cause.** A write path with no reader and no owner of the claim.
- **Solution.** Removed the field from `createPass`, `normalizePass` (so existing
  records are scrubbed on the next write), the migration and `grantPass`, and
  from the schema in STORAGE.md.
- **Evidence.** `ae90905` (found by an adversarial acceptance audit and
  reproduced against the real modules); `docs/STORAGE.md`.
- **Current applicability.** The field is absent from the schema and storage
  tests (`test/core-schema.test.js`, `test/passes.test.js`) cover the pass shape.
- **Measured improvement.** None.
- **Classification.** privacy.
- **Transferability.** For every promise the UI makes next to a toggle, add a test
  that inspects persisted state; scrub on write so old records heal without a
  separate migration.

## 22. A dead control with a safety consequence

- **Finding.** Nine allergen chips called a hard filter did nothing.
- **Original problem.** `readSettings` had no `avoidAllergens` case, so the value
  was stored and dropped on the way out; the matcher's filter never ran and a
  peanut-allergic user was shown peanut recipes. The same pass found schedules
  silently rewritten: `syncLegacySchedule` rebuilt `schedule` from three flat
  keys that can express one window across seven days, so weekday-lunch users were
  interrupted on Saturday. `c0c113e` and `32d8fb6` fixed another case: counters
  written only by the migration and read by no one.
- **Root cause.** Store, read and use were three places and only two were tested;
  a compatibility shim overwrote richer data.
- **Solution.** Add the missing read case; `syncLegacySchedule` returns early
  unless the stored schedule is expressible by the flat trio. `test/page-scripts.test.js`
  (9 tests) loads every packaged page's script chain in document order.
- **Evidence.** `ae90905`, `c0c113e`, `e7372c5`, `d98e09f`.
- **Current applicability.** Enforced by `test/scenarios.test.js`,
  `test/schedule.test.js` and `test/page-scripts.test.js`.
- **Measured improvement.** None.
- **Classification.** privacy, testing.
- **Transferability.** Test every setting round-trip (write, read, effect). A
  compat layer must never overwrite a richer representation.

## 23. Data-loss and migration defects the suite could not see

- **Finding.** The restore path ran un-validated in the browser while Node tests
  passed.
- **Original problem.** `backup.js` bound `FitShieldCore` at load time but was
  listed before `fitshield-core.js` on both pages that use it. In the browser it
  resolved to null and `normalizeImported()` returned imported settings
  unvalidated: no clamping, no schema stamp. Node `require` masked it. A pasted
  999999 was stored as typed and clamped on every read.
- **Root cause.** The tests exercised a path production never took; two page
  scripts carried divergent copies of clamps.
- **Solution.** Lazy lookup, pages load core first anyway, and an absent validator
  now throws rather than silently degrading. One clamp in core, with the pages
  delegating.
- **Evidence.** `e7372c5`, `test/backup.test.js` (one test loads backup before
  core with no `require`), `test/page-scripts.test.js`.
- **Current applicability.** Enforced. (`extension/backup.js` is being edited in
  an in-progress lane at the time of writing; the invariant is the test above.)
- **Measured improvement.** None.
- **Classification.** data-loss, backup.
- **Transferability.** Test with the real load order and no module system when
  production has none. Prefer failing loud to degrading when the function exists
  to prevent a specific failure.

## 24. Fail closed on corrupt or downgraded storage

- **Finding.** `onInstalled` stamped `schemaVersion` to our version
  unconditionally, moving a *newer* profile backwards.
- **Original problem.** `migrateState` deliberately refuses to touch a future
  profile; the install path undid that, so the next launch would replay
  migration steps against data already past them.
- **Root cause.** Two writers of the same stamp with different intent.
- **Solution.** Keep the newer version. Verified and pinned: corrupt storage of
  eight shapes still yields a blocking profile; an unreadable profile or a
  failed or corrupt blocklist load leaves existing rules in place (fail closed,
  never open); a failed load is retried rather than cached as empty; a thrown
  migration leaves the profile untouched; no locale ships an empty string. The
  block page's Continue button and hint now ship their locked-state text in
  markup, so a script failure leaves a labelled control on the one surface a user
  cannot navigate away from.
- **Evidence.** `0a865e3`, `test/resilience.test.js`, `test/core-schema.test.js`.
  The three drifting copies of the headless worker harness became one helper
  (`test/helpers/background-harness.js`).
- **Current applicability.** Enforced.
- **Measured improvement.** `0a865e3`: 403 tests, 0 failures at the time.
- **Classification.** data-loss, engine.
- **Transferability.** Migrations are idempotent, versioned and refuse to run on
  data from a newer version. A blocker should fail toward blocking. Keep one
  shared test harness so "the rules are right" means one thing.

## 25. Judge a CSP by what it allows

- **Finding.** An audit warned on any custom `content_security_policy`, which
  told maintainers to undo a hardening.
- **Original problem.** The MV3 default constrains `script-src` and `object-src`
  and leaves `img-src` and `connect-src` open; a remote `<img>` injected into
  `settings.html` was measured loading, the exact shape of the tracking beacon the
  extension promises it does not have. The same logic shaped the Safari-audit
  survivor in lesson 31.
- **Root cause.** A check on form (is it custom?) instead of effect.
- **Solution.** Parse the policy and fail on a remote or unsafe source in
  `script-src`, `connect-src`, `img-src` or `object-src`; warn on a missing
  directive or no policy. `style-src` keeps `'unsafe-inline'` deliberately.
  `aa30e91` later set `frame-ancestors 'none'` after the reason for omitting it
  proved wrong.
- **Evidence.** `5677b42`, `aa30e91`, `tools/extension-audit.js`.
- **Current applicability.** Enforced.
- **Measured improvement.** None.
- **Classification.** privacy, security.
- **Transferability.** Test for the property (no remote loads), and prove the
  check fails four ways.

## 26. Claims in docs must be machine-checkable

- **Finding.** Docs described an older design and several counts had drifted from
  data a reader can check in ten seconds.
- **Original problem.** `docs/ANDROID.md` was half-migrated: some sections
  described an abandoned DNS-sinkhole, and one denied an accessibility service
  the manifest declared. It also contained a fabricated "forwards allowed DNS to
  1.1.1.1" claim. In 1.0 an independent fact-check found 64 problems (23 factual
  errors, 9 gaps, 32 clarity) after a documentation overhaul.
- **Root cause.** Prose reconciled from memory, not from code.
- **Solution.** `test/docs-claims.test.js` pins counts, versions and permission
  lists; `tools/check-doc-links.js` and `test/doc-links.test.js` pin links; the
  1.0 overhaul used read-only reviewers against the code and file-partitioned
  lanes to apply fixes.
- **Evidence.** `25cf3a3`, `8334203`, `9f92f59`, `9ca5425` ("enforce one rule").
- **Current applicability.** Enforced by those tests and `npm run validate:docs`.
- **Measured improvement.** 64 findings closed in `9f92f59` (23 factual errors).
- **Classification.** docs, testing.
- **Transferability.** Anything countable in a doc gets a test; use independent
  read-only reviewers against code and a separate writer lane.

## 27. A finding is work: governance as data

- **Finding.** A session ended with seven fixable defects open and a report
  saying so.
- **Original problem.** The report template had a "follow-ups, deferred items"
  section and a Yes/No verdict; the QA command required SHIP or DO NOT SHIP; no
  CLAUDE.md existed. Anything awkward could be written down instead of done. A
  reviewer was instructed to end the task by ranking work.
- **Root cause.** Instructions invited deferral; prose alone had not held.
- **Solution.** CLAUDE.md is authoritative; the same rules live in
  `development-policy.json` and `tools/policy-audit.js` enforces them in
  `npm run validate` and `npm test`. Then closing was made harder than writing
  "closed": a verification narrative and an anchor (commit, test, or
  after-evidence) were required and held to the same forbidden-phrase list
  ("probably fixed", "appears to be fixed", "assumed closed", "should now be
  resolved"). Reproduced by closing two items cheaply and checking both were
  named.
- **Evidence.** `ecc27af`, `123f91b`. The queue-closure files themselves were
  removed in `16229cd` once the queue was empty; the policy and audit remain.
- **Current applicability.** Enforced for the rules (policy-audit checks that
  CLAUDE.md and the policy agree, banned report sections, and an agent
  definitions directory).
- **Measured improvement.** `ca96ca2` records 11 of 11 blockers and 12 of 19 highs
  closed and 71 real-browser checks at that point; `123f91b` was written against a 77-item queue.
- **Classification.** agent-process.
- **Transferability.** Rules for agents belong in data enforced by a test. Make
  the cheap way to look finished fail the same audit as the dishonest way.

## 28. Parallel lanes and one file, or one repository

- **Finding.** Lanes must own disjoint files, and no lane may run a
  repository-wide git command.
- **Original problem.** The localization lane's completed work vanished from disk
  mid-session. Another lane had run `git reset --hard` and a shared `git stash`
  over the whole tree. It survived only because the stash was later popped and
  the lane noticed. Separately, six agents pointed at `.queue.json` would have
  reproduced the hazard that cost work once: parallel writers to one file
  silently drop each other's edits.
- **Root cause.** A lane repaired "its" tree, but git operates on the whole
  tree; nothing warned anyone.
- **Solution.** Lanes write only their files, commit only those paths and report a
  broken tree to the coordinator, the only role that can see every lane
  (CLAUDE.md section 4; `development-policy.json` lists the forbidden commands).
  Findings were closed with one file per lane, not one shared file.
- **Evidence.** `b157b02` (all 32 commits then present, stash list empty),
  `1ced451`, `.claude/agents/`.
- **Current applicability.** Enforced by `tools/policy-audit.js`
  (`destructive_git_forbidden_in_lanes`) and the per-lane owned lists.
- **Measured improvement.** None; the point is that nothing silently rolls back.
- **Classification.** agent-process.
- **Transferability.** Partition by file ownership, give each writer its own
  output file, and make destructive repository-wide operations a coordinator-only
  action. Say it in a place a test reads.

## 29. Tests that touch the real tree race the real tree

- **Finding.** Governance tests failed because they used live files.
- **Original problem.** The tests swapped the repository's `.queue.json` in place
  and read the live closures directory; with six lanes running, a closure landing
  mid-suite failed unrelated tests. Later (`9f92f59`),
  `test/governance.test.js` swapped probes into the real acceptance report and
  restored it in `finally`; overlapping runs saved each other's probe as the
  original and the report was lost.
- **Root cause.** A test fixture mutated shared state by swap-and-restore.
- **Solution.** `policyAudit` accepts `{queueFile, closureDir, reportFile,
  agentsDir}` overrides; production callers pass nothing; tests build a temp
  fixture per case. Two tests pin it (real report untouched; a missing agents
  directory is an error).
- **Evidence.** `63f5523`, `9f92f59`; `test/governance.test.js`.
- **Current applicability.** Enforced.
- **Measured improvement.** `63f5523`: 21 of 21 pass with a real closure present.
- **Classification.** testing, agent-process.
- **Transferability.** Never use swap-and-restore on shared files. Give the code
  under test an injectable path and use per-test temp directories.

## 30. Windows will not rename a directory someone has open

- **Finding.** The build-gate test failed with `EPERM` after a 240 s wait.
- **Original problem.** On Windows a directory that any process has as its working
  directory (a terminal or Explorer window in `dist/`) cannot be renamed or
  removed, while its entries can. The test renamed `dist/` itself.
- **Root cause.** The test assumed POSIX rename semantics.
- **Solution.** Move the entries out and back, and empty `dist/` instead of
  deleting it.
- **Evidence.** `045bc11`; `test/build-gate.test.js`. Verified with `dist/` held
  open: 4/4 pass and packages restored byte-identical.
- **Current applicability.** Enforced.
- **Measured improvement.** From a 240 s timeout to passing.
- **Classification.** build, testing.
- **Transferability.** Operate on contents, never on the directory itself, in any
  test that must run on a developer's desktop.

## 31. Deleted functionality and failed approaches

Each is in the deleted-file list or a commit message, and each is a decision not
to carry something.

- **Safari and Apple (`16229cd`, 0.57).** The build target, converter tooling,
  macOS CI job, installer, audit, test and docs were removed: it needed macOS and
  Xcode and could never be verified on its target hardware. One part was kept
  and re-framed: the audit that scanned the package for APIs Safari lacks
  (`chrome.gcm`, `chrome.identity`, `chrome.system`) became a permissions and
  privacy check that applies to every browser. Lesson: delete what you cannot
  verify, and keep the *property* it checked if it still matters.
- **Native Android UI and dead resources (`d3f62a7`).** `activity_main.xml` and
  the stale DNS framing went; the WebView UI is the one UI. Before that, the DNS
  sinkhole design was abandoned for connection-level SNI filtering and then, in 1.0,
  removed altogether (lesson 1). Lesson: a half-migrated design is worse than
  either design (`25cf3a3`).
- **Android `currency.js` copy (`24994d9`, `cd8891e`).** The stats panel stopped
  "presenting assumptions as statistics", and the launcher icon moved from XML
  vectors to the real logo (clipped by the mask in the first version, lesson 12).
- **Retired tokens (`3164f48`).** Accepting retired block-page tokens was tried
  and backed out: remembering them means persisting them, and a test asserts the
  token never goes to disk. A visible `staleSurface` state replaced it.
- **Early repository mess (May 2026).** A nested duplicate `FitShield` folder
  (`e7c7e10`), a committed `extension.zip` (`0e417d1`), debug page `testing.html`
  (`4a41c62`) and a junk file (`c1c03db`) were all removed; `.gitignore` covers
  build zips. The commit messages ("hopfully an unfucked version") show what
  happens without a build step: the repository root was a loadable extension until
  `3eb37a9`.
- **Dead exports (`eac00f2`).** Two exported engine functions nothing ever called
  were dropped.
- **Classification.** failed-approaches, maintainability.
- **Current applicability.** Safari is gone (docs and tests say so); the no-VPN
  guard enforces the Android removal.
- **Transferability.** Record the deletion reason in the commit message and keep
  a note on what was learned, as this file does.

## 32. Measured performance work: stop doing work you do not need

- **Finding.** The 0.57 release made the extension do less without changing what
  users see.
- **Original problem.** A worker wake-up parsed 814 KB of blocklist JSON to learn
  that nothing needed doing; dragging the pause slider rebuilt about 2,500 DNR
  rules because `timerSeconds` and `passDurationMinutes` were treated as inputs to
  the rule set; every refresh rewrote an unchanged rule set; one action queued
  more than one refresh; country and category policy built a fresh set per brand
  (about 10,000 short-lived sets).
- **Root cause.** Work gated on the wrong input, not on a changed result.
- **Solution.** Read the schema stamp before loading the catalog; stop
  rebuilding on irrelevant keys; skip an identical rule set; one action queues
  one refresh; hoist the policy per pass.
- **Evidence.** `changelog/0.57.md`; the engine and Android tests.
- **Current applicability.** Enforced in part by tests on rule-refresh counts;
  the rest is documented behaviour.
- **Measured improvement.** The country and category pass is 8 times faster with
  identical answers for all 2,505 entries; an up-to-date profile records an
  interruption with no dataset load (`changelog/0.57.md`). No whole-startup
  timing is recorded in the history.
- **Classification.** engine, performance.
- **Transferability.** Gate expensive work on whether the input changed. Rule
  rebuild is the expensive operation in a declarative-rules blocker, so
  compare before writing.

## 33. Measure the DNR rule cap and browser matching before multiplying rules

- **Finding.** The per-domain redirect rule `urlFilter: "||<domain>"` had no end
  anchor, so the declarative rules and the JS matcher disagreed. Fixing it the
  obvious way opened a bypass, and the obvious fix for that would have switched
  all blocking off.
- **Original problem.** Short entries (`kfc.co`, `ele.me`, `hugoapp.co`,
  `justo.co`) redirected look-alike hosts (`kfc.community`, `kfc.co.evil.example`,
  `ele.media`, `hugoapp.company`). 5,024 synthetic probes disagreed between the JS
  matcher and the DNR rules. Anchoring the rule as `||<domain>^` closed that in
  Chrome and Firefox but stopped blocking trailing-dot FQDNs
  (`https://kfc.com./`, `https://doordash.com./`), which the old rule had
  blocked: `^` does not treat "." as a separator. A second rule per domain
  (`||<domain>.^`) needed 5,024 rules, over the 5,000 dynamic-rule cap in both
  browsers (Chrome `MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES`, because redirects are
  "unsafe"; Firefox `MAX_NUMBER_OF_DYNAMIC_RULES`). Both reject the whole update
  ("Dynamic unsafe rule count exceeded." / "...exceeds
  MAX_NUMBER_OF_DYNAMIC_RULES"), and 0 rules install: all blocking silently off.
  Using `requestDomains` without dotted copies blocked trailing-dot hosts in
  Chrome but not in Firefox.
- **Root cause.** Rules were written from the URL-filter syntax the author
  expected, not from measured browser semantics, and the rule count was never
  checked against a hard cap that fails the entire batch rather than the
  excess rules. Tests modelled the JS matcher only, never the DNR side.
- **Solution.** One rule per site with
  `condition.requestDomains = [each domain/alias, and each + "."]`, resource type
  `main_frame`, in `createRules` and `refreshBlockingState`
  (`extension/background.js`). An update that would exceed the cap is not
  attempted: the previous rules are kept and diagnostics record it. If a browser
  rejects the batch, one retry runs without the dotted entries and records the
  loss of trailing-dot coverage. The same pass made the engine
  `normalizeHostname` punycode unicode hosts (`FS Engine/hostnames.js`) and made
  custom-site parsing strip userinfo and port, punycode IDNs and validate DNS
  labels (`extension/fitshield-core.js`).
- **Evidence.** Real-browser measurements on 2026-12-22 with a scratch harness on
  the real tree: Chrome 159.0.8154.113 and Firefox 160.0.1. All 18 URL cases
  behave identically in both; 2,505 rules (one per site, down from 2,512); a
  custom site `bücher.de` yields a rule for `xn--bcher-kva.de` and its dotted
  copy and blocks both spellings. Regression coverage (uncommitted working-tree
  changes when written): `test/matching-adversarial.test.js`,
  `test/blocking.test.js` and the DNR model in `test/helpers/dnr.js`.
- **Current applicability.** Live. The guard and retry paths are in the
  background worker; the tests assert the matching semantics and rule count.
- **Measured improvement.** Look-alike redirects: 5,024 probe disagreements
  closed. Trailing-dot bypass: none. Rule count 2,512 down to 2,505, well under
  the 5,000 cap, with headroom the two-rule design did not have.
- **Classification.** blocking-policy, engine, testing.
- **Transferability.** Any MV3 blocker. Measure the cap before multiplying rules:
  a rejected batch disables everything. Model browser matching semantics in tests,
  then confirm them in real browsers, because Chrome and Firefox differ on edge
  cases such as trailing dots.

## 34. Wait for a signal, not a clock

- **Finding.** Diagnostics page tests slept a fixed 60 ms after building the page
  and then asserted. They passed on an idle machine and failed under load.
- **Original problem.** The page needs an i18n fetch and a message round-trip
  before it renders; under heavy parallel load those outlast the sleep, so the
  assertions ran against an empty page (40 of 96 runs failed under load).
- **Root cause.** A fixed delay was used as synchronisation. It encodes a guess
  about speed, not the event the assertion depends on.
- **Solution.** Wait until `#v-sw` is written, which every render path does
  synchronously after its last await. No assertions changed.
- **Evidence.** `d39a009`, `test/diagnostics.test.js`: 0 of 96 failures under the
  same load.
- **Current applicability.** Live in `test/diagnostics.test.js`. Other tests are
  not audited for fixed sleeps by a mechanism.
- **Measured improvement.** 40/96 failures to 0/96 under the same load
  (`d39a009` message).
- **Classification.** testing.
- **Transferability.** A test waits for the event it depends on, with a bounded
  timeout as a failure guard, never a fixed sleep as the synchronisation.

## 35. Share a browser only for read-only checks

- **Finding.** Reusing one browser across tests cut launch cost, but the first
  cache key for the shared instance left out `profileDir`.
- **Original problem.** `shared()` in `tools/lib/cdp.js` ignored `profileDir`, so
  two callers asking for different profiles would have been handed the same
  browser and the same profile.
- **Root cause.** The key listed some launch parameters, not all of them, so a
  caller needing isolation could silently receive shared state.
- **Solution.** Key shared browsers on every launch option, including
  `profileDir`, with defaults normalised; a test asserts a different profile
  gets its own process. Tests that mutate state use an isolated page or profile.
- **Evidence.** Reuse landed in `2545f43` (merge of the browser-context-reuse
  work: `tools/lib/cdp.js`, `test/layout-contract.test.js`,
  `test/chromium-suspension.test.js`); the key fix is `86f4e71`, with the
  assertion in `test/chromium-suspension.test.js`.
- **Current applicability.** Live in `tools/lib/cdp.js` `shared()` and its unit
  test. No launch-time saving is recorded in these commits.
- **Classification.** testing, build.
- **Transferability.** Key a shared instance on every launch parameter (extension
  directory, headless, binary, profile directory, extra arguments), and give any
  test that mutates state its own page or profile.

---

---

## Scope note

Dates are from `git log` for this repository, whose last commit is 2026-11-30.
Information about other repositories (the FS-engine package is cited only for the
three commits that published the engine) is limited to what is public in this
repository.
