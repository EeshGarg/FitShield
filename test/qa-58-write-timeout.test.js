"use strict";

// QA round 58: consequences of bounding storage writes with a timeout.
//
// The caller stops waiting for a slow write; the write itself keeps its place in
// the chain and may still land. Two models:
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
  assert.equal(ended.reason, "notConfirmed");
  assert.ok(blocks(bg, "doordash.com"), "End all passes did not fail closed");

  await held.release();
  assert.equal(bg.store.passes.length, 0, "the ended pass is stored again");
  assert.ok(blocks(bg, "doordash.com"), "the ended pass opens the site again");
});

test("late write: a custom site reported saved is not erased by an earlier timed-out add", LIMIT, async () => {
  const bg = await started({});
  const held = holdWrite(bg, (p) => "customSites" in p);

  await assert.rejects(bg.evalIn("addCustomSite({ domain: 'first.example' })"), /timed out/);
  await assert.rejects(bg.evalIn("addCustomSite({ domain: 'second.example' })"), /timed out/);
  bg.context.setTimeout = setTimeout;
  const third = bg.evalIn("addCustomSite({ domain: 'third.example' })");
  await held.release();
  assert.equal((await third).ok, true);
  assert.equal(bg.store.customSites.map((s) => s.domain).join(), "first.example,third.example");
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
  await sleep(100);

  // The worker dies; the write lands; session storage outlives the worker.
  const session = JSON.parse(JSON.stringify(bg.context.chrome.storage.session._data));
  const next = loadBackground({ ...bg.store, ...payload });
  Object.assign(next.context.chrome.storage.session._data, session);
  await next.evalIn("queueRefreshBlockingState()");
  await sleep(100);

  assert.ok(blocks(next, "doordash.com"), "the refused pass opens the site");
  assert.equal(next.store.passes.length, 0, "the refused pass was not pruned");
  assert.equal(next.context.chrome.storage.session._data.hiddenPasses.length, 0, "the entry was not cleared");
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
  const held = holdWrite(bg, (p) => Core.SCHEMA_KEY in p);

  await bg.evalIn("ensureMigrated()");
  assert.equal(held.count, 1, "premise: the migration write is pending");
  await assert.rejects(bg.evalIn("addCustomSite({ domain: 'refused.example' })"), /timed out/);

  bg.context.setTimeout = setTimeout;
  const added = bg.evalIn("addCustomSite({ domain: 'new.example' })");
  await held.release();
  assert.equal((await added).ok, true);
  const domains = bg.store.customSites.map((s) => (s && s.domain) || s);
  assert.equal(domains.join(), "old.example,new.example");
});
