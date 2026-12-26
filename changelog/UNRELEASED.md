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
  page-protected on Android) beside `passLimitEnforced`. The factory reset and
  "Reset blocking settings" do not release them: the reset to off is held like
  any loosening, so the limits in force stay until the next local midnight and
  then return to off, the day's ledger is kept, and the factory reset removes
  every other key instead of clearing storage (same on Android). Not covered: the master on/off switch stays an immediate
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

- **Copy recap.** The popup's weekly recap has a "Copy recap" button that copies
  the figures as text, and says so when the clipboard refuses.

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

### Blocking engine

- **Faster host lookup.** Each blocklist entry's normalised domain is computed
  once and reused during host matching. Results are unchanged.

- **A bad row or an unreadable file no longer disables blocking.** Blocklist
  files are read one by one, so one unreadable or corrupt file no longer
  discards the healthy one (a fresh install could otherwise end up with no
  rules). A partial load is used, retried on the next call and shown on the
  diagnostics page as "catalog incomplete". A single-label value such as `com`
  is no longer accepted as a domain, so a data row or a custom entry cannot
  block a whole top-level domain. Custom entries with empty labels, labels over
  63 characters, labels starting or ending in a hyphen, or hosts over 253
  characters are refused.
- **Host matching cannot be fooled by userinfo or backslashes.** The path is cut
  first, then the user-info part, then the port, so `kfc.com:pw@evil.com` no
  longer matches `kfc.com`, and a backslash after a scheme is treated as a path
  separator, as the URL standard does.
- **Distinct sites keep distinct keys.** Two hosts that used to flatten to the
  same internal key (`x.y-z.com` and `x-y.z.com`) are told apart. Keys already
  in use, which is the whole shipped catalog, do not change.
- **Passes, schedules and the clock.** A forward clock step can no longer erase
  the day's pass ledger or its count, and a pass that cannot be dated (an
  unreadable clock) is refused rather than granted without a record. Schedule
  windows are decided on the actual instant, so a repeated hour at the end of
  daylight saving time and a clock that jumps over midnight behave correctly; the
  Android service uses the same rule. Numbers such as `1e21` are clamped to the
  maximum, not read as 1.
- **Per-site passes.** A pass for one subdomain (for example `m.kfc.com` under a
  `kfc.com` rule) really opens it; a more specific site outranks its parent. A
  "until I close this tab" pass is limited to that tab where the browser
  supports tab-scoped session rules. If the browser rejects them, that pass
  grants nothing and the site stays blocked; it is never widened to every tab.
  A browser that rejects the trailing-dot form of those rules gets a retry
  without it.
- **Rules are re-verified.** The 15-minute refresh and browser start now ask
  the browser which rules are installed, so rules dropped from outside the
  extension are put back. Ordinary settings changes keep using the cache. If the
  rule set is over the browser's cap on a fresh install, the highest-priority
  rules are installed instead of none.
- **Statistics cannot break blocking or passes.** A failed write of statistics
  or of repeat history no longer stops rules from updating or turns a granted
  pass into an error. Stored counters are capped, and the number of distinct
  counted keys is bounded by evicting the lowest counts.
- **Failed migrations keep blocking.** If migrating stored data fails, the
  schema is not stamped and statistics are not reset; blocking continues from
  the migrated copy in memory and the migration is retried on the next start.
  A migration writes only the keys it changed, so it cannot overwrite a change
  made in the meantime. Entries that could not be converted (`customSites`) are
  kept, and a stored schema version at or above the current one, including a
  fractional one, is left alone.
- **Pass-limit writes are atomic.** A new limit and the removal of a stale
  pending change land in one write, so a tighter limit never sits beside an old
  "loosen at midnight" change. Backup import writes the new settings first and
  removes active passes only after that write succeeded, so a rejected write
  leaves your passes and settings as they were.
- **First-run page always opens.** The welcome or what's-new page opens on
  install even if a storage step before it failed. Diagnostics answers within a
  bounded time instead of hanging.
- **The block page no longer counts hostile visits.** A page that sends a tab
  straight to the extension's block page cannot inflate statistics; the page
  records only when its link carries the current random token.
- **Installing an older build over newer data leaves it alone.** If stored data
  carries a newer schema version, the first-run seeding no longer rewrites it
  (which would have dropped fields the older build does not know); blocking is
  just refreshed.

### Block page

- **One decision mints one pass.** While a grant is in flight every option and
  "Never mind" is locked, so a second option cannot request a second pass. A
  block page restored from the back/forward cache starts the chooser over
  instead of showing disabled buttons.
- **A worker that does not answer means more friction, not less.** The countdown
  uses the stored value, or the longest the settings allow when storage cannot
  be read; a bad timer value uses the default pause rather than none. A hung
  worker ends in the fallback page, never a blank one.
- **Time-less limit sentences.** If the time to name is outside what the
  device clock can show, the page says "You've used today's passes" or "The next
  pass is not available yet" instead of "Invalid Date".

### Popup

- **Honest when the worker is unreachable or slow.** The popup waits at most
  three seconds for the worker, says plainly when it cannot be reached and shows
  the stored master switch instead of the HTML default (which reads OFF). A
  malformed worker answer falls back to defaults instead of breaking the
  render, and a late answer cannot overwrite a newer one. A failed "end passes"
  or friction save says so and re-renders from storage.

### Settings, welcome, what's new and diagnostics

- **A rejected save is reported and reverted.** When storage refuses a write
  (quota, a closing profile), Settings, the popup and the welcome wizard re-read
  what is stored, show that, and announce "save failed" in a live region that
  also speaks when the same failure repeats. Covered: preferences, theme,
  estimates, currency, card order, custom-site metadata and the wizard's
  answers. Choosing a language that cannot be saved restores the previous one.
- **Custom-site edits use what is stored.** Settings builds the list from
  storage, so a site added from the popup or another Settings tab is not erased
  by a stale page. Schedule window edits are queued, so two quick edits no
  longer undo each other.
- **Pages restored from the back/forward cache refresh** from storage (Settings
  and the welcome wizard). The welcome import refuses an oversized file before
  reading it, and a failure refreshing the controls after an import no longer
  reports the import as failed.
- **Diagnostics and what's new fail honestly.** A snapshot without a version or
  rule count is shown as incomplete, never as good; a page fault is not reported
  as a worker outage; one malformed release entry does not blank the others; and
  a failed load of the changelog does not mark the version as seen. The welcome
  wizard says when it could not read your settings and is showing defaults.
- **Recipes and money.** An allergen list that is not a list of names is treated
  as unknown and the recipe is hidden for someone avoiding allergens. Keys such
  as `constructor` no longer return inherited values in recipe and currency
  lookups, amounts that are not finite show as zero, and locale ids such as
  `pt_BR` and `zh-Hant-TW` are converted so formatting does not fall back or
  throw.
- **A rejected `tabs.create` or a malformed `recipes.json`** no longer raises an
  error in the worker or the recipes helper; recipes load as an empty list.
- **Removing or editing a schedule window or a recipe acts on current
  storage.** Remove finds the window or recipe in what is stored now, so
  something deleted in another tab does not come back, a double click removes
  one entry not two, and Save on an edited recipe can no longer overwrite a
  different recipe after another row was removed (if the recipe is gone the
  edit is saved as a new one).
- **Brand toggles keep brands disabled in another tab.** Turning a brand on or
  off rebuilds the list from storage and changes only that brand.
- **A failed reset says so.** If storage refuses the reset, Settings shows the
  "save failed" notice instead of appearing to succeed.
- **One confirmation runs only the action it showed.** Opening a second
  confirmation cancels the first, so one Confirm click cannot also run an
  earlier action.


### Backup and import

- **Optional passphrase-encrypted backups.** Export has an "Encrypt this backup
  with a passphrase" checkbox. The file is a JSON envelope
  (`fitshield-backup-encrypted`, version 1): PBKDF2-SHA256 with 600,000
  iterations by default, a random 16-byte salt, AES-256-GCM with a random
  12-byte iv, the format and version as authenticated data. Import detects an
  encrypted file and asks for the passphrase; a wrong passphrase and a damaged
  file read the same and change nothing. The passphrase is never stored or
  logged and cannot be recovered. Full format in `docs/STORAGE.md`. The extension
  accepts an envelope up to 4 MiB and holds the decrypted text to the 2 MB
  import cap.
- **CSV export of stats history and custom sites (extension).** Settings can
  export `stats-history.csv` and `custom-sites.csv` for a spreadsheet. A cell
  starting with `=`, `+`, `-`, `@`, tab or carriage return gets a leading
  apostrophe so a spreadsheet cannot evaluate it as a formula; cells are capped
  at 4,096 characters. CSV is a readable copy, not a backup, and cannot be
  imported.
- **Reset keeps pass limits in force.** The factory reset and "Reset blocking
  settings" no longer clear a daily pass limit or cooldown at once: they stay in
  force until the next local midnight, then return to off, and the unlock record
  survives. A malformed enforced-limit record is repaired from the stored limits
  before the reset, so the hold still applies. Android behaves the same
  (`storageClear` and key removal go through `PassLimitChange`).

- **Imports between the extension and Android say what they could not carry.**
  Android reads the extension's structured schedule: a single daily window maps
  exactly; anything else turns the schedule off, which blocks all day, and is
  reported as not carried. The extension no longer overwrites its theme with
  Android's text theme, maps Android's theme colours and reports what it could
  not carry. Android shows one line per item in its live region, and Settings
  and the welcome wizard name theme colours that were not carried.

- **Importing presentation settings is validated.** The language, currency,
  average meal cost and calories, "customized" flag and card order in an
  imported backup are each checked for type and range. An invalid value is
  dropped and the profile keeps what it already had. A backup that says the
  language is the browser default (empty or `system`) is kept as such.
## Android app

- **Encrypted backups on Android.** Export has the same passphrase option and
  writes `fitshield-settings-encrypted.json`; import accepts plain files and the
  extension's encrypted ones, up to a 4 MiB envelope. Key derivation and
  decryption run off the main thread on their own executor, a superseded or
  cancelled decrypt no longer blocks Import or Export, and a held encrypted file
  is dropped when the page navigates or the app stops.
- **Weekly recap per figure.** The recap shows the same rolling last-7-days
  figures as the extension popup, and keeps tomorrow's row like the history
  sanitizer does.
- **The Gradle wrapper distribution is pinned by checksum**
  (`distributionSha256Sum`).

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
- **Import and export are hardened.** Import reads a plain file at most 2 MB
  (an encrypted envelope up to 4 MiB, see below), accepts at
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
- **A block event grants at most one unlock.** A double tap or a retry on the
  pause screen returns the first answer and spends no second pass or ledger
  entry; refusals are not latched, and the result survives rotation.
- **A let-through app is checked again when the reason ends.** When a temporary
  unlock expires or the schedule window opens while the app is already in the
  foreground, the service looks at it again instead of waiting for the user to
  leave and return.
- **Pause screen and app fixes.** An unreadable setting never means "no pause":
  a missing, non-numeric or negative timer uses the default pause. A rejecting
  bridge read states the problem or keeps the last state instead of leaving a
  placeholder. Malformed app list entries are skipped. Saved timer, unlock and
  schedule values are shown as stored, not as typed. A text colour that matches
  the background is displayed as the nearest readable colour (the stored choice
  is untouched). "Reset statistics" also clears the legacy counters and a reset
  drops a pending pass-limit change. Counters are read and added as 64-bit
  values. The keep-alive service stops only after a reset has committed, and
  export skips keys it cannot parse.

- **An unlocked app is blocked again when its unlock expires.** The expiry
  recheck is no longer cancelled by an overlay, assistant, bubble or autofill
  window that appears in the meantime, by re-entering the app right after a
  block (the recheck runs when the short wait ends), or by the screen being off
  (it runs again when the screen is unlocked, using the wall clock at that
  moment). Only a real switch to another app's activity stops the service
  watching the unlocked app. Unlock-expiry arithmetic is overflow-safe, and an
  expiry further out than a grant can make is ignored.
- **Corrupt stored switches never turn blocking off.** A switch that defaults
  to on (such as app blocking and the category switches) is off only when its
  stored value is clearly `false`; empty, `1`, `yes` or garbage keeps it on.
  Switches that default to off are on only for a clear `true`. The dashboard's
  app-blocking, category and schedule switches use the same rule, so they show
  what the app enforces.
- **The block screen follows the latest blocked app after a rotation or font
  change.** The recreated screen reads the newest block intent, not the first.
- **An empty blocklist is retried.** If the package list was empty when the
  accessibility service started, it is fetched again on later events, a bounded
  number of times and no faster than a fixed interval, instead of staying empty
  for the life of the service.

## Languages

- **Regional device languages resolve to a bundled language.** Tags such as
  `de_DE`, `zh_Hans_CN`, `nb_NO`, `fil_PH` and `es_MX` map to the matching
  bundled locale for the default language, in the extension and the Android
  WebView. A language switch made while a previous one is loading no longer
  lets the older one win, and placeholder substitution is done once in the way
  `chrome.i18n` does.
- **New strings in all 83 locales.** Pass-limit and pending-change strings, the
  time-less limit sentences, the save-failed notice, the incomplete-diagnostics
  and welcome-load-failed notices, the Android unlock-failed and app-list
  messages, and the two import "not carried" notices exist in every locale
  catalog. The Settings and Diagnostics page-script strings are translated in
  the non-English locales. `warningErrorHint` is translated in 33 locales;
  22 machine-mangled versions were removed and fall back to English.

## Maintainer tooling

- **`npm run sbom`** writes a deterministic CycloneDX 1.5 SBOM
  (`dist/sbom/fitshield.cdx.json`) from the repository's own files, with a drift
  test (`test/sbom.test.js`).
- **`npm run bench:history`** appends deterministic micro-benchmark runs to an
  untracked JSONL and flags a metric more than 15% slower with `--compare`.
