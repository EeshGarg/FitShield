"use strict";

// America/Nuuk springs forward at 23:00 local (Sat 2026-03-28 23:00 -> Sun
// 00:00). A window end inside that hour rolls over to Sunday, and the gap
// bisection then searches Sunday instead of Saturday, so the next boundary is
// returned up to 59 minutes after evaluateSchedule has already flipped.

process.env.TZ = "America/Nuuk";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");

const ALL = [0, 1, 2, 3, 4, 5, 6];
const MINUTE = 60 * 1000;

function firstFlip(schedule, from) {
  const before = core.evaluateSchedule(schedule, new Date(from)).active;
  for (let t = from + MINUTE; t < from + 2 * 24 * 60 * MINUTE; t += MINUTE) {
    if (core.evaluateSchedule(schedule, new Date(t)).active !== before) return t;
  }
  return null;
}

test("the schedule alarm is not armed after a window end that falls in the skipped hour", (t) => {
  if (new Date(2026, 2, 28, 23, 30).getDate() !== 29) {
    t.skip("this runtime's time zone data has no 23:00 gap on 2026-03-28");
    return;
  }
  const schedule = { mode: "windows", windows: [{ days: ALL, start: "02:00", end: "23:30" }] };
  const now = new Date(2026, 2, 28, 22, 0).getTime();

  const flip = firstFlip(schedule, now);
  const boundary = core.nextScheduleBoundary(schedule, new Date(now));

  assert.ok(flip && boundary > now);
  assert.ok(boundary <= flip,
    `armed ${new Date(boundary).toString()}, flipped ${new Date(flip).toString()}`);
});
