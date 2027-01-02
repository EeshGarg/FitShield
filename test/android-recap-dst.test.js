"use strict";

// America/Nuuk springs forward at 23:00 local (Sat 2026-03-28 23:00 ->
// Sun 00:00). A recap that steps back whole days keeping the time of day lands
// on Sunday when it means Saturday at 23:30, so Saturday's row drops out of the
// "last 7 days".

process.env.TZ = "America/Nuuk";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadPage } = require("./helpers/android-webview.js");

test("the Android recap counts all seven days across a 23:00 DST gap", async (t) => {
  if (new Date(2026, 2, 28, 23, 30).getDate() !== 29) {
    t.skip("this runtime's time zone data has no 23:00 gap on 2026-03-28");
    return;
  }
  const { context } = await loadPage({ page: "index.html", script: "app.js", store: { androidWelcomed: true } });
  const history = ["2026-03-27", "2026-03-28", "2026-03-29", "2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02"]
    .map((day, i) => ({ day, interruptions: 1 << i }));

  const recap = context.FitShieldAndroidRecap.weeklyRecap({ history }, new Date(2026, 3, 2, 23, 30));

  // Distinct weights: a skipped day counted as its neighbour twice still sums to seven rows.
  assert.equal(recap.totals.interruptions, 127);
  assert.equal(recap.from, "2026-03-27");
  assert.equal(recap.to, "2026-04-02");
});
