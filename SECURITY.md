# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | Yes |
| Earlier than 1.0 | No |

Security fixes are accepted and prioritised.

## Reporting a vulnerability

Report privately using GitHub private vulnerability reporting: on the repository
page open **Security**, then **Report a vulnerability** (Security Advisories).
Please do not open a public issue or pull request for a vulnerability.

Include the affected component and version, steps to reproduce, and the impact
you expect. Replies come through the advisory thread.

## In scope

- The browser extension (Chrome and Firefox), including its service worker, block page and storage handling.
- The Android app, including its accessibility service, block screen and WebView bridge.
- The data pipeline: curated data under `data/`, the generated blocklists, and the build tooling (for example, crafted data that could execute code).

Out of scope: the behaviour of third-party delivery apps or sites, and
circumvention that requires the user to disable FitShield themselves (FitShield
is a friction tool, not a lock).

## Security model in brief

- Local-first. There are no accounts, no telemetry, no analytics and no server. Nothing is sent off the device.
- Extension data lives in `chrome.storage.local` only (no `storage.sync`); the full key list is in [docs/STORAGE.md](docs/STORAGE.md).
- Extension permissions are exactly `storage`, `declarativeNetRequest` and `alarms`, plus an `<all_urls>` host permission so blocking rules can apply to any domain, including ones you add yourself. `storage` holds your settings, `declarativeNetRequest` redirects blocked sites to the pause page, and `alarms` handles schedules, pass expiry and a 15-minute safety refresh that re-checks them after a clock or timezone change.
- Pass limit and clock hardening. An opt-in daily pass limit and cooldown (off by default, extension and Android) add friction. Tightening applies at once; loosening (a higher limit, off, or a shorter cooldown) takes effect at the next local midnight, on every path (settings page, direct storage write, backup import, Android bridge), and a cooldown carries across midnight. The master on/off switch remains an immediate escape hatch by design, and a separately confirmed factory reset does not release them: the limits in force stay until the next local midnight and the day's ledger is kept. A backward clock step revokes active extension passes, a stored pass is never longer than 24 hours, an invalid date keeps schedules blocking, and Android unlocks are anchored to the monotonic clock within a boot. Not covered: stepping the clock forward past midnight starts a new day for the counter and applies a pending loosening early, a backward step of more than 72 hours refunds the count, and after a reboot Android uses the wall clock with a 240-minute cap. Details in [docs/STORAGE.md](docs/STORAGE.md#clock-changes-and-passes).
- Android blocking uses an opt-in AccessibilityService configured with `canRetrieveWindowContent="false"` and only the `typeWindowStateChanged` event, so it learns only which app (package name) came to the foreground. It does not read screen content, messages or passwords.
- The Android WebView is pinned to the bundled assets origin (`https://appassets.androidplatform.net/assets/`): navigation elsewhere is refused, a tapped https link goes to the system browser, other http(s) sub-resources get an empty 403, and file and content access are off. Both native bridges refuse page writes to the accessibility consent, the active unlocks (`appUnlocks`), the keep-alive switch (`keepAliveEnabled`) and the interruption counters, and to keys over 200 characters or values over 2 MB.
- Backups can optionally be encrypted with a passphrase (PBKDF2-SHA256, 600,000 iterations by default, a random 16-byte salt, AES-256-GCM with a random 12-byte iv, on the extension and Android). The passphrase is never stored or logged, and FitShield cannot recover it; format in [docs/STORAGE.md](docs/STORAGE.md#encrypted-backups). CSV exports (extension) prefix any cell starting with `=`, `+`, `-`, `@`, tab or carriage return with an apostrophe so a spreadsheet cannot evaluate it as a formula.
- Android settings import treats the file as hostile: a plain file is read at most 2 MB (an encrypted envelope at most 4 MiB, and its decrypted text is held to 2 MB), only keys in one canonical table (`SettingsSchema.kt`) are kept with their types and ranges enforced per key, nested values are limited to depth 8, 20,000 nodes and 2,000-character strings (a field over a limit is rejected whole), control and bidirectional-override characters are stripped, prototype-pollution keys are dropped, and `customSites` over 500 entries is truncated to 500 rather than rejected. Export is written to the chosen file and read back byte for byte; a failed or partial file is deleted.
- The Android manifest declares no `INTERNET` permission. It declares `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE`, `POST_NOTIFICATIONS`, and an optional `SYSTEM_ALERT_WINDOW` (used only to show the block screen over a blocked app). `allowBackup` is off. Usage access, `QUERY_ALL_PACKAGES` and device admin are deliberately not requested.
- The accessibility service is enabled only by the user in system settings, after an in-app disclosure and recorded consent.
