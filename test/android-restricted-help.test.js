"use strict";
/**
 * Behaviour of the "Toggle greyed out?" (restricted settings) help on the
 * Android dashboard.
 *
 * The REAL index.html, app.js and the generated assets/web/android-shim.js run
 * against a stub `Android` bridge (the @JavascriptInterface object). The DOM
 * harness is the one in test/android-bridge-results.test.js, extracted from
 * that file at load time rather than copied, so there is a single harness.
 *
 * Rule under test: every `.restricted-help` is hidden unless the accessibility
 * service is OFF and (SDK >= 33 and not a Play install, or either fact unknown).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const read = (p) => fs.readFileSync(p, "utf8");
const MESSAGES = JSON.parse(read(path.join(ROOT, "extension", "_locales", "en", "messages.json")));

// ---- reuse the DOM + page harness from android-bridge-results.test.js -------
const harnessSrc = read(path.join(__dirname, "android-bridge-results.test.js"));
const from = harnessSrc.indexOf("const VOID = new Set");
const to = harnessSrc.indexOf("function appBridge(");
assert.ok(from > 0 && to > from, "harness markers not found in android-bridge-results.test.js");
const { loadPage, settle } = new Function(
  "require", "read", "path", "WEB", "MESSAGES", "vm",
  harnessSrc.slice(from, to) + "\nreturn { loadPage, settle };"
)(require, read, path, WEB, MESSAGES, vm);

/**
 * Stub Android bridge. `facts` sets sdkInt / installedFromPlayStore:
 *   { sdk: 33, play: false }            -> methods return those values
 *   { sdk: "missing" } / { play: "missing" } -> method absent (old APK)
 *   { sdk: "throw" }   / { play: "throw" }   -> method throws
 */
function makeAndroid(facts, state) {
  const calls = { sdkInt: 0, installedFromPlayStore: 0 };
  const store = new Map([["androidWelcomed", "true"]]);
  const A = {
    storageGet: (k) => (store.has(k) ? store.get(k) : null),
    storageKeys: () => JSON.stringify([...store.keys()]),
    storageSet: (k, v) => { store.set(k, v); },
    storageRemove: (k) => { store.delete(k); },
    storageClear: () => { store.clear(); },
    getVersion: () => "1.0",
    getUiLanguage: () => "en",
    accessibilityEnabled: () => state.a11y,
    accessibilityConsentGiven: () => true,
    overlayEnabled: () => true,
    appPackageCount: () => 10,
    blockableApps: () => "[]",
    keepAliveEnabled: () => false,
    notificationsEnabled: () => true,
    batteryUnrestricted: () => true
  };
  const wire = (name, v) => {
    if (v === "missing") return;
    A[name] = () => { calls[name]++; if (v === "throw") throw new Error("boom"); return v; };
  };
  wire("sdkInt", facts.sdk);
  wire("installedFromPlayStore", facts.play);
  return { A, calls };
}

async function load(facts, a11y) {
  const state = { a11y: !!a11y };
  const { A, calls } = makeAndroid(facts, state);
  const page = loadPage({ html: "index.html", scripts: [], android: A });
  const run = (f) => vm.runInContext(read(path.join(WEB, f)), page.sb, { filename: f });
  run("android-shim.js");
  // recipes use fetch on a device; irrelevant here
  page.sb.fitshield.recipes.loadEntries = async () => [];
  page.sb.fitshield.recipes.load = async () => ({ recipes: [] });
  ["languages.js", "theme.js", "app.js"].forEach(run);
  await page.settle();
  const helps = page.doc.querySelectorAll(".restricted-help");
  return { page, state, calls, helps, shown: () => helps.map((h) => !h.hidden) };
}

const ALL = (v, n) => Array(n).fill(v);

test("markup has more than one .restricted-help block (both must follow the rule)", async () => {
  const t = await load({ sdk: 33, play: false }, false);
  assert.ok(t.helps.length >= 2, "expected the dashboard and settings blocks");
});

test("service ON: hidden for every sdk/install combination", async () => {
  const combos = [
    { sdk: 33, play: false }, { sdk: 34, play: false }, { sdk: 32, play: false },
    { sdk: 34, play: true }, { sdk: "missing", play: "missing" }, { sdk: "throw", play: "throw" },
    { sdk: 33, play: "missing" }, { sdk: "missing", play: false }
  ];
  for (const c of combos) {
    const t = await load(c, true);
    assert.deepEqual(t.shown(), ALL(false, t.helps.length), JSON.stringify(c));
  }
});

for (const [name, facts, expectShown] of [
  ["sdk 33 sideloaded -> shown", { sdk: 33, play: false }, true],
  ["sdk 34 sideloaded -> shown", { sdk: 34, play: false }, true],
  ["sdk 32 sideloaded -> hidden", { sdk: 32, play: false }, false],
  ["sdk 29 sideloaded -> hidden", { sdk: 29, play: false }, false],
  ["sdk 34 Play install -> hidden", { sdk: 34, play: true }, false],
  ["sdk 33 Play install -> hidden", { sdk: 33, play: true }, false],
  ["both methods missing (old APK) -> shown", { sdk: "missing", play: "missing" }, true],
  ["sdkInt missing only -> shown", { sdk: "missing", play: false }, true],
  ["installedFromPlayStore missing only -> shown", { sdk: 34, play: "missing" }, true],
  ["both methods throw -> shown", { sdk: "throw", play: "throw" }, true],
  ["sdkInt throws only -> shown", { sdk: "throw", play: true }, true],
  ["installedFromPlayStore throws only -> shown", { sdk: 32, play: "throw" }, true],
  ["sdkInt returns NaN -> unknown -> shown", { sdk: NaN, play: false }, true],
  ["sdkInt returns undefined -> unknown -> shown", { sdk: undefined, play: false }, true]
]) {
  test(`service off: ${name}`, async () => {
    const t = await load(facts, false);
    assert.deepEqual(t.shown(), ALL(expectShown, t.helps.length));
  });
}

// The bridge is typed (Int / Boolean) on a device, so strings do not occur in
// practice. These pin what the page does if one ever does.
test("service off: sdkInt returning the string \"33\" is read as 33 (shim coerces), sideloaded -> shown", async () => {
  const t = await load({ sdk: "33", play: false }, false);
  assert.deepEqual(t.shown(), ALL(true, t.helps.length));
});
test("service off: sdkInt returning \"abc\" -> unknown -> shown even for a Play install", async () => {
  const t = await load({ sdk: "abc", play: true }, false);
  assert.deepEqual(t.shown(), ALL(true, t.helps.length));
});
test("service off: installedFromPlayStore returning the string \"true\" is not a Play install (strict boolean), sdk 34 -> shown", async () => {
  const t = await load({ sdk: 34, play: "true" }, false);
  assert.deepEqual(t.shown(), ALL(true, t.helps.length));
});

test("facts are read once per page load while refreshStatuses keeps running", async () => {
  const t = await load({ sdk: 34, play: false }, false);
  assert.deepEqual(t.calls, { sdkInt: 1, installedFromPlayStore: 1 });
  await t.page.advance(2000 * 6);
  assert.deepEqual(t.calls, { sdkInt: 1, installedFromPlayStore: 1 }, "poll must not re-read device facts");
  assert.deepEqual(t.shown(), ALL(true, t.helps.length));
});

test("unknown facts (methods throw) are also only attempted once", async () => {
  const t = await load({ sdk: "throw", play: "throw" }, false);
  await t.page.advance(2000 * 4);
  assert.deepEqual(t.calls, { sdkInt: 1, installedFromPlayStore: 1 });
});

test("toggling the service via the poll updates visibility both ways", async () => {
  const t = await load({ sdk: 34, play: false }, false);
  assert.deepEqual(t.shown(), ALL(true, t.helps.length), "off: shown");
  t.state.a11y = true;
  await t.page.advance(2000 * 2);
  assert.deepEqual(t.shown(), ALL(false, t.helps.length), "on: hidden");
  t.state.a11y = false;
  await t.page.advance(2000 * 2);
  assert.deepEqual(t.shown(), ALL(true, t.helps.length), "off again: shown");
  assert.deepEqual(t.calls, { sdkInt: 1, installedFromPlayStore: 1 });
});

test("toggling the service never shows the help on a Play install", async () => {
  const t = await load({ sdk: 34, play: true }, true);
  for (const on of [false, true, false]) {
    t.state.a11y = on;
    await t.page.advance(2000 * 2);
    assert.deepEqual(t.shown(), ALL(false, t.helps.length), `a11y=${on}`);
  }
});
