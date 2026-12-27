# Deploying FitShield in managed environments

FitShield is a local-first blocker. It has no server, accounts or telemetry, and
the project provides **no central management**. This page covers how to install
the same public builds across many machines or phones with the tools your
browser or device vendor already provides. Where something is not verified it
says so.

## What is and is not supported

| Capability | Status |
| --- | --- |
| Force-install through browser enterprise policy | Works with the browser's own policy; FitShield needs nothing special. |
| Central management console | Not provided. |
| Remote or pushed configuration | Not provided. Settings are chosen on each device. |
| Managed-storage policy (`storage.managed`) | Not supported. `extension/manifest.json` has no `managed_schema` key, so a policy cannot pre-set FitShield settings. |
| Settings reported back to an admin | Not provided. There is no network code (see [`../SECURITY.md`](../SECURITY.md) and [`STORAGE.md`](STORAGE.md)). |
| Lock the user out of changing settings | Not provided. FitShield is a friction tool, not a lock; a user can disable or remove it (see [`../SECURITY.md`](../SECURITY.md)). |

Permissions are exactly `storage`, `declarativeNetRequest` and `alarms`, plus
`<all_urls>` host access so a block page can replace a visit
(`extension/manifest.json`).

## Chrome (and Brave)

The supported distribution is the Chrome Web Store listing. Its id is the last
path segment of the store URL in [`../README.md`](../README.md):
`oedcadhhfcgggacgljhnochcjdibfjed`.

Force-install with `ExtensionInstallForcelist` (a list of `id;update_url`
strings; the store's update URL is the default for store extensions):

```json
{
  "ExtensionInstallForcelist": [
    "oedcadhhfcgggacgljhnochcjdibfjed;https://clients2.google.com/service/update2/crx"
  ]
}
```

Or the newer `ExtensionSettings` policy:

```json
{
  "ExtensionSettings": {
    "oedcadhhfcgggacgljhnochcjdibfjed": {
      "installation_mode": "force_installed",
      "update_url": "https://clients2.google.com/service/update2/crx"
    }
  }
}
```

`installation_mode` can also be `normal_installed` (installed, user may remove
it) or `allowed`. On Windows the policy lives under
`HKLM\Software\Policies\Google\Chrome`; on Linux in
`/etc/opt/chrome/policies/managed/*.json`; on macOS in a managed profile. These
are Chrome's documented mechanisms, not FitShield's; confirm against Google's
current policy documentation.

**Self-hosted CRX.** You can serve your own CRX by pointing `update_url` at an
update manifest you host. This is not a tested or supported path: this
repository does not produce or sign a CRX. `npm run build` writes
`dist/FitShield-<version>-chrome.zip` for the Web Store (see
[`MAINTAINING.md`](MAINTAINING.md)), and you would have to package and sign it
yourself, with the key that then defines the extension id (different from the
store id above). Prefer the Web Store.

## Edge

[`EXTENSION.md`](EXTENSION.md) lists Edge as supported with the Chromium
build (`dist/chrome/`). **There is no FitShield listing on the Microsoft Edge
Add-ons site that this repository documents**, so no Edge-store id exists here.
Edge can install from the Chrome Web Store when your policy permits it; its
policy keys are the same names (`ExtensionInstallForcelist`,
`ExtensionSettings`) under `HKLM\Software\Policies\Microsoft\Edge`, and the
`update_url` for Chrome Web Store items is
`https://clients2.google.com/service/update2/crx`. The Edge steps are not
tested by this project; verify them in a pilot group first.

## Firefox

Firefox 140 or newer (142 or newer on Android) is required
(`strict_min_version` in `extension/manifest.json`). The public listing is
[addons.mozilla.org](https://addons.mozilla.org/en-US/firefox/addon/fitshield/).
The add-on id is `fitshield@usha.dev`.

In `policies.json` (`distribution/policies.json` in the Firefox install, or the
platform's enterprise policy location):

```json
{
  "policies": {
    "ExtensionSettings": {
      "fitshield@usha.dev": {
        "installation_mode": "force_installed",
        "install_url": "https://addons.mozilla.org/firefox/downloads/latest/fitshield/latest.xpi"
      }
    }
  }
}
```

The `install_url` above follows AMO's usual "latest" download form; confirm it
resolves for your region before rolling out. Firefox only runs signed add-ons
in release builds, so a self-built `.xpi` needs signing through AMO; the
unsigned zip in `dist/` is for review and temporary loading.

## Offline and air-gapped installs

Build from source on a machine with Node.js (the project has no dependencies to
download):

```
npm run build
```

This stages `dist/chrome/` and `dist/firefox/` and writes
`dist/FitShield-<version>-chrome.zip` and `dist/FitShield-<version>-firefox.zip`
(see [`MAINTAINING.md`](MAINTAINING.md)). Note the repository root and
`extension/` are not loadable in Firefox; load `dist/firefox`.

The checksum helper is `.github/ci/dist-checksum.js` (there is no
`tools/dist-checksum.js`). After `npm run build`,
`node .github/ci/dist-checksum.js write` records a sha256 of every file in
`dist/chrome` and `dist/firefox` in `dist/dist.sha256`, and
`node .github/ci/dist-checksum.js verify` exits 1 on any changed, missing or
extra file, so you can verify the staged folders after copying them to another
machine. It covers the staged folders, not the zip archives. For the zips, hash
them yourself as `MAINTAINING.md` describes:

```
sha256sum dist/FitShield-1.0.1-chrome.zip
certutil -hashfile dist\FitShield-1.0.1-chrome.zip SHA256
```

Compare against a hash you recorded when you built from the tagged source
(tags are in the repository, for example `1.0.1`). The zips are not guaranteed
to be byte-identical across machines; this repository does not test
reproducibility of the archives, so compare hashes only between copies you
built once and then moved. A Chromium browser will load the unpacked
`dist/chrome` folder only in developer mode, which many managed fleets disable.

## Android

The app is distributed on Google Play
(`com.FitShield.UshaCorporation`). Two routes:

- **Managed Google Play.** Approve the app in your enterprise's managed Play
  and assign it to devices or profiles through your MDM. Whether the app is
  listed for managed Play approval is controlled by the store, not by this
  repository.
- **Sideload** a build you made yourself (`npm run build:android`; see
  [`ANDROID.md`](ANDROID.md)). Android 13 and later grey out the accessibility
  toggle for apps not installed from Play until the user allows restricted
  settings in the app info screen; the app shows step-by-step help for that
  ([`ANDROID.md`](ANDROID.md)).

App blocking uses an accessibility service, and it is **off until the user
enables it** in system Accessibility settings. FitShield has no code to enable
it itself, and no device-owner or MDM hook. Whether your MDM can pre-enable an
accessibility service on a fully managed device depends on the MDM and the
Android version, and this project has not tested it; do not assume it. On
unmanaged or personal profiles it cannot be forced. Force-stopping the app
makes Android drop the service until the user re-enables it
([`ANDROID.md`](ANDROID.md)). The optional overlay permission and the "Extra
reliability" foreground service are user opt-ins.

## Data location and backups

All data stays on the device: `chrome.storage.local` in the browser, app
preferences on Android ([`STORAGE.md`](STORAGE.md)). Android sets
`allowBackup="false"` in `AndroidManifest.xml`, so the system backup does not
copy it.

A FitShield backup is a JSON file the user exports from Settings, optionally
encrypted with a passphrase the user chooses (never stored; format in
[`STORAGE.md`](STORAGE.md#encrypted-backups)). It contains
only the keys allowed in `DURABLE_KEYS` in `extension/backup.js`: blocking
settings, schedule, custom sites and alternatives and similar durable choices.
It does not contain active passes or the pass ledger. Import is validated
before anything is written. Because backups are user-initiated files, an admin
cannot collect or restore them centrally; they are an option for moving one
person's settings.

## Verification

This page was written against `extension/manifest.json` (no `managed_schema`),
`.github/ci/dist-checksum.js`, `extension/backup.js` and
`android/app/src/main/AndroidManifest.xml`. The policy snippets for Chrome, Edge
and Firefox are the browsers' documented formats, not tested by FitShield's
suite.
