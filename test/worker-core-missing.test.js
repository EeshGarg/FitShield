"use strict";
/**
 * With fitshield-core.js missing the worker must still finish loading, register
 * onMessage, answer diagnostics with the boot error, refuse every other request
 * without running handlers, and touch neither storage nor declarativeNetRequest.
 * Covers the Firefox event-page path (core absent from background.scripts) and
 * the Chrome importScripts path (loading core throws).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HARNESS = path.join(__dirname, "helpers", "background-harness.js");

function rewriteHarness(replacement) {
  const src = fs.readFileSync(HARNESS, "utf8");
  const marker = /sandbox\.importScripts = \(file\) =>\s*\n\s*vm\.runInContext\(fs\.readFileSync\(srcPath\(file\), "utf8"\), context, \{ filename: file \}\);/;
  assert.ok(marker.test(src), "background-harness.js changed shape; update the rewrite");
  const mod = { exports: {} };
  const helperRequire = require("node:module").createRequire(HARNESS);
  new Function("module", "exports", "require", "__dirname", src.replace(marker, replacement))(mod, mod.exports, helperRequire, path.dirname(HARNESS));
  return mod.exports.loadBackground;
}

const RUN = (f) => `vm.runInContext(fs.readFileSync(srcPath(${f}), "utf8"), context, { filename: ${f} });`;

const VARIANTS = {
  "Firefox event page (core not in background.scripts)": () =>
    rewriteHarness(`${RUN('"blocklist.js"')} ${RUN('"blocklist-records.js"')}`),
  "Chrome importScripts (loading core throws)": () =>
    rewriteHarness(`sandbox.importScripts = (file) => {
      if (file === "fitshield-core.js") throw new Error("Failed to load fitshield-core.js");
      return vm.runInContext(fs.readFileSync(srcPath(file), "utf8"), context, { filename: file });
    };`)
};

Object.entries(VARIANTS).forEach(([name, makeLoader]) => {
  test(`core missing, ${name}: boots, diagnoses, refuses everything else, writes nothing`, async () => {
    const load = makeLoader();
    const seed = { customSites: [{ domain: "seed.fixture.test", enabled: true }] };
    const bg = load(seed);
    const chrome = bg.context.chrome;
    const storageSets = [];
    const origSet = chrome.storage.local.set;
    chrome.storage.local.set = async (obj) => { storageSets.push(obj); return origSet(obj); };
    const before = JSON.stringify(bg.store);
    const updatesBefore = bg.updateCalls().length;

    // 1. loaded and registered
    assert.equal(typeof bg.listeners.message, "function", "onMessage must be registered");

    // 2. diagnostics shape
    const d = await bg.message({ type: "getDiagnostics" });
    assert.deepEqual(Object.keys(d).sort(), ["bootError", "coreLoaded", "engineLoaded", "error", "ok"]);
    assert.equal(d.ok, false);
    assert.equal(d.coreLoaded, false);
    assert.equal(d.engineLoaded, true);
    assert.equal(typeof d.bootError, "string");
    assert.ok(d.bootError.length > 20, "bootError must be a real message");
    assert.match(d.bootError, /fitshield-core|FitShieldCore|fitshield-core\.js/i);
    assert.match(d.bootError, /npm run sync|node build\.js|reload|reinstall/i, "bootError must say what to do");
    assert.equal(d.error, d.bootError);

    // 3. everything else is refused with { ok:false, error }
    const messages = [
      { type: "getBlockState" },
      { type: "grantPass", site: "delivery-doordash-com", presetId: "site10" },
      { type: "revokeAllPasses" },
      { type: "recordInterruption", site: "delivery-doordash-com" }
    ];
    for (const m of messages) {
      const r = await bg.message(m);
      assert.deepEqual(Object.keys(r).sort(), ["error", "ok"], `${m.type} reply shape`);
      assert.equal(r.ok, false, m.type);
      assert.equal(typeof r.error, "string", m.type);
      assert.ok(r.error.length > 0, m.type);
      assert.equal(r.error, d.bootError, `${m.type} reports the boot error`);
    }

    // 4. nothing was written
    assert.deepEqual(storageSets, [], "no chrome.storage.local.set");
    assert.equal(JSON.stringify(bg.store), before, "profile untouched");
    assert.equal(bg.updateCalls().length, updatesBefore, "no declarativeNetRequest update");
    assert.equal(bg.ruleWrites(), 0);
  });
});
