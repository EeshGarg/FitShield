"use strict";
/**
 * Breaker round 46: time boundaries that fall inside a refresh, a browser
 * restart with an "until I close this tab" pass, and the repeat-friction note at
 * the timer maximum. Real background.js and engine over the stubbed chrome.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60 * 1000;
const DOORDASH = "delivery-doordash-com";

/** A Date the test can move; installed in the worker's global. */
function makeClock(startMs) {
  const clock = { now: startMs };
  clock.Date = class extends Date {
    constructor(...a) { super(...(a.length ? a : [clock.now])); }
    static now() { return clock.now; }
  };
  return clock;
}

/**
 * Boot a worker on a movable clock. `during.fn` runs once, in the middle of the
 * next refresh (at its repeat-history read, after rules and schedule were
 * decided and before alarms are armed): the clock moving while a refresh runs.
 */
async function boot(store, startMs, options) {
  const during = { fn: null };
  const bg = loadBackground(store, {
    ...options,
    onStorageGet: (keys) => {
      if (during.fn && Array.isArray(keys) && keys.length === 1 && keys[0] === "repeatHistory") {
        const fn = during.fn;
        during.fn = null;
        fn();
      }
    }
  });
  const clock = makeClock(startMs);
  bg.context.Date = clock.Date;
  const refresh = async () => { bg.listeners.alarm({ name: "fitshieldSafetyRefresh" }); await sleep(10); await bg.evalIn("refreshChain"); };
  await refresh();
  await sleep(200);
  await refresh();
  return { bg, clock, during, refresh };
}

test("breaker-46: an all-sites pass ending while a refresh runs must not leave blocking off with no alarm", async () => {
  const start = new Date(2026, 5, 10, 12, 0, 0).getTime();
  const end = start + 30 * MIN;
  const pass = { id: "a", preset: "all30", scope: "all", target: "", createdAt: start, expiresAt: end, maxDurationMs: 30 * MIN, tabId: null };
  const w = await boot({ schemaVersion: 2, passes: [pass], repeatHistory: { "doordash.com": [start] } }, start + MIN);
  assert.equal(w.bg.rules().length, 0, "premise: the pass pauses everything");

  w.clock.now = end - 50; // any refresh that starts just before the pass ends
  w.during.fn = () => { w.clock.now = end + 50; };
  await w.refresh();

  const soon = Object.entries(w.bg.alarms()).filter(([, a]) => a.when !== undefined && a.when <= end + MIN);
  assert.ok(
    w.bg.rules().length > 0 || soon.length > 0,
    `pass is over, 0 rules installed and no alarm within a minute; alarms: ${JSON.stringify(w.bg.alarms())}`
  );
});

test("breaker-46: a schedule window opening while a refresh runs must not be skipped until the next boundary", async () => {
  const opens = new Date(2026, 5, 10, 12, 0, 0).getTime();
  const schedule = { mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "12:00", end: "13:00" }], until: null };
  const w = await boot({ schemaVersion: 2, schedule, repeatHistory: { "doordash.com": [opens - MIN] } }, opens - 5 * MIN);
  assert.equal(w.bg.rules().length, 0, "premise: outside the window");
  assert.equal(w.bg.alarms().scheduleBoundaryReached.when, opens, "premise: armed for the opening");

  w.clock.now = opens - 50;
  w.during.fn = () => { w.clock.now = opens + 50; };
  await w.refresh();

  const alarm = w.bg.alarms().scheduleBoundaryReached;
  assert.ok(
    w.bg.rules().length > 0 || (alarm && alarm.when <= opens + MIN),
    `inside the window with 0 rules; next schedule alarm is ${new Date(alarm.when).toString()}`
  );
});

test("breaker-46: a browser restart closes every tab, so an 'until I close this tab' pass must end", async () => {
  const now = Date.now();
  const pass = { id: "t", preset: "tab", scope: "site", target: "doordash.com", createdAt: now - MIN, expiresAt: now + 700 * MIN, maxDurationMs: 720 * MIN, tabId: 2 };
  // Firefox numbers tabs from 1 again in each session: the new session has a tab 2.
  const bg = loadBackground({ schemaVersion: 2, passes: [pass] }, { openTabs: [{ id: 1 }, { id: 2 }] });
  bg.listeners.startup();
  await sleep(10);
  await bg.evalIn("refreshChain");
  assert.deepEqual(Array.from(bg.store.passes || [], (p) => p.id), [], "the tab pass survived the restart onto an unrelated tab");
});

test("breaker-46: the repeat note must not claim more extra seconds than the pause was lengthened by", async () => {
  const bg = loadBackground({ schemaVersion: 2, timerSeconds: 900, repeatHistory: { "doordash.com": [Date.now() - MIN] } });
  const ctx = await bg.message({ type: "getBlockContext", site: DOORDASH });
  assert.equal(ctx.ok, true);
  const added = ctx.timerSeconds - ctx.baseTimerSeconds;
  const claimed = ctx.repeat.repeat ? ctx.repeat.extraSeconds : 0; // what warning.js prints
  assert.equal(claimed, added, `page says "${claimed} seconds longer", pause grew by ${added}`);
});
