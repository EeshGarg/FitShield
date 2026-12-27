"use strict";
/**
 * Tighten now, loosen at the next local midnight: the engine rule, the worker
 * message, direct storage writes, backup import, factory reset and Android parity.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");

const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const KT = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const kt = (n) => fs.readFileSync(path.join(KT, n), "utf8");
const ORIGINAL_TZ = process.env.TZ;
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) { if (args.length === 0) super(wall); else super(...args); }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  return { set: (ms) => { wall = ms; }, advance: (ms) => { wall += ms; }, now: () => wall };
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const send = async (bg, m) => plain(await bg.message(m));
const set = (bg, l, c) => send(bg, { type: "setPassLimits", passDailyLimit: l, passCooldownMinutes: c });
const resolve = (stored, enforced, pending, now, explicit) =>
  core.resolvePassLimits({ stored, enforced, pending, now, explicit });
const L = (limit, cooldown) => ({ passDailyLimit: limit, passCooldownMinutes: cooldown });

test("resolvePassLimits: tighten applies, loosen is held until the next local midnight", () => {
  process.env.TZ = "UTC";
  const now = local(2026, 3, 4, 12);
  const midnight = local(2026, 3, 5);
  let r = resolve(L(3, 30), L(5, 10), null, now, true);
  assert.deepEqual(r.effective, L(3, 30));
  assert.equal(r.pending, null);
  r = resolve(L(0, 0), L(3, 30), null, now, true);
  assert.deepEqual(r.effective, L(3, 30));
  assert.deepEqual(r.pending, { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: midnight });
  r = resolve(L(5, 30), L(3, 30), null, now, true);
  assert.deepEqual(r.effective, L(3, 30), "a higher limit is a loosening");
  assert.equal(r.pending.passDailyLimit, 5);
  r = resolve(L(3, 5), L(3, 30), null, now, true);
  assert.deepEqual(r.effective, L(3, 30), "a lower cooldown is a loosening");
  r = resolve(L(2, 30), L(0, 30), null, now, true);
  assert.deepEqual(r.effective, L(2, 30), "0 to a value is a tightening");
});

test("a tightening replaces the stale pending change, per field", () => {
  process.env.TZ = "UTC";
  const now = local(2026, 3, 4, 12);
  const pending = { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: local(2026, 3, 5) };
  // limit tightened, cooldown re-sent unchanged: pending is cancelled entirely
  let r = resolve(L(2, 30), L(3, 30), pending, now, true);
  assert.deepEqual(r.effective, L(2, 30));
  assert.equal(r.pending, null, "tighten wins immediately and the stale pending change is dropped");
  // only the limit is tightened and the cooldown asks to loosen: cooldown stays pending
  r = resolve(L(2, 10), L(3, 30), pending, now, true);
  assert.deepEqual(r.effective, L(2, 30));
  assert.deepEqual(r.pending, { passDailyLimit: 2, passCooldownMinutes: 10, effectiveAt: pending.effectiveAt });
  // a read (not explicit) with the effective values keeps the pending change
  r = resolve(L(3, 30), L(3, 30), pending, now, false);
  assert.deepEqual(r.pending, pending);
  assert.equal(r.changed, false);
});

test("a pending change applies at or after effectiveAt, idempotently", () => {
  process.env.TZ = "UTC";
  const effectiveAt = local(2026, 3, 5);
  const pending = { passDailyLimit: 0, passCooldownMinutes: 5, effectiveAt };
  const before = resolve(L(3, 30), L(3, 30), pending, effectiveAt - 1, false);
  assert.deepEqual(before.effective, L(3, 30));
  const due = resolve(L(3, 30), L(3, 30), pending, effectiveAt, false);
  assert.deepEqual(due.effective, L(0, 5));
  assert.equal(due.pending, null);
  assert.equal(due.changed, true);
  const again = resolve(L(0, 5), L(0, 5), null, effectiveAt + HOUR, false);
  assert.deepEqual(again.effective, L(0, 5));
  assert.equal(again.changed, false);
});

test("malformed pending and enforced records never throw and never loosen", () => {
  process.env.TZ = "UTC";
  const now = local(2026, 3, 4, 12);
  for (const bad of ["x", 5, [], {}, { passDailyLimit: "0", passCooldownMinutes: 0 }, { passDailyLimit: 0 }, { passDailyLimit: NaN, passCooldownMinutes: 0 }]) {
    const r = resolve(L(3, 30), L(3, 30), bad, now, false);
    assert.deepEqual(r.effective, L(3, 30), JSON.stringify(bad));
    assert.equal(r.pending, null);
  }
  // a bad effectiveAt is replaced by the next local midnight; a far one is pulled in
  for (const at of [undefined, "soon", -1, NaN, now + 400 * HOUR]) {
    const r = resolve(L(3, 30), L(3, 30), { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: at }, now, false);
    assert.equal(r.pending.effectiveAt, local(2026, 3, 5), String(at));
    assert.deepEqual(r.effective, L(3, 30));
  }
  const r = resolve(undefined, "junk", null, now, false);
  assert.deepEqual(r.effective, L(0, 0));
  assert.equal(r.changed, false, "a fresh profile writes nothing");
  assert.equal(core.readSettings({ passLimitPending: "junk" }).passLimitPending, null);
});

test("setPassLimits: replies with effective and pending; a loosening is held, not applied", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 3, passCooldownMinutes: 30 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  let r = await set(bg, 0, 0);
  assert.equal(r.ok, true);
  assert.deepEqual(r.effective, L(3, 30));
  assert.deepEqual(r.pending, { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: local(2026, 3, 5) });
  assert.equal(bg.store.passDailyLimit, 3);
  const state = await send(bg, { type: "getBlockState" });
  assert.equal(state.passDailyLimit, 3);
  assert.deepEqual(state.passLimitPending, r.pending);
  const ctx = await send(bg, { type: "getBlockContext", site: "delivery-doordash-com" });
  assert.deepEqual(ctx.passLimitPending, r.pending);
  // the tightening wins at once and drops the stale pending change
  r = await set(bg, 2, 30);
  assert.deepEqual(r.effective, L(2, 30));
  assert.equal(r.pending, null);
  assert.equal(bg.store.passLimitPending, undefined);
  assert.equal((await bg.message({ type: "getBlockState" })).passLimitPending, null);
  // loosen again, then wait for midnight
  r = await set(bg, 0, 10);
  assert.equal(r.pending.passCooldownMinutes, 10);
  clock.set(local(2026, 3, 5, 0, 0));
  const after = await bg.message({ type: "getBlockState" });
  assert.equal(after.passDailyLimit, 0);
  assert.equal(after.passCooldownMinutes, 10);
  assert.equal(after.passLimitPending, null);
  assert.equal(bg.store.passDailyLimit, 0);
  assert.equal(bg.store.passLimitPending, undefined);
});

test("setPassLimits clamps and keeps a missing field's value in force", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 3, passCooldownMinutes: 30 });
  installClock(bg, local(2026, 3, 4, 12));
  let r = await send(bg, { type: "setPassLimits", passDailyLimit: 1e9 });
  assert.deepEqual(r.effective, L(3, 30), "20 is looser than 3: held, not applied");
  assert.equal(r.pending.passDailyLimit, 20);
  r = await send(bg, { type: "setPassLimits", passCooldownMinutes: 1e9 });
  assert.equal(r.effective.passCooldownMinutes, 240);
  r = await send(bg, { type: "setPassLimits", passDailyLimit: "0", passCooldownMinutes: null });
  assert.equal(r.effective.passDailyLimit, 3, "strings are not numbers: the value in force is kept");
});

test("the grant ledger records while a loosening is pending, and the limit still holds", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" })).granted, true);
  await set(bg, 0, 0);
  const r = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(r.reason, "daily-limit", "switching the limit off today does not lift it");
  assert.equal(bg.store.passLedger.length, 1);
});

test("a direct storage write of a looser value is held; a stricter one applies", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 2, passCooldownMinutes: 20 });
  installClock(bg, local(2026, 3, 4, 12));
  await bg.message({ type: "getBlockState" });
  bg.store.passDailyLimit = 9;
  bg.store.passCooldownMinutes = 60;
  const s = await bg.message({ type: "getBlockState" });
  assert.equal(s.passDailyLimit, 2);
  assert.equal(s.passCooldownMinutes, 60);
  assert.equal(s.passLimitPending.passDailyLimit, 9);
  assert.equal(bg.store.passDailyLimit, 2, "storage is brought back to the value in force");
});

test("a forged message cannot carry a pending record or an effectiveAt", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 3 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  await bg.message({ type: "setPassLimits", passDailyLimit: 0, passLimitPending: { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: 1 }, effectiveAt: 1 });
  const s = await bg.message({ type: "getBlockState" });
  assert.equal(s.passDailyLimit, 3);
  assert.equal(s.passLimitPending.effectiveAt, local(2026, 3, 5));
  clock.advance(HOUR);
  assert.equal((await bg.message({ type: "getBlockState" })).passDailyLimit, 3);
});

test("a pending change applied on the safety alarm", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 3 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  await set(bg, 0, 0);
  clock.set(local(2026, 3, 5, 0, 1));
  if (bg.fireAlarm) await bg.fireAlarm("fitshieldSafetyRefresh");
  else await bg.message({ type: "getBlockState" });
  assert.equal(bg.store.passDailyLimit, 0);
  assert.equal(bg.store.passLimitPending, undefined);
});

function fakeChrome(store) {
  return { storage: { local: {
    get: async (k) => { const o = {}; const keys = k === null ? Object.keys(store) : [].concat(k); keys.forEach((x) => { if (x in store) o[x] = JSON.parse(JSON.stringify(store[x])); }); return o; },
    set: async (v) => { Object.assign(store, JSON.parse(JSON.stringify(v))); },
    remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); },
    clear: async () => { throw new Error("clear must not be used"); }
  } } };
}

test("backup import: stricter limits apply now, looser ones become pending", async () => {
  process.env.TZ = "UTC";
  const store = { passDailyLimit: 3, passCooldownMinutes: 30, passLedger: [111] };
  global.chrome = fakeChrome(store);
  try {
    await backup.applyImport({ passDailyLimit: 5, passCooldownMinutes: 60 });
    assert.equal(store.passDailyLimit, 3, "a higher limit is held");
    assert.equal(store.passCooldownMinutes, 60, "a longer cooldown applies now");
    assert.equal(store.passLimitPending.passDailyLimit, 5);
    assert.equal(store.passLimitPending.passCooldownMinutes, 60);
    await backup.applyImport({ passDailyLimit: 1, passCooldownMinutes: 60 });
    assert.equal(store.passDailyLimit, 1);
    assert.equal("passLimitPending" in store, false, "a stricter import drops the stale pending change");
    assert.deepEqual(store.passLedger, [111]);
    const fresh = {};
    global.chrome = fakeChrome(fresh);
    await backup.applyImport({ passDailyLimit: 4, passCooldownMinutes: 15, enabled: true });
    assert.equal(fresh.passDailyLimit, 4, "from no limit, any limit is a tightening");
    assert.equal(fresh.passCooldownMinutes, 15);
    assert.equal("passLimitPending" in fresh, false);
  } finally {
    delete global.chrome;
  }
});

test("a file cannot carry the pending or enforced record", () => {
  assert.ok(!backup.DURABLE_KEYS.includes("passLimitPending"));
  assert.ok(!backup.DURABLE_KEYS.includes("passLimitEnforced"));
});

test("resetAll keeps the ledger and the limits in force; the default 0/0 takes effect at the next local midnight", async () => {
  process.env.TZ = "UTC";
  const store = {
    passLedger: [1, 2], passDailyLimit: 3, passCooldownMinutes: 30,
    passLimitEnforced: { passDailyLimit: 3, passCooldownMinutes: 30 }, stats: {}
  };
  global.chrome = fakeChrome(store);
  try {
    await backup.resetAll();
    assert.deepEqual(store, {
      passLedger: [1, 2],
      passLimitEnforced: { passDailyLimit: 3, passCooldownMinutes: 30 }
    }, "ledger and the enforced record survive; the limit values are reset");
    const now = local(2026, 3, 4, 12);
    const at = (t) => resolve({}, store.passLimitEnforced, store.passLimitPending, t);
    const same = at(now);
    assert.deepEqual(plain(same.effective), L(3, 30), "unchanged straight after the reset");
    assert.equal(same.pending.effectiveAt, local(2026, 3, 5));
    const later = resolve({}, same.effective, same.pending, local(2026, 3, 5, 0, 1));
    assert.deepEqual(plain(later.effective), L(0, 0), "falls to the defaults at midnight");
    assert.equal(later.pending, null);

    // A limit the worker never recorded as enforced is recorded before it is removed.
    const fresh = { passLedger: [9], passDailyLimit: 2, passCooldownMinutes: 0 };
    global.chrome = fakeChrome(fresh);
    await backup.resetAll();
    assert.deepEqual(fresh, { passLedger: [9], passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 0 } });
  } finally {
    delete global.chrome;
  }
});

test("Android: the same rule and shape, page-protected pending, applied on read", () => {
  const change = kt("PassLimitChange.kt");
  assert.match(change, /KEY_PENDING = "passLimitPending"/);
  assert.match(change, /effectiveAt/);
  assert.match(change, /fun limitLooser/);
  assert.match(kt("WebAppBridge.kt"), /key == PassLimitChange\.KEY_PENDING/);
  assert.match(kt("WebAppBridge.kt"), /key in PassLimitChange\.LIMIT_KEYS[\s\S]{0,200}PassLimitChange\.apply/);
  assert.match(kt("BlockPageBridge.kt"), /key in PassLimitChange\.LIMIT_KEYS/);
  assert.match(kt("SettingsJson.kt"), /PassLimitChange\.KEY_PENDING/);
  assert.match(kt("MainActivity.kt"), /PassLimitChange\.apply/);
  const policy = kt("AppBlockPolicy.kt");
  assert.match(policy, /PassLimitChange\.effective/);
  assert.match(policy, /PassLimitChange\.read\(p, now\)\.pending != null/);
  // the cooldown spans midnight: latest is taken over every in-bound entry
  assert.match(kt("PassLimit.kt"), /val latest = inBounds\.maxOrNull\(\)/);
});

test("cooldown spans midnight in the engine (regression for the ledger filter)", () => {
  process.env.TZ = "America/New_York";
  const g = local(2026, 6, 10, 23, 50);
  const v = core.evaluatePassLimit([g], { passDailyLimit: 5, passCooldownMinutes: 30 }, local(2026, 6, 11, 0, 5));
  assert.equal(v.reason, "cooldown");
  assert.equal(v.passesUsedToday, 0, "yesterday's grant is not today's count");
  assert.equal(core.evaluatePassLimit([g], { passCooldownMinutes: 30 }, g + 30 * MIN).ok, true);
});
