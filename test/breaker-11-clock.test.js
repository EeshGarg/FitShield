"use strict";
/**
 * Breaker round 11: time and clock faults.
 *
 * DST in four zones (America/New_York, Europe/London, Australia/Lord_Howe with
 * its 30-minute shift, Asia/Kolkata with none), clock steps, broken clocks and
 * the pass-limit ledger. Zone-dependent engine checks run in a child process
 * started with TZ set (the way tools/gen-logic-parity.js does it), so this file
 * never depends on the machine's zone. Worker checks set process.env.TZ in
 * process and restore it afterwards.
 *
 * A test marked { todo: "breaker-11: ..." } reproduces a defect and fails until
 * the owning lane fixes it; node:test reports it as todo. Everything is
 * deterministic: fixed instants, no random input.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const CORE_PATH = path.join(__dirname, "..", "extension", "fitshield-core.js");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

const ORIGINAL_TZ = process.env.TZ;
test.after(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const local = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const windowSchedule = (start, end) => ({
  mode: "windows",
  windows: [{ days: ALL_DAYS, start, end }],
  until: null
});

// ---------------------------------------------------------------------------
// Child process: per zone, find where nextScheduleBoundary lands against the
// instant evaluateSchedule really flips (scanned minute by minute).
// ---------------------------------------------------------------------------

const CHILD = `
const core = require(process.argv[1]);
const job = JSON.parse(process.argv[2]);
const MIN = 60000;
const sched = (s, e) => ({ mode: "windows", windows: [{ days: [0,1,2,3,4,5,6], start: s, end: e }], until: null });
const flipsFor = (sc, from, to) => {
  const flips = [];
  let prev = core.evaluateSchedule(sc, new Date(from)).active;
  for (let m = from + MIN; m <= to; m += MIN) {
    const a = core.evaluateSchedule(sc, new Date(m)).active;
    if (a !== prev) { flips.push(m); prev = a; }
  }
  return flips;
};
const out = { zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
if (job.kind === "cases") {
  out.cases = job.cases.map((c) => {
    const sc = sched(c.start, c.end);
    const now = Date.parse(c.now);
    const flips = flipsFor(sc, now, now + 30 * 3600000);
    const b = core.nextScheduleBoundary(sc, new Date(now));
    return { start: c.start, end: c.end, now: c.now, boundary: b === null ? null : new Date(b).toISOString(),
      flip: flips.length ? new Date(flips[0]).toISOString() : null,
      active: core.evaluateSchedule(sc, new Date(now)).active };
  });
} else if (job.kind === "continuity") {
  // Every minute from the window start (first occurrence) to its end must be active.
  const sc = sched(job.start, job.end);
  const from = Date.parse(job.from), to = Date.parse(job.to);
  const gaps = [];
  for (let m = from; m < to; m += MIN) {
    if (!core.evaluateSchedule(sc, new Date(m)).active) gaps.push(new Date(m).toISOString());
  }
  out.gaps = gaps.length; out.firstGap = gaps[0] || null; out.lastGap = gaps[gaps.length - 1] || null;
} else if (job.kind === "sweep") {
  const times = [];
  for (let h = 0; h < 24; h++) for (const m of [0, 15, 30, 45]) if (h < 4 || h >= 22) times.push(String(h).padStart(2,"0") + ":" + String(m).padStart(2,"0"));
  const tr = Date.parse(job.at);
  const from = tr - 6 * 3600000, to = tr + 6 * 3600000;
  let bad = 0, total = 0, throws = 0; const examples = [];
  for (const s of times) for (const e of times) {
    if (s === e) continue;
    const sc = sched(s, e);
    const flips = flipsFor(sc, from, to);
    for (let now = from; now < to; now += 15 * MIN) {
      total++;
      let b;
      try { b = core.nextScheduleBoundary(sc, new Date(now)); } catch (x) { throws++; continue; }
      const f = flips.find((x) => x > now);
      if (f && (b === null || b > f)) {
        bad++;
        if (examples.length < 3) examples.push(s + "-" + e + " now " + new Date(now).toISOString() + " boundary " + (b && new Date(b).toISOString()) + " flip " + new Date(f).toISOString());
      }
    }
  }
  out.bad = bad; out.total = total; out.throws = throws; out.examples = examples;
}
process.stdout.write(JSON.stringify(out));
`;

function inZone(zone, job) {
  const r = spawnSync(process.execPath, ["-e", CHILD, CORE_PATH, JSON.stringify(job)], {
    env: { ...process.env, TZ: zone },
    encoding: "utf8",
    timeout: 120000
  });
  assert.equal(r.status, 0, `child for ${zone} failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

// ---------------------------------------------------------------------------
// 1. Schedule boundaries around DST
// ---------------------------------------------------------------------------

const SPRING = {
  "America/New_York": "2026-03-08T07:00:00Z", // 02:00 EST -> 03:00 EDT
  "Europe/London": "2026-03-29T01:00:00Z", // 01:00 GMT -> 02:00 BST
  "Australia/Lord_Howe": "2026-10-03T15:30:00Z" // 02:00 -> 02:30
};

for (const [zone, at] of Object.entries(SPRING)) {
  test(`${zone} spring-forward: the boundary alarm never lands after the minute the schedule really flips (windows in and across the skipped time)`, () => {
    const r = inZone(zone, { kind: "sweep", at });
    assert.equal(r.throws, 0);
    assert.equal(r.bad, 0, `${r.bad}/${r.total} late boundaries, e.g. ${r.examples.join(" | ")}`);
  });
}

test("Asia/Kolkata (no DST): the boundary is exactly the flip for every window over a whole day", () => {
  const r = inZone("Asia/Kolkata", { kind: "sweep", at: "2026-03-08T07:00:00Z" });
  assert.equal(r.throws, 0);
  assert.equal(r.bad, 0, r.examples.join(" | "));
});

test(
  "America/New_York fall-back: a window re-entered during the repeated hour still gets a boundary at the re-entry (22:00-01:30)",
  { todo: "breaker-11: nextScheduleBoundary skips the repeated hour" },
  () => {
    const [c] = inZone("America/New_York", {
      kind: "cases",
      cases: [{ start: "22:00", end: "01:30", now: "2026-11-01T05:45:00Z" }] // 01:45 EDT
    }).cases;
    // evaluateSchedule flips to active again at 06:00Z (01:00 EST). The worker arms ONE
    // alarm from this value, so a boundary of the next day leaves the redirect rules
    // wrong until the 15-minute safety refresh, which re-arms the same wrong value.
    assert.ok(c.boundary !== null && Date.parse(c.boundary) <= Date.parse(c.flip), `boundary ${c.boundary}, schedule flips ${c.flip}`);
  }
);

test(
  "Europe/London fall-back: same repeated-hour miss (22:00-01:30, now 01:45 BST)",
  { todo: "breaker-11: nextScheduleBoundary skips the repeated hour" },
  () => {
    const [c] = inZone("Europe/London", {
      kind: "cases",
      cases: [{ start: "22:00", end: "01:30", now: "2026-10-25T00:45:00Z" }]
    }).cases;
    assert.ok(c.boundary !== null && Date.parse(c.boundary) <= Date.parse(c.flip), `boundary ${c.boundary}, schedule flips ${c.flip}`);
  }
);

test(
  "Australia/Lord_Howe fall-back (30-minute repeat): same miss (00:00-01:45, now 01:45 LHDT)",
  { todo: "breaker-11: nextScheduleBoundary skips the repeated hour" },
  () => {
    const [c] = inZone("Australia/Lord_Howe", {
      kind: "cases",
      cases: [{ start: "00:00", end: "01:45", now: "2026-04-04T14:45:00Z" }]
    }).cases;
    assert.ok(c.boundary !== null && Date.parse(c.boundary) <= Date.parse(c.flip), `boundary ${c.boundary}, schedule flips ${c.flip}`);
  }
);

test(
  "America/Havana spring-forward at MIDNIGHT: a window starting in the skipped 00:15 gets its boundary at the first real minute (01:00), not 01:15",
  { todo: "breaker-11: localMomentAt rolls a skipped time forward when the whole prefix of the day is skipped" },
  () => {
    const [c] = inZone("America/Havana", {
      kind: "cases",
      cases: [{ start: "00:15", end: "01:15", now: "2026-03-07T23:00:00Z" }]
    }).cases;
    assert.ok(c.boundary !== null && Date.parse(c.boundary) <= Date.parse(c.flip), `boundary ${c.boundary} is after the flip ${c.flip}`);
  }
);

test(
  "America/New_York fall-back: a window 01:30-06:00 that has started stays active through the repeated 01:00-01:30 (blocking must not lift for 30 minutes mid-window)",
  { todo: "breaker-11: wall-clock minutes make a started window look un-started in the repeated hour" },
  () => {
    const r = inZone("America/New_York", {
      kind: "continuity",
      start: "01:30",
      end: "06:00",
      from: "2026-11-01T05:30:00Z", // first 01:30 (EDT)
      to: "2026-11-01T11:00:00Z" // 06:00 EST
    });
    assert.equal(r.gaps, 0, `${r.gaps} inactive minutes between window start and end, first ${r.firstGap}, last ${r.lastGap}`);
  }
);

test("America/New_York: an overnight window 22:00-06:00 is active in every minute across both DST changes", () => {
  for (const [from, to] of [
    ["2026-03-08T03:00:00Z", "2026-03-08T10:00:00Z"], // 22:00 EST Sat -> 06:00 EDT Sun
    ["2026-11-01T02:00:00Z", "2026-11-01T11:00:00Z"] // 22:00 EDT Sat -> 06:00 EST Sun
  ]) {
    const r = inZone("America/New_York", { kind: "continuity", start: "22:00", end: "06:00", from, to });
    assert.equal(r.gaps, 0, `${from}: gap first ${r.firstGap}`);
  }
});

// ---------------------------------------------------------------------------
// 2. "Until tomorrow" on a 25-hour day
// ---------------------------------------------------------------------------

test(
  "'allTomorrow' pass granted at 00:30 on the 25-hour fall-back day lasts until midnight, not 23:30",
  { todo: "breaker-11: normalizePass clamps to 1440 minutes, 30 minutes short of the promised midnight" },
  () => {
    process.env.TZ = "America/New_York";
    const granted = local(2026, 11, 1, 0, 30);
    const pass = core.createPass({ presetId: "allTomorrow", now: granted });
    assert.equal(pass.expiresAt, local(2026, 11, 2, 0, 0), "createPass promises local midnight");
    const lateEvening = local(2026, 11, 1, 23, 45); // 23:45 EST
    assert.equal(core.activePasses([pass], lateEvening).length, 1, "the pass the user was shown is dead at 23:45");
  }
);

test("'allTomorrow' on the 23-hour spring day and on a normal day ends exactly at the next local midnight", () => {
  process.env.TZ = "America/New_York";
  for (const [y, mo, d, h] of [[2026, 3, 8, 0], [2026, 3, 8, 12], [2026, 6, 10, 23]]) {
    const granted = local(y, mo, d, h, 30);
    const pass = core.createPass({ presetId: "allTomorrow", now: granted });
    const midnight = local(y, mo, d + 1, 0, 0);
    assert.equal(pass.expiresAt, midnight);
    assert.equal(core.activePasses([pass], midnight - 1).length, 1);
    assert.equal(core.activePasses([pass], midnight).length, 0, "dead exactly at midnight");
  }
});

// ---------------------------------------------------------------------------
// 3. Pass-limit boundaries and the ledger
// ---------------------------------------------------------------------------

const cfg = (limit, cooldown) => ({ passDailyLimit: limit, passCooldownMinutes: cooldown });

test("cooldown arithmetic: exactly equal, one ms early and one ms late", () => {
  process.env.TZ = "America/New_York";
  const t = local(2026, 6, 10, 12, 0);
  const ledger = [t];
  const end = t + 30 * MIN;
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), end - 1).ok, false);
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), end - 1).nextPassAt, end);
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), end).ok, true, "available exactly at the end");
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), end + 1).ok, true);
});

test("the daily limit resets at the true local midnight on the 23-hour and 25-hour days, and not an hour away", () => {
  process.env.TZ = "America/New_York";
  for (const day of [[2026, 3, 8], [2026, 11, 1]]) {
    const [y, mo, d] = day;
    const ledger = [local(y, mo, d, 10)];
    const midnight = local(y, mo, d + 1);
    const at = core.evaluatePassLimit(ledger, cfg(1, 0), local(y, mo, d, 11));
    assert.equal(at.ok, false);
    assert.equal(at.resetsAt, midnight, `${day}: resetsAt`);
    assert.equal(core.evaluatePassLimit(ledger, cfg(1, 0), midnight - 1).ok, false);
    assert.equal(core.evaluatePassLimit(ledger, cfg(1, 0), midnight).ok, true);
  }
});

test("a held limit loosening takes effect at the local midnight exactly, also on the 23-hour spring day", async () => {
  process.env.TZ = "America/New_York";
  for (const [y, mo, d] of [[2026, 3, 8], [2026, 6, 10]]) {
    const bg = loadBackground({ passDailyLimit: 3, passCooldownMinutes: 60 });
    const clock = installClock(bg, local(y, mo, d, 10));
    await bg.message({ type: "getBlockState" });
    const resp = await bg.message({ type: "setPassLimits", passDailyLimit: 0, passCooldownMinutes: 0 });
    assert.equal(resp.effective.passDailyLimit, 3, "loosening is held, not applied");
    const midnight = local(y, mo, d + 1);
    assert.equal(resp.pending.effectiveAt, midnight);
    clock.set(midnight - 1);
    assert.equal((await bg.message({ type: "getBlockState" })).passDailyLimit, 3, "1 ms before midnight still held");
    clock.set(midnight);
    assert.equal((await bg.message({ type: "getBlockState" })).passDailyLimit, 0, "in force at midnight");
  }
});

test(
  "stepping the clock forward and taking one pass must not erase today's real grants once the clock is corrected",
  { todo: "breaker-11: appendPassLedger prunes with the wrong clock, dropping the real entries" },
  () => {
    process.env.TZ = "America/New_York";
    const base = local(2026, 6, 10, 12, 0);
    const ledger = [base, base + MIN]; // limit 2 reached
    const settings = cfg(2, 0);
    assert.equal(core.evaluatePassLimit(ledger, settings, base + 2 * MIN).ok, false);
    for (const days of [2, 3, 5, 40]) {
      const grantedAtWrongClock = core.appendPassLedger(ledger, base + days * DAY);
      const back = core.evaluatePassLimit(grantedAtWrongClock, settings, base + 5 * MIN);
      assert.equal(back.ok, false, `after a +${days} day step, one grant and a correction, the day's limit was forgotten (used ${back.passesUsedToday} of 2)`);
    }
  }
);

test(
  "a clock stuck at the maximum Date value cannot wipe the ledger in the worker",
  { todo: "breaker-11: localMidnight(8.64e15, -1) is NaN so every older entry is dropped" },
  async () => {
    process.env.TZ = "America/New_York";
    const bg = loadBackground({ passDailyLimit: 1, passCooldownMinutes: 0 });
    const clock = installClock(bg, local(2026, 6, 10, 12));
    assert.equal((await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" })).granted, true);
    clock.set(8.64e15);
    await bg.message({ type: "grantPass", site: "delivery-ubereats-com", presetId: "site10" });
    clock.set(local(2026, 6, 10, 12, 5));
    // The first grant after a backward step answers "revoked"; the next one is the real question.
    const attempts = [];
    for (let i = 0; i < 2; i += 1) {
      attempts.push(await bg.message({ type: "grantPass", site: "delivery-ubereats-com", presetId: "site10" }));
    }
    assert.ok(attempts.every((a) => a.granted !== true), `limit 1 was reused after the clock returned (${attempts.map((a) => a.granted || a.reason)}); ledger ${JSON.stringify(bg.store.passLedger)}`);
  }
);

test(
  "a broken clock (Date.now() is NaN) is refused, not answered 'granted' with nothing stored and a null written to the ledger",
  { todo: "breaker-11: grantPass at a NaN clock reports success" },
  async () => {
    process.env.TZ = "America/New_York";
    const bg = loadBackground({ passDailyLimit: 1, passCooldownMinutes: 0 });
    const clock = installClock(bg, local(2026, 6, 10, 12));
    assert.equal((await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" })).granted, true);
    const before = bg.store.passes.length;
    clock.set(NaN);
    const r = await bg.message({ type: "grantPass", site: "delivery-ubereats-com", presetId: "site10" });
    const stored = bg.store.passes.length;
    assert.ok(r.granted !== true || stored > before, `granted:true but ${stored} passes stored (was ${before}), ledger ${JSON.stringify(bg.store.passLedger)}`);
    assert.ok(!(bg.store.passLedger || []).includes(null), "a null was written into the ledger");
  }
);

test("a clock at 1970-01-02 or year 2038+ still counts and limits grants (no wrap, no NaN)", async () => {
  process.env.TZ = "America/New_York";
  for (const start of [local(1970, 1, 2, 12), local(2038, 1, 19, 4), local(2100, 12, 31, 23, 59)]) {
    const bg = loadBackground({ passDailyLimit: 1, passCooldownMinutes: 0 });
    installClock(bg, start);
    assert.equal((await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" })).granted, true, new Date(start).toISOString());
    const second = await bg.message({ type: "grantPass", site: "delivery-ubereats-com", presetId: "site10" });
    assert.notEqual(second.granted, true, `${new Date(start).toISOString()}: limit 1 not enforced`);
    assert.equal(second.reason, "daily-limit");
  }
});

// ---------------------------------------------------------------------------
// 4. Extreme clocks against the schedule
// ---------------------------------------------------------------------------

test("nextScheduleBoundary and evaluateSchedule at extreme instants never throw, and a boundary is finite and in the future", () => {
  process.env.TZ = "America/New_York";
  const schedules = [windowSchedule("22:00", "06:00"), windowSchedule("09:00", "09:00"), { mode: "windows", windows: [], until: null }];
  const instants = [0, 1, -1, 2 ** 31 * 1000 - 1, Date.UTC(2038, 0, 19, 3, 14, 7), 8.64e15 - 1, 8.64e15, -8.64e15, NaN];
  for (const sc of schedules) {
    for (const t of instants) {
      let b;
      assert.doesNotThrow(() => { b = core.nextScheduleBoundary(sc, new Date(t)); }, `boundary at ${t}`);
      assert.doesNotThrow(() => core.evaluateSchedule(sc, new Date(t)), `evaluate at ${t}`);
      if (b !== null && Number.isFinite(new Date(t).getTime())) {
        assert.ok(Number.isFinite(b) && b > t, `boundary ${b} for ${t}`);
      }
    }
  }
  assert.equal(core.evaluateSchedule(windowSchedule("22:00", "06:00"), new Date(NaN)).active, true, "a broken clock fails closed");
});

test("a block-until override stored in the far future keeps blocking and arms a finite alarm", () => {
  const far = { mode: "windows", windows: [{ days: ALL_DAYS, start: "01:00", end: "02:00" }], until: 8.64e15 };
  const now = local(2026, 6, 10, 12);
  assert.equal(core.evaluateSchedule(far, new Date(now)).active, true);
  const b = core.nextScheduleBoundary(far, new Date(now));
  assert.ok(Number.isFinite(b) && b > now);
});

// ---------------------------------------------------------------------------
// 5. The worker: alarms late, early, twice, never; time zone change; DST day
// ---------------------------------------------------------------------------

function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) {
      if (args.length === 0) super(wall);
      else super(...args);
    }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  return { set: (ms) => { wall = ms; }, advance: (ms) => { wall += ms; }, get: () => wall };
}

test("a schedule alarm delivered twice writes the rules once and changes nothing the second time", async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground({ schedule: windowSchedule("18:00", "22:00") });
  const clock = installClock(bg, local(2026, 6, 10, 17, 59));
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.rules().length, 0);
  clock.set(local(2026, 6, 10, 18, 0));
  await bg.listeners.alarm({ name: "scheduleBoundaryReached" });
  await bg.context.queueRefreshBlockingState();
  const rules = bg.rules().length;
  const writes = bg.ruleWrites().length;
  assert.ok(rules > 0, "blocking on at the boundary");
  await bg.listeners.alarm({ name: "scheduleBoundaryReached" });
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.rules().length, rules);
  assert.equal(bg.ruleWrites().length, writes, "the duplicate alarm rewrote the rules");
});

test("if the boundary and pass alarms never fire, the safety refresh alone lifts an expired pass and ends the window", async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground({ schedule: windowSchedule("18:00", "22:00") });
  const clock = installClock(bg, local(2026, 6, 10, 19, 0));
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "pass honoured");
  assert.ok(bg.alarms().fitshieldSafetyRefresh, "safety alarm armed");
  assert.equal(bg.alarms().fitshieldSafetyRefresh.periodInMinutes, 15);

  clock.set(local(2026, 6, 10, 19, 11)); // pass expired, its alarm lost
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "expired pass must not outlive a lost alarm");

  clock.set(local(2026, 6, 10, 22, 30)); // window ended, its alarm lost
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.equal(bg.rules().length, 0, "blocking must end with the window once any refresh runs");
});

test("a time zone change while a pass is active keeps the pass to its absolute expiry and re-evaluates the schedule locally", async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground({ schedule: windowSchedule("18:00", "22:00") });
  const start = local(2026, 6, 10, 19, 0); // 19:00 EDT, inside the window
  const clock = installClock(bg, start);
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  const passEnd = bg.store.passes[0].expiresAt;
  assert.equal(passEnd, start + 10 * MIN);

  process.env.TZ = "Pacific/Kiritimati"; // +14: it is now 09:00 next day, outside the window
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.equal(bg.rules().length, 0, "outside the window in the new zone");
  assert.equal(bg.store.passes[0].expiresAt, passEnd, "the pass did not move with the zone");

  process.env.TZ = "America/New_York";
  clock.set(passEnd + 1);
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "pass over at its absolute expiry in any zone");
});

test("a 10-minute pass granted across the spring-forward gap lasts 10 real minutes", async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground();
  const start = local(2026, 3, 8, 1, 55); // 01:55 EST; 02:00 does not exist
  const clock = installClock(bg, start);
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  clock.set(start + 9 * MIN);
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "still inside the 10 minutes (wall 03:04)");
  clock.set(start + 10 * MIN);
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "over at 10 real minutes");
});

test("clock jumps back by days then forward again: a live pass is revoked once and never revived by the return", async () => {
  process.env.TZ = "Europe/London";
  const bg = loadBackground();
  const start = local(2026, 10, 24, 20, 0);
  const clock = installClock(bg, start);
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" });
  clock.set(start - 3 * DAY);
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "revoked by the backward step");
  clock.set(start + 5 * MIN); // back inside what had been the pass window
  await bg.listeners.alarm({ name: "fitshieldSafetyRefresh" });
  await bg.context.queueRefreshBlockingState(); // the listener does not await its refresh
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "the revoked pass must stay dead");
});
