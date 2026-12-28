"use strict";

// America/Nuuk springs forward at 23:00 local (Sat 2026-03-28 23:00 ->
// Sun 00:00). weeklyRecap steps back whole days keeping the time of day, so at
// 23:30 the Saturday step lands on Sunday: Saturday's row is left out of the
// "last 7 days" and `from`/`to` shift.

process.env.TZ = "America/Nuuk";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");

test("the weekly recap counts every one of the seven days across a 23:00 DST gap", (t) => {
  const now = new Date(2026, 3, 2, 23, 30); // Thu 2026-04-02 23:30
  const gap = new Date(2026, 2, 28, 23, 30);
  if (gap.getDate() !== 29) {
    t.skip("this runtime's time zone data has no 23:00 gap on 2026-03-28");
    return;
  }
  const history = ["2026-03-27", "2026-03-28", "2026-03-29", "2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02"]
    .map((day) => ({ day, interruptions: 1 }));

  const recap = core.weeklyRecap({ history }, now.getTime());

  assert.equal(recap.totals.interruptions, 7);
});
