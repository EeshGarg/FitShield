"use strict";
/**
 * breaker-31 (a): Android app-block flow, SOURCE-READ ONLY.
 *
 * There is no JDK here, so the Kotlin cannot be executed; these assertions read
 * the source and are weaker than behaviour tests. They pin invariants a
 * refactor could silently drop, and one limit the owner has accepted.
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

// The accepted gap: in split-screen or freeform an unlocked app can stay visible
// while another app's Activity takes focus. That window-state event takes the
// RESET branch, which cancels the unlock-expiry recheck, so the app is not
// blocked again at expiry until it opens a new window. The owner accepted this
// as a documented limit (2026-12-29). Telling the two cases apart needs access
// to the window list, so a future fix must not widen the service's access
// without revisiting SECURITY.md and the in-app disclosure.
// Source-read only; not confirmed on a device.
// canRetrieveWindowContent="false" is asserted by play-release.test.js ("the
// accessibility service reads only what the disclosure says it reads").
test("split-screen: the unlock-expiry recheck is limited by design to window-state events (documented limit)", () => {
  const config = fs
    .readFileSync(path.join(path.dirname(MANIFEST), "res", "xml", "accessibility_service_config.xml"), "utf8")
    .replace(/<!--[\s\S]*?-->/g, "");
  assert.deepEqual(
    [...config.matchAll(/android:accessibilityEventTypes\s*=\s*"([^"]*)"/g)].map((m) => m[1]),
    ["typeWindowStateChanged"]
  );
  assert.doesNotMatch(config, /flagRetrieveInteractiveWindows/);

  // Nor may the service widen itself at runtime.
  assert.doesNotMatch(read("FitShieldAccessibilityService.kt"), /serviceInfo|setServiceInfo/);

  // Comments are what is under test here, so this reads the unstripped source.
  const raw = fs.readFileSync(path.join(KT, "FitShieldAccessibilityService.kt"), "utf8");
  const start = raw.indexOf("Action.RESET ->");
  const stop = raw.indexOf("Action.INTERVENE ->", start);
  assert.ok(start >= 0 && stop > start, "RESET branch not found");
  const reset = raw.slice(start, stop);
  assert.match(
    reset,
    /\/\/ Known limit: in split-screen[^\n]*\n(?:\s*\/\/[^\n]*\n)+\s*if \([^\n]*\) cancelRecheck\(\)/,
    "the split-screen limit is no longer documented next to the cancel"
  );
  assert.match(reset, /canRetrieveWindowContent=true/);
});
