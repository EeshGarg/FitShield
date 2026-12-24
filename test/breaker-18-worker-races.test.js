"use strict";
/**
 * Breaker round 18: the worker's concurrency and long-running state.
 *
 * Drives the REAL background.js (see helpers/background-harness.js) through
 * racing messages and storage changes, alarm edge cases, a restart between a
 * storage write and the rule update, the statistics counters, and a storage
 * area that rejects writes with QUOTA_BYTES.
 *
 * Held invariants are plain tests. A confirmed defect asserts the CORRECT
 * behaviour and is marked { todo } with its file:line, so it stays visible
 * without turning the suite red. Delays use a seeded PRNG; the seed is part of
 * every failure message.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const SEED = 0x18b7e5;
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FULL = 2500; // rules installed for the default profile
const siteOf = (rule) => new URL(rule.action.redirect.url).searchParams.get("site");
const tokenOf = (rule) => new URL(rule.action.redirect.url).searchParams.get("k");
const aged = (passes) =>
  passes.map((p) => ({ ...p, createdAt: Date.now() - 700000, expiresAt: Date.now() - 1000 }));

async function boot(store, options) {
  const bg = loadBackground(store || {}, options);
  await bg.evalIn("queueRefreshBlockingState()");
  return bg;
}

/** Make the browser's rule calls take real (seeded) time, and record overlap. */
function slowDnr(bg, rng, maxDelay) {
  const dnr = bg.context.chrome.declarativeNetRequest;
  const realGet = dnr.getDynamicRules;
  const realUpdate = dnr.updateDynamicRules;
  const stats = { gets: 0, updates: 0, updatesInFlight: 0, maxUpdatesInFlight: 0, getDuringUpdate: 0 };
  const delay = () => Math.floor(rng() * (maxDelay || 6));

  dnr.getDynamicRules = (cb) => {
    stats.gets += 1;
    if (stats.updatesInFlight > 0) stats.getDuringUpdate += 1;
    setTimeout(() => realGet(cb), delay());
  };
  dnr.updateDynamicRules = (config, cb) => {
    stats.updates += 1;
    stats.updatesInFlight += 1;
    stats.maxUpdatesInFlight = Math.max(stats.maxUpdatesInFlight, stats.updatesInFlight);
    setTimeout(() => {
      realUpdate(config, () => {
        stats.updatesInFlight -= 1;
        cb();
      });
    }, delay());
  };
  return stats;
}

async function settled(bg) {
  for (let i = 0; i < 5; i += 1) {
    await bg.evalIn("refreshChain").catch(() => {});
    await bg.evalIn("passChain").catch(() => {});
    await bg.evalIn("statsChain").catch(() => {});
  }
}

const fire = (bg, name, extra) => bg.listeners.alarm({ name, ...(extra || {}) });

// ---------------------------------------------------------------------------
// 1. Concurrent messages
// ---------------------------------------------------------------------------

test(`toggle storm: 50 alternating enable/disable end in the LAST state with matching rules (seed ${SEED})`, async () => {
  for (const lastOn of [true, false]) {
    const rng = prng(SEED + (lastOn ? 1 : 2));
    const bg = await boot({});
    const stats = slowDnr(bg, rng, 6);
    const calls = [];

    for (let i = 0; i < 50; i += 1) {
      // alternate, with call 49 being `lastOn`
      const value = i % 2 === 0 ? !lastOn : lastOn;
      calls.push(bg.changeStorage({ enabled: value }));
      if (rng() < 0.4) await sleep(Math.floor(rng() * 4));
    }
    await Promise.all(calls);
    await settled(bg);

    assert.equal(bg.store.enabled, lastOn, `seed ${SEED}`);
    assert.equal(bg.rules().length, lastOn ? FULL : 0, `rules must match the last toggle (seed ${SEED}, lastOn ${lastOn})`);
    assert.equal(stats.maxUpdatesInFlight, 1, "rule updates never overlap");
    assert.equal(stats.getDuringUpdate, 0, "no getDynamicRules starts while an update is in flight");
    if (lastOn) {
      assert.equal(new Set(bg.rules().map(tokenOf)).size, 1, "every installed rule carries one block-page token");
    }
  }
});

test("two settings writes racing with a rule refresh: the final rules reflect both writes", async () => {
  const rng = prng(SEED + 3);
  const bg = await boot({});
  slowDnr(bg, rng, 8);

  const inFlight = bg.evalIn("queueRefreshBlockingState()");
  await sleep(1);
  const a = bg.changeStorage({ deliverySitesEnabled: false });
  await sleep(2);
  const b = bg.changeStorage({ fastFoodSitesEnabled: false });
  await Promise.all([inFlight, a, b]);
  await settled(bg);

  assert.equal(bg.rules().length, 0, `both groups switched off, nothing may stay installed (seed ${SEED + 3})`);
});

test("queued refreshes never interleave getDynamicRules and updateDynamicRules", async () => {
  const rng = prng(SEED + 4);
  const bg = await boot({});
  const stats = slowDnr(bg, rng, 8);

  const jobs = [];
  for (let i = 0; i < 12; i += 1) {
    jobs.push(bg.changeStorage({ deliverySitesEnabled: i % 2 === 1 }));
    await sleep(Math.floor(rng() * 3));
  }
  await Promise.all(jobs);
  await settled(bg);

  assert.equal(stats.maxUpdatesInFlight, 1);
  assert.equal(stats.getDuringUpdate, 0);
  const fresh = await boot({ deliverySitesEnabled: true });
  assert.equal(bg.rules().length, fresh.rules().length, "final rules equal a clean boot with the last setting");
});

test("grantPass arriving during refreshRules: the pass is stored and the final rules exclude its domain", async () => {
  const rng = prng(SEED + 5);
  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  const stats = slowDnr(bg, rng, 10);

  const refresh = bg.changeStorage({ enabled: true, timerSeconds: 45 });
  await sleep(2);
  const grant = bg.message({ type: "grantPass", site: key, presetId: "site10" });
  const [, granted] = await Promise.all([refresh, grant]);
  await settled(bg);

  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(bg.store.passes.length, 1, "the pass survives the concurrent refresh");
  assert.ok(bg.rules().length > 0 && bg.rules().length < FULL, "the covered domain's rules are gone, the rest stay");
  assert.ok(!bg.rules().some((rule) => siteOf(rule) === key), "the granted site is not redirected");
  assert.equal(bg.alarms().temporaryPassExpired.when, granted.expiresAt);
  assert.equal(stats.maxUpdatesInFlight, 1);
});

test("a revoke racing a grant leaves no pass and rules that redirect the site again", async () => {
  for (let round = 0; round < 6; round += 1) {
    const rng = prng(SEED + 10 + round);
    const bg = await boot({});
    const key = siteOf(bg.rules()[0]);
    slowDnr(bg, rng, 6);

    const grant = bg.message({ type: "grantPass", site: key, presetId: "site10" });
    await sleep(Math.floor(rng() * 4));
    const revoke = bg.message({ type: "revokeAllPasses" });
    await Promise.all([grant, revoke]);
    await settled(bg);

    assert.equal(bg.store.passes.length, 0, `round ${round}: End all passes must win`);
    assert.equal(bg.rules().length, FULL, `round ${round}: rules restored`);
    assert.equal(bg.alarms().temporaryPassExpired, undefined, `round ${round}: no alarm for a dead pass`);
  }
});

test("50 simultaneous grants for one brand store 50 distinct passes", async () => {
  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  const results = await Promise.all(
    Array.from({ length: 50 }, () => bg.message({ type: "grantPass", site: key, presetId: "site10" }))
  );
  await settled(bg);
  assert.equal(results.filter((r) => r.ok && r.granted).length, 50);
  assert.equal(bg.store.passes.length, 50, "no lost update");
  assert.equal(new Set(bg.store.passes.map((p) => p.id)).size, 50, "pass ids are unique");
  assert.equal(bg.store.stats.totals.passesUsed, 50);
});

// ---------------------------------------------------------------------------
// 2. Alarms
// ---------------------------------------------------------------------------

async function withPass(extra) {
  const bg = await boot(extra || {});
  const key = siteOf(bg.rules()[0]);
  const granted = await bg.message({ type: "grantPass", site: key, presetId: "site10" });
  await settled(bg);
  return { bg, key, granted };
}

test("pass alarm firing EARLY keeps the pass and re-arms for the real expiry", async () => {
  const { bg, key, granted } = await withPass();
  const before = bg.rules().length;
  await fire(bg, "temporaryPassExpired", { scheduledTime: Date.now() - 600000 });
  await settled(bg);
  assert.equal(bg.store.passes.length, 1);
  assert.equal(bg.rules().length, before);
  assert.ok(!bg.rules().some((rule) => siteOf(rule) === key));
  assert.equal(bg.alarms().temporaryPassExpired.when, granted.expiresAt);
});

test("pass alarm firing LATE restores rules and prunes the pass", async () => {
  const { bg, key } = await withPass();
  bg.store.passes = aged(bg.store.passes);
  await fire(bg, "temporaryPassExpired", { scheduledTime: Date.now() - 100000 });
  await settled(bg);
  assert.equal(bg.rules().length, FULL);
  assert.ok(bg.rules().some((rule) => siteOf(rule) === key), "site redirected again");
  assert.equal(bg.store.passes.length, 0, "expired pass pruned from storage");
  assert.equal(bg.alarms().temporaryPassExpired, undefined);
});

test("pass alarm firing twice, and 20 times at once, is idempotent", async () => {
  const { bg } = await withPass();
  bg.store.passes = aged(bg.store.passes);
  await Promise.all(Array.from({ length: 20 }, () => fire(bg, "temporaryPassExpired")));
  await settled(bg);
  await fire(bg, "temporaryPassExpired");
  await settled(bg);
  assert.equal(bg.rules().length, FULL);
  assert.equal(bg.store.passes.length, 0);
});

test("pass alarm after the pass was revoked is harmless and writes no rules", async () => {
  const { bg } = await withPass();
  await bg.message({ type: "revokeAllPasses" });
  await settled(bg);
  const writes = bg.ruleWrites();
  await fire(bg, "temporaryPassExpired");
  await settled(bg);
  assert.equal(bg.rules().length, FULL);
  assert.equal(bg.store.passes.length, 0);
  assert.equal(bg.ruleWrites(), writes, "nothing changed, so no rule rewrite");
  assert.equal(bg.alarms().temporaryPassExpired, undefined);
});

test("alarms with unknown or colliding names do not trigger a refresh", async () => {
  const bg = await boot({});
  const calls = bg.updateCalls().length;
  const reads = bg.fetchCount();
  const names = ["", "temporaryPassExpired ", "TEMPORARYPASSEXPIRED", "__proto__", "constructor", "toString", "scheduleBoundaryReached2", "x".repeat(10000)];
  for (const name of names) await fire(bg, name);
  await settled(bg);
  assert.equal(bg.updateCalls().length, calls);
  assert.equal(bg.fetchCount(), reads);
  assert.deepEqual(Object.keys(bg.alarms()), ["fitshieldSafetyRefresh"]);
});

test("an alarm whose scheduledTime is in the past or absurd still just refreshes", async () => {
  const bg = await boot({});
  for (const scheduledTime of [0, -1, 1, NaN, Infinity, 8.64e15, "yesterday", null]) {
    await fire(bg, "fitshieldSafetyRefresh", { scheduledTime });
  }
  await settled(bg);
  assert.equal(bg.rules().length, FULL);
});

test("the safety alarm reinstalls rules the browser dropped behind the worker's back",
  { todo: "breaker-18: extension/background.js:661-664 updateDynamicRules returns early when the new rule signature equals the cached one without asking the browser, so if the installed rules vanished (profile repair, another writer, browser reset) every refresh and the safety alarm see 'already installed' and blocking stays off until the worker restarts" },
  async () => {
  const bg = await boot({});
  bg.context.chrome.declarativeNetRequest._rules = [];
  await fire(bg, "fitshieldSafetyRefresh");
  await settled(bg);
  assert.equal(bg.rules().length, FULL, "the signature cache must not make the worker believe old rules persist");
  });

test("alarms.clear/create returning no promise (callback-style API) do not break the refresh", async () => {
  const bg = loadBackground({});
  bg.context.chrome.alarms.clear = () => undefined;
  bg.context.chrome.alarms.create = (name, config) => { bg.context.chrome.alarms._set[name] = config; };
  await bg.evalIn("queueRefreshBlockingState()");
  assert.equal(bg.rules().length, FULL);
  assert.ok(bg.alarms().fitshieldSafetyRefresh);
});

test("alarms.create rejecting after the rules are installed does not undo or hide the rules", async () => {
  const bg = loadBackground({});
  bg.context.chrome.alarms.create = async () => { throw new Error("alarms unavailable"); };
  await bg.evalIn("queueRefreshBlockingState()").catch(() => {});
  assert.equal(bg.rules().length, FULL, "blocking is on even if re-arming failed");
  const state = await bg.message({ type: "getBlockState" });
  assert.equal(state.ok, true, "the UI still gets a state");
  bg.context.chrome.alarms.create = async (name, config) => { bg.context.chrome.alarms._set[name] = config; };
  await bg.changeStorage({ enabled: false });
  assert.equal(bg.rules().length, 0, "the chain is not poisoned");
});

test("a schedule boundary alarm after a worker restart is re-armed in the future", async () => {
  const pad = (n) => String(n).padStart(2, "0");
  const hm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const store = { scheduleEnabled: true, scheduleStart: hm(Date.now() - 3600000), scheduleEnd: hm(Date.now() + 3600000) };
  const bg1 = await boot(store);
  const first = bg1.alarms().scheduleBoundaryReached;
  assert.ok(first && first.when > Date.now(), "armed before the restart");

  const bg2 = loadBackground({ ...bg1.store });
  assert.equal(bg2.rules().length, 0, "fresh worker has not run yet");
  await fire(bg2, "scheduleBoundaryReached");
  await settled(bg2);
  assert.ok(bg2.alarms().scheduleBoundaryReached.when > Date.now(), "boundary re-armed ahead of now");
  assert.equal(bg2.rules().length, FULL, "inside the window, the first alarm after restart installs the rules");
});

// ---------------------------------------------------------------------------
// 3. Restart mid-operation
// ---------------------------------------------------------------------------

test("killed between the storage write and the rule update: first message sees storage truth, safety alarm converges", async () => {
  const bg1 = await boot({});
  assert.equal(bg1.rules().length, FULL);
  bg1.store.enabled = false; // storage committed, worker died before the onChanged work

  const bg2 = loadBackground({ ...bg1.store });
  bg2.context.chrome.declarativeNetRequest._rules = bg1.rules(); // the browser kept the old rules
  const state = await bg2.message({ type: "getBlockState" });
  assert.equal(state.enabled, false, "UI reflects the stored switch");

  await fire(bg2, "fitshieldSafetyRefresh");
  await settled(bg2);
  assert.equal(bg2.rules().length, 0, "rules converge to the stored state");
});

test("killed after a pass write but before the rules: the pass is visible and the next refresh honours it", async () => {
  const bg1 = await boot({});
  const key = siteOf(bg1.rules()[0]);
  const now = Date.now();
  const target = bg1.rules()[0].condition.requestDomains[0].replace(/\.$/, "");
  bg1.store.passes = [{ id: "p-restart", preset: "site10", scope: "site", target, createdAt: now, expiresAt: now + 600000, maxDurationMs: 600000, tabId: null }];

  const bg2 = loadBackground({ ...bg1.store });
  bg2.context.chrome.declarativeNetRequest._rules = bg1.rules();
  const state = await bg2.message({ type: "getBlockState" });
  assert.equal(state.passes.length, 1, "the surviving pass is visible to the first message");

  await fire(bg2, "fitshieldSafetyRefresh");
  await settled(bg2);
  assert.ok(bg2.rules().length < FULL, "the pass now covers its domain");
  assert.ok(!bg2.rules().some((rule) => siteOf(rule) === key));
});

test("restart with a corrupt pass list does not stop blocking", async () => {
  const bad = ["oops", 5, { a: 1 }, [null, 1, "x", { expiresAt: "soon" }, { expiresAt: NaN }, { id: "z" }], [[]]];
  for (const passes of bad) {
    const bg = await boot({ passes });
    assert.equal(bg.rules().length, FULL, `passes=${JSON.stringify(passes)}`);
  }
});

test("a rejected rule update does not poison later refreshes", async () => {
  let reject = true;
  const bg = loadBackground({}, { rejectUpdate: () => (reject ? "internal error" : undefined) });
  await bg.evalIn("queueRefreshBlockingState()").catch(() => {});
  assert.equal(bg.rules().length, 0);
  reject = false;
  await bg.changeStorage({ timerSeconds: 30 }).catch(() => {});
  await bg.changeStorage({ enabled: true });
  assert.equal(bg.rules().length, FULL, "after the browser recovers the next change installs rules");
});

// ---------------------------------------------------------------------------
// 4. Stats and events
// ---------------------------------------------------------------------------

test("200 concurrent recordInterruption/recordLeft messages lose no update", async () => {
  const bg = await boot({});
  await Promise.all(Array.from({ length: 200 }, (_, i) => bg.message({ type: i % 2 ? "recordInterruption" : "recordLeft" })));
  assert.equal(bg.store.stats.totals.interruptions, 100);
  assert.equal(bg.store.stats.totals.left, 100);
  assert.equal(bg.store.stats.history.reduce((n, d) => n + d.interruptions + d.left, 0), 200);
});

test("concurrent recordBlockedBrand for one brand counts every block in all three maps", async () => {
  const bg = await boot({});
  const meta = { domain: "example-brand.com", category: "delivery", countries: ["us", "ca"] };
  await Promise.all(Array.from({ length: 80 }, () => bg.message({ type: "recordBlockedBrand", meta })));
  assert.equal(bg.store.blockedByDomain["example-brand.com"], 80);
  assert.equal(bg.store.blockedByCategory.delivery, 80);
  assert.equal(bg.store.blockedByCountry.US, 80);
  assert.equal(bg.store.blockedByCountry.CA, undefined, "only the primary market counts");
});

test("stats and grants interleaved keep their own counters exact", async () => {
  const rng = prng(SEED + 20);
  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  const jobs = [];
  let grants = 0;
  for (let i = 0; i < 60; i += 1) {
    if (rng() < 0.3) { grants += 1; jobs.push(bg.message({ type: "grantPass", site: key, presetId: "site10" })); }
    else jobs.push(bg.message({ type: "recordInterruption" }));
    if (rng() < 0.3) await sleep(1);
  }
  await Promise.all(jobs);
  await settled(bg);
  assert.equal(bg.store.stats.totals.passesUsed, grants, `seed ${SEED + 20}`);
  assert.equal(bg.store.stats.totals.continued, grants);
  assert.equal(bg.store.stats.totals.interruptions, 60 - grants);
});

test("day rollover across DST: every local day gets exactly its own events in every month", () => {
  // Local-time constructors, so this holds in any timezone (and exercises DST where the runner has one).
  for (let m = 0; m < 12; m += 1) {
    let stats;
    for (let day = 1; day <= 31; day += 1) {
      const d = new Date(2026, m, day, 0, 30);
      if (d.getMonth() !== m) break;
      stats = Core.applyStatEvent(stats, "left", d.getTime());
      stats = Core.applyStatEvent(stats, "left", new Date(2026, m, day, 23, 30).getTime());
    }
    const days = stats.history.map((e) => e.day);
    assert.equal(new Set(days).size, days.length, `month ${m}: no duplicate day rows`);
    assert.ok(stats.history.every((e) => e.left === 2), `month ${m}: each local day got exactly its two events`);
  }
});

test("a clock stepped one hour back inside the same day does not create a second row", () => {
  const a = new Date(2026, 9, 10, 15, 0).getTime();
  let stats = Core.applyStatEvent(undefined, "interruptions", a);
  stats = Core.applyStatEvent(stats, "interruptions", a - 3600000);
  assert.equal(stats.history.length, 1);
  assert.equal(stats.history[0].interruptions, 2);
});

test("a clock jump backwards by a day gets its own row and totals still add up", () => {
  const a = new Date(2026, 9, 10, 12, 0).getTime();
  let stats = Core.applyStatEvent(undefined, "left", a);
  stats = Core.applyStatEvent(stats, "left", a - 86400000);
  assert.equal(stats.totals.left, 2);
  assert.equal(stats.history.length, 2);
});

test("a clock jumped far back never evicts the user's real recent days from a full history",
  { todo: "breaker-18: extension/fitshield-core.js:1455-1463 applyStatEvent pushes the new row last and slices from the END, so an event dated before the 70-day window drops the OLDEST REAL day and keeps the bogus ancient row" },
  () => {
    const day = (n) => new Date(2026, 5, 1 + n, 12).getTime();
    let stats;
    for (let i = 0; i < 70; i += 1) stats = Core.applyStatEvent(stats, "left", day(i));
    const firstReal = stats.history[0].day;
    const after = Core.applyStatEvent(stats, "left", day(-200));
    assert.ok(after.history.some((e) => e.day === firstReal), "the oldest real day must survive a bogus ancient event");
    assert.equal(after.history.length, 70);
  });

test("history stays capped over a long random walk of days (seed printed)", () => {
  const rng = prng(SEED + 30);
  let stats;
  for (let i = 0; i < 3000; i += 1) {
    const jitter = Math.floor((rng() - 0.3) * 5);
    stats = Core.applyStatEvent(stats, "left", new Date(2026, 0, 1 + Math.floor(i / 3) + jitter, 12).getTime());
    assert.ok(stats.history.length <= 70, `seed ${SEED + 30} step ${i}`);
  }
  assert.equal(stats.totals.left, 3000);
});

test("corrupt stored totals are normalised: negative, NaN, string, array, object, Infinity", async () => {
  for (const bad of [-5, NaN, "7", "abc", [], {}, null, true, -Infinity, Infinity]) {
    const bg = await boot({ stats: { totals: { interruptions: bad, left: bad }, history: [{ day: "2026-01-01", interruptions: bad }] } });
    const res = await bg.message({ type: "recordInterruption" });
    assert.equal(res.ok, true, `bad=${String(bad)}`);
    const t = bg.store.stats.totals;
    assert.ok(Number.isInteger(t.interruptions) && t.interruptions >= 1 && t.interruptions <= 8, `bad=${String(bad)} -> ${t.interruptions}`);
    assert.ok(Number.isInteger(t.left) && t.left >= 0);
  }
});

test("a non-object stats value is replaced by a fresh object, not crashed on", async () => {
  for (const bad of ["x", 5, [1, 2], true]) {
    const bg = await boot({ stats: bad });
    const res = await bg.message({ type: "recordLeft" });
    assert.equal(res.ok, true, `stats=${JSON.stringify(bad)}`);
    assert.equal(bg.store.stats.totals.left, 1);
  }
});

test("a 1e308 counter stays finite and serialisable and does not poison other counters", async () => {
  const bg = await boot({ stats: { totals: { interruptions: 1e308, left: 3 }, history: [] } });
  await bg.message({ type: "recordInterruption" });
  await bg.message({ type: "recordLeft" });
  const t = bg.store.stats.totals;
  assert.ok(Number.isFinite(t.interruptions));
  assert.equal(JSON.parse(JSON.stringify(t)).interruptions, t.interruptions, "survives JSON (what storage does)");
  assert.equal(t.left, 4);
});

test("a counter at 2^53 does not silently stop counting",
  { todo: "breaker-18: extension/fitshield-core.js:1396,1453 totals are floored but never capped; at 2^53 `+= 1` is a no-op, so the lifetime counter freezes while history keeps counting" },
  async () => {
    const bg = await boot({ stats: { totals: { interruptions: 2 ** 53 }, history: [] } });
    await bg.message({ type: "recordInterruption" });
    const t = bg.store.stats.totals.interruptions;
    assert.ok(t !== 2 ** 53 || t <= 1e9, "either a sane cap is applied or the count moves");
  });

test("a negative stored per-domain count is repaired, not carried (-5 + 1 must not be -4)",
  { todo: "breaker-18: extension/background.js:1255-1264 incrementCount adds to a stored negative (Number(-5)||0 stays -5), so a corrupt count yields -4 and the brand reads as zero blocks" },
  async () => {
    const bg = await boot({ blockedByDomain: { "a.com": -5 } });
    await bg.message({ type: "recordBlockedBrand", meta: { domain: "a.com" } });
    assert.equal(bg.store.blockedByDomain["a.com"], 1);
  });

test("an Infinity stored per-domain count does not become null in storage",
  { todo: "breaker-18: extension/background.js:1255-1264 incrementCount keeps Infinity (Number(Infinity)||0 is Infinity); JSON turns it into null on disk, so the count is lost on the next read" },
  async () => {
    const bg = await boot({ blockedByDomain: { "b.com": Infinity } });
    await bg.message({ type: "recordBlockedBrand", meta: { domain: "b.com" } });
    assert.ok(Number.isFinite(bg.store.blockedByDomain["b.com"]));
  });

test("string, NaN and object stored per-domain counts recover to a clean integer", async () => {
  const bg = await boot({ blockedByDomain: { "s.com": "7", "n.com": NaN, "t.com": "abc", "o.com": {} } });
  for (const d of ["s.com", "n.com", "t.com", "o.com"]) await bg.message({ type: "recordBlockedBrand", meta: { domain: d } });
  assert.equal(bg.store.blockedByDomain["s.com"], 8);
  for (const d of ["n.com", "t.com", "o.com"]) assert.equal(bg.store.blockedByDomain[d], 1, d);
});

test("prototype-pollution keys in meta or stored maps never reach Object.prototype", async () => {
  const bg = await boot({ blockedByDomain: JSON.parse('{"__proto__":{"polluted":1},"constructor":5}') });
  for (const domain of ["__proto__", "constructor", "prototype", "toString"]) {
    await bg.message({ type: "recordBlockedBrand", meta: { domain, category: domain, countries: [domain] } });
  }
  assert.equal({}.polluted, undefined);
  assert.equal(bg.evalIn("({}).polluted"), undefined, "the worker realm is clean too");
  assert.equal(bg.store.blockedByDomain.polluted, undefined, "an inherited value was not copied in");
});

test("stat history is bounded at 70 rows after 400 distinct days; storage stays small after 30 grants", async () => {
  let stats;
  for (let i = 0; i < 400; i += 1) stats = Core.applyStatEvent(stats, "left", new Date(2025, 0, 1 + i, 12).getTime());
  assert.equal(stats.history.length, 70);

  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  for (let i = 0; i < 30; i += 1) await bg.message({ type: "grantPass", site: key, presetId: "site10" });
  assert.ok(JSON.stringify(bg.store).length < 200000, "storage after 30 grants stays small");
});

test("blockedByDomain stays bounded when a block page reports many distinct brands",
  { todo: "breaker-18: extension/background.js:1255-1264,1352-1356 incrementCount has no key cap on write (the reader slices to 2000 at fitshield-core.js:1409), so every distinct domain reported is stored forever and the map is rewritten whole on each block" },
  async () => {
    const bg = await boot({});
    for (let i = 0; i < 2600; i += 1) {
      await bg.message({ type: "recordBlockedBrand", meta: { domain: `brand${i}.example.com` } });
    }
    assert.ok(Object.keys(bg.store.blockedByDomain).length <= 2000, `stored ${Object.keys(bg.store.blockedByDomain).length} keys`);
  });

// ---------------------------------------------------------------------------
// 5. Storage quota
// ---------------------------------------------------------------------------

function quota(bg, only) {
  const local = bg.context.chrome.storage.local;
  const real = local.set;
  const state = { rejected: 0, on: true };
  local.set = async (obj) => {
    if (state.on && (!only || Object.keys(obj).some((k) => only.includes(k)))) {
      state.rejected += 1;
      throw new Error("QUOTA_BYTES quota exceeded");
    }
    return real(obj);
  };
  return state;
}

test("quota: every counter path reports the failure and leaves storage untouched", async () => {
  const bg = await boot({});
  const q = quota(bg);
  const snapshot = JSON.stringify(bg.store);
  for (const payload of [
    { type: "recordInterruption" },
    { type: "recordLeft" },
    { type: "recordBlockedBrand", meta: { domain: "a.com", category: "delivery", countries: ["US"] } },
    { type: "revokeAllPasses" },
    { type: "setPassLimits", passDailyLimit: 3, passCooldownMinutes: 5 }
  ]) {
    const res = await bg.message(payload);
    assert.equal(res.ok, false, `${payload.type} must say it failed, got ${JSON.stringify(res)}`);
  }
  assert.ok(q.rejected >= 4);
  assert.equal(JSON.stringify(bg.store), snapshot, "a rejected write changes nothing");
});

test("quota: after space is freed the SAME worker counts again (no stuck chain)", async () => {
  const bg = await boot({});
  const q = quota(bg);
  for (let i = 0; i < 5; i += 1) await bg.message({ type: "recordInterruption" });
  q.on = false;
  const res = await bg.message({ type: "recordInterruption" });
  assert.equal(res.ok, true);
  assert.equal(bg.store.stats.totals.interruptions, 1, "failed writes were not half-applied");
  await bg.message({ type: "revokeAllPasses" });
  assert.equal(bg.rules().length, FULL);
});

test("quota: a grant whose pass write is rejected is reported as failed and stores nothing", async () => {
  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  const q = quota(bg, ["passes"]);
  const res = await bg.message({ type: "grantPass", site: key, presetId: "site10" });
  assert.equal(res.ok, false);
  assert.ok(q.rejected >= 1);
  assert.equal((bg.store.passes || []).length, 0);
  assert.equal(bg.rules().length, FULL, "the site stays blocked");
  assert.equal(bg.alarms().temporaryPassExpired, undefined);
});

test("quota: a grant whose pass is stored but whose stats write is rejected must not report failure",
  { todo: "breaker-18: extension/background.js:1633-1635 grantPass awaits recordEvent('passesUsed') AFTER the pass is committed; a quota error there rejects grantPass, so the page shows an error (and the user retries, stacking passes) while the pass is already live and the rules already open" },
  async () => {
    const bg = await boot({});
    const key = siteOf(bg.rules()[0]);
    quota(bg, ["stats"]);
    const res = await bg.message({ type: "grantPass", site: key, presetId: "site10" });
    const stored = (bg.store.passes || []).length;
    assert.ok(res.ok === true || stored === 0, `ok=${res.ok} but ${stored} live pass(es) stored`);
  });

test("quota: a full disk does not stop rules being installed or cleared (repeat-history prune write fails)",
  { todo: "breaker-18: extension/background.js:824,777 refreshBlockingState awaits pruneStoredRepeatHistory (a storage.set) BEFORE updateDynamicRules and does not catch it, so with the storage quota exhausted and a stale repeatHistory row on disk every refresh rejects: rules are neither installed at startup nor removed when a schedule window ends" },
  async () => {
  const old = { "old-brand.com": [Date.now() - 365 * 86400000] };
  for (const enabled of [true, false]) {
    const bg = loadBackground({ enabled, repeatHistory: old });
    const q = quota(bg);
    await bg.evalIn("queueRefreshBlockingState()").catch(() => {});
    assert.equal(bg.rules().length, enabled ? FULL : 0, `enabled=${enabled}: rules follow the switch (rejected ${q.rejected})`);
  }
  });

test("quota: a full disk does not stop an expired pass's site being blocked again (prune write fails)", async () => {
  const bg = await boot({});
  const key = siteOf(bg.rules()[0]);
  await bg.message({ type: "grantPass", site: key, presetId: "site10" });
  await settled(bg);
  quota(bg);
  bg.store.passes = aged(bg.store.passes);
  await fire(bg, "temporaryPassExpired");
  await settled(bg);
  assert.equal(bg.rules().length, FULL, "the site is blocked again even though the prune write failed");
});

test("quota: reads keep working while every write is rejected", async () => {
  const bg = await boot({});
  quota(bg);
  const before = (await bg.message({ type: "getBlockState" })).enabled;
  await bg.message({ type: "recordInterruption" });
  const after = (await bg.message({ type: "getBlockState" })).enabled;
  assert.equal(before, after);
  assert.equal(bg.rules().length, FULL);
});
