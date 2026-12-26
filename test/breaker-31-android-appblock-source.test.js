"use strict";
/**
 * breaker-31 (a): Android app-block flow, SOURCE-READ ONLY.
 *
 * There is no JDK here, so the Kotlin cannot be executed; these assertions read
 * the source and are weaker than behaviour tests. They pin invariants a
 * refactor could silently drop. The split-screen recheck gap is fixed and pinned below; it has NOT been
 * confirmed on a device.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const KT = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const MANIFEST = path.join(__dirname, "..", "android", "app", "src", "main", "AndroidManifest.xml");
const read = (f) => fs.readFileSync(path.join(KT, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("guard: the unlock ledger survives storageClear and cannot be removed or written by a page", () => {
  const bridge = read("WebAppBridge.kt");
  assert.match(bridge, /fun storageClear[\s\S]*?KEY_UNLOCK_LEDGER[\s\S]*?putString\(AppBlockPolicy\.KEY_UNLOCK_LEDGER, ledger\)/);
  assert.match(bridge, /key == AppBlockPolicy\.KEY_UNLOCK_LEDGER\) return report\("storageRemove", false, "protected_key"\)/);
  assert.match(bridge, /isPageProtected[\s\S]*?KEY_UNLOCK_LEDGER/);
});

test("guard: ledger, anchors and active unlocks are device-local (never exported or imported)", () => {
  const json = read("SettingsJson.kt");
  const block = json.slice(json.indexOf("DEVICE_LOCAL_KEYS"));
  for (const k of ["KEY_UNLOCK_LEDGER", "KEY_UNLOCK_ANCHORS", '"appUnlocks"']) assert.ok(block.slice(0, 700).includes(k), k);
  assert.match(read("SettingsSchema.kt"), /key !in SettingsJson\.DEVICE_LOCAL_KEYS/);
  assert.match(read("BackupExport.kt"), /DEVICE_LOCAL_KEYS/);
});

test("guard: unlock decision is overflow-safe, capped at 240 minutes and checks the monotonic clock in the same boot", () => {
  const rules = read("UnlockRules.kt");
  assert.match(rules, /MAX_UNLOCK_MS = 240 \* 60_000L/);
  assert.match(rules, /now >= 0L && expiry > now/);
  assert.match(rules, /delta < anchor\.duration/);
  assert.match(read("AppBlockPolicy.kt"), /SystemClock\.elapsedRealtime\(\)/);
});

test("guard: the grant check and ledger write share one lock; a latch stops a double grant", () => {
  assert.match(read("AppBlockPolicy.kt"), /fun unlock[\s\S]*?synchronized\(this\)/);
  assert.match(read("UnlockLatch.kt"), /@Synchronized\s+fun once/);
});

test("guard: Back on the block screen goes home, and the activity is out of recents with its own task", () => {
  assert.match(read("BlockActivity.kt"), /handleOnBackPressed\(\) = goHome\(\)/);
  const m = fs.readFileSync(MANIFEST, "utf8");
  const act = m.slice(m.indexOf('android:name=".BlockActivity"'));
  assert.match(act.slice(0, 500), /excludeFromRecents="true"/);
  assert.match(act.slice(0, 500), /taskAffinity=""/);
  assert.match(act.slice(0, 500), /exported="false"/);
});

test("guard: blocking matches the package NAME only, so a clone, work-profile copy or instant app of a blocked package is blocked too", () => {
  const svc = read("FitShieldAccessibilityService.kt");
  assert.match(svc, /m\?\.match\(pkg\)/);
  assert.doesNotMatch(svc, /userId|UserHandle|myUserId/);
});

test("an unlocked app in one split-screen pane keeps its unlock-expiry recheck when another pane's activity takes focus", () => {
  const svc = read("FitShieldAccessibilityService.kt");
  const reset = svc.slice(svc.indexOf("Action.RESET"), svc.indexOf("Action.INTERVENE ->"));
  // The RESET branch must not cancel on "is an activity" alone; the decision is the pure,
  // LogicTests-covered ForegroundRecheck.keepRecheckOnForeignWindow, fed by the visible windows.
  assert.doesNotMatch(reset, /isActivityWindow\(pkg[\s\S]*cancelRecheck\(\)/);
  assert.match(reset, /!keepRecheckOnForeignWindow\([\s\S]*cancelRecheck\(\)/);
  assert.match(svc, /ForegroundRecheck\.keepRecheckOnForeignWindow\(debounceWatch, isActivity, visible\)/);
  const fired = svc.match(/private fun recheckForeground[\s\S]*?\n    }\n/)[0];
  assert.match(fired, /ForegroundRecheck\.shouldReevaluate\(watchedVisible\(brand\)\)/);
  // No new capability: window content stays unreadable, so an unavailable window list falls back to cancelling.
  assert.match(svc, /windows\.orEmpty\(\)/);
  assert.match(svc, /if \(out\.isEmpty\(\)\) null else out/);
});
