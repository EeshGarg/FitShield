#!/usr/bin/env node
"use strict";
/**
 * Android adapter audit. Proves the native Android target is a thin adapter on
 * the SAME canonical data as the browser — not a fork.
 *
 * Errors:
 *  - the manifest or any Kotlin source mentions VpnService / BIND_VPN_SERVICE /
 *    INTERNET / RECEIVE_BOOT_COMPLETED (Google Play rejected the VPN: "Use of
 *    VpnService is not a permitted use case"; FitShield is now app blocking only)
 *  - AndroidManifest declares anything outside the four approved permissions
 *  - a hand-maintained Android blocklist exists (any rules JSON not marked generated)
 *  - the bundled app-package dataset drifts from the generated output
 *  - analytics/telemetry dependency in the Android build
 *
 * NOTE: an AccessibilityService IS allowed (the opt-in app-blocking feature).
 * It is configured read-only for the foreground package name
 * (canRetrieveWindowContent="false") — see res/xml/accessibility_service_config.xml.
 * Notes: host count, hash, dataset versions.
 */

const fs = require("fs");
const path = require("path");
const { Reporter, runCli } = require("./lib/report");
const load = require("./lib/load");
const { packagedFiles, isLeftover, lfBytes } = require("./lib/packaged-files");
const genPackages = require("./generate-android-packages");
const { WEB_COPIES, WEB_DIR_COPIES, WEB_DIR } = require("./lib/android-web");

const ANDROID_DIR = path.join(load.ROOT, "android");
const MANIFEST = path.join(ANDROID_DIR, "app", "src", "main", "AndroidManifest.xml");
const APP_GRADLE = path.join(ANDROID_DIR, "app", "build.gradle");

// The ONLY permissions the Android adapter is allowed to declare.
// INTERNET and RECEIVE_BOOT_COMPLETED are deliberately absent: there is no VPN
// and no boot restore any more, and the app makes no network calls.
const APPROVED_PERMISSIONS = new Set([
  "android.permission.FOREGROUND_SERVICE",             // keep-alive foreground service for app blocking
  "android.permission.FOREGROUND_SERVICE_SPECIAL_USE", // required for the specialUse FGS type (Android 14+)
  "android.permission.POST_NOTIFICATIONS",             // the required ongoing keep-alive notification (Android 13+)
  "android.permission.SYSTEM_ALERT_WINDOW"             // "display over other apps": reliably show the block screen over a blocked app (user-granted, optional)
]);

// Permissions/components that must NEVER appear (checked against the manifest
// with XML comments stripped, so documentation that names them does not trip it).
const FORBIDDEN = [
  ["VpnService", /VpnService/],
  ["BIND_VPN_SERVICE permission", /BIND_VPN_SERVICE/],
  ["INTERNET permission", /android\.permission\.INTERNET\b/],
  ["RECEIVE_BOOT_COMPLETED permission", /RECEIVE_BOOT_COMPLETED/],
  ["boot receiver", /BOOT_COMPLETED|BootReceiver/],
  ["usage access", /PACKAGE_USAGE_STATS/],
  ["package visibility", /QUERY_ALL_PACKAGES/],
  ["device admin", /BIND_DEVICE_ADMIN|device_admin/i],
  ["location permission", /ACCESS_(FINE|COARSE|BACKGROUND)_LOCATION/],
  ["contacts permission", /READ_CONTACTS|WRITE_CONTACTS|GET_ACCOUNTS/],
  ["phone permission", /READ_PHONE_STATE|READ_PHONE_NUMBERS|CALL_PHONE|READ_CALL_LOG|WRITE_CALL_LOG/],
  ["SMS permission", /SEND_SMS|RECEIVE_SMS|READ_SMS|RECEIVE_MMS|RECEIVE_WAP_PUSH/],
  ["broad storage permission", /READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/],
  ["notification listener", /BIND_NOTIFICATION_LISTENER_SERVICE|NotificationListenerService/]
];

// Same bans applied to Kotlin source (comments stripped).
const FORBIDDEN_SOURCE = [
  ["android.net.VpnService / VpnService", /\bVpnService\b/],
  ["VpnService.Builder / prepare()", /VpnService\.(Builder|prepare)/],
  ["BIND_VPN_SERVICE", /BIND_VPN_SERVICE/],
  ["INTERNET permission", /permission\.INTERNET\b/],
  ["RECEIVE_BOOT_COMPLETED", /RECEIVE_BOOT_COMPLETED/],
  ["a BOOT_COMPLETED receiver", /ACTION_BOOT_COMPLETED|BOOT_COMPLETED/]
];

/**
 * Check manifest text (any string) against every rule that does not need the
 * file system. Returns an array of failure messages. Exported so the suite can
 * hand it a fixture and prove it refuses a VpnService manifest.
 */
function manifestViolations(rawXml) {
  const xml = String(rawXml).replace(/<!--[\s\S]*?-->/g, "");
  const failures = [];
  const declared = [...xml.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]);
  declared.forEach((perm) => {
    if (!APPROVED_PERMISSIONS.has(perm)) failures.push(`manifest declares non-approved permission: ${perm}`);
  });
  FORBIDDEN.forEach(([label, re]) => {
    if (re.test(xml)) failures.push(`manifest contains forbidden ${label}`);
  });
  return failures;
}

/** Same for one Kotlin source's text. */
function sourceViolations(name, rawSource) {
  const source = stripKotlinComments(String(rawSource));
  return FORBIDDEN_SOURCE.filter(([, re]) => re.test(source)).map(([label]) => `${name}: Kotlin source references ${label}`);
}

// The target API level Play accepts for a new submission. See
// docs/PLAY_STORE_RELEASE_CHECKLIST.md §1 for the deadline this tracks.
const PLAY_MIN_SDK = 36;

const ANALYTICS = /firebase|crashlytics|com\.google\.android\.gms\.(analytics|measurement)|google-analytics|appcenter|segment|amplitude|mixpanel|sentry/i;

function androidAudit() {
  const reporter = new Reporter("Android adapter — engine reuse, no fork, permissions");

  if (!fs.existsSync(ANDROID_DIR)) {
    reporter.fail("android/ directory is missing");
    return reporter;
  }

  // 2. No OTHER blocklist-like JSON in android/ (no Android-only data fork).
  walkJson(ANDROID_DIR).forEach((file) => {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return; // non-JSON-ish; ignore
    }
    const looksLikeRules = data && typeof data === "object" &&
      (Array.isArray(data.hosts) || Array.isArray(data.domains) || Array.isArray(data.entries) || Array.isArray(data.blocklist));
    if (looksLikeRules && data._generated !== true) {
      reporter.fail(`hand-maintained blocklist found: ${path.relative(load.ROOT, file)} (Android has no rules asset; website blocking was removed with the VPN)`);
    }
  });

  // 3. Manifest permissions / forbidden components.
  if (!fs.existsSync(MANIFEST)) {
    reporter.fail("android/app/src/main/AndroidManifest.xml is missing");
  } else {
    // Strip XML comments first so documentation that *mentions* forbidden
    // permissions (e.g. "Deliberately NOT requested: …") never trips the checks.
    const xml = fs.readFileSync(MANIFEST, "utf8").replace(/<!--[\s\S]*?-->/g, "");
    const declared = [...xml.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]);
    manifestViolations(xml).forEach((message) => reporter.fail(message));
    kotlinSources().forEach((file) => {
      sourceViolations(path.basename(file), fs.readFileSync(file, "utf8")).forEach((message) => reporter.fail(message));
    });
    launcherIconAudit(reporter, xml);
    runtimePermissionAudit(reporter, declared);
    disclosureAudit(reporter, xml);
    reporter.note(`manifest permissions: ${declared.join(", ") || "(none)"}`);
  }

  // 3b. Reused web bundle: authored entries present + copied files match
  // canonical (no fork/drift). Mirrors the rules-asset drift guarantee.
  //
  // The copy manifest is IMPORTED (tools/lib/android-web.js, shared with the
  // builder) rather than restated here. There used to be a verbatim second copy
  // of WEB_COPIES below, under a comment reading "KEEP IN SYNC" — it had already
  // drifted: it omitted WEB_DIR_COPIES and re-hardcoded the `_locales` path.
  const webDir = WEB_DIR;

  ["index.html", "app.js"].forEach((f) => {
    if (!fs.existsSync(path.join(webDir, f))) {
      reporter.fail(`web entry missing: android/app/src/main/assets/web/${f}`);
    }
  });
  // Canonical sources: extension/ (shared web UI modules), data/ (canonical
  // data), android/web-src/ (the Android-authored shim) — see WEB_COPIES above.
  WEB_COPIES.forEach(([src, dest]) => {
    const canonical = path.join(load.ROOT, src);
    const bundled = path.join(webDir, dest);
    if (!fs.existsSync(bundled)) {
      reporter.fail(`web bundle missing ${dest} (run npm run build:android)`);
    } else if (!matchesCanonical(canonical, bundled)) {
      reporter.fail(`web bundle ${dest} drifted from canonical (run npm run build:android)`);
    }
  });

  // Whole directories are reused (copied recursively) — verify each bundled tree
  // matches canonical exactly, so there is no Android-only fork. Driven from the
  // builder's WEB_DIR_COPIES rather than naming `_locales`, which is what the copy
  // of this manifest used to do: a second directory added to the builder was
  // staged into the APK and checked by nothing.
  let dirsVerified = 0;
  WEB_DIR_COPIES.forEach(([src, dest, type]) => {
    let drift;
    try {
      drift = compareTree(path.join(load.ROOT, src), path.join(webDir, dest), type);
    } catch (error) {
      reporter.fail(error.message);
      return;
    }
    if (drift === null) {
      reporter.fail(`web bundle missing ${dest} (run npm run build:android)`);
    } else if (drift > 0) {
      reporter.fail(`web bundle ${dest} drifted from canonical in ${drift} file(s) (run npm run build:android)`);
    } else {
      dirsVerified += 1;
    }
  });
  if (dirsVerified === WEB_DIR_COPIES.length) {
    reporter.note(`reused web assets: ${WEB_COPIES.length} copied file(s) + ${load.localeDirs().length} locales (copied from canonical, no fork)`);
  }

  // Gradle packages assets/ straight from the working tree, so a CRLF file there
  // would ship as CRLF and the APK would differ from one built from the commit.
  // The copied files are covered by the drift checks above; this also covers
  // the hand-written ones, which nothing rewrites.
  const assetsDir = path.dirname(webDir);
  const crlf = fs.existsSync(assetsDir)
    ? fs.readdirSync(assetsDir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath || entry.path, entry.name))
      .filter((file) => lfBytes(file).converted)
      .map((file) => path.relative(assetsDir, file).split(path.sep).join("/"))
      .sort()
    : [];
  if (crlf.length > 0) {
    reporter.fail(
      `${crlf.length} file(s) under android/app/src/main/assets have CRLF line endings and would ship that way: ` +
        `${crlf.slice(0, 10).join(", ")}${crlf.length > 10 ? ", …" : ""}. Save them with LF endings ` +
        "(npm run build:android rewrites the copied ones)."
    );
  }

  // 3b-ii. Every locale key the Android UI asks for must be a key that EXISTS.
  //
  // `tools/locale-prune.js` already scans this directory — but only in the other
  // direction, to keep a key Android alone renders from being pruned as dead.
  // Nothing checked the reverse, and the reverse is the half that reaches a
  // user: FitShieldI18n.t() returns the RAW KEY when it cannot resolve one
  // ("so a gap stays visible rather than rendering blank"), and
  // localizeDocument() then writes that key over the English fallback sitting in
  // the markup. So a mistyped or retired key does not fall back to English — it
  // prints its own name on the screen, in every language including English.
  //
  // Ten of them were shipping at once. The statistics row read
  // "statusBlockedVisits / Estimated savings / statusCaloriesAvoided", and every
  // alternative card's meta line read "recipeTimeLabel · recipeCaloriesLabel".
  // A source grep could not see it: the attributes were spelled perfectly, the
  // keys simply no longer existed. Only resolving them can tell.
  const englishMessages = JSON.parse(fs.readFileSync(path.join(load.LOCALES_DIR, "en", "messages.json"), "utf8"));
  const dangling = [];

  fs.readdirSync(webDir)
    .filter((name) => /\.(js|html)$/.test(name))
    .sort()
    .forEach((name) => {
      const raw = fs.readFileSync(path.join(webDir, name), "utf8");
      // Comments name retired keys while explaining why they are retired, so
      // they are stripped first.
      const source = (name.endsWith(".html") ? raw.replace(/<!--[\s\S]*?-->/g, " ") : raw)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/\/\/[^\r\n]*/g, " ");

      const requested = new Set();
      // Markup: data-i18n, data-i18n-title, data-i18n-aria-label, …
      for (const match of source.matchAll(/data-i18n(?:-[a-z-]+)?="([A-Za-z0-9_]+)"/g)) requested.add(match[1]);
      // Script: t("key"). A template literal key is dynamic and cannot be
      // resolved statically, so it is deliberately not matched here.
      for (const match of source.matchAll(/\bt\(\s*"([A-Za-z0-9_]+)"/g)) requested.add(match[1]);

      [...requested]
        .filter((key) => !englishMessages[key])
        .sort()
        .forEach((key) => dangling.push(`${name} -> ${key}`));
    });

  if (dangling.length > 0) {
    reporter.fail(
      `Android UI requests ${dangling.length} locale key(s) that no locale defines; each renders its own name ` +
        `on the screen: ${dangling.join(", ")}`
    );
  } else {
    reporter.note("every locale key the Android UI requests resolves to a real string");
  }

  // 3c. App-package dataset: the bundled asset must match the generated output
  // (which is compiled from data/android/*-apps.json + data/blocklists). No fork.
  const pkgAsset = path.join(ANDROID_DIR, "app", "src", "main", "assets", "android-packages.json");
  if (!fs.existsSync(pkgAsset)) {
    reporter.fail("bundled android-packages.json missing (run npm run build:android)");
  } else {
    let bundled;
    try {
      bundled = JSON.parse(fs.readFileSync(pkgAsset, "utf8"));
    } catch (error) {
      reporter.fail(`android-packages.json invalid JSON: ${error.message}`);
    }
    if (bundled) {
      // The bundled asset is the SLIM subset (package map only); the full ported
      // record is data/generated/android-packages.json. Compare the package maps.
      const fresh = genPackages.derive();
      if (bundled._generated !== true) {
        reporter.fail("android-packages.json is not marked _generated:true");
      } else if (JSON.stringify(bundled.packages) !== JSON.stringify(fresh.packages)) {
        reporter.fail("bundled android-packages.json DRIFTED from the generated dataset (run npm run build:android)");
      } else {
        reporter.note(`${fresh.counts.packages} app packages bundled; ${fresh.counts.brands} brands ported (${fresh.counts.needsReview} needs_review, ${fresh.counts.noApp} no_app, ${fresh.counts.sharedApp} shared_app)`);
      }
    }
  }

  // 4. No analytics/telemetry dependency.
  if (fs.existsSync(APP_GRADLE)) {
    const gradle = fs.readFileSync(APP_GRADLE, "utf8");
    if (ANALYTICS.test(gradle)) {
      reporter.fail("Android build references an analytics/telemetry library");
    }
  }

  // 5. Play-release readiness: API level + no dev-only flags in a release build.
  if (fs.existsSync(APP_GRADLE)) {
    const gradle = fs.readFileSync(APP_GRADLE, "utf8");
    const compileSdk = Number((gradle.match(/compileSdk\s+(\d+)/) || [])[1] || 0);
    const targetSdk = Number((gradle.match(/targetSdk\s+(\d+)/) || [])[1] || 0);
    // Play requires API 36 for new apps and updates submitted from 31 August
    // 2026 (an extension runs to 1 November 2026). A build below that is not a
    // build with a smaller audience — it is one Play refuses to accept.
    if (compileSdk < PLAY_MIN_SDK) reporter.fail(`compileSdk must be >= ${PLAY_MIN_SDK} for Google Play (found ${compileSdk || "none"})`);
    if (targetSdk < PLAY_MIN_SDK) reporter.fail(`targetSdk must be >= ${PLAY_MIN_SDK} for Google Play (found ${targetSdk || "none"})`);
    if (compileSdk >= PLAY_MIN_SDK && targetSdk >= PLAY_MIN_SDK) reporter.note(`Play API level: compileSdk ${compileSdk}, targetSdk ${targetSdk}`);
  }
  // WebView remote debugging (setWebContentsDebuggingEnabled) must be gated to
  // debug builds — never unconditional, or it ships in release.
  kotlinSources().forEach((file) => {
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
      if (/setWebContentsDebuggingEnabled\s*\(\s*true\s*\)/.test(line) && !/BuildConfig\.DEBUG/.test(line)) {
        reporter.fail(`${path.basename(file)}: setWebContentsDebuggingEnabled(true) must be guarded by BuildConfig.DEBUG`);
      }
    });
  });
  // The WebView console bridge copies every console.* line out of the page, so
  // it must be debug-only.
  let gatedLogs = 0;
  kotlinSources().forEach((file) => {
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
      const isConsoleBridge = /Log\.[a-z]+\(\s*"FitShieldWeb"\s*,[\s\S]*m\.message\(\)/.test(line);
      const isPerConnection = /Log\.[a-z]+\(\s*TAG\s*,\s*"RST /.test(line);

      if (!isConsoleBridge) return;

      if (/BuildConfig\.DEBUG/.test(line)) {
        gatedLogs++;
        return;
      }

      reporter.fail(
        `${path.basename(file)}:${i + 1}: WebView console ` +
          "logging must be guarded by BuildConfig.DEBUG — it ships in release otherwise"
      );
    });
  });

  // The note said this was checked when nothing looked. If the lines are ever
  // renamed out from under the patterns above, saying "0 gated" is the honest
  // answer, not repeating the claim.
  if (gatedLogs === 0) {
    reporter.warn("no verbose-logging call sites matched — the release-logging check examined nothing");
  }

  // The manifest must never force debuggable on (AGP sets it per build type).
  if (fs.existsSync(MANIFEST) && /android:debuggable\s*=\s*"true"/.test(fs.readFileSync(MANIFEST, "utf8"))) {
    reporter.fail("manifest forces android:debuggable=\"true\" — must not ship in a release build");
  }
  reporter.note(
    `release readiness: API ${PLAY_MIN_SDK}+, WebView debugging + ${gatedLogs} verbose log site(s) gated to debug, not force-debuggable`
  );

  return reporter;
}

/**
 * The app must ship a launcher icon it actually owns.
 *
 * It did not. `<application>` declared no `android:icon` and there were no
 * mipmap resources at all, so FitShield installed as Android's grey placeholder
 * — the first thing a user sees after downloading, and something the 512x512
 * Play listing icon does nothing about.
 */
function launcherIconAudit(reporter, xml) {
  const RES = path.join(ANDROID_DIR, "app", "src", "main", "res");
  const icon = (xml.match(/<application[^>]*android:icon="@([a-z]+)\/([A-Za-z0-9_]+)"/) || []).slice(1);
  if (icon.length !== 2) {
    reporter.fail("<application> declares no android:icon — the app would install with Android's grey placeholder icon");
    return;
  }
  const [type, name] = icon;
  const buckets = fs.existsSync(RES)
    ? fs.readdirSync(RES).filter((d) => d === type || d.startsWith(`${type}-`))
    : [];
  const found = buckets.some((bucket) =>
    fs.readdirSync(path.join(RES, bucket)).some((file) => file.replace(/\.[^.]+$/, "") === name)
  );
  if (!found) {
    reporter.fail(`android:icon points at @${type}/${name}, which no res/${type}* directory provides`);
    return;
  }
  reporter.note(`launcher icon: @${type}/${name} (${buckets.join(", ")})`);
}

/**
 * A runtime permission that is declared and never requested is denied.
 *
 * POST_NOTIFICATIONS was exactly that: declared in the manifest, asked for
 * nowhere, therefore refused on every Android 13+ device. The ongoing
 * foreground notice going missing is cosmetic. The "protection is off after your
 * restart" notice going missing is the whole point of having built it.
 */
function runtimePermissionAudit(reporter, declared) {
  const RUNTIME_PERMISSIONS = ["android.permission.POST_NOTIFICATIONS"];
  const sources = kotlinSources().map((f) => stripKotlinComments(fs.readFileSync(f, "utf8"))).join("\n");

  RUNTIME_PERMISSIONS.filter((perm) => declared.includes(perm)).forEach((perm) => {
    const short = perm.split(".").pop();
    const requested = new RegExp(`requestPermissions\\s*\\(`).test(sources) && sources.includes(short);
    if (!requested) {
      reporter.fail(
        `${short} is declared but never requested at runtime, so Android 13+ denies it and every ` +
        "notification this app posts goes nowhere"
      );
    } else {
      reporter.note(`${short}: declared AND requested at runtime`);
    }
  });
}

/**
 * An AccessibilityService needs a prominent disclosure the user affirmatively
 * accepts, in the app, before the request — Google's fifth condition, and the
 * one a button that opens the system screen on tap fails outright.
 *
 * Checked at the NATIVE boundary rather than in the page: the bridge method that
 * opens the settings screen has to consult the recorded consent, so no change to
 * the WebView can route around the disclosure.
 */
function disclosureAudit(reporter, xml) {
  if (!/android\.accessibilityservice\.AccessibilityService/.test(xml)) return;

  const bridge = kotlinSources().find((f) => path.basename(f) === "WebAppBridge.kt");
  if (!bridge) {
    reporter.fail("an AccessibilityService is declared but WebAppBridge.kt is missing; nothing gates the request");
    return;
  }
  const source = stripKotlinComments(fs.readFileSync(bridge, "utf8"));
  const opener = functionBody(source, "openAccessibilitySettings");
  if (!opener) {
    reporter.fail("WebAppBridge.kt no longer exposes openAccessibilitySettings; the disclosure gate cannot be checked");
    return;
  }
  if (!/accessibilityConsentGiven\s*\(\)/.test(opener)) {
    reporter.fail(
      "WebAppBridge.openAccessibilitySettings opens the system Accessibility screen without checking the " +
      "recorded in-app consent — Google requires an affirmative acceptance of the disclosure BEFORE the request"
    );
    return;
  }
  const dashboard = path.join(ANDROID_DIR, "app", "src", "main", "assets", "web", "index.html");
  const page = fs.existsSync(dashboard)
    ? fs.readFileSync(dashboard, "utf8").replace(/<!--[\s\S]*?-->/g, " ")
    : "";
  if (!/role="dialog"[^>]*aria-modal="true"/.test(page) || !/canRetrieveWindowContent/.test(page)) {
    reporter.fail(
      "the dashboard has no in-app disclosure dialog naming what the accessibility service reads; " +
      "a privacy-policy line does not satisfy Google's prominent disclosure"
    );
    return;
  }
  reporter.note("accessibility: in-app prominent disclosure, affirmative consent recorded, gate enforced natively");
}

/** Kotlin source with comments removed, so documentation naming a forbidden
 *  call is never mistaken for the call itself. */
function stripKotlinComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, " ");
}

/** The body of `fun <name>(...) { … }`, brace-matched. Null when absent. */
function functionBody(source, name) {
  const start = source.search(new RegExp(`\\bfun\\s+${name}\\s*\\(`));
  if (start < 0) return null;
  const open = source.indexOf("{", start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return null;
}

// All Kotlin sources under the app's main source set.
function kotlinSources() {
  const root = path.join(ANDROID_DIR, "app", "src", "main", "java");
  const out = [];
  if (!fs.existsSync(root)) return out;
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && p.endsWith(".kt")) out.push(p);
    }
  })(root);
  return out;
}

// A bundled copy must be what bundleWeb writes: the canonical file with LF
// endings. So a CRLF source is not drift, and a CRLF copy is.
function matchesCanonical(canonical, bundled) {
  return lfBytes(canonical).bytes.equals(fs.readFileSync(bundled));
}

// Compare a canonical dir against a bundled copy, filtered as bundleWeb filters
// it. Returns the count of differing, missing and extra files, or null if the
// bundled dir is absent entirely. Throws on a stray file in the canonical dir.
function compareTree(canonicalDir, bundledDir, type) {
  if (!fs.existsSync(bundledDir)) {
    return null;
  }
  const expected = new Set();
  let diffs = 0;
  for (const file of packagedFiles(canonicalDir, type)) {
    const rel = path.relative(canonicalDir, file);
    const bundled = path.join(bundledDir, rel);
    expected.add(rel);
    if (!fs.existsSync(bundled) || !matchesCanonical(file, bundled)) {
      diffs += 1;
    }
  }
  for (const entry of fs.readdirSync(bundledDir, { withFileTypes: true, recursive: true })) {
    const rel = path.relative(bundledDir, path.join(entry.parentPath || entry.path, entry.name));
    if (entry.isFile() && !expected.has(rel) && !isLeftover(rel)) {
      diffs += 1;
    }
  }
  return diffs;
}

function walkJson(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["build", ".gradle", ".idea"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJson(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
  return out;
}

// Kept async so callers (validate-all, tests) keep awaiting it.
async function audit() {
  return androidAudit();
}

if (require.main === module) {
  audit().then((reporter) => {
    reporter.print();
    process.exit(reporter.ok ? 0 : 1);
  });
}

module.exports = audit;
module.exports.sync = androidAudit;
module.exports.manifestViolations = manifestViolations;
module.exports.sourceViolations = sourceViolations;
module.exports.APPROVED_PERMISSIONS = APPROVED_PERMISSIONS;
module.exports.compareTree = compareTree;
