"use strict";
/**
 * Breaker lane: schedules.
 *
 * Midnight-crossing windows, start == end, empty day sets, edits while a pass
 * is running, and whether the popup's sentence agrees with what the engine
 * enforces. Uses the real engine, the real worker and the real popup script.
 *
 * Week-start locale: the product has no week-start setting. Day numbers are
 * absolute (0 = Sunday, Date#getDay) in the stored schedule and the chips are
 * always rendered Sunday-first, so a locale cannot move a window. The test
 * below pins that: nothing in the evaluation path may depend on Intl.
 *
 * The popup renderer is borrowed from popup-passes.test.js by slicing its
 * source (see loadPopupHarness) so no second fake DOM is maintained here.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const MIN = 60 * 1000;
const pad = (n) => String(n).padStart(2, "0");
const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function loadPopupHarness() {
  const src = fs.readFileSync(path.join(__dirname, "popup-passes.test.js"), "utf8");
  const a = src.indexOf("function srcPath(rel)");
  const b = src.indexOf("function blockStateWith(");
  const c = src.indexOf("function makeElement(tag)");
  assert.ok(a > 0 && b > a && c > b, "popup-passes.test.js layout changed; update the slice markers");
  const body = src.slice(a, b) + src.slice(c) + "\nreturn { renderPopup, waitFor };";
  return new Function("require", "fs", "path", "vm", "ROOT", "EXT", "core", "__dirname", body)(require, fs, path, vm, ROOT, EXT, core, __dirname);
}
const { renderPopup, waitFor } = loadPopupHarness();

function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) { if (args.length === 0) super(wall); else super(...args); }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  return { set: (ms) => { wall = ms; }, advance: (ms) => { wall += ms; }, get: () => wall };
}
const at = (h, m, d = 4) => new Date(2026, 2, d, h, m, 0, 0).getTime(); // Wed 4 Mar 2026 local

async function worker(schedule, startMs, extra) {
  const bg = loadBackground({ schedule, ...(extra || {}) });
  const clock = installClock(bg, startMs);
  await bg.context.queueRefreshBlockingState();
  return { bg, clock };
}

// ---------------------------------------------------------------------------
// Engine edge cases not covered by schedule.test.js
// ---------------------------------------------------------------------------

test("a window crossing midnight: the worker blocks at 23:30 and 00:30, stops at the end, and arms the alarm at that end", async () => {
  const sched = { mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "02:00" }], until: null };
  const { bg, clock } = await worker(sched, at(23, 30));
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "inside, before midnight");
  const alarm = bg.alarms();
  const armed = alarm.scheduleBoundaryReached;
  assert.ok(armed, "an alarm must be armed for the window end");
  assert.equal(hhmm(armed.when), "02:00");
  assert.equal(new Date(armed.when).getDate(), 5, "the end is on the NEXT day");

  clock.set(at(0, 30, 5));
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "inside, after midnight");

  clock.set(at(2, 0, 5));
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "end is exclusive");
  assert.equal(hhmm(bg.alarms().scheduleBoundaryReached.when), "22:00");
});

test("start == end is the whole day, for exactly the listed days, and rolls over at midnight", async () => {
  const sched = { mode: "windows", windows: [{ days: [3], start: "09:00", end: "09:00" }], until: null }; // Wednesday
  const { bg, clock } = await worker(sched, at(4, 0));
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
  // An early wake at the window's own 09:00 is harmless; what matters is that the
  // alarm is never later than the day rollover and that, once there, midnight is next.
  assert.ok(bg.alarms().scheduleBoundaryReached.when <= at(0, 0, 5), "alarm must not be later than midnight");
  clock.set(at(9, 0));
  await bg.context.queueRefreshBlockingState();
  assert.equal(hhmm(bg.alarms().scheduleBoundaryReached.when), "00:00", "must wake at midnight, not a week later");
  clock.set(at(0, 0, 5));
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "Thursday is not listed");
});

test("every-day-off input (no days, or no windows) fails closed: it blocks, it never means 'never'", async () => {
  for (const sched of [
    { mode: "windows", windows: [{ days: [], start: "09:00", end: "10:00" }], until: null },
    { mode: "windows", windows: [{ days: [9, -1, "x"], start: "09:00", end: "10:00" }], until: null },
    { mode: "windows", windows: [], until: null },
    { mode: "windows", windows: [{ days: [1], start: "25:00", end: "10:00" }], until: null },
    { mode: "windows", windows: "nope", until: null }
  ]) {
    const e = core.evaluateSchedule(sched, new Date(at(3, 0)));
    const normalized = core.normalizeSchedule(sched);
    // Either it degraded to always-on, or it is a real window that currently covers/doesn't
    // cover now. The invariant: a schedule with NO usable window must not switch blocking off.
    if (normalized.windows.length === 0) {
      assert.equal(e.active, true, JSON.stringify(sched));
    }
  }
  // A window with an empty day set reads as every day (the editor refuses to unselect the last
  // day, so this only arrives via import/corruption): outside 09-10 nothing is redirected, inside it is.
  const empty = { mode: "windows", windows: [{ days: [], start: "09:00", end: "10:00" }], until: null };
  assert.equal(core.normalizeSchedule(empty).windows[0].days.length, 7);
  assert.equal((await worker(empty, at(3, 0))).bg.rules().length, 0);
  assert.ok((await worker(empty, at(9, 30))).bg.rules().length > 0);
  // No usable windows at all is always-on, never off.
  const none = { mode: "windows", windows: [], until: null };
  assert.ok((await worker(none, at(3, 0))).bg.rules().length > 0);
});

test("schedule evaluation is independent of the process locale (no week-start dependence)", () => {
  const sched = { mode: "windows", windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }], until: null };
  const samples = Array.from({ length: 7 * 24 }, (_, i) => new Date(2026, 2, 1 + Math.floor(i / 24), i % 24, 30));
  const expected = samples.map((d) => core.evaluateSchedule(sched, d).active);
  const realFormat = Intl.DateTimeFormat;
  const realLocale = Date.prototype.toLocaleDateString;
  try {
    Date.prototype.toLocaleDateString = () => { throw new Error("evaluation must not consult locale"); };
    Intl.DateTimeFormat = function () { throw new Error("evaluation must not consult Intl"); };
    const again = samples.map((d) => core.evaluateSchedule(sched, d).active);
    assert.deepEqual(again, expected);
  } finally {
    Intl.DateTimeFormat = realFormat;
    Date.prototype.toLocaleDateString = realLocale;
  }
  // Mon-Fri 9-17: Sunday 2026-03-01 is never active, Monday 10:30 is.
  assert.equal(core.evaluateSchedule(sched, new Date(2026, 2, 1, 10, 30)).active, false);
  assert.equal(core.evaluateSchedule(sched, new Date(2026, 2, 2, 10, 30)).active, true);
});

test("every day name used by the schedule editor chips exists in en messages", () => {
  const en = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));
  ["daySun", "dayMon", "dayTue", "dayWed", "dayThu", "dayFri", "daySat"].forEach((k) => assert.ok(en[k] && en[k].message, k));
});

// ---------------------------------------------------------------------------
// Editing the schedule while a pass is active
// ---------------------------------------------------------------------------

test("editing the schedule while a site pass is running keeps the pass, and blocking returns around it", async () => {
  const inside = { mode: "windows", windows: [{ days: core.ALL_DAYS.slice(), start: "18:00", end: "23:00" }], until: null };
  const outside = { mode: "windows", windows: [{ days: core.ALL_DAYS.slice(), start: "06:00", end: "07:00" }], until: null };
  const { bg, clock } = await worker(inside, at(20, 0));
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
  const g = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(g.granted, true);
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "the pass opens the site");
  assert.ok(hasDomain(bg.rules(), "kfc.com") || bg.rules().length > 0, "everything else still blocked");

  // Edit the schedule to a window that excludes now: all rules go.
  await bg.changeStorage({ schedule: outside });
  assert.equal(bg.rules().length, 0, "outside the new window nothing is redirected");
  assert.equal((bg.store.passes || []).length, 1, "the pass survived the edit");

  // Edit back: the pass is still honoured, other sites are blocked again.
  await bg.changeStorage({ schedule: inside });
  assert.ok(bg.rules().length > 0);
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "still open under the surviving pass");

  // Pass expiry: after it ends the site blocks again.
  clock.advance(11 * MIN);
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "the pass expired and the site is blocked");
});

test("a malformed schedule written while a pass is active never leaves blocking off", async () => {
  const { bg } = await worker(null, at(20, 0));
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  for (const bad of ["x", 7, [], { mode: "windows" }, { mode: "windows", windows: [null, 1, "a"] }, { windows: [{ days: [1], start: "a", end: "b" }] }]) {
    await bg.changeStorage({ schedule: bad });
    assert.ok(bg.rules().length > 0, `schedule ${JSON.stringify(bad)} turned blocking off`);
  }
});

// ---------------------------------------------------------------------------
// Popup sentence vs engine
// ---------------------------------------------------------------------------

async function popupTextFor(schedule, nowMs) {
  const bg = loadBackground({ schedule });
  const clock = installClock(bg, nowMs);
  await bg.context.queueRefreshBlockingState();
  const state = await bg.message({ type: "getBlockState" });
  const rulesActive = bg.rules().length > 0;
  const realNow = Date.now;
  // The popup compares passes and countdowns to the real clock; this state has none.
  const popup = renderPopup({ uiLanguage: "en" }, state);
  assert.ok(await waitFor(() => popup.find("status").textContent.length > 0), "popup rendered a status");
  await new Promise((r) => setTimeout(r, 40));
  void realNow; void clock;
  return { text: popup.find("status").textContent, state, rulesActive };
}

test("popup status agrees with the engine: armed-but-outside exactly when no rules are installed", async () => {
  const outside = { mode: "windows", windows: [{ days: core.ALL_DAYS.slice(), start: "18:00", end: "23:00" }], until: null };
  const a = await popupTextFor(outside, at(9, 0));
  assert.equal(a.rulesActive, false);
  assert.match(a.text, /outside your scheduled hours/i);
  const b = await popupTextFor(outside, at(19, 0));
  assert.equal(b.rulesActive, true);
  assert.doesNotMatch(b.text, /outside your scheduled hours/i);
});

test(
  "popup status for a weekday-only schedule never states hours the schedule does not have",
  { todo: "DEFECT: popup.js getStatusMessage prints the flat-trio default hours (6:00 PM-11:00 PM) for schedules the pair cannot express" },
  async () => {
    // Mon-Fri 09:00-17:00; Wednesday 04:00 is outside it. scheduleSimple is false.
    const sched = { mode: "windows", windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }], until: null };
    const r = await popupTextFor(sched, at(4, 0));
    assert.equal(r.state.scheduleSimple, false);
    assert.equal(r.rulesActive, false);
    const wrong = new Date(2026, 2, 4, 18, 0).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    assert.ok(!r.text.includes(wrong), `status claims blocking from ${wrong}: ${r.text}`);
  }
);
