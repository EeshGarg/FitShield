"use strict";
/**
 * Breaker round 36 (b) and (d): browser API differences the worker and shim must
 * survive, and the declarativeNetRequest rule budget.
 *
 * Guards assert invariants that hold today. Defects are `todo` tests.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { loadBackground, ROOT } = require("./helpers/background-harness.js");
const core = require("../extension/fitshield-core.js");
const build = require("../build.js");

const quiet = async (fn) => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

/** Resolve "done"/"rejected: msg" or "HANG" after ms, without leaving a timer behind. */
function settle(promise, ms) {
  let timer;
  const hang = new Promise((resolve) => { timer = setTimeout(() => resolve("HANG"), ms); });
  return Promise.race([promise.then(() => "done", (e) => `rejected: ${e && e.message}`), hang]).finally(() => clearTimeout(timer));
}

const siteOf = (rule) => new URL(rule.action.redirect.url).searchParams.get("site");

// ---------------------------------------------------------------------------
// (b) Firefox and browser API differences
// ---------------------------------------------------------------------------

test("guard: a browser without declarativeNetRequest.getDynamicRules rejects the refresh cleanly and the worker keeps answering messages", async () => {
  const bg = loadBackground({ customSites: ["a.example"] });
  delete bg.context.chrome.declarativeNetRequest.getDynamicRules;
  const outcome = await quiet(() => settle(bg.context.queueRefreshBlockingState(), 1500));
  assert.match(outcome, /^rejected: .*getDynamicRules/);
  const state = await quiet(() => settle(bg.message({ type: "getBlockState" }), 1500));
  assert.equal(state, "done");
  assert.deepEqual(bg.rules(), [], "nothing half-installed");
});

test("guard: updateDynamicRules throwing synchronously is reported, never swallowed into a fake success", async () => {
  const bg = loadBackground({ customSites: ["a.example"] });
  bg.context.chrome.declarativeNetRequest.updateDynamicRules = () => { throw new Error("DNR unavailable"); };
  const outcome = await quiet(() => settle(bg.context.queueRefreshBlockingState(), 1500));
  assert.match(outcome, /^rejected: DNR unavailable/);
  assert.match(bg.diag().lastDecision || "", /NOT updated|inactive|active/);
});

test("guard: the browser shim passes a no-receiver sendMessage rejection through, and survives chrome.runtime.lastError-style absence of storage.session", async () => {
  const source = fs.readFileSync(path.join(ROOT, "extension", "browser-shim.js"), "utf8");
  const noReceiver = new Error("Could not establish connection. Receiving end does not exist.");
  const sandbox = {
    chrome: {
      runtime: { sendMessage: () => Promise.reject(noReceiver), getManifest: () => ({ version: "1" }), getURL: (p) => p, onMessage: { addListener() {} } },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {}, clear: async () => {} }, onChanged: { addListener() {} } },
      i18n: { getMessage: () => "", getUILanguage: () => "en" }
    }
  };
  sandbox.self = sandbox;
  vm.runInNewContext(source, sandbox);
  await assert.rejects(() => sandbox.fitshield.runtime.sendMessage({ type: "x" }), /Receiving end does not exist/);
  // The shim itself never reads storage.session, so a browser without it loads and answers normally.
  assert.equal(await sandbox.fitshield.blocking.isEnabled(), true);
});

test("guard: firefoxManifest/chromeManifest never mutate the base, are idempotent, and keep exactly the three permissions", () => {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  const snapshot = JSON.stringify(base);
  const ff = build.firefoxManifest(base);
  const ch = build.chromeManifest(base);
  assert.equal(JSON.stringify(base), snapshot, "base manifest was mutated");
  assert.equal(JSON.stringify(build.firefoxManifest(ff)), JSON.stringify(ff), "firefoxManifest is not idempotent");
  assert.equal(JSON.stringify(build.chromeManifest(ch)), JSON.stringify(ch), "chromeManifest is not idempotent");
  assert.deepEqual(ff.permissions, ["storage", "declarativeNetRequest", "alarms"]);
  assert.deepEqual(ch.permissions, ["storage", "declarativeNetRequest", "alarms"]);
  assert.equal(ff.optional_permissions, undefined);
  assert.deepEqual(ff.background.scripts, build.BACKGROUND_SCRIPTS);
  assert.equal(ch.background.scripts, undefined, "Chrome must not get the event-page script list");
});

// ---------------------------------------------------------------------------
// (b) defect: a DNR read that never calls back wedges every later refresh
// ---------------------------------------------------------------------------

// background.js: withTimeout(getDynamicRules(), 1800, "Reading the installed rules").
const DNR_READ_BOUND_MS = 1800;

test(
  "DEFECT (low, privacy-security-engineer, extension/background.js getDynamicRules ~line 605 / updateDynamicRules ~line 772): one getDynamicRules call that never calls back wedges the refresh chain, so later settings changes and passes never install",
  { timeout: 90000 },
  async () => {
    // Repro: the update-path getDynamicRules (the 2nd call; the 1st is the bounded token read) never invokes its callback (browser dropped it); the second would work.
    // Expected: a later refresh (the 15-minute safety alarm, a settings change) still installs rules.
    // Actual: refreshChain never settles; every queued refresh and anything awaiting one (grantPass) hangs
    // until the worker is killed.
    const bg = loadBackground({ customSites: ["a.example"] });
    const dnr = bg.context.chrome.declarativeNetRequest;
    const real = dnr.getDynamicRules;
    let calls = 0;
    dnr.getDynamicRules = (cb) => { calls += 1; if (calls === 2) return; real(cb); };
    await quiet(async () => {
      const blocked = bg.context.queueRefreshBlockingState();
      // Judge the hang only once the stalled read has been issued, well inside its bound.
      const giveUp = Date.now() + 30000;
      while (calls < 2 && Date.now() < giveUp) await new Promise((done) => setTimeout(done, 10));
      assert.equal(calls, 2, "precondition: the update-path read was never issued");
      assert.equal(await settle(blocked, 500), "HANG", "precondition: the stalled read must be the one that blocks");
      // The worker gives that read DNR_READ_BOUND_MS. The margin is for a loaded host:
      // only a refresh that stays wedged runs it out.
      const later = await settle(bg.context.queueRefreshBlockingState(), DNR_READ_BOUND_MS + 20000);
      assert.equal(later, "done", `second refresh: ${later}`);
    });
    assert.ok(bg.rules().length > 0, "rules were never installed after the stalled read");
  }
);

// ---------------------------------------------------------------------------
// (d) DNR rule budget
// ---------------------------------------------------------------------------

test("guard: every list enabled plus the full 500 custom sites stays well under the 5000 cap, one rule per site, ids unique and dense", async () => {
  const custom = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => `site${i}.example`);
  const bg = loadBackground({ customSites: custom });
  await quiet(() => bg.context.queueRefreshBlockingState());
  const rules = bg.rules();
  const catalog = bg.context.FitShieldBlocklist ? rules.length - custom.length : rules.length;
  assert.equal(rules.filter((r) => siteOf(r).startsWith("custom-")).length, custom.length, "every custom site has its rule");
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length, "duplicate rule ids");
  assert.deepEqual([...rules.map((r) => r.id)].sort((a, b) => a - b), Array.from({ length: rules.length }, (_, i) => i + 1));
  assert.ok(rules.length <= 5000 * 0.65, `${rules.length} rules use more than 65% of the 5000 cap`);
  // The catalog may grow 50% before the worst-case profile reaches the cap.
  assert.ok(catalog * 1.5 + custom.length < 5000, `catalog of ${catalog} leaves no growth headroom`);
});

test("guard: 200 active passes never add dynamic rules; they only remove or exclude", async () => {
  const bg = loadBackground({ customSites: ["a.example", "b.example"] });
  await quiet(() => bg.context.queueRefreshBlockingState());
  const baseline = bg.rules().length;
  const now = Date.now();
  const passes = Array.from({ length: 200 }, (_, i) => ({
    id: `p${i}`, preset: "site10", scope: "site", target: `d${i}.example`, createdAt: now, expiresAt: now + 600000, maxDurationMs: 600000, tabId: null
  }));
  await quiet(() => bg.changeStorage({ passes }));
  assert.ok(bg.rules().length <= baseline, `${bg.rules().length} rules with passes vs ${baseline} without`);
});

test("guard: over the cap on a fresh install, custom sites are kept ahead of the catalog and the cap is never exceeded", async () => {
  const custom = Array.from({ length: 40 }, (_, i) => `mine${i}.example`);
  const bg = loadBackground({ customSites: custom }, { ruleCap: 100 });
  await quiet(() => bg.context.queueRefreshBlockingState());
  assert.equal(bg.rules().length, 100);
  assert.equal(bg.rules().filter((r) => siteOf(r).startsWith("custom-")).length, 40);
});

// ---------------------------------------------------------------------------
// (d) defect: the incremental path breaks the custom-first rule
// ---------------------------------------------------------------------------

test(
  "DEFECT (low and latent: the real cap is 5000 and the worst profile is 3000 rules, privacy-security-engineer, extension/background.js refreshBlockingState ~line 998): adding a custom site that tips the rule count over the cap is acknowledged ok but never blocked, while a fresh install of the same profile blocks it",
  async () => {
    // Repro: ruleCap = catalog + 1. Install, add one.example (fits), add two.example (over cap).
    // Expected: same rule set as a cold boot of the same storage (custom sites first), or the add is refused.
    // Actual: addCustomSite answers ok:true, rules stay at the old set, two.example is not blocked.
    const catalogSize = await quiet(async () => {
      const probe = loadBackground({});
      await probe.context.queueRefreshBlockingState();
      return probe.rules().length;
    });
    const cap = catalogSize + 1;
    const bg = loadBackground({}, { ruleCap: cap });
    await quiet(() => bg.context.queueRefreshBlockingState());
    for (const domain of ["one.example", "two.example"]) {
      const res = await quiet(() => bg.message({ type: "addCustomSite", domain }));
      await quiet(() => bg.context.queueRefreshBlockingState());
      assert.equal(res.ok, true);
    }
    const cold = loadBackground(JSON.parse(JSON.stringify(bg.store)), { ruleCap: cap });
    await quiet(() => cold.context.queueRefreshBlockingState());
    const customBlocked = (b) => b.rules().filter((r) => siteOf(r).startsWith("custom-")).length;
    assert.equal(customBlocked(bg), customBlocked(cold), "incremental and cold-boot rule sets disagree about custom sites");
  }
);
