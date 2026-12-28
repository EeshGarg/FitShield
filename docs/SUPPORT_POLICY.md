# Release and support policy

What you can rely on when you run FitShield, and what is not promised. For
getting help see [`../SUPPORT.md`](../SUPPORT.md); for deployment see
[`ENTERPRISE.md`](ENTERPRISE.md).

## Versioning as practised

- Releases are tagged in git with the bare version number (`0.53`, `0.56`,
  `1.0`, `1.0.1`), and each has a note in [`../changelog/`](../changelog/) named
  `<version>.md`. `changelog/UNRELEASED.md` holds changes not yet released.
- The extension version in `extension/manifest.json` is two-part for a feature
  release (`1.0`, with `1.0.0` in `package.json`) and three-part for a patch
  release (`1.0.2` in both).
- Android has a separate, ever-increasing `versionCode`, passed explicitly at
  build time and never reused (Play rejects a reused code). The record is in
  [`PLAY_1.0_RESUBMISSION.md`](PLAY_1.0_RESUBMISSION.md).
- Earlier tags such as `0.46-beta` and `0.46.2-beta` exist from before 1.0;
  1.0 has no beta label. Status labels change only against
  [`MATURITY.md`](MATURITY.md).
- The project does not publish a formal semantic-versioning contract. Do not
  infer compatibility from the number alone.

## Which versions get fixes

The current release only. [`../SECURITY.md`](../SECURITY.md) lists 1.0.x as
supported and earlier versions as not supported. Fixes land on `main` and ship
in the next release; there are no maintained back-port branches. Store review
and rollout timing are the store's, and a release is not described as live until
the store listing shows it.

## Minimum platform versions

| Platform | Minimum | Source |
| --- | --- | --- |
| Chrome / Brave / Edge | No `minimum_chrome_version` is declared, so the project promises no specific minimum. It needs a Chromium that supports Manifest V3 and `declarativeNetRequest`; use a current stable release. | `extension/manifest.json` |
| Firefox desktop | 140.0 | `strict_min_version` in `extension/manifest.json` |
| Firefox for Android | 142.0 | `gecko_android.strict_min_version` |
| Android app | Android 8.0 (API 26); built against API 36 | `minSdk 26`, `targetSdk 36` in `android/app/build.gradle` |

## Security reports

Report privately as described in [`../SECURITY.md`](../SECURITY.md), not in a
public issue. That file defines the scope and what is out of scope.

## Data-format compatibility

What the tests demonstrate, and no more:

- **Backups are versioned.** Backup files carry a schema number (currently 2,
  `SCHEMA_VERSION` in `extension/backup.js`). A backup from an older schema
  (including a pre-wrapper bare settings file and a 0.54 file) restores, and a
  backup from a newer schema is refused with an instruction to update. Proved
  by `test/backup.test.js`.
- **Hostile or damaged files are refused or sanitised**, and nothing is written
  until the whole file validates (`test/backup.test.js`,
  `test/breaker-backup-flows.test.js`).
- **Migration is idempotent and non-destructive.** Running `migrateState` twice
  gives the same result, it never throws on arbitrary input, and does not mutate
  its input or drop valid values it did not translate. Proved by
  `test/property-backup.test.js` with seeded generated inputs. Re-importing an
  import is a fixed point (same file).
- **Upgrades are stamped.** A profile with no `schemaVersion` is treated as
  version 1 and migrated forward; a failing step leaves the original state
  untouched ([`STORAGE.md`](STORAGE.md)).
- **Android preferences** have their own versioned, idempotent migration
  (`PrefsMigration.kt`, [`ANDROID.md`](ANDROID.md)). That is described in the
  docs; this page does not claim a specific test for it.

Not promised: that a backup written by a new release restores on an older one
(it is refused by design), that backup files are the same format across
unrelated apps, or that state survives a browser profile deletion or an
uninstall.
