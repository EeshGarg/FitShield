"use strict";

// QA round 58c: hidden passes across restarts, event counting during the first
// migration, and End all passes with a slow rule update.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const LIMIT = { timeout: 30000 };
const MINUTE = 60 * 1000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const copy = (value) => JSON.parse(JSON.stringify(value));
const blocks = (bg, host) => bg.rules().some((rule) => (rule.condition.requestDomains || []).includes(host));

const sitePass = (target, lengthMs) => {
  const createdAt = Date.now() - 1000;
  const pass = Core.createPass({ presetId: "site10", target, minutes: 10, now: createdAt });
  return { ...pass, expiresAt: createdAt + lengthMs };
};

async function started(store) {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, ...store });
  await bg.evalIn("queueRefreshBlockingState()");
  return bg;
}

const hidden = (bg) => bg.context.chrome.storage.session._data.hiddenPasses || [];

test("End all passes does not report success before the site is blocked again", LIMIT, async () => {
  const bg = await started({ passes: [sitePass("doordash.com", 10 * MINUTE)] });
  assert.equal(blocks(bg, "doordash.com"), false, "premise: the pass is live");
  const dnr = bg.context.chrome.declarativeNetRequest;
  const real = dnr.updateDynamicRules;
  dnr.updateDynamicRules = (config, cb) => setTimeout(() => real(config, cb), 900);

  const ended = await bg.evalIn("revokeAllPasses()");
  const blocked = blocks(bg, "doordash.com");
  await sleep(1200);
  assert.equal(ended.ok, true, "premise");
  assert.ok(blocked, "answered ok while the site was still open");
});

// Guards that hold on 237f52e5.

test("normal first run after upgrade counts every event", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, blockedVisits: 12 });
  bg.listeners.installed({ reason: "update" });
  bg.listeners.startup();
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => bg.evalIn("recordEvent('interruptions')")));
  assert.ok(results.every((result) => result.recorded));
  assert.equal(bg.store.stats.totals.interruptions, 17);
});

test("events during a slow migration whose write is refused are counted on the legacy totals", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, blockedVisits: 12 });
  bg.context.setTimeout = (fn, ms) => setTimeout(fn, ms >= 5000 ? 40 : ms);
  const local = bg.context.chrome.storage.local;
  const real = { get: local.get, set: local.set };
  let release;
  const gate = new Promise((done) => { release = done; });
  let gated = false;
  let refused = false;
  local.get = async (keys) => {
    if (keys === null && !gated) {
      gated = true;
      await gate;
    }
    return real.get(keys);
  };
  local.set = (payload) => {
    if (!refused && Core.SCHEMA_KEY in payload) {
      refused = true;
      return Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
    }
    return real.set(payload);
  };
  const first = bg.evalIn("recordEvent('interruptions')");
  await sleep(200);
  release();
  assert.equal((await first).recorded, true);
  await bg.evalIn("recordEvent('interruptions')");
  assert.equal(bg.store.stats.totals.interruptions, 14);
});

test("hidden passes stay in session storage only, and are cleared once removal is confirmed", LIMIT, async () => {
  const bg = await started({ passes: [sitePass("doordash.com", 10 * MINUTE)] });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await bg.evalIn("revokeAllPasses()")).ok, true);
  }
  await sleep(100);
  assert.equal(hidden(bg).length, 0);
  assert.equal("hiddenPasses" in bg.store, false);
});

test("a refused removal keeps the entry, and the next worker honours it", LIMIT, async () => {
  const pass = sitePass("doordash.com", 10 * MINUTE);
  const bg = await started({ passes: [pass] });
  bg.context.chrome.storage.local.set = () => Promise.reject(new Error("QUOTA_BYTES quota exceeded"));
  await assert.rejects(bg.evalIn("revokeAllPasses()"), /QUOTA/);
  await sleep(100);
  assert.equal(hidden(bg).length, 1);

  const next = loadBackground(copy(bg.store));
  Object.assign(next.context.chrome.storage.session._data, copy(bg.context.chrome.storage.session._data));
  await next.evalIn("queueRefreshBlockingState()");
  assert.ok(blocks(next, "doordash.com"));
});

test("without storage.session, ending passes and blocking still work", LIMIT, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, passes: [sitePass("doordash.com", 10 * MINUTE)] });
  delete bg.context.chrome.storage.session;
  await bg.evalIn("queueRefreshBlockingState()");
  assert.equal((await bg.evalIn("revokeAllPasses()")).ok, true);
  assert.ok(blocks(bg, "doordash.com"));
});
