"use strict";
/**
 * breaker-31 (b)/(c): schedule boundaries across midnight and DST, and the
 * weekly recap arithmetic (engine weeklyRecap / normalizeStatHistory).
 * Seeded PRNG; the seed is part of every failure message.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../extension/fitshield-core.js");

const SEED = 0x31a;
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
const ORIGINAL_TZ = process.env.TZ;
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

function setTz(tz) {
  process.env.TZ = tz;
  // Node re-reads TZ on assignment; confirm it took (Windows can ignore it).
  return new Date(2027, 6, 1).getTimezoneOffset() !== new Date(2027, 0, 1).getTimezoneOffset() || tz === "UTC";
}

const DAY = 24 * 3600 * 1000;
const sched = (windows) => ({ mode: "windows", windows, until: null });
const ALL = [0, 1, 2, 3, 4, 5, 6];

test("property: between now and nextScheduleBoundary the schedule answer never changes (midnight-crossing windows, DST zones)", (t) => {
  const rng = prng(SEED);
  for (const tz of ["America/New_York", "Europe/London", "Australia/Lord_Howe", "UTC"]) {
    if (!setTz(tz)) { t.diagnostic(`TZ ${tz} not honoured here; skipped`); continue; }
    for (let i = 0; i < 40; i += 1) {
      const windows = [{
        days: rng() < 0.5 ? ALL : [0, 5, 6],
        start: `${String(Math.floor(rng() * 24)).padStart(2, "0")}:${rng() < 0.5 ? "00" : "30"}`,
        end: `${String(Math.floor(rng() * 24)).padStart(2, "0")}:${rng() < 0.5 ? "00" : "30"}`
      }];
      const s = sched(windows);
      // anchor near the 2027 DST transitions of these zones
      const anchors = [Date.UTC(2027, 2, 13), Date.UTC(2027, 2, 27), Date.UTC(2027, 9, 30), Date.UTC(2027, 10, 6), Date.UTC(2027, 3, 3)];
      const now = anchors[Math.floor(rng() * anchors.length)] + Math.floor(rng() * 3 * DAY);
      const b = Core.nextScheduleBoundary(s, new Date(now));
      const label = `seed ${SEED} tz ${tz} now ${new Date(now).toISOString()} ${JSON.stringify(windows)}`;
      assert.ok(b === null || b > now, label);
      const horizon = b === null ? now + 2 * DAY : b;
      const base = Core.evaluateSchedule(s, new Date(now)).active;
      for (let at = now; at < horizon; at += 60000) {
        assert.equal(Core.evaluateSchedule(s, new Date(at)).active, base, `${label} flipped at ${new Date(at).toISOString()} before boundary ${b && new Date(b).toISOString()}`);
      }
      if (b !== null) {
        assert.equal(Core.evaluateSchedule(s, new Date(b - 1)).active, base, `${label} flipped within 1ms of boundary`);
      }
    }
  }
});

test("guard: a window that crosses midnight covers 23:30 and 00:30 next day, not 12:00", () => {
  setTz("America/New_York");
  const s = sched([{ days: ALL, start: "22:00", end: "06:00" }]);
  assert.equal(Core.evaluateSchedule(s, new Date(2027, 5, 10, 23, 30)).active, true);
  assert.equal(Core.evaluateSchedule(s, new Date(2027, 5, 11, 0, 30)).active, true);
  assert.equal(Core.evaluateSchedule(s, new Date(2027, 5, 11, 12, 0)).active, false);
});

test("guard: an unparseable or empty schedule fails closed (always blocking)", () => {
  for (const bad of [null, undefined, "x", 5, [], { mode: "windows", windows: [] }, { mode: "windows", windows: [{ start: "99:99", end: "x" }] }]) {
    assert.equal(Core.evaluateSchedule(bad, new Date()).active, true, JSON.stringify(bad));
  }
  assert.equal(Core.evaluateSchedule(sched([{ days: ALL, start: "01:00", end: "02:00" }]), new Date(NaN)).active, true);
});

// ---------------------------------------------------------------------------
// Weekly recap
// ---------------------------------------------------------------------------
const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const row = (day, n = 1) => ({ day, interruptions: n, left: n, continued: 0, alternativesSelected: 0, alternativesMade: 0 });

test("guard: zero weeks and hostile stats give hasActivity false with seven-day bounds, never throw", () => {
  setTz("UTC");
  const now = new Date(Date.UTC(2026, 11, 26, 12));
  for (const stats of [undefined, null, {}, { history: [] }, { history: "x" }, [], 5]) {
    const r = Core.weeklyRecap(stats, now);
    assert.equal(r.hasActivity, false);
    assert.equal(r.from, "2026-12-20");
    assert.equal(r.to, "2026-12-26");
    assert.ok(Object.values(r.totals).every((v) => v === 0));
  }
});

test("guard: partial week sums only the days present; an eighth-day-old row is excluded", () => {
  setTz("UTC");
  const now = new Date(Date.UTC(2026, 11, 26, 12));
  const r = Core.weeklyRecap({ history: [row("2026-12-19", 9), row("2026-12-20", 2), row("2026-12-26", 3)] }, now);
  assert.equal(r.totals.interruptions, 5);
  assert.equal(r.hasActivity, true);
});

test("guard: more than 70 rows keep the newest 70 and the recap still sees the current week", () => {
  setTz("UTC");
  const now = new Date(Date.UTC(2026, 11, 26, 12));
  const rows = [];
  for (let i = 0; i < 400; i += 1) rows.push(row(key(new Date(Date.UTC(2026, 11, 26 - i))), 1));
  const norm = Core.normalizeStatHistory(rows, now);
  assert.equal(norm.length, 70);
  assert.equal(norm.at(-1).day, "2026-12-26");
  assert.equal(Core.weeklyRecap({ history: rows }, now).totals.interruptions, 7);
  // shuffled input order gives the same answer (seeded)
  const rng = prng(SEED + 5);
  const shuffled = rows.slice().sort(() => rng() - 0.5);
  assert.deepEqual(Core.weeklyRecap({ history: shuffled }, now), Core.weeklyRecap({ history: rows }, now), `seed ${SEED + 5}`);
});

test("guard: duplicate day rows (including ones with a time suffix) sum rather than drop", () => {
  setTz("UTC");
  const now = new Date(Date.UTC(2026, 11, 26, 12));
  const r = Core.weeklyRecap({ history: [row("2026-12-25", 2), row("2026-12-25T08:00:00Z", 3), row("2026-12-25", 1)] }, now);
  assert.equal(r.totals.interruptions, 6);
});

test("guard: a forward clock (rows past tomorrow) cannot inflate or evict the recap", () => {
  setTz("UTC");
  const now = new Date(Date.UTC(2026, 11, 26, 12));
  const r = Core.weeklyRecap({ history: [row("2099-01-01", 50), row("2026-12-24", 1)] }, now);
  assert.equal(r.totals.interruptions, 1);
});

test("guard: timezone change mid-week eastward keeps already-recorded days inside the window", () => {
  // recorded in New York on Dec 25 evening, read in Tokyo (already Dec 26)
  setTz("Asia/Tokyo");
  const now = new Date(Date.UTC(2026, 11, 25, 23, 30)); // Dec 26 08:30 Tokyo
  const r = Core.weeklyRecap({ history: [row("2026-12-25", 4)] }, now);
  assert.equal(r.to, "2026-12-26");
  assert.equal(r.totals.interruptions, 4);
});

test("a westward timezone change must not hide an event recorded an hour ago", {
  todo: "breaker-31: fitshield-core.js weeklyRecap (~line 1524) ends its window at the reader's local today, but normalizeStatHistory deliberately accepts a row dated tomorrow (latestHistoryDay, ~line 1430) as timezone-travel slack; the two disagree, so a row written in Tokyo (day 2026-12-26) and read after flying to Los Angeles (local 2026-12-25) is retained but never counted, and hasActivity is false"
}, () => {
  setTz("America/Los_Angeles");
  const now = new Date(Date.UTC(2026, 11, 26, 0, 0)); // Dec 25 16:00 LA
  const r = Core.weeklyRecap({ history: [row("2026-12-26", 4)] }, now);
  assert.equal(r.totals.interruptions, 4);
});
