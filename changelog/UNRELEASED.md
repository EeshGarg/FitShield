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

- **Readable text on any accent colour.** Accent-derived text and ink colours are
  now computed so that they reach a 4.5:1 contrast ratio against the surfaces
  they can sit on, for whatever accent a user picks. Presets that already passed
  are unchanged. Applies to the extension pages and to the Android UI
  (`test/accent-contrast.test.js`).

## Extension (Chrome, Firefox)

- **Quick-add a custom site from the popup.** The popup has an "Add a custom
  blocked URL" field and Add button (Enter also adds). It accepts a bare domain
  or a pasted URL, using the same normaliser as Settings. A site already on the
  list is re-enabled instead of duplicated. If the Custom URLs category was off,
  it is turned on and the message says so, so the new site actually blocks. The
  list holds at most 500 custom sites: at the limit the popup says so and adds
  nothing. If storage fails, it says "Your blocklist was not changed."
- **Custom site entries are normalised consistently.** Repeated `www.` prefixes
  and trailing dots are stripped until the host settles, and malformed
  internationalised (punycode) domains are rejected instead of stored.
- **"What's new" badge spacing is correct in right-to-left languages.**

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
