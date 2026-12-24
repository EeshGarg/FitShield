"use strict";
/**
 * Breaker lane: the Firefox code path of background.js, under a Firefox-like mock.
 *
 * Firefox runs background.js as an event page: there is no `importScripts`, the
 * engine, core and records modules are evaluated first through the manifest's
 * `background.scripts`, and the DNR cap constant is not exposed. The shared
 * harness always defines importScripts (the Chromium route), so this builds a
 * Firefox variant of it by rewriting that one line of its source rather than
 * keeping a second copy of the whole chrome stub. No real Firefox is launched
 * (see test/firefox-todays-flows.test.js for that).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const build = require("../build.js");
const { hasDomain } = require("./helpers/dnr.js");

const HARNESS = path.join(__dirname, "helpers", "background-harness.js");
const ROOT = path.join(__dirname, "..");

function firefoxHarness({ preload }) {
  const src = fs.readFileSync(HARNESS, "utf8");
  const marker = /sandbox\.importScripts = \(file\) =>\s*\n\s*vm\.runInContext\(fs\.readFileSync\(srcPath\(file\), "utf8"\), context, \{ filename: file \}\);/;
  assert.ok(marker.test(src), "background-harness.js changed shape; update the Firefox rewrite");
  const preloadList = JSON.stringify(preload);
  const rewritten = src.replace(
    marker,
    `// Firefox: no importScripts; the manifest's background.scripts evaluate these first, in order.
  ${preloadList}.forEach((file) => vm.runInContext(fs.readFileSync(srcPath(file), "utf8"), context, { filename: file }));`
  );
  const mod = { exports: {} };
  const helperRequire = require("node:module").createRequire(HARNESS);
  new Function("module", "exports", "require", "__dirname", rewritten)(mod, mod.exports, helperRequire, path.dirname(HARNESS));
  return mod.exports.loadBackground;
}

test("the Firefox manifest lists the engine modules before background.js and every one ships", () => {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  const ff = build.firefoxManifest(base);
  const scripts = ff.background.scripts;
  assert.equal(scripts[scripts.length - 1], "background.js");
  ["blocklist.js", "fitshield-core.js", "blocklist-records.js"].forEach((f) => {
    assert.ok(scripts.indexOf(f) >= 0 && scripts.indexOf(f) < scripts.indexOf("background.js"), `${f} must load before background.js`);
  });
  scripts.forEach((f) => assert.ok(build.FILES.some((x) => (Array.isArray(x) ? x[1] : x) === f) || fs.existsSync(path.join(ROOT, "extension", f)), `${f} is not packaged`));
  assert.ok(!build.chromeManifest(base).background.scripts, "the Chrome manifest must not carry background.scripts");
});

test("Firefox event page (no importScripts, globals preloaded): boots clean and blocks", async () => {
  const load = firefoxHarness({ preload: ["blocklist.js", "fitshield-core.js", "blocklist-records.js"] });
  const bg = load({ customSites: [{ domain: "ff.fixture.test", enabled: true }] });
  assert.equal(typeof bg.context.importScripts, "undefined", "precondition: this is the Firefox shape");
  await bg.context.queueRefreshBlockingState();
  assert.ok(!bg.diag().bootError, String(bg.diag().bootError));
  assert.equal(bg.diag().engineLoaded, true);
  assert.ok(hasDomain(bg.rules(), "ff.fixture.test"));
  assert.ok(bg.rules().length > 2000, "the catalog is installed");
});

test("Firefox: no MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES constant still installs every rule in one update", async () => {
  const load = firefoxHarness({ preload: ["blocklist.js", "fitshield-core.js", "blocklist-records.js"] });
  const bg = load({});
  assert.equal(bg.context.chrome.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES, undefined);
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 0);
  assert.ok(bg.rules().every((r) => r.condition.requestDomains.every((d, i, a) => a.includes(d.endsWith(".") ? d.slice(0, -1) : d + "."))),
    "every domain has its dotted twin (Firefox needs the dotted copy)");
});

test("Firefox event page restarts: booting twice over the same profile never duplicates rules, alarms or passes", async () => {
  const load = firefoxHarness({ preload: ["blocklist.js", "fitshield-core.js", "blocklist-records.js"] });
  const first = load({});
  await first.context.queueRefreshBlockingState();
  const g = await first.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(g.granted, true);
  const rulesBefore = first.rules().length;

  // The event page is unloaded and started again: same storage, fresh realm.
  const second = load({ ...first.store });
  await second.context.queueRefreshBlockingState();
  await second.context.queueRefreshBlockingState();
  assert.equal(second.rules().length, rulesBefore);
  assert.equal(new Set(second.rules().map((r) => r.id)).size, second.rules().length, "rule ids are unique");
  assert.equal((second.store.passes || []).length, 1);
  assert.ok(!hasDomain(second.rules(), "doordash.com"), "the pass still holds across the restart");
});

test("Firefox with only the engine bundle missing: the worker registers its listeners and reports an actionable boot error", async () => {
  const load = firefoxHarness({ preload: ["fitshield-core.js", "blocklist-records.js"] });
  const bg = load({});
  assert.match(String(bg.diag().bootError || ""), /FitShieldBlocklist|engine/i);
  assert.match(String(bg.diag().bootError || ""), /npm run sync|node build\.js/);
  assert.equal(typeof bg.listeners.message, "function", "the message listener (diagnostics) must still be registered");
});

test(
  "Firefox with fitshield-core.js missing: the worker still registers its listeners so diagnostics can show the boot error",
  { todo: "DEFECT: background.js:128 dereferences FitShieldCore.SETTINGS_KEYS after recording bootError, so a missing core aborts the script before any listener is registered" },
  async () => {
    const load = firefoxHarness({ preload: ["blocklist.js", "blocklist-records.js"] });
    let bg;
    try {
      bg = load({});
    } catch (error) {
      assert.fail(`worker threw at load: ${error && error.message}`);
    }
    assert.match(String(bg.diag().bootError || ""), /FitShieldCore|fitshield-core/);
    assert.equal(typeof bg.listeners.message, "function");
  }
);
