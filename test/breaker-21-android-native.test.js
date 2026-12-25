"use strict";
// Breaker round 21: Android native code. There is no behavioural route from Node into the
// Kotlin service/activity/bridge, so apart from the blocklist data check every test here
// READS THE KOTLIN OR MANIFEST SOURCE AS TEXT. Held invariants are plain tests; reproduced
// defects are `todo` tests that go green when the owning lane fixes them (privacy-security).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MAIN = path.join(ROOT, "android", "app", "src", "main");
const KT = path.join(MAIN, "java", "com", "usha", "fitshield");
const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const kt = (name) => read(path.join(KT, name));
const manifest = read(path.join(MAIN, "AndroidManifest.xml")).replace(/<!--[\s\S]*?-->/g, "");

// ---- held invariants ----------------------------------------------------------------

test("manifest: only the launcher activity is exported; services and BlockActivity are not", () => {
  const comps = manifest.split(/(?=<(?:activity|service|receiver|provider)\b)/).slice(1);
  assert.equal(comps.length, 4, "unexpected component count (receiver/provider added?)");
  const exported = comps.filter((c) => /android:exported="true"/.test(c));
  assert.equal(exported.length, 1);
  assert.match(exported[0], /\.MainActivity/);
  assert.match(exported[0], /android\.intent\.category\.LAUNCHER/);
  for (const c of comps) assert.match(c, /android:exported="(true|false)"/, "every component states exported");
  const a11y = comps.find((c) => c.includes("FitShieldAccessibilityService"));
  assert.match(a11y, /android:permission="android\.permission\.BIND_ACCESSIBILITY_SERVICE"/);
});

test("manifest: permissions are exactly the documented set, with no network or usage access", () => {
  const perms = [...manifest.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1].replace("android.permission.", "")).sort();
  assert.deepEqual(perms, ["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_SPECIAL_USE", "POST_NOTIFICATIONS", "SYSTEM_ALERT_WINDOW"]);
});

test("manifest and backup rules: nothing is backed up or transferred", () => {
  assert.match(manifest, /android:allowBackup="false"/);
  for (const f of ["backup_rules.xml", "data_extraction_rules.xml"]) {
    const x = read(path.join(MAIN, "res", "xml", f)).replace(/<!--[\s\S]*?-->/g, "");
    assert.doesNotMatch(x, /<include\b/, `${f} must not include anything`);
    for (const d of ["root", "file", "database", "sharedpref", "external"]) {
      const sections = f === "backup_rules.xml" ? 1 : 2;
      const n = (x.match(new RegExp(`<exclude domain="${d}"`, "g")) || []).length;
      assert.equal(n, sections, `${f} excludes domain ${d} in every channel`);
    }
  }
});

test("self-lockout is impossible by data: no blocked package is FitShield, system UI, a keyboard, launcher or settings", () => {
  const pk = JSON.parse(read(path.join(MAIN, "assets", "android-packages.json"))).packages;
  const gradle = read(path.join(ROOT, "android", "app", "build.gradle"));
  const appId = gradle.match(/applicationId\s+'([^']+)'/)[1];
  const bad = /fitshield|ushacorporation|\.systemui$|inputmethod|keyboard|honeyboard|\.launcher|home$|\.settings$|packageinstaller|permissioncontroller|^android$/i;
  for (const p of Object.keys(pk)) {
    assert.notEqual(p.toLowerCase(), appId.toLowerCase());
    assert.ok(!bad.test(p), `blocklist contains a system-critical looking package: ${p}`);
    assert.match(p, /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/, `odd package name ${p}`);
    assert.ok(pk[p].brandId, `package without brandId would unlock under key "": ${p}`);
  }
});

test("block-page bridge can write only uiLanguage; page-protected keys cover every native-owned key", () => {
  const b = kt("BlockPageBridge.kt");
  assert.match(b, /if \(key != "uiLanguage" \|\|/);
  const w = kt("WebAppBridge.kt");
  const prot = w.match(/internal fun isPageProtected[\s\S]*?StatsStore\.isCounterKey\(key\)/)[0];
  for (const k of ["ACCESSIBILITY_CONSENT_KEY", '"appUnlocks"', "KEY_UNLOCK_ANCHORS", "KEY_UNLOCK_LEDGER", "KEY_PENDING", '"keepAliveEnabled"']) {
    assert.ok(prot.includes(k), `isPageProtected lost ${k}`);
  }
});

test("the service compares events against the runtime applicationId and ignores its own windows", () => {
  const s = kt("FitShieldAccessibilityService.kt");
  assert.match(s, /private val self by lazy \{ packageName \}/);
  assert.match(kt("ForegroundEventFilter.kt"), /pkg == self/);
});

// ---- reproduced defects (todo until fixed) -------------------------------------------

test("BlockActivity.onNewIntent keeps the newest intent (setIntent), so recreation shows the right app",
  { todo: "breaker-21: onNewIntent calls readExtras(intent) but never setIntent(intent); after a locale/font-scale change or process death onCreate re-reads the FIRST intent and shows/unlocks the wrong brand (BlockActivity.kt onNewIntent)" },
  () => {
    const src = kt("BlockActivity.kt");
    const body = src.match(/override fun onNewIntent[\s\S]*?\n    }\n/)[0];
    assert.match(body, /setIntent\(/);
  });

test("service re-reads the shared blocklist when its own matcher is empty",
  { todo: "breaker-21: onServiceConnected stores PackageBlocklist.shared() once; an empty result (transient asset read failure, deliberately not cached by shared()) stays in the service field until the system reconnects it, so app blocking silently stays off" },
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    const ev = s.match(/override fun onAccessibilityEvent[\s\S]*?\n    }\n/)[0];
    assert.match(ev, /PackageBlocklist\.shared\(|size\s*==\s*0|\.size\s*>\s*0/);
  });

test("a debounced event for a blocked app still gets a recheck, so a quick return via recents is not a free pass",
  { todo: "breaker-21: DEBOUNCED returns with no recheck scheduled. Re-entering a blocked app within 1.5 s of an intervention, with only IGNOREd windows (systemui recents, BlockActivity) between, leaves it usable until the next switch" },
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    assert.doesNotMatch(s, /IGNORE,\s*ForegroundEventFilter\.Action\.DEBOUNCED\s*->\s*return/);
  });

test("a foreign overlay window (RESET) must not cancel the pending expiry recheck of the unlocked foreground app",
  { todo: "breaker-21: RESET -> cancelRecheck() fires for ANY non-blocked package window (assistant, autofill, chat bubble, split-screen sibling), so an unlocked app then outlives its unlock indefinitely" },
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    assert.doesNotMatch(s, /RESET\s*->\s*\{\s*lastPkg = null;\s*cancelRecheck\(\)/);
  });

test("a recheck that lands while the screen is off is kept for the next screen-on, not dropped",
  { todo: "breaker-21: recheckForeground() clears `watched` and returns when !isInteractive; the comment assumes a new window event on return, but unlocking the keyguard re-shows the same app window with no TYPE_WINDOW_STATE_CHANGED from it. Unverified on a device" },
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    const body = s.match(/private fun recheckForeground[\s\S]*?\n    }\n/)[0];
    assert.match(body, /isInteractive[\s\S]{0,120}scheduleRecheck|ACTION_USER_PRESENT|SCREEN_ON/);
  });

test("default-true switches fail closed on an unrecognised stored value",
  { todo: "breaker-21: AppBlockPolicy.bool() is `raw.trim('\"').equals(\"true\")` for every key, so a stored `null`, `1`, `yes` or ` true` on a default-TRUE key (appBlockingEnabled, appBlock<Category>) reads as FALSE and silently stops blocking. Default-true keys should compare against \"false\"" },
  () => {
    const src = kt("AppBlockPolicy.kt");
    const f = src.match(/private fun bool\([\s\S]*?\n    }\n/)[0];
    assert.match(f, /def/);
    assert.ok(/\bdef\b[^\n]*\?/.test(f) || /if \(def\)/.test(f) || /"false"/.test(f), "bool() must treat unrecognised text per its default");
  });

test("unlock-expiry arithmetic cannot overflow Long",
  { todo: "breaker-21: `expiry > now && expiry - now <= MAX_UNLOCK_MS` (UnlockRules.isUnlocked, ForegroundRecheck both nextDelayMs) wraps for expiry = Long.MAX_VALUE and now < 0, reading a hostile record as a valid unlock. Analytic: not executed on a JVM here" },
  () => {
    for (const f of ["UnlockRules.kt", "ForegroundRecheck.kt"]) {
      assert.doesNotMatch(kt(f), /expiry\s*-\s*now\s*<=|unlockExpiry\s*-\s*now\s*<=/i, `${f} subtracts before comparing`);
    }
  });
