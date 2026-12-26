"use strict";
/**
 * Long-run reliability, part 2: restarted worker, late alarms, backward clock jumps, end-all.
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

test("a restarted worker recomputes exactly the rules that were installed", async () => {
  await forAll("restart-idempotence", Math.max(2, Math.ceil(RUNS / 2)), async (rng) => {
    const zone = pick(rng, ZONES);
    process.env.TZ = zone.tz;
    clock.ms = new RealDate(2026, int(rng, 0, 11), int(rng, 1, 28), int(rng, 0, 23), int(rng, 0, 59)).getTime();
    const domains = Array.from({ length: int(rng, 1, 4) }, () => ({ domain: freshDomain(), enabled: true }));
    const seed = {
      enabled: true,
      deliverySitesEnabled: chance(rng, 0.3),
      fastFoodSitesEnabled: chance(rng, 0.3),
      customSitesEnabled: true,
      customSites: domains,
      schedule: genSchedule(rng, clock.ms)
    };
    let bg = boot(seed, null, [{ id: 1 }]);
    await bg.context.queueRefreshBlockingState();
    await settle(bg);

    for (let i = 0; i < 40; i += 1) {
      clock.ms += int(rng, 1, 600) * MIN;
      Object.entries(bg.alarms()).forEach(([name, cfg]) => {
        if (cfg.when <= clock.ms) {
          delete bg.alarms()[name];
          bg.listeners.alarm({ name });
        }
      });
      await settle(bg);
      const installed = signature(bg.rules());
      const carry = { rules: Array.from(bg.rules()), alarms: { ...bg.alarms() } };
      bg = boot({ ...bg.store }, carry, [{ id: 1 }]);
      await bg.context.queueRefreshBlockingState();
      await settle(bg);
      assert.deepEqual(signature(bg.rules()), installed, `restart changed the rule set at ${new RealDate(clock.ms).toISOString()} tz=${process.env.TZ}`);
      assert.deepEqual(
        Object.keys(bg.alarms()).sort(),
        Object.keys(carry.alarms).sort(),
        `restart changed which alarms are armed at ${new RealDate(clock.ms).toISOString()}`
      );
    }
  });
});

test("passes: a missed expiry alarm never leaves blocking off (late delivery after sleep)", async () => {
  await forAll("late-alarm", Math.max(3, RUNS), async (rng) => {
    process.env.TZ = pick(rng, ZONES).tz;
    clock.ms = new RealDate(2026, int(rng, 0, 11), int(rng, 1, 28), int(rng, 6, 20), 0).getTime();
    const domain = freshDomain();
    let bg = boot({ enabled: true, deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSites: [{ domain, enabled: true }] }, null, [{ id: 1 }]);
    await bg.context.queueRefreshBlockingState();
    await settle(bg);
    const preset = pick(rng, ["site10", "site30", "all30", "allTomorrow"]);
    const res = await bg.message({ type: "grantPass", site: customKey(domain), presetId: preset });
    assert.equal(res.granted, true);
    await settle(bg);
    assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), false, "pass should unblock");

    // The expiry alarm is lost entirely (browser restart), or arrives hours late.
    const lost = chance(rng, 0.5);
    clock.ms = res.pass.expiresAt + int(rng, 0, 14) * HOUR + (chance(rng, 0.3) ? 0 : int(rng, 1, 59) * 1000);
    if (lost) {
      const rules = Array.from(bg.rules());
      bg = boot({ ...bg.store }, { rules, alarms: {} }, [{ id: 1 }]);
      bg.listeners.startup();
    } else {
      const due = Object.entries(bg.alarms()).filter(([, c]) => c.when <= clock.ms);
      assert.ok(due.length > 0, "a pass alarm must exist");
      due.forEach(([name]) => { delete bg.alarms()[name]; bg.listeners.alarm({ name }); });
    }
    await settle(bg);
    assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), true, `blocking did not resume after ${preset} (lost=${lost})`);
    assert.deepEqual(Array.from(bg.store.passes || []), [], "expired pass left in storage");
  });
});

test("backward clock jumps never extend a pass or strand blocking off", async () => {
  await forAll("backward-clock", Math.max(2, Math.ceil(RUNS / 2)), async (rng) => {
    await simulate(rng, { backwardJumps: true });
  });
});

test("ending all passes then granting again always keeps the new grant, even after the clock stepped back", async () => {
  // grantPass drops a grant when lastRevokeAt >= startedAt, both read from
  // Date.now(). After the clock steps back, lastRevokeAt is in the future, so
  // every grant is dropped silently while the worker answers granted:true.
  process.env.TZ = "UTC";
  clock.ms = new RealDate(2026, 5, 10, 12, 0, 0).getTime();
  const domain = freshDomain();
  const bg = boot({ enabled: true, deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSites: [{ domain, enabled: true }] }, null, [{ id: 1 }]);
  await bg.context.queueRefreshBlockingState();
  await settle(bg);

  await bg.message({ type: "revokeAllPasses" });
  clock.ms -= 10 * MIN; // NTP correction / manual change
  clock.ms += 1000;
  const res = await bg.message({ type: "grantPass", site: customKey(domain), presetId: "site10" });
  await settle(bg);
  assert.equal(res.granted, true);
  assert.equal(Array.from(bg.store.passes || []).length, 1, "grant reported granted:true but no pass was stored");
  assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), false, "the granted pass does not unblock the site");
});
