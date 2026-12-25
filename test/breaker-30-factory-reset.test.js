"use strict";
/**
 * Breaker round 30 (a): factory reset (backup.js resetAll) keeps passLedger, passLimitEnforced and
 * passLimitPending. Real background worker (test/helpers/background-harness.js) and the real
 * backup.js share ONE storage object, so a reset is followed by the worker's own reading of it.
 * Fake clock replaces Date in both the worker context and this process.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");
const backup = require("../extension/backup.js");

const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = "UTC";
const RealDate = Date;
test.after(() => {
  global.Date = RealDate;
  delete global.chrome;
  if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ;
});

const local = (y, mo, d, h = 0, mi = 0) => new RealDate(y, mo - 1, d, h, mi).getTime();

function installClock(bg, startMs) {
  let wall = startMs;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(wall); else super(...args); }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  global.Date = FakeDate;
  return { set: (ms) => { wall = ms; } };
}

function pointBackupAt(store) {
  global.chrome = {
    storage: {
      local: {
        get: async (k) => {
          if (k == null) return { ...store };
          const out = {};
          [].concat(k).forEach((x) => { if (x in store) out[x] = store[x]; });
          return out;
        },
        set: async (v) => { Object.assign(store, v); },
        remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); }
      }
    }
  };
}

const state = async (bg) => {
  const s = await bg.message({ type: "getBlockState" });
  return { limit: s.passDailyLimit, cooldown: s.passCooldownMinutes, pending: s.passLimitPending };
};
const plain = (v) => JSON.parse(JSON.stringify(v));
const backupFile = (settings) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings });

async function boot(seed, tz, when) {
  process.env.TZ = tz || "UTC";
  const bg = loadBackground(seed);
  const clock = installClock(bg, when);
  pointBackupAt(bg.store);
  return { bg, clock };
}

test("reset during a held loosening keeps the limits in force until midnight, then the reset defaults apply", async () => {
  const { bg, clock } = await boot({
    passDailyLimit: 2, passCooldownMinutes: 30,
    passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 30 },
    passLimitPending: { passDailyLimit: 5, passCooldownMinutes: 10, effectiveAt: local(2026, 3, 5) }
  }, "UTC", local(2026, 3, 4, 12));
  await backup.resetAll();
  assert.ok(bg.store.passLimitPending && bg.store.passLimitEnforced, "both hold records survive");
  const s = await state(bg);
  assert.equal(s.limit, 2);
  assert.equal(s.cooldown, 30);
  clock.set(local(2026, 3, 5) + 1000);
  const after = await state(bg);
  assert.deepEqual([after.limit, after.cooldown, after.pending], [0, 0, null], "the reset defaults supersede the earlier held change and apply at midnight");
});

test("reset then a looser import before midnight is held, a tighter one applies at once", async () => {
  const { bg, clock } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30 }, "UTC", local(2026, 3, 4, 12));
  await state(bg);
  await backup.resetAll();
  await backup.importFromText(backupFile({ passDailyLimit: 20, passCooldownMinutes: 0 }));
  const held = await state(bg);
  assert.deepEqual([held.limit, held.cooldown], [2, 30], "import cannot loosen early");
  assert.equal(held.pending.passDailyLimit, 20);
  await backup.importFromText(backupFile({ passDailyLimit: 1, passCooldownMinutes: 90 }));
  const tight = await state(bg);
  assert.deepEqual([tight.limit, tight.cooldown, tight.pending], [1, 90, null], "a tighter import applies and cancels the stale hold");
  clock.set(local(2026, 3, 5) + 1000);
  const next = await state(bg);
  assert.deepEqual([next.limit, next.cooldown], [1, 90], "the stale loosening does not come back at midnight");
});

test("a reset with no stored limit and no records leaves nothing behind", async () => {
  const { bg } = await boot({ timerSeconds: 20, stats: { a: 1 } }, "UTC", local(2026, 3, 4, 12));
  await backup.resetAll();
  assert.deepEqual(Object.keys(bg.store), []);
});

test("every malformed pending.effectiveAt after a reset still settles at the next local midnight (no dead end)", async () => {
  const variants = [Date.UTC(2099, 1, 1), 1e300, Infinity, -5, 0, "soon", null, NaN, { n: 1 }, [1], true];
  for (const effectiveAt of variants) {
    const { bg, clock } = await boot({
      passDailyLimit: 2, passCooldownMinutes: 30,
      passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 30 },
      passLimitPending: { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt }
    }, "UTC", local(2026, 3, 4, 12));
    await backup.resetAll();
    const before = await state(bg);
    assert.deepEqual([before.limit, before.cooldown], [2, 30], "not released early for " + String(effectiveAt));
    assert.equal(before.pending.effectiveAt, local(2026, 3, 5), "clamped to the next local midnight for " + String(effectiveAt));
    clock.set(local(2026, 3, 5) + 1000);
    const after = await state(bg);
    assert.deepEqual([after.limit, after.cooldown, after.pending], [0, 0, null], "settles for " + String(effectiveAt));
  }
});

test("every shape of corrupt passLimitPending (not an object) after a reset never blocks settling", async () => {
  for (const pending of ["x", 5, [], [0, 0], { passDailyLimit: "0" }, { passDailyLimit: NaN, passCooldownMinutes: 0 }, true]) {
    const { bg, clock } = await boot({
      passDailyLimit: 2, passCooldownMinutes: 30,
      passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 30 }, passLimitPending: pending
    }, "UTC", local(2026, 3, 4, 12));
    await backup.resetAll();
    const s = await state(bg);
    assert.deepEqual([s.limit, s.cooldown], [2, 30], "limits stay in force for " + JSON.stringify(pending));
    clock.set(local(2026, 3, 5) + 1000);
    const after = await state(bg);
    assert.deepEqual([after.limit, after.cooldown, after.pending], [0, 0, null], "settles for " + JSON.stringify(pending));
  }
});

test("once the worker has read the profile, a corrupt passLimitEnforced is repaired and a later reset holds the limit", async () => {
  const corrupt = [{ passDailyLimit: "3", passCooldownMinutes: "5" }, { passDailyLimit: NaN, passCooldownMinutes: NaN }, { passDailyLimit: -5, passCooldownMinutes: -1 }, [1, 2], "x", null, 7];
  for (const enforced of corrupt) {
    const { bg, clock } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30, passLimitEnforced: enforced }, "UTC", local(2026, 3, 4, 12));
    const first = await state(bg);
    assert.deepEqual([first.limit, first.cooldown], [2, 30], "the stored limit is adopted for " + JSON.stringify(enforced));
    await backup.resetAll();
    const s = await state(bg);
    assert.deepEqual([s.limit, s.cooldown], [2, 30], "reset after repair holds for " + JSON.stringify(enforced));
    clock.set(local(2026, 3, 5) + 1000);
    const after = await state(bg);
    assert.deepEqual([after.limit, after.cooldown], [0, 0], "and settles for " + JSON.stringify(enforced));
  }
});

test("a limit that outlives a reset is never stuck: huge enforced values clamp and settle", async () => {
  const { bg, clock } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30, passLimitEnforced: { passDailyLimit: 1e9, passCooldownMinutes: 1e9 } }, "UTC", local(2026, 3, 4, 12));
  await backup.resetAll();
  const s = await state(bg);
  assert.deepEqual([s.limit, s.cooldown], [20, 240]);
  clock.set(local(2026, 3, 5) + 1000);
  const after = await state(bg);
  assert.deepEqual([after.limit, after.cooldown], [0, 0]);
});

test("a clock stepped backwards after a reset does not release the limits", async () => {
  const { bg, clock } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30 }, "UTC", local(2026, 3, 4, 12));
  await state(bg);
  await backup.resetAll();
  for (const back of [local(2026, 3, 4, 11), local(2026, 3, 3, 12), local(2026, 3, 1, 12), local(2020, 1, 1)]) {
    clock.set(back);
    const s = await state(bg);
    assert.deepEqual([s.limit, s.cooldown], [2, 30], "still held at " + new RealDate(back).toISOString());
    assert.ok(s.pending && s.pending.effectiveAt > back && s.pending.effectiveAt - back <= 49 * 3600000, "hold re-anchored to a midnight within 49h of the new clock");
  }
});

test("DST: a reset the evening before a spring-forward and a fall-back settles at the local midnight", async () => {
  for (const [tz, resetAt, midnight] of [
    ["America/Detroit", local(2026, 3, 7, 12), null],
    ["America/Detroit", local(2026, 10, 31, 23, 30), null],
    ["America/Havana", local(2026, 3, 7, 12), null],
    ["Pacific/Auckland", local(2026, 9, 26, 12), null]
  ]) {
    process.env.TZ = tz;
    const start = resetAt;
    const { bg, clock } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30 }, tz, start);
    await state(bg);
    await backup.resetAll();
    const s = await state(bg);
    assert.deepEqual([s.limit, s.cooldown], [2, 30], tz);
    const at = s.pending.effectiveAt;
    assert.ok(at > start && at - start <= 26 * 3600000, tz + ": effectiveAt is the next midnight, not " + (at - start) / 3600000 + "h away");
    clock.set(at - 1000);
    const early = await state(bg);
    assert.deepEqual([early.limit, early.cooldown], [2, 30], tz + ": not released a second early");
    clock.set(at + 1000);
    const done = await state(bg);
    assert.deepEqual([done.limit, done.cooldown, done.pending], [0, 0, null], tz + ": released");
  }
});

test("breaker-30: resetAll on a profile whose passLimitEnforced is corrupt (worker has not repaired it yet) releases the limits at once", {
  todo: "breaker-30: backup.js:734 treats ANY defined passLimitEnforced as authoritative (=== undefined); a wrong-type/NaN/negative record is read by the worker as absent, so resetAll removes passDailyLimit/passCooldownMinutes and the worker adopts 0/0 immediately instead of holding to midnight"
}, async () => {
  const { bg } = await boot({ passDailyLimit: 2, passCooldownMinutes: 30, passLimitEnforced: { passDailyLimit: "2", passCooldownMinutes: "30" } }, "UTC", local(2026, 3, 4, 12));
  await backup.resetAll();
  const s = await state(bg);
  assert.deepEqual([s.limit, s.cooldown], [2, 30], "limits must still hold until midnight");
});
