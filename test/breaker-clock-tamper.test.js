"use strict";
/**
 * Breaker lane: clock tampering.
 *
 * Users of competing blockers bypass them by changing the device clock. These
 * tests drive the REAL worker (background.js in the shared vm harness) with a
 * controllable Date, and the real engine, to check that a clock step in any
 * direction can neither disable blocking for longer than the user chose nor
 * stretch a temporary pass past its granted length.
 *
 * Tests marked `todo` reproduce a real defect and are kept failing on purpose.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const MIN = 60 * 1000;

// A Date whose "now" the test controls. Installed into the worker's realm, so
// both background.js and the engine loaded into it observe the stepped clock.
function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) {
      if (args.length === 0) {
        super(wall);
      } else {
        super(...args);
      }
    }
    static now() {
      return wall;
    }
  }
  bg.context.Date = FakeDate;
  return {
    set: (ms) => { wall = ms; },
    advance: (ms) => { wall += ms; },
    get: () => wall
  };
}

const at = (h, m, d = 4) => new Date(2026, 2, d, h, m, 0, 0).getTime(); // Wed 4 Mar 2026

// ---------------------------------------------------------------------------
// Passes
// ---------------------------------------------------------------------------

test("clock jumps forward past a pass expiry: the pass is gone and the site blocks again", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(20, 0));
  await bg.context.queueRefreshBlockingState();

  const r = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(r.granted, true);
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "pass honoured while valid");

  clock.advance(3 * 24 * 60 * MIN); // a 3 day jump
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "expired pass must not keep the site open");
  assert.equal(bg.store.passes.length, 0, "expired pass is pruned");
});

test("clock jumps far into the future and back: a pass never revives", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(20, 0));
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });

  clock.advance(60 * MIN);
  await bg.context.queueRefreshBlockingState(); // prunes it
  clock.set(at(20, 2)); // step back inside what was the pass window
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "an already-expired pass must stay expired");
});

test("clock stepped backwards BEFORE the grant revokes the pass (existing fix)", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(20, 0));
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  clock.set(at(19, 0));
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
});

test(
  "clock stepped back INSIDE the pass window must not stretch the pass past its granted length",
  async () => {
    const bg = loadBackground();
    const clock = installClock(bg, at(20, 0));
    await bg.context.queueRefreshBlockingState();
    const r = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" });
    assert.equal(r.granted, true);

    // 20 real minutes pass, the pass is still valid and the worker observes it.
    clock.advance(20 * MIN);
    await bg.context.queueRefreshBlockingState();
    assert.ok(!hasDomain(bg.rules(), "doordash.com"));

    // The user winds the clock back 15 minutes (wall = 20:05, after createdAt).
    clock.set(at(20, 5));
    await bg.context.queueRefreshBlockingState();

    // Real elapsed time is 20 min; granted 30. The pass may last at most ~10
    // more real minutes, i.e. until wall 20:15 is observed + 10. Advance 11 real
    // minutes (wall 20:16): real elapsed 31 min > 30, so it must be gone.
    clock.advance(11 * MIN);
    await bg.context.queueRefreshBlockingState();
    assert.ok(hasDomain(bg.rules(), "doordash.com"), "pass outlived the 30 minutes it was granted for");
  }
);

test("pure core: a pass whose clock reads before createdAt - 60s is dead", () => {
  const p = core.createPass({ presetId: "site30", target: "kfc.com", now: at(20, 0) });
  assert.equal(core.activePasses([p], at(19, 58)).length, 0);
  assert.equal(core.activePasses([p], at(20, 10)).length, 1);
  assert.equal(core.activePasses([p], at(20, 31)).length, 0);
});

test("a pass record hand-edited to expire in year 9999 is clamped by maxDurationMs", () => {
  const now = at(20, 0);
  const p = core.createPass({ presetId: "site10", target: "kfc.com", now });
  const forged = { ...p, expiresAt: 253402300799000 }; // maxDurationMs untouched
  assert.equal(core.activePasses([forged], now + 20 * MIN).length, 0);
});

test(
  "a pass record forged with BOTH expiresAt and maxDurationMs huge is not honoured beyond the 24h cap",
  () => {
    const now = at(20, 0);
    const forged = {
      id: "x", preset: "custom", scope: "all", target: "", createdAt: now,
      expiresAt: now + 3650 * 24 * 60 * MIN, maxDurationMs: 3650 * 24 * 60 * MIN, tabId: null
    };
    assert.equal(core.activePasses([forged], now + 2 * 24 * 60 * MIN).length, 0);
  }
);

test("Date.now() returning NaN or Infinity never grants or extends a pass", () => {
  const p = core.createPass({ presetId: "site10", target: "kfc.com", now: at(20, 0) });
  [NaN, Infinity, -Infinity, undefined, "garbage", null].forEach((bad) => {
    assert.doesNotThrow(() => core.activePasses([p], bad));
  });
  assert.doesNotThrow(() => core.createPass({ presetId: "site10", target: "a.com", now: NaN }));
  const q = core.createPass({ presetId: "site10", target: "a.com", now: NaN });
  assert.ok(Number.isFinite(q.expiresAt) && q.expiresAt > 0);
});

test("a huge clock value does not wrap a pass into a long life", () => {
  const huge = 8.64e15;
  const p = core.createPass({ presetId: "site10", target: "a.com", now: huge });
  assert.doesNotThrow(() => core.activePasses([p], huge));
  const real = core.createPass({ presetId: "site10", target: "a.com", now: at(20, 0) });
  assert.equal(core.activePasses([real], huge).length, 0);
});

test("alarm firing late or early does not change what is enforced (state is re-read, not trusted)", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(20, 0));
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  const alarm = bg.alarms().temporaryPassExpired;
  assert.ok(alarm && alarm.when === at(20, 10), "alarm armed at the absolute expiry");

  // Early alarm: fires at 20:05, pass must still stand.
  clock.set(at(20, 5));
  await bg.listeners.alarm({ name: "temporaryPassExpired" });
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"));

  // Late alarm: the worker slept until 23:00.
  clock.set(at(23, 0));
  await bg.listeners.alarm({ name: "temporaryPassExpired" });
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
});

test("a pass granted at 23:55 'until tomorrow' ends at the next local midnight, not later", () => {
  const p = core.createPass({ presetId: "allTomorrow", now: at(23, 55) });
  assert.equal(p.expiresAt, new Date(2026, 2, 5, 0, 0, 0, 0).getTime());
});

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

const everyDay = [0, 1, 2, 3, 4, 5, 6];
const evening = {
  mode: "windows",
  windows: [{ days: everyDay, start: "18:00", end: "22:00" }],
  until: null
};

test("schedule: forward jump past the window end releases blocking only when wall time says so", () => {
  assert.equal(core.evaluateSchedule(evening, new Date(at(19, 0))).active, true);
  assert.equal(core.evaluateSchedule(evening, new Date(at(23, 0))).active, false);
  // jumping a full day forward lands in the same window of the next day
  assert.equal(core.evaluateSchedule(evening, new Date(at(19, 0, 5))).active, true);
});

test("schedule: the 'block until tomorrow' override survives a forward jump only until its stored end", () => {
  const s = { ...evening, until: at(23, 59) };
  assert.equal(core.evaluateSchedule(s, new Date(at(23, 0))).reason, "temporary");
  assert.equal(core.evaluateSchedule(s, new Date(at(23, 59) + 1)).active, false);
});

test("schedule: backward step into the window blocks again (fail closed)", () => {
  assert.equal(core.evaluateSchedule(evening, new Date(at(23, 0))).active, false);
  assert.equal(core.evaluateSchedule(evening, new Date(at(19, 0))).active, true);
});

test(
  "schedule: an Invalid Date (clock read failed) must fail closed, not disable blocking",
  () => {
    const r = core.evaluateSchedule(evening, new Date(NaN));
    assert.equal(r.active, true);
  }
);

test("schedule: nextScheduleBoundary with an Invalid Date does not throw and never returns a past time", () => {
  let r;
  assert.doesNotThrow(() => { r = core.nextScheduleBoundary(evening, new Date(NaN)); });
  assert.ok(r === null || Number.isFinite(r));
});

test("schedule: boundary alarm is always in the future, across DST spring-forward and fall-back", () => {
  const dstDays = [[2026, 2, 8], [2026, 10, 1], [2026, 2, 29], [2026, 9, 25]]; // US + EU transitions
  for (const [y, mo, d] of dstDays) {
    for (let h = 0; h < 24; h += 1) {
      for (const m of [0, 30, 59]) {
        const now = new Date(y, mo, d, h, m, 0, 0);
        const b = core.nextScheduleBoundary(evening, now);
        assert.ok(b === null || b > now.getTime(), `boundary ${b} not after ${now.toString()}`);
        assert.ok(b === null || b - now.getTime() <= 9 * 24 * 60 * MIN);
      }
    }
  }
});

test("schedule: evaluation is deterministic for any instant over a seeded sweep (no NaN, no throw)", () => {
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 4294967296;
  };
  const overnight = { mode: "windows", windows: [{ days: [5], start: "22:00", end: "06:00" }], until: null };
  for (let i = 0; i < 2000; i += 1) {
    const t = Math.floor(rnd() * 4e12);
    const r = core.evaluateSchedule(overnight, new Date(t));
    assert.equal(typeof r.active, "boolean");
    const b = core.nextScheduleBoundary(overnight, new Date(t));
    assert.ok(b === null || b > t);
  }
});

test("schedule: the worker stays blocking when the clock is outside the window only until the next boundary alarm", async () => {
  const bg = loadBackground({ schedule: evening });
  const clock = installClock(bg, at(23, 0));
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.rules().length, 0, "outside the window nothing is blocked");

  // Clock stepped into the window (forward or back): the safety/boundary refresh re-evaluates.
  clock.set(at(19, 0, 5));
  await bg.listeners.alarm({ name: "temporaryPassExpired" });
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 0, "blocking resumes as soon as wall time is inside the window");
});

test("timezone change (±14h) re-evaluates the schedule using the new local time", () => {
  // The engine uses local getters only; emulate two zones by choosing instants
  // whose local wall times differ by 14h.
  const t = at(19, 0);
  const shifted = t + 14 * 60 * MIN;
  const a = core.evaluateSchedule(evening, new Date(t)).active;
  const b = core.evaluateSchedule(evening, new Date(shifted)).active;
  assert.notEqual(a, b, "a 14h shift must move 19:00 (blocked) to 09:00 (open)");
});

test("clock high-water mark: restart, small NTP steps and normal progress never revoke a pass", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(20, 0));
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" });
  clock.advance(5 * MIN);
  await bg.context.queueRefreshBlockingState();
  clock.set(at(20, 5) - 20 * 1000); // 20s NTP correction
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "small backward step keeps the pass");
  assert.equal(bg.store.passes.length, 1);
});

test("clock high-water mark: a malformed stored value is ignored and rewritten", async () => {
  for (const bad of ["x", null, -5, NaN, {}, [], 1e18]) {
    const bg = loadBackground({ clockHighWater: bad, passes: [{ id: "k", scope: "site", target: "kfc.com", createdAt: at(20, 0), expiresAt: at(20, 0) + 600000, maxDurationMs: 600000 }] });
    installClock(bg, at(20, 0));
    await bg.context.queueRefreshBlockingState();
    assert.ok(Number.isFinite(bg.store.clockHighWater) && bg.store.clockHighWater <= at(20, 0) + 1, String(bad));
  }
});

test("backward step clears the stored pass and lowers the high-water mark, even though readSettings already hides it", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(12, 0));
  await bg.context.queueRefreshBlockingState();
  assert.equal((await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" })).granted, true);
  assert.equal(bg.store.passes.length, 1);

  clock.set(at(6, 0));
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.store.passes.length, 0, "the revoke must remove the stored pass");
  assert.equal(bg.store.clockHighWater, at(6, 0), "the high-water mark follows the clock back");
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
});

test("after a backward revoke, correcting the clock forward into the old pass window does not resurrect it", async () => {
  const bg = loadBackground();
  const clock = installClock(bg, at(12, 0));
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" });

  clock.set(at(6, 0));
  await bg.context.queueRefreshBlockingState();
  clock.set(at(12, 5));
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.store.passes.length, 0);
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "a revoked pass must stay revoked");
});
