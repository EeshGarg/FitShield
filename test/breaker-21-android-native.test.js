"use strict";
// Breaker round 21: Android native code. There is no behavioural route from Node into the
// Kotlin service/activity/bridge, so apart from the blocklist data check every test here
// READS THE KOTLIN OR MANIFEST SOURCE AS TEXT. Held invariants are plain tests; reproduced
// defects were `todo` tests; all are fixed (round 21) and now plain regression tests. The Long-overflow
// and default-true switch rules are also executed behaviourally in android/logic LogicTests.kt.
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

// Every component the manifest may declare. Adding another one fails this test until it is reviewed and listed here.
const ALLOWED_COMPONENTS = [
  ".MainActivity", ".FitShieldAccessibilityService", ".AppBlockKeepAliveService", ".RestAlarmReceiver", ".BlockActivity",
].sort();
const componentName = (c) => c.match(/android:name="([^"]+)"/)[1];

/** Shared by the real manifest and the mutation self-check below. */
function auditComponents(xml) {
  const comps = xml.split(/(?=<(?:activity|service|receiver|provider)\b)/).slice(1);
  const problems = [];
  const names = comps.map(componentName).sort();
  if (JSON.stringify(names) !== JSON.stringify(ALLOWED_COMPONENTS)) problems.push(`component set changed: ${names.join(", ")}`);
  for (const c of comps) {
    const name = componentName(c);
    if (!/android:exported="(true|false)"/.test(c)) problems.push(`${name} does not state exported`);
    const exported = /android:exported="true"/.test(c);
    if (name === ".MainActivity") {
      if (!exported || !/android\.intent\.category\.LAUNCHER/.test(c)) problems.push("MainActivity must be the exported launcher");
    } else if (exported) problems.push(`${name} must not be exported`);
    if (name === ".RestAlarmReceiver" && /<intent-filter\b/.test(c)) problems.push("RestAlarmReceiver must have no intent-filter");
  }
  return { comps, problems };
}

test("manifest: only the launcher activity is exported; every other component is on an explicit allowlist and unexported", () => {
  const { comps, problems } = auditComponents(manifest);
  assert.deepEqual(problems, []);
  assert.equal(comps.filter((c) => /android:exported="true"/.test(c)).length, 1);
  // The rest alarm is reached only by an explicit, package-scoped PendingIntent (class target), never by action broadcast.
  const rx = kt("RestAlarmReceiver.kt");
  assert.match(rx, /PendingIntent\.getBroadcast\([\s\S]*?Intent\(context, RestAlarmReceiver::class\.java\)/);
  const r = comps.find((c) => c.includes(".RestAlarmReceiver"));
  assert.match(r, /android:exported="false"/);
});

test("manifest component audit rejects an added exported receiver, a filtered rest receiver and an unlisted component", () => {
  assert.deepEqual(auditComponents(manifest).problems, []);
  const extra = manifest.replace("</application>", '<receiver android:name=".EvilReceiver" android:exported="true" /></application>');
  assert.ok(auditComponents(extra).problems.length >= 2, "exported + unlisted must both be flagged");
  const quiet = manifest.replace("</application>", '<receiver android:name=".Other" android:exported="false" /></application>');
  assert.ok(auditComponents(quiet).problems.some((p) => /component set changed/.test(p)));
  const filtered = manifest.replace(/(<receiver\s+android:name="\.RestAlarmReceiver"\s+android:exported="false")\s*\/>/, '$1><intent-filter><action android:name="x"/></intent-filter></receiver>');
  assert.ok(auditComponents(filtered).problems.some((p) => /intent-filter/.test(p)));
  const exp = manifest.replace(/(\.RestAlarmReceiver"\s+android:exported=)"false"/, '$1"true"');
  assert.ok(auditComponents(exp).problems.some((p) => /must not be exported/.test(p)));
});

test("manifest: accessibility service keeps its bind permission", () => {
  const comps = manifest.split(/(?=<(?:activity|service|receiver|provider)\b)/).slice(1);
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

// ---- reproduced defects (fixed in round 21) -------------------------------------------

test("BlockActivity.onNewIntent keeps the newest intent (setIntent), so recreation shows the right app",
  () => {
    const src = kt("BlockActivity.kt");
    const body = src.match(/override fun onNewIntent[\s\S]*?\n    }\n/)[0];
    assert.match(body, /setIntent\(/);
  });

test("service re-reads the shared blocklist when its own matcher is empty",
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    const ev = s.match(/override fun onAccessibilityEvent[\s\S]*?\n    }\n/)[0];
    assert.match(ev, /PackageBlocklist\.shared\(|size\s*==\s*0|\.size\s*>\s*0/);
  });

test("a debounced event for a blocked app still gets a recheck, so a quick return via recents is not a free pass",
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    assert.doesNotMatch(s, /IGNORE,\s*ForegroundEventFilter\.Action\.DEBOUNCED\s*->\s*return/);
  });

test("a foreign overlay window (RESET) must not cancel the pending expiry recheck of the unlocked foreground app",
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    assert.doesNotMatch(s, /RESET\s*->\s*\{\s*lastPkg = null;\s*cancelRecheck\(\)/);
  });

test("a recheck that lands while the screen is off is kept for the next screen-on, not dropped",
  () => {
    const s = kt("FitShieldAccessibilityService.kt");
    const body = s.match(/private fun recheckForeground[\s\S]*?\n    }\n/)[0];
    assert.match(body, /isInteractive[\s\S]{0,120}scheduleRecheck|ACTION_USER_PRESENT|SCREEN_ON/);
  });

test("default-true switches fail closed on an unrecognised stored value",
  () => {
    const src = kt("AppBlockPolicy.kt");
    const f = src.match(/private fun bool\([\s\S]*?\n    }\n/)[0];
    assert.match(f, /def/);
    assert.ok(/\bdef\b[^\n]*\?/.test(f) || /if \(def\)/.test(f) || /"false"/.test(f), "bool() must treat unrecognised text per its default");
  });

test("unlock-expiry arithmetic cannot overflow Long",
  () => {
    for (const f of ["UnlockRules.kt", "ForegroundRecheck.kt"]) {
      assert.doesNotMatch(kt(f), /expiry\s*-\s*now\s*<=|unlockExpiry\s*-\s*now\s*<=/i, `${f} subtracts before comparing`);
    }
  });
