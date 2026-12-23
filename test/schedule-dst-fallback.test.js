"use strict";
/**
 * The schedule alarm across the hour that REPEATS when clocks go back.
 *
 * The worker arms one alarm, at nextScheduleBoundary(), and trusts that
 * evaluateSchedule() gives the same answer until then. In the autumn hour that
 * repeats, that was false twice:
 *
 *   - setHours() on a wall time that happens twice always returns the FIRST
 *     occurrence, so a window ending at 01:30 had no boundary at the second
 *     01:30. Refreshed at 01:10 EST, the worker armed its next alarm for 22:00,
 *     20.8 hours away, and left the redirect rules on all Sunday.
 *   - The clock change itself was never a candidate. At 01:40 EDT a 22:00-01:30
 *     window is over; 20 minutes later the clock reads 01:00 EST and the window
 *     is in force again, but no alarm fired, so the rules stayed off.
 *
 * The property checked here is the one the worker relies on: from any moment,
 * the answer does not change before the boundary it was given. It is checked
 * minute by minute across real transition days in several zones (one-hour,
 * half-hour, and southern-hemisphere changes), in child processes, because the
 * fault only exists in a zone that has the change and the suite must stay
 * correct wherever it is run from.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const CORE = path.join(__dirname, "..", "extension", "fitshield-core.js");

function inZone(zone, body) {
  const script = `
    const core = require(${JSON.stringify(CORE)});
    const out = (() => { ${body} })();
    process.stdout.write(JSON.stringify(out));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: zone }, encoding: "utf8" })
  );
}

test("clocks going back: a window ending in the repeated hour ends again at its second occurrence", () => {
  const result = inZone(
    "America/New_York",
    `
    const schedule = { mode: "windows", windows: [{ days: core.ALL_DAYS, start: "22:00", end: "01:30" }], until: null };
    // 01:10 EST, the SECOND 01:10 of 1 November 2026: 30 real minutes after 01:40 EDT.
    const firstPass = new Date(2026, 10, 1, 1, 40);
    const now = new Date(firstPass.getTime() + 30 * 60 * 1000);
    const boundary = core.nextScheduleBoundary(schedule, now);
    return {
      zoneNow: now.getTimezoneOffset(),
      activeNow: core.evaluateSchedule(schedule, now).active,
      minutesAway: (boundary - now.getTime()) / 60000,
      activeAtBoundary: core.evaluateSchedule(schedule, new Date(boundary)).active
    };
  `
  );

  assert.equal(result.zoneNow, 300, "precondition: the child ran in EST, after the change");
  assert.equal(result.activeNow, true, "the clock went back into the window");
  assert.equal(result.minutesAway, 20, "blocking ends at the second 01:30, not at 22:00 (1,250 minutes away)");
  assert.equal(result.activeAtBoundary, false);
});

test("clocks going back: the change itself is a boundary when it puts a window back in force", () => {
  const result = inZone(
    "America/New_York",
    `
    const schedule = { mode: "windows", windows: [{ days: core.ALL_DAYS, start: "22:00", end: "01:30" }], until: null };
    const now = new Date(2026, 10, 1, 1, 40); // the first 01:40, EDT: window over
    const boundary = core.nextScheduleBoundary(schedule, now);
    return {
      zoneNow: now.getTimezoneOffset(),
      activeNow: core.evaluateSchedule(schedule, now).active,
      minutesAway: (boundary - now.getTime()) / 60000,
      activeAtBoundary: core.evaluateSchedule(schedule, new Date(boundary)).active
    };
  `
  );

  assert.equal(result.zoneNow, 240, "precondition: the child ran in EDT, before the change");
  assert.equal(result.activeNow, false);
  assert.equal(result.minutesAway, 20, "02:00 EDT becomes 01:00 EST in 20 minutes, back inside the window");
  assert.equal(result.activeAtBoundary, true);
});

test("a clock change that does not move the answer adds no alarm", () => {
  const result = inZone(
    "America/New_York",
    `
    const schedule = { mode: "windows", windows: [{ days: core.ALL_DAYS, start: "18:00", end: "20:00" }], until: null };
    const now = new Date(2026, 10, 1, 0, 30);
    const boundary = new Date(core.nextScheduleBoundary(schedule, now));
    return { hours: boundary.getHours(), minutes: boundary.getMinutes(), date: boundary.getDate() };
  `
  );

  assert.deepEqual(result, { hours: 18, minutes: 0, date: 1 });
});

// The worker's contract, exhaustively, across real transition days.
const CASES = [
  // [zone, year, monthIndex, day] of a clock change in that zone in 2026.
  ["America/New_York", 2026, 10, 1], // back 1 h (02:00 -> 01:00)
  ["America/New_York", 2026, 2, 8], // forward 1 h (02:00 -> 03:00)
  ["Europe/London", 2026, 9, 25], // back 1 h (02:00 -> 01:00)
  ["Australia/Sydney", 2026, 3, 5], // back 1 h (03:00 -> 02:00), southern autumn
  ["Australia/Lord_Howe", 2026, 3, 5] // back 30 min (02:00 -> 01:30)
];

const WINDOWS = [
  [{ start: "22:00", end: "01:30" }],
  [{ start: "01:15", end: "01:45" }],
  [{ start: "00:30", end: "02:30" }],
  [{ start: "02:15", end: "06:00" }],
  [{ start: "18:00", end: "23:00" }],
  [{ start: "01:00", end: "01:00" }]
];

for (const [zone, year, month, day] of CASES) {
  test(`${zone} ${year}-${month + 1}-${day}: the answer never changes before the boundary it was given`, () => {
    const result = inZone(
      zone,
      `
      const windowsList = ${JSON.stringify(WINDOWS)};
      const violations = [];
      let checked = 0;
      const minute = 60 * 1000;
      const start = new Date(${year}, ${month}, ${day} - 1, 20, 0).getTime();
      const end = new Date(${year}, ${month}, ${day}, 8, 0).getTime();

      for (const windows of windowsList) {
        const schedule = {
          mode: "windows",
          windows: windows.map((w) => ({ days: core.ALL_DAYS, ...w })),
          until: null
        };

        for (let t = start; t <= end; t += 5 * minute) {
          const now = new Date(t);
          const answer = core.evaluateSchedule(schedule, now).active;
          const boundary = core.nextScheduleBoundary(schedule, now);
          const limit = Math.min(boundary === null ? Infinity : boundary, t + 30 * 60 * minute);

          if (boundary !== null && boundary <= t) {
            violations.push({ windows, at: now.toString(), problem: "boundary not in the future" });
            continue;
          }

          for (let u = t + minute; u < limit; u += minute) {
            checked += 1;
            if (core.evaluateSchedule(schedule, new Date(u)).active !== answer) {
              violations.push({
                windows,
                at: now.toString(),
                changedAt: new Date(u).toString(),
                boundary: boundary === null ? null : new Date(boundary).toString()
              });
              break;
            }
          }
        }
      }

      return { checked, violations: violations.slice(0, 5), count: violations.length };
    `
    );

    assert.ok(result.checked > 1000, "the sweep must actually have checked minutes");
    assert.equal(result.count, 0, `alarm would fire late:\n${JSON.stringify(result.violations, null, 2)}`);
  });
}
