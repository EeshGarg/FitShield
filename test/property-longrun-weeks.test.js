"use strict";
/**
 * Long-run reliability, part 1: weeks of simulated operation.
 * Split out of test/property-longrun.test.js; shared code is in
 * test/helpers/property-longrun-harness.js. Reproduce a failure with
 *   FS_PROP_SEED=<seed> node --test <this file>
 * Nothing here launches a browser.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RUNS, forAll, chance, int, pick, RealDate, clock, MIN, HOUR,
  ZONES, genSchedule, freshDomain, customKey, boot, settle, simulate, signature, ruleMatchesHost
} = require("./helpers/property-longrun-harness.js");

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

test("weeks of simulated operation: passes expire, schedule and rules never drift, storage stays bounded", async () => {
  const totals = { events: 0, alarms: 0, restarts: 0, grants: 0, checks: 0, scans: 0 };
  await forAll("longrun", RUNS, async (rng) => {
    const counters = await simulate(rng, { backwardJumps: false });
    Object.keys(totals).forEach((k) => { totals[k] += counters[k]; });
  });
  assert.ok(totals.events >= RUNS * 100, `simulation too short: ${JSON.stringify(totals)}`);
  assert.ok(totals.grants > 0 && totals.alarms > 0 && totals.restarts > 0, `simulation did not exercise the features: ${JSON.stringify(totals)}`);
  if (process.env.FS_PROP_VERBOSE) {
    process.stderr.write(`longrun totals ${JSON.stringify(totals)}\n`);
  }
});
