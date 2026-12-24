# Unreleased — changes on `main` since 1.0

*Not a release.* Nothing on this page has a version number, a store upload or a
release date. It records what the code on `main` now does beyond the tagged 1.0
build, so the next release note starts from an accurate list. When a release is
cut, this content moves into that version's file and this page is emptied. The
in-extension *What's New* screen (`changelog.json`) is deliberately not changed
until then: it describes only what a shipped build does.

Each statement below was checked against the code on `main`, not against commit
messages.

## Both platforms

- **Multi-purpose ride-hailing and super-app apexes removed from the catalog
  (2026-12-24).** `bolt.eu`, `careem.com`, `gojek.com`, `meituan.com` and
  `meituan.net` are no longer in `data/blocklists/delivery.json`. A rule matches
  an apex and all its subdomains, so these blocked ride-hailing, travel and
  payment services that are not food ordering. This follows the earlier removal
  of `uber.com` and `grab.com`. The Android rider apps `ee.mtakso.client`,
  `com.careem.acma`, `com.gojek.app` and `com.yatechnologies.yassir_rider`
  were removed for the same reason. The food surfaces stay: `boltfood.*`,
  `careemfood.com`, `gofood.co.id`, `meituanwaimai.com` (now also carrying
  `com.sankuai.meituan`), `meituan.hk` and `com.bolt.deliveryclient`. The
  catalog on `main` is **2,500 brands (509 delivery, 1,991 fast food)** across
  111 markets and 21 categories; 1.0 shipped 2,505 (514 delivery). The release
  figures are recorded in `changelog/released-catalog.json`.

- **"Custom sites" is the name everywhere.** The category, the add, remove and
  already-listed messages and the settings text now say "custom sites" instead
  of "custom URLs", in English and in every locale catalog.
- **Translation corrections.** English words left inside Latin-script
  translations, and English text filed as if translated, were replaced with
  translations in many locales. Locale files are checked by
  `npm run validate:hybrids` and `npm run validate:locales`.

- **Readable text on any accent colour.** Accent-derived text and ink colours are
  now computed so that they reach a 4.5:1 contrast ratio against the surfaces
  they can sit on, for whatever accent a user picks. Presets that already passed
  are unchanged. Applies to the extension pages and to the Android UI
  (`test/accent-contrast.test.js`).

- **Opt-in daily pass limit and cooldown.** Settings has "Passes per day"
  (0–20) and "Wait between passes" (0–240 minutes), both off by default, in the
  extension and the Android app. The count lives in a device-local ledger that
  is not in backups and survives import and factory reset. Tightening a limit
  applies at once; loosening it (a higher limit, off, or a shorter cooldown) is
  held until the next local midnight, on every path (settings, direct storage
  write, backup import, Android bridge), and a cooldown carries across midnight.
  The held change is stored as device-local `passLimitPending` (not in backups;
  page-protected on Android) beside `passLimitEnforced`. The factory reset turns
  limits off but keeps the day's ledger, and now removes every other key instead
  of clearing storage. Not covered: the master on/off switch stays an immediate
  escape hatch, and stepping the clock forward past midnight applies a pending
  loosening early. It is friction, not a lock.
- **Clock hardening.** A backward clock step revokes active extension passes, a
  stored pass is capped at 24 hours, an invalid date keeps schedules blocking,
  and Android unlocks are anchored to the monotonic clock within a boot. Stepping
  the clock forward past midnight still starts a new day for the counter, a
  backward step of more than 72 hours refunds the count, and after a reboot
  Android falls back to the wall clock with a 240-minute cap.
- **Diagnostics shows a missing-core failure.** When `fitshield-core.js` is
  missing the worker still loads, so the diagnostics page receives the boot error.

## Extension (Chrome, Firefox)

- **Quick-add a custom site from the popup.** The popup has an "Add a custom
  site to block" field and Add button (Enter also adds). It accepts a bare domain
  or a pasted URL, using the same normaliser as Settings. A site already on the
  list is re-enabled instead of duplicated. If the Custom sites category was off,
  it is turned on and the message says so, so the new site actually blocks. The
  list holds at most 500 custom sites: at the limit the popup says so and adds
  nothing. If storage fails, it says "Your blocklist was not changed."
- **Custom site entries are normalised consistently.** Repeated `www.` prefixes
  and trailing dots are stripped until the host settles, and malformed
  internationalised (punycode) domains are rejected instead of stored.
- **"What's new" badge spacing is correct in right-to-left languages.**

- **Pass and schedule state is re-checked every 15 minutes.** A repeating alarm
  (`fitshieldSafetyRefresh`) makes the worker recompute its rules and re-arm the
  pass-expiry and schedule alarms, so a timezone change or a clock jump, which
  no stored setting announces, can leave a wrong block state for at most one
  period. The rule write is skipped when nothing changed. No new permission:
  `alarms` was already requested.
- **Ending passes wins over a pass being granted.** If "end passes" lands while
  a pass is still being written, the grant is dropped and reported as not
  granted (`ok: false`, reason `revoked`) and not counted as a pass used.

- **Settings jump navigation.** A row of links at the top of Settings jumps to
  each section (stats, blocking options, friction, schedule, kitchen, backup and
  restore, reset, and the rest).
- **Timer and pass controls match what the engine honours.** The block-screen
  timer slider and number field now accept up to 900 seconds and the pass-length
  controls up to 240 minutes, the limits the engine enforces
  (`MAX_TIMER_SECONDS`, `MAX_PASS_DURATION_MINUTES`); the number fields
  previously had no upper bound and the sliders stopped short of it.
- **Diagnostics page follows the chosen theme**, and the popup switch has enough
  contrast.
- **Smaller package.** The packaged locale catalogs no longer carry translator
  descriptions or Android-only keys (the English catalog dropped from about 46 KB
  to about 35 KB). Behaviour is unchanged.

## Android app

- **Layout clear of system bars, cutouts and the keyboard.** The WebView is now
  laid out inside the status bar, navigation bar, display cutout and on-screen
  keyboard insets, so content is not hidden under them and a focused field stays
  visible. Status and navigation bar icon contrast follows the light or dark
  theme.
- **Keyboard over a blocked app no longer re-triggers the pause screen.** The
  accessibility service ignores system UI and keyboard windows without
  resetting its repeat guard, so a keyboard opening over a blocked app does not
  show the pause screen again. It still sees only the foreground package name.

- **Backup import is validated field by field.** Every key in an imported file
  is checked against one canonical table of allowed keys, types and ranges
  before anything is stored: unknown keys are dropped, a value of the wrong type
  or out of range is rejected for that key alone (the device keeps its current
  value), and invalid list elements are dropped.
- **Failures are no longer silent.** Saving a setting, exporting, importing and
  opening system settings now report whether they worked: a failed save is
  reverted in the UI and announced, and a failure the page cannot show becomes a
  toast. Success is left to the system rather than shown twice.
- **Import and export are hardened.** Import reads at most 2 MB, accepts at
  most 500 keys, limits nested values (depth 8, 20,000 nodes, 2,000-character
  strings; a field over a limit is rejected whole), strips control and
  bidirectional-override characters and drops prototype-pollution keys. A
  `customSites` list over 500 entries is truncated to 500 instead of rejecting
  the field. Export is read back byte for byte and a failed or partial file is
  deleted. The page can no longer write the accessibility consent, `appUnlocks`,
  `keepAliveEnabled` or the interruption counters through either bridge, nor
  keys over 200 characters or values over 2 MB, and the WebView loads only the
  bundled `appassets.androidplatform.net/assets/` origin.
- **Export saves a file.** Export now opens the system "save as" document
  picker and writes `fitshield-settings.json` where you choose, then reads it
  back to confirm it was written. If the device has no picker it falls back to
  the share sheet. The accessibility consent and device-local state are never
  exported.
- **Interface text is localizable.** The WebView UI (136 Android keys) now reads
  its text through the shared message catalog, and the native toasts and dialogs
  come from string resources instead of Kotlin literals. Only the English
  catalog has the new keys so far; every other locale falls back to English per
  key until it is translated. The accessibility service description shown in
  system settings is still English only.
- **Preferences migrate safely.** Stored preferences carry a schema version in a
  separate file, upgraded once at app start. The migration is idempotent, only
  converts values it can convert without changing their meaning, never deletes
  anything, and leaves data alone on a downgrade.
- **No lost interruption counts.** The pause counters (`blockedVisits`,
  `blockedByApp`) are now updated through one in-process store, so two pause
  screens or a settings write cannot overwrite each other, and a reset is not
  undone by a late increment. The page can no longer write those counters.
- **No Android backup or device transfer.** Explicit Android 12+ rules
  (`android/app/src/main/res/xml/data_extraction_rules.xml`) exclude everything
  from both cloud backup and device-to-device transfer, matching
  `allowBackup="false"`. Settings move between devices only through Export and
  Import.
- **Help for the greyed-out accessibility toggle.** On Android 13 and later,
  apps installed outside Google Play have their accessibility access gated
  behind "Restricted setting". For those installs only, a short help section
  explains where to allow it. It is hidden on Play installs and on earlier
  Android versions.
- **Disclosure wording.** The accessibility disclosure keys say "pause screen",
  matching the Google Play declaration.
