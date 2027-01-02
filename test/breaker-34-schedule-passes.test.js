"use strict";
/**
 * breaker-34 (a)+(c): schedule semantics (overnight, start == end, weekday masks
 * across midnight, DST in zones whose clock jumps at midnight), alarm re-arm after
 * a worker restart, and pass expiry under backward clock jumps, late alarms and
 * overlapping passes. Time is injected (Date.now patched; TZ set in process and
 * restored). Everything here is deterministic.
 */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");

const Core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const ORIGINAL_TZ = process.env.TZ;
const RealDate = Date;
let skew = 0;
// A Date whose "now" can be moved: installed on the global BEFORE a worker is loaded,
// so both the test's engine and the sandboxed worker read the same injected clock.
class SkewDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(RealDate.now() + skew); else super(...args); }
  static now() { return RealDate.now() + skew; }
}
function useClock() { global.Date = SkewDate; }
test.afterEach(() => { global.Date = RealDate; skew = 0; });
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

const MIN = 60000;
const sched = (days, start, end) => ({ mode: "windows", windows: [{ days, start, end }], until: null });
const active = (s, y, mo, d, h, mi) => Core.evaluateSchedule(s, new Date(y, mo - 1, d, h, mi)).active;
// 2027-03-05 is a Friday.
const FRI = [2027, 3, 5];

test("breaker-34 (a): overnight 22:00-06:00 on Friday only covers Fri night and Sat early morning, not Fri early morning or Sat night", () => {
  process.env.TZ = "UTC";
  const s = sched([5], "22:00", "06:00");
  assert.equal(active(s, 2027, 3, 5, 21, 59), false);
  assert.equal(active(s, 2027, 3, 5, 22, 0), true);
  assert.equal(active(s, 2027, 3, 5, 23, 59), true);
  assert.equal(active(s, 2027, 3, 6, 0, 0), true, "Saturday 00:00 belongs to Friday's occurrence");
  assert.equal(active(s, 2027, 3, 6, 5, 59), true);
  assert.equal(active(s, 2027, 3, 6, 6, 0), false, "end is exclusive");
  assert.equal(active(s, 2027, 3, 5, 3, 0), false, "Friday 03:00 belongs to Thursday's occurrence, not listed");
  assert.equal(active(s, 2027, 3, 6, 23, 0), false);
});

test("breaker-34 (a): Saturday-to-Sunday and Sunday-to-Monday wrap the week correctly (day 6 -> 0, day 0 -> 1)", () => {
  process.env.TZ = "UTC";
  const sat = sched([6], "23:00", "02:00");
  assert.equal(active(sat, 2027, 3, 7, 1, 0), true, "Sunday 01:00 from Saturday's window");
  assert.equal(active(sat, 2027, 3, 8, 1, 0), false);
  const sun = sched([0], "23:00", "02:00");
  assert.equal(active(sun, 2027, 3, 8, 1, 0), true, "Monday 01:00 from Sunday's window");
  assert.equal(active(sun, 2027, 3, 7, 1, 0), false, "Sunday 01:00 is Saturday's, not listed");
});

test("breaker-34 (a): start == end means the whole listed local day, and nothing on the neighbours", () => {
  process.env.TZ = "UTC";
  const s = sched([1], "09:00", "09:00");
  assert.equal(active(s, 2027, 3, 8, 0, 0), true);
  assert.equal(active(s, 2027, 3, 8, 23, 59), true);
  assert.equal(active(s, 2027, 3, 7, 23, 59), false);
  assert.equal(active(s, 2027, 3, 9, 0, 0), false);
});

test("breaker-34 (a): empty / garbage day masks and 24:00 / 7:5 / numeric times are normalised or dropped, never crash, never switch blocking off", () => {
  process.env.TZ = "UTC";
  for (const days of [[], null, "mon", [9, -1, "x"], [{}], undefined]) {
    const s = { mode: "windows", windows: [{ days, start: "09:00", end: "17:00" }], until: null };
    assert.doesNotThrow(() => Core.evaluateSchedule(s, new Date()));
    assert.equal(Core.evaluateSchedule(s, new Date(2027, 2, 5, 10, 0)).active, true, JSON.stringify(days));
  }
  for (const w of [{ start: "24:00", end: "07:00" }, { start: 9, end: 17 }, { start: "", end: "" }, { start: "09:00" }, null, "x"]) {
    const s = { mode: "windows", windows: [w], until: null };
    assert.equal(Core.evaluateSchedule(s, new Date(2027, 2, 5, 3, 0)).active, true, `unusable window ${JSON.stringify(w)} must fail closed to 'always'`);
  }
});

test("breaker-34 (a): in zones whose DST clock jumps AT MIDNIGHT (Havana, Cairo, Beirut) no schedule answer changes between now and nextScheduleBoundary", () => {
  const DAY = 86400000;
  const anchors = { "America/Havana": [Date.UTC(2027, 2, 13), Date.UTC(2027, 10, 6)], "Africa/Cairo": [Date.UTC(2027, 3, 29), Date.UTC(2027, 9, 28)], "Asia/Beirut": [Date.UTC(2027, 2, 26), Date.UTC(2027, 9, 29)] };
  const times = ["00:00", "00:30", "01:00", "23:30", "22:00", "06:00"];
  for (const tz of Object.keys(anchors)) {
    process.env.TZ = tz;
    if (new Date(2027, 6, 1).getTimezoneOffset() === new Date(2027, 0, 1).getTimezoneOffset()) continue; // TZ not honoured here
    for (const a of anchors[tz]) {
      for (const st of times) for (const en of times) for (const days of [[0, 1, 2, 3, 4, 5, 6], [5]]) {
        const s = sched(days, st, en);
        let now = a;
        for (let guard = 0; now < a + 3 * DAY && guard < 12; guard += 1) {
          const b = Core.nextScheduleBoundary(s, new Date(now));
          const base = Core.evaluateSchedule(s, new Date(now)).active;
          const horizon = b === null ? a + 3 * DAY : Math.min(b, a + 3 * DAY);
          for (let t = now; t < horizon; t += 5 * MIN) {
            assert.equal(Core.evaluateSchedule(s, new Date(t)).active, base, `${tz} ${st}-${en} [${days}] ${new Date(now).toISOString()} flipped at ${new Date(t).toISOString()} before ${b && new Date(b).toISOString()}`);
          }
          if (b === null) break;
          now = b;
        }
      }
    }
  }
});

test("breaker-34 (a): spring-forward and fall-back never produce a boundary that is not strictly in the future (no alarm storm)", () => {
  const DAY = 86400000;
  for (const tz of ["America/New_York", "Europe/London", "Australia/Lord_Howe"]) {
    process.env.TZ = tz;
    for (const a of [Date.UTC(2027, 2, 13), Date.UTC(2027, 2, 27), Date.UTC(2027, 9, 30), Date.UTC(2027, 10, 6), Date.UTC(2027, 3, 3), Date.UTC(2027, 9, 2)]) {
      for (let off = 0; off < 3 * DAY; off += 17 * MIN) {
        const now = a + off;
        for (const s of [sched([0, 1, 2, 3, 4, 5, 6], "02:00", "03:00"), sched([0], "01:30", "01:30"), sched([5, 6], "22:00", "06:00")]) {
          const b = Core.nextScheduleBoundary(s, new Date(now));
          assert.ok(b === null || b > now, `${tz} ${new Date(now).toISOString()} boundary ${b}`);
          assert.ok(b === null || b - now <= 8 * DAY + 2 * 3600e3, `${tz} boundary absurdly far: ${(b - now) / DAY} days`);
        }
      }
    }
  }
});

const FAST = { schemaVersion: 2, enabled: true, fastFoodSitesEnabled: true, deliverySitesEnabled: true, enabledCountries: ["US"] };

test("breaker-34 (a): a freshly restarted worker (cold alarms, onStartup) re-arms the schedule alarm for the next boundary and the safety alarm", async () => {
  process.env.TZ = "UTC";
  const windowed = { ...FAST, schedule: sched([0, 1, 2, 3, 4, 5, 6], "22:00", "06:00") };
  const bg = loadBackground(windowed);
  assert.deepEqual(bg.alarms(), {}, "cold start: no alarms yet");
  await bg.listeners.startup();
  await bg.evalIn("refreshChain");
  const alarms = bg.alarms();
  assert.ok(alarms.scheduleBoundaryReached, "schedule alarm not re-armed");
  assert.equal(alarms.scheduleBoundaryReached.when, Core.nextScheduleBoundary(windowed.schedule, new Date(Date.now())));
  assert.ok(alarms.scheduleBoundaryReached.when > Date.now());
  assert.equal(alarms.fitshieldSafetyRefresh.periodInMinutes, 15);
});

test("breaker-34 (a): firing the schedule alarm late (after the boundary was already passed) re-arms the NEXT boundary, not the one already behind", async () => {
  process.env.TZ = "UTC";
  const s = sched([0, 1, 2, 3, 4, 5, 6], "22:00", "06:00");
  useClock();
  const bg = loadBackground({ ...FAST, schedule: s });
  await bg.listeners.startup();
  await bg.evalIn("refreshChain");
  const first = bg.alarms().scheduleBoundaryReached.when;
  skew = first + 7 * 3600e3 - RealDate.now(); // alarm delivered 7 hours late (laptop slept)
  await bg.listeners.alarm({ name: "scheduleBoundaryReached" });
  await bg.evalIn("refreshChain");
  const next = bg.alarms().scheduleBoundaryReached.when;
  const lateNow = first + 7 * 3600e3;
  assert.ok(next > lateNow, `re-armed ${new Date(next).toISOString()} which is not after the late delivery`);
  assert.equal(next, Core.nextScheduleBoundary(s, new Date(lateNow)));
});

test("breaker-34 (c): a second pass for the same site replaces the first (no stacking), a pass for another site persists beside it, the alarm points at the earliest expiry, and revoke ends all", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground(FAST);
  await bg.listeners.startup();
  const a = await bg.message({ type: "grantPass", site: "fast-food-mcdonalds-com", presetId: "site10" });
  const b = await bg.message({ type: "grantPass", site: "fast-food-mcdonalds-com", presetId: "site10" });
  assert.ok(a.ok && b.ok);
  assert.equal(bg.store.passes.length, 1, "same target replaces");
  const c = await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  assert.ok(c.ok, JSON.stringify(c));
  assert.equal(bg.store.passes.length, 2);
  assert.equal(bg.alarms().temporaryPassExpired.when, Math.min(...bg.store.passes.map((p) => p.expiresAt)));
  assert.equal((await bg.message({ type: "revokeAllPasses" })).ok, true);
  assert.equal((bg.store.passes || []).length, 0);
  assert.equal(bg.alarms().temporaryPassExpired, undefined);
});

test("breaker-34 (c): the pass alarm firing an hour late removes the expired pass from storage and restores the redirect rules", async () => {
  process.env.TZ = "UTC";
  useClock();
  const bg = loadBackground(FAST);
  await bg.listeners.startup();
  await bg.evalIn("refreshChain");
  const baseline = bg.rules().length;
  const g = await bg.message({ type: "grantPass", site: "fast-food-mcdonalds-com", presetId: "site10" });
  assert.ok(g.ok);
  const during = bg.rules().length;
  skew = g.expiresAt + 3600e3 - RealDate.now();
  await bg.listeners.alarm({ name: "temporaryPassExpired" });
  await bg.evalIn("refreshChain");
  assert.equal((bg.store.passes || []).length, 0, "expired pass left in storage");
  assert.equal(bg.rules().length, baseline, `rules ${during} -> ${bg.rules().length}, expected back to ${baseline}`);
});

test("breaker-34 (c): the clock jumping BACKWARD past the grant kills the pass (fail closed) and a pass minted in a 'future' clock cannot be stretched", () => {
  const now = 1_800_000_000_000;
  const pass = Core.createPass({ presetId: "site10", target: "mcdonalds.com", now });
  const live = (t) => Core.activePasses([pass], t).length;
  assert.equal(live(now + MIN), 1);
  assert.equal(live(now - 2 * MIN), 0, "clock stepped back more than a minute behind the grant");
  assert.equal(live(now - 3600e3), 0);
  assert.equal(live(pass.expiresAt), 0, "expiry is exclusive");
  // Tampered record: expiry stretched far beyond the preset's own duration.
  const stretched = { ...pass, expiresAt: now + 30 * 86400e3, maxDurationMs: 30 * 86400e3 };
  assert.equal(Core.activePasses([stretched], now + 2 * 86400e3).length, 0, "no pass may outlive 24 hours");
  assert.equal(Core.activePasses([{ ...pass, maxDurationMs: undefined, expiresAt: now + 90 * 86400e3 }], now + 2 * 86400e3).length, 0);
});

test("breaker-34 (c): findCoveringPass honours the narrowest-valid overlap: an expired all-scope pass never shadows a live site pass", () => {
  const now = 1_800_000_000_000;
  const expiredAll = Core.createPass({ presetId: "all30", now: now - 3 * 3600e3 });
  const liveSite = Core.createPass({ presetId: "site10", target: "mcdonalds.com", now });
  const hit = Core.findCoveringPass([expiredAll, liveSite], { domain: "www.mcdonalds.com" }, now + MIN);
  assert.ok(hit && hit.id === liveSite.id);
  assert.equal(Core.findCoveringPass([expiredAll, liveSite], { domain: "other.example" }, now + MIN), null);
});


test("breaker-34 (c): one blocking refresh with 150 live passes costs at most ~10x one with a single pass", { timeout: 60000 }, async () => {
  process.env.TZ = "UTC";
  const now = Date.now();
  const mk = (n) => Array.from({ length: n }, (_, i) => Core.createPass({ presetId: "site10", target: `site${i}.example`, now }));
  const timeRefresh = async (n) => {
    const bg = loadBackground({ ...FAST, passes: mk(n) });
    await bg.listeners.startup();
    await bg.evalIn("refreshChain");
    const cpu = startCpuClock();
    await bg.evalIn("refreshBlockingState()");
    return cpu();
  };
  const one = await timeRefresh(1);
  const many = await timeRefresh(150);
  assert.ok(many < Math.max(10 * one, 250), `1 pass ${one.toFixed(0)} ms, 150 passes ${many.toFixed(0)} ms`);
});
