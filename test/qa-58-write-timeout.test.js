"use strict";

// QA round 58: consequences of bounding storage writes with a timeout.
//
// A timed-out write is abandoned by the worker but may still land. Two models:
//   "late": the held set() is applied when released, after writes issued later
//           (the model that lets reads keep working while one set() hangs);
//   read delay: a read is answered from the moment it was issued, and resolves
//           later (an ordered backend under load).
// Worker timers of 5 s and more are shortened so the tests run quickly.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const LIMIT = { timeout: 30000 };
const MINUTE = 60 * 1000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(predicate) {
  const end = Date.now() + 10000;
  while (!predicate() && Date.now() < end) await sleep(10);
  return predicate();
}

const blocks = (bg, host) => bg.rules().some((rule) => (rule.condition.requestDomains || []).includes(host));
const fastTimers = (bg) => {
  bg.context.setTimeout = (fn, ms) => setTimeout(fn, ms >= 5000 ? 40 : ms);
};

/** Holds the first matching set(); release() applies it then, with onChanged. */
function holdWrite(bg, match) {
  const local = bg.context.chrome.storage.local;
  const real = local.set;
  const held = { count: 0, release: async () => {} };
  local.set = (payload) => {
    if (held.count > 0 || !match(payload)) return real(payload);
    held.count += 1;
    const copy = JSON.parse(JSON.stringify(payload));
    return new Promise((done) => {
      held.release = async () => {
        await bg.changeStorage(copy);
        done();
        await sleep(100);
      };
    });
  };
  return held;
}

const sitePass = (target, lengthMs) => {
  const createdAt = Date.now() - 1000;
  const pass = Core.createPass({ presetId: "site10", target, minutes: 10, now: createdAt });
  return { ...pass, expiresAt: createdAt + lengthMs };
};

async function started(store) {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, ...store });
  await bg.evalIn("queueRefreshBlockingState()");
  fastTimers(bg);
  return bg;
}

const doordashKey = (bg) =>
  bg.evalIn("DELIVERY_SITES.concat(FAST_FOOD_SITES).find((s) => (s.domain || s.match) === 'doordash.com').key");

const grant = (bg) => bg.evalIn(`grantPass({ site: ${JSON.stringify(doordashKey(bg))}, presetId: "site10" })`);

test("late write: a stale prune cannot bring back a pass after End all passes reported ok", LIMIT, async () => {
  const dead = sitePass("ubereats.com", 500); // already expired
  const live = sitePass("doordash.com", 10 * MINUTE);
  const bg = await started({ passes: [live] });
  const held = holdWrite(bg, (p) => "passes" in p);

  bg.store.passes = [live, dead];
  const refresh = bg.evalIn("queueRefreshBlockingState()");
  assert.ok(await until(() => held.count === 1), "premise: the prune write is pending");
  await refresh;

  const ended = await bg.evalIn("revokeAllPasses()");
  assert.equal(ended.ok, true, "premise: the user was told the passes ended");

  await held.release();
  assert.ok(blocks(bg, "doordash.com"), "the ended pass opens the site again");
});

test("late write: a custom site reported saved is not erased by an earlier timed-out add", LIMIT, async () => {
  const bg = await started({});
  const held = holdWrite(bg, (p) => "customSites" in p);

  await assert.rejects(bg.evalIn("addCustomSite({ domain: 'first.example' })"), /timed out/);
  const second = await bg.evalIn("addCustomSite({ domain: 'second.example' })");
  assert.equal(second.ok, true, "premise: the second add was reported saved");

  await held.release();
  const domains = bg.store.customSites.map((s) => s.domain);
  assert.ok(domains.includes("second.example"), `saved site lost, stored: ${domains}`);
});

test("a pass refused as notConfirmed does not use up the daily limit", LIMIT, async () => {
  const bg = await started({ passDailyLimit: 1 });
  const held = holdWrite(bg, (p) => "passes" in p);

  const first = await grant(bg);
  assert.equal(first.reason, "notConfirmed", "premise");
  await held.release();

  const second = await grant(bg);
  assert.equal(second.ok, true, `the user got no pass and is now refused: ${second.reason}`);
});

test("a refused re-grant does not remove the live pass it would have replaced", LIMIT, async () => {
  const bg = await started({});
  assert.equal((await grant(bg)).ok, true, "premise: a live pass");
  await sleep(20);
  const held = holdWrite(bg, (p) => "passes" in p);

  assert.equal((await grant(bg)).reason, "notConfirmed", "premise");
  await held.release();

  assert.equal(blocks(bg, "doordash.com"), false, "the earlier, still valid pass is gone");
});

test("a pass refused as notConfirmed opens nothing after a worker restart", LIMIT, async () => {
  const bg = await started({});
  const held = holdWrite(bg, (p) => "passes" in p);
  let payload;
  const real = bg.context.chrome.storage.local.set;
  bg.context.chrome.storage.local.set = (p) => {
    if ("passes" in p && !payload) payload = JSON.parse(JSON.stringify(p));
    return real(p);
  };

  assert.equal((await grant(bg)).reason, "notConfirmed", "premise");
  assert.equal(held.count, 1);

  // The write lands after this worker is gone.
  const next = await started({ ...bg.store, ...payload });
  assert.ok(blocks(next, "doordash.com"), "the refused pass opens the site");
});

test("an unconfirmed End all passes still blocks (tightening fails closed)", LIMIT, async () => {
  const bg = await started({ passes: [sitePass("doordash.com", 10 * MINUTE)] });
  const held = holdWrite(bg, (p) => "passes" in p);

  const ended = await bg.evalIn("revokeAllPasses()");
  assert.equal(ended.reason, "notConfirmed", "premise");
  assert.equal(held.count, 1);
  await bg.evalIn("queueRefreshBlockingState()");

  assert.ok(blocks(bg, "doordash.com"), "the user ended the pass, yet the site stays open");
});

test("read delay: the migration retry does not overwrite a site added while it was reading", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, customSites: ["old.example"] });
  fastTimers(bg);
  const local = bg.context.chrome.storage.local;
  const realGet = local.get;
  let fullReads = 0;
  let release;
  const gate = new Promise((done) => { release = done; });
  local.get = async (keys) => {
    const answer = JSON.parse(JSON.stringify(await realGet(keys)));
    if (keys === null && (fullReads += 1) === 2) await gate;
    return answer;
  };
  const held = holdWrite(bg, (p) => Core.SCHEMA_KEY in p);

  await bg.evalIn("ensureMigrated()");
  assert.equal(held.count, 1, "premise: the first migration write is pending");
  assert.ok(await until(() => fullReads === 2), "premise: the retry is reading");

  const added = await bg.evalIn("addCustomSite({ domain: 'new.example' })");
  assert.equal(added.ok, true, "premise: the add was reported saved");
  release();
  assert.ok(await until(() => Core.SCHEMA_KEY in bg.store), "premise: the retry wrote");

  const domains = bg.store.customSites.map((s) => (s && s.domain) || s);
  assert.ok(domains.includes("new.example"), `saved site lost, stored: ${domains}`);
});
