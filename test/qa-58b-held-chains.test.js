"use strict";

// QA round 58b: the "chains held until the write settles" design.
// Worker timers of 5 s and more are shortened so the tests run quickly.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const LIMIT = { timeout: 30000 };
const MINUTE = 60 * 1000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const copy = (value) => JSON.parse(JSON.stringify(value));
const fastTimers = (bg) => {
  bg.context.setTimeout = (fn, ms) => setTimeout(fn, ms >= 5000 ? 40 : ms);
};

/** An ordered backend: get and set run in the order issued. hold() stalls the next matching set. */
function orderedStorage(bg) {
  const local = bg.context.chrome.storage.local;
  const real = { get: local.get, set: local.set };
  let tail = Promise.resolve();
  let match = null;
  let gate = null;
  const queue = (work) => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
  const control = {
    held: 0,
    release: () => {},
    hold(predicate) {
      match = predicate;
      gate = new Promise((done) => { control.release = done; });
    }
  };
  local.get = (keys) => queue(() => real.get(keys));
  local.set = (payload) => {
    const data = copy(payload);
    const stall = match && match(data) ? gate : null;
    if (stall) {
      match = null;
      control.held += 1;
    }
    return queue(async () => {
      await stall;
      // Not awaited: the refresh it queues reads through this same queue.
      const changes = Object.fromEntries(Object.keys(data).map((k) => [k, { oldValue: bg.store[k], newValue: data[k] }]));
      Object.assign(bg.store, data);
      bg.listeners.changed(changes, "local");
    });
  };
  return control;
}

/** Chrome returns dictionary keys sorted, whatever order they were written in. */
function sortedKeys(bg) {
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  const sort = (value) => {
    if (Array.isArray(value)) return value.map(sort);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sort(value[key])]));
  };
  local.get = async (keys) => sort(copy(await real(keys)));
}

async function started(store) {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, ...store });
  await bg.evalIn("queueRefreshBlockingState()");
  fastTimers(bg);
  return bg;
}

const grant = (bg) => {
  const key = bg.evalIn("DELIVERY_SITES.concat(FAST_FOOD_SITES).find((s) => (s.domain || s.match) === 'doordash.com').key");
  return bg.evalIn(`grantPass({ site: ${JSON.stringify(key)}, presetId: "site10" })`);
};

test("slow read plus refused migration write: the seed does not orphan the legacy counters", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, blockedVisits: 12 });
  fastTimers(bg);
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

  bg.listeners.installed({ reason: "update" });
  await sleep(300); // the wait for the migration has expired
  release();
  await sleep(500);
  assert.equal(refused, true, "premise: the migration write was refused");
  await bg.evalIn("ensureMigrated()");

  assert.equal(bg.store.stats && bg.store.stats.totals.interruptions, 12, "the 12 legacy blocks were never translated");
});

test("compensating a refused grant refunds repeat history when keys come back sorted", LIMIT, async () => {
  const bg = loadBackground({
    schemaVersion: Core.SCHEMA_VERSION,
    repeatFrictionEnabled: true,
    repeatHistory: { "ubereats.com": [Date.now() - MINUTE] }
  });
  sortedKeys(bg);
  const storage = orderedStorage(bg);
  await bg.evalIn("queueRefreshBlockingState()");
  fastTimers(bg);
  storage.hold((p) => "passes" in p);

  assert.equal((await grant(bg)).reason, "notConfirmed", "premise");
  storage.release();
  await sleep(300);

  assert.equal(bg.store.passes.length, 0, "premise: the pass was taken back");
  assert.deepEqual(Object.keys(bg.store.repeatHistory), ["ubereats.com"], "the refused pass still raises repeat friction");
});

test("ordered backend, hung write: End all passes is still answered", LIMIT, async () => {
  const bg = await started({});
  const storage = orderedStorage(bg);
  storage.hold((p) => "passes" in p);
  assert.equal((await grant(bg)).reason, "notConfirmed", "premise");

  const answer = await Promise.race([bg.evalIn("revokeAllPasses()"), sleep(2000).then(() => "no answer")]);
  storage.release();
  assert.notEqual(answer, "no answer");
});

// Guards that hold on 638889c4.

test("ordered backend, slow write: a refused grant leaves no pass and no ledger entry", LIMIT, async () => {
  const bg = await started({ passDailyLimit: 1 });
  const storage = orderedStorage(bg);
  storage.hold((p) => "passes" in p);
  assert.equal((await grant(bg)).reason, "notConfirmed");
  storage.release();
  await sleep(300);
  assert.equal(bg.store.passes.length, 0);
  assert.equal(bg.store.passLedger === undefined ? 0 : bg.store.passLedger.length, 0);
  bg.context.setTimeout = setTimeout;
  assert.equal((await grant(bg)).ok, true);
});

test("a site added while the migration is still reading is kept", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, customSites: ["old.example"] });
  fastTimers(bg);
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  let release;
  const gate = new Promise((done) => { release = done; });
  let gated = false;
  local.get = async (keys) => {
    const answer = copy(await real(keys));
    if (keys === null && !gated) {
      gated = true;
      await gate;
    }
    return answer;
  };
  await bg.evalIn("ensureMigrated()");
  bg.context.setTimeout = setTimeout;
  const added = bg.evalIn("addCustomSite({ domain: 'new.example' })");
  release();
  assert.equal((await added).ok, true);
  assert.equal(bg.store.customSites.map((s) => s.domain).join(), "old.example,new.example");
});
