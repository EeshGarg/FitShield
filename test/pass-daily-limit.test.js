"use strict";
/**
 * Opt-in daily pass limit and cooldown (passDailyLimit, passCooldownMinutes).
 * Pure rules against fitshield-core, then the real worker in the shared harness
 * with a controllable clock.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ORIGINAL_TZ = process.env.TZ;
test.after(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const cfg = (limit, cooldown) => ({ passDailyLimit: limit, passCooldownMinutes: cooldown });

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
  return { set: (ms) => { wall = ms; }, advance: (ms) => { wall += ms; } };
}

// ---- pure rules -----------------------------------------------------------

test("defaults are off: nothing is ever refused and nothing is counted as left", () => {
  const settings = core.readSettings({});
  assert.equal(settings.passDailyLimit, 0);
  assert.equal(settings.passCooldownMinutes, 0);
  const now = local(2026, 3, 4, 12);
  const crowded = Array.from({ length: 50 }, (_, i) => now - i * 1000);
  const verdict = core.evaluatePassLimit(crowded, settings, now);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.passesLeftToday, null);
  assert.equal(verdict.nextPassAt, 0);
});

test("limit reached: the (limit+1)th grant is refused with resetsAt at next local midnight", () => {
  const now = local(2026, 3, 4, 12);
  let ledger = [];
  for (let i = 0; i < 3; i += 1) {
    const verdict = core.evaluatePassLimit(ledger, cfg(3, 0), now + i * MIN);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.passesLeftToday, 3 - i);
    ledger = core.appendPassLedger(ledger, now + i * MIN);
  }
  const refused = core.evaluatePassLimit(ledger, cfg(3, 0), now + 5 * MIN);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "daily-limit");
  assert.equal(refused.resetsAt, local(2026, 3, 5));
  assert.equal(refused.nextPassAt, local(2026, 3, 5));
  assert.equal(refused.passesLeftToday, 0);
});

test("cooldown boundary: refused until exactly cooldown minutes after the last grant", () => {
  const t0 = local(2026, 3, 4, 12);
  const ledger = core.appendPassLedger([], t0);
  const before = core.evaluatePassLimit(ledger, cfg(0, 30), t0 + 30 * MIN - 1);
  assert.equal(before.reason, "cooldown");
  assert.equal(before.availableAt, t0 + 30 * MIN);
  assert.equal(before.nextPassAt, t0 + 30 * MIN);
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), t0 + 30 * MIN).ok, true);
});

test("local midnight resets the count", () => {
  const ledger = [local(2026, 3, 4, 23, 59), local(2026, 3, 4, 23, 58)];
  assert.equal(core.evaluatePassLimit(ledger, cfg(2, 0), local(2026, 3, 4, 23, 59, 30)).ok, false);
  const next = core.evaluatePassLimit(ledger, cfg(2, 0), local(2026, 3, 5, 0, 0));
  assert.equal(next.ok, true);
  assert.equal(next.passesLeftToday, 2);
});

test("DST: a 23-hour and a 25-hour day each reset at local midnight", () => {
  process.env.TZ = "America/New_York";
  const springLedger = [local(2026, 3, 8, 1, 30)];
  const spring = core.evaluatePassLimit(springLedger, cfg(1, 0), local(2026, 3, 8, 12));
  assert.equal(spring.ok, false);
  assert.equal(spring.resetsAt, local(2026, 3, 9, 0, 0));
  assert.equal(spring.resetsAt - local(2026, 3, 8, 0, 0), 23 * HOUR);
  assert.equal(core.evaluatePassLimit(springLedger, cfg(1, 0), local(2026, 3, 9, 0, 1)).ok, true);

  const fallLedger = [local(2026, 11, 1, 0, 30)];
  const fall = core.evaluatePassLimit(fallLedger, cfg(1, 0), local(2026, 11, 1, 23, 30));
  assert.equal(fall.ok, false);
  assert.equal(fall.resetsAt - local(2026, 11, 1, 0, 0), 25 * HOUR);
  // 24h after the grant is still the same local day on a 25-hour day.
  assert.equal(core.evaluatePassLimit(fallLedger, cfg(1, 0), local(2026, 11, 1, 0, 30) + 24 * HOUR).ok, false);
  assert.equal(core.evaluatePassLimit(fallLedger, cfg(1, 0), local(2026, 11, 2, 0, 0)).ok, true);
});

test("a backward clock step does not refund today's grants or the cooldown", () => {
  const t0 = local(2026, 3, 4, 15);
  const ledger = core.appendPassLedger(core.appendPassLedger([], t0 - MIN), t0);
  // step back 3 hours, same day
  assert.equal(core.evaluatePassLimit(ledger, cfg(2, 0), t0 - 3 * HOUR).reason, "daily-limit");
  // step back across midnight into yesterday: the grants still count
  const yesterday = core.evaluatePassLimit(ledger, cfg(2, 0), local(2026, 3, 3, 12));
  assert.equal(yesterday.reason, "daily-limit");
  assert.ok(yesterday.resetsAt >= local(2026, 3, 5), "reset follows the latest counted grant, not the stepped clock");
  // cooldown survives a step back too
  assert.equal(core.evaluatePassLimit(ledger, cfg(0, 30), t0 - 2 * HOUR).reason, "cooldown");
});

test("an absurdly future entry cannot wedge the limit; the ledger is capped and pruned", () => {
  const now = local(2026, 3, 4, 12);
  const wedged = core.evaluatePassLimit([now + 5 * 365 * 24 * HOUR], cfg(1, 240), now);
  assert.equal(wedged.ok, true);
  let ledger = [];
  for (let i = 0; i < 500; i += 1) ledger = core.appendPassLedger(ledger, now + i);
  assert.ok(ledger.length <= 64);
  const pruned = core.appendPassLedger([local(2026, 2, 1, 12), now - 1], now);
  assert.deepEqual(pruned, [now - 1, now]);
});

test("hostile settings values clamp to the documented ranges", () => {
  const hostile = [NaN, Infinity, -5, 9999, "abc", "7", 3.9, null, undefined, {}, [], { toString: 1 }, true, "1e9"];
  hostile.forEach((value) => {
    const s = core.readSettings({ passDailyLimit: value, passCooldownMinutes: value });
    assert.ok(Number.isInteger(s.passDailyLimit) && s.passDailyLimit >= 0 && s.passDailyLimit <= 20, JSON.stringify(value));
    assert.ok(Number.isInteger(s.passCooldownMinutes) && s.passCooldownMinutes >= 0 && s.passCooldownMinutes <= 240, JSON.stringify(value));
  });
  assert.equal(core.readSettings({ passDailyLimit: 9999 }).passDailyLimit, 20);
  assert.equal(core.readSettings({ passCooldownMinutes: 9999 }).passCooldownMinutes, 240);
  assert.equal(core.readSettings({ passDailyLimit: -5 }).passDailyLimit, 0);
  assert.equal(core.readSettings({ passDailyLimit: "7" }).passDailyLimit, 7);
  assert.deepEqual(core.normalizePassLedger("nope"), []);
  assert.deepEqual(core.normalizePassLedger([1, "2", NaN, null, {}, -1, 5]), [1, 5]);
  assert.doesNotThrow(() => core.evaluatePassLimit({ bad: 1 }, null, NaN));
});

test("backup round-trip carries both settings, clamps hostile values, never carries the ledger", () => {
  const text = JSON.stringify({
    _type: "fitshield-settings-backup",
    schema: 2,
    settings: { passDailyLimit: 3, passCooldownMinutes: 45, passLedger: [1, 2, 3] }
  });
  const parsed = backup.parseBackup(text);
  assert.equal("passLedger" in parsed, false);
  const out = backup.normalizeImported(parsed);
  assert.equal(out.passDailyLimit, 3);
  assert.equal(out.passCooldownMinutes, 45);

  const hostile = backup.normalizeImported(
    backup.parseBackup(JSON.stringify({ settings: { passDailyLimit: 1e9, passCooldownMinutes: "x" } }))
  );
  assert.equal(hostile.passDailyLimit, 20);
  assert.equal("passCooldownMinutes" in hostile, false, "a wrong-typed cooldown must not overwrite the stored one");
  assert.deepEqual(backup.notCarried(hostile), ["passCooldownMinutes"]);

  // Infinity reads as 0 (off), which would be a loosening, so it is left out too.
  const endless = backup.normalizeImported(backup.parseBackup('{"settings":{"passDailyLimit":1e999}}'));
  assert.equal("passDailyLimit" in endless, false);
  assert.deepEqual(backup.notCarried(endless), ["passDailyLimit"]);
  assert.ok(backup.DURABLE_KEYS ? backup.DURABLE_KEYS.includes("passDailyLimit") : true);
});

// ---- the real worker ------------------------------------------------------

const grant = (bg, site = "delivery-doordash-com") => bg.message({ type: "grantPass", site, presetId: "site10" });

test("worker: defaults off, grants unlimited and writes no ledger", async () => {
  const bg = loadBackground();
  installClock(bg, local(2026, 3, 4, 12));
  for (let i = 0; i < 4; i += 1) assert.equal((await grant(bg)).granted, true);
  assert.equal(bg.store.passLedger, undefined);
  const state = await bg.message({ type: "getBlockState" });
  assert.equal(state.passesLeftToday, null);
  assert.equal(state.nextPassAt, 0);
});

test("worker: limit refuses with daily-limit, exposes state, ending passes does not refund", async () => {
  const bg = loadBackground({ passDailyLimit: 2 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  assert.equal((await bg.message({ type: "getBlockState" })).passesLeftToday, 1);
  assert.equal((await grant(bg)).granted, true);
  assert.equal((await bg.message({ type: "revokeAllPasses" })).ok, true);
  const refused = await grant(bg);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "daily-limit");
  assert.equal(refused.resetsAt, local(2026, 3, 5));
  const state = await bg.message({ type: "getBlockState" });
  assert.equal(state.passesLeftToday, 0);
  assert.equal(state.nextPassAt, local(2026, 3, 5));
  const ctx = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });
  assert.equal(ctx.passesLeftToday, 0);
  clock.set(local(2026, 3, 5, 0, 1));
  assert.equal((await grant(bg)).granted, true);
});

test("worker: cooldown refuses with availableAt, then allows", async () => {
  const bg = loadBackground({ passCooldownMinutes: 30 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  clock.advance(10 * MIN);
  const refused = await grant(bg);
  assert.equal(refused.reason, "cooldown");
  assert.equal(refused.availableAt, local(2026, 3, 4, 12, 30));
  assert.equal((await bg.message({ type: "getBlockState" })).nextPassAt, local(2026, 3, 4, 12, 30));
  clock.advance(20 * MIN);
  assert.equal((await grant(bg)).granted, true);
});

test("worker: stepping the clock back (which revokes live passes) does not refund the count", async () => {
  const bg = loadBackground({ passDailyLimit: 1 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  clock.set(local(2026, 3, 4, 6));
  // The step itself revokes the live pass, and the grant racing it is refused
  // as "revoked"; either way nothing is granted and the count is intact.
  assert.equal((await grant(bg)).ok, false);
  assert.equal(bg.store.passes.length, 0);
  const refused = await grant(bg);
  assert.equal(refused.reason, "daily-limit");
  assert.equal(bg.store.passes.length, 0);
});

test("worker: simultaneous grants cannot both slip under the limit", async () => {
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  const results = await Promise.all([grant(bg, "delivery-doordash-com"), grant(bg, "fast-food-kfc-com")]);
  assert.equal(results.filter((r) => r.granted).length, 1);
});
