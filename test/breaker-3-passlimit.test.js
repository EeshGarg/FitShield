"use strict";
/**
 * Breaker pass 3: try to defeat the opt-in daily pass limit and cooldown.
 *
 * Passing tests are hardening. A test marked { todo: 'DEFECT: ...' } is a
 * reproduced defect that fails until the owning lane fixes it; node:test
 * reports it as todo, not as a failure, and the todo flag is removed with the
 * fix. Deterministic: the only randomness is a seeded PRNG whose seed is
 * printed in the assertion message.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const web = require("./helpers/android-webview.js");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const EXT = path.join(__dirname, "..", "extension");
const KT_DIR = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (rel) => fs.readFileSync(path.join(EXT, rel), "utf8");
const kt = (name) => fs.readFileSync(path.join(KT_DIR, name), "utf8");
const ORIGINAL_TZ = process.env.TZ;
test.after(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const local = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const cfg = (limit, cooldown) => ({ passDailyLimit: limit, passCooldownMinutes: cooldown });

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
  return { set: (ms) => { wall = ms; }, advance: (ms) => { wall += ms; }, now: () => wall };
}

const grant = (bg, site = "delivery-doordash-com", presetId = "site10", extra = {}) =>
  bg.message({ type: "grantPass", site, presetId, ...extra });
const snap = (bg) => JSON.parse(JSON.stringify(bg.store));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ===========================================================================
// 1. Time
// ===========================================================================

test("cooldown is forgotten at local midnight (engine)", { todo: "DEFECT: evaluatePassLimit drops grants before today's midnight, including for the cooldown (fitshield-core.js:206-209). A 30 minute cooldown from a 23:50 grant is gone at 00:05. Fix: take `latest` over every in-bound ledger entry, count `used` only from dayStart. Owner: privacy-security-engineer (FS Engine/ then sync; PassLimit.kt:76-86 has the same filter)." }, () => {
  process.env.TZ = "America/New_York";
  const grantAt = local(2026, 6, 10, 23, 50);
  const now = local(2026, 6, 11, 0, 5);
  const verdict = core.evaluatePassLimit([grantAt], cfg(0, 30), now);
  assert.equal(verdict.ok, false, "cooldown must span midnight");
  assert.equal(verdict.reason, "cooldown");
  assert.equal(verdict.availableAt, grantAt + 30 * MIN);
});

test("cooldown is forgotten at local midnight (worker end to end)", { todo: "DEFECT: same root cause, reachable through grantPass: two passes 15 minutes apart across midnight with a 60 minute cooldown both succeed." }, async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground({ passCooldownMinutes: 60 });
  const clock = installClock(bg, local(2026, 6, 10, 23, 50));
  assert.equal((await grant(bg)).granted, true);
  clock.set(local(2026, 6, 11, 0, 5));
  const second = await grant(bg);
  assert.equal(second.reason, "cooldown");
});

test("a daily limit resets exactly at midnight and not one millisecond before", () => {
  process.env.TZ = "America/New_York";
  const ledger = [local(2026, 6, 10, 23, 59, 59, 999)];
  assert.equal(core.evaluatePassLimit(ledger, cfg(1, 0), local(2026, 6, 10, 23, 59, 59, 999)).ok, false);
  assert.equal(core.evaluatePassLimit(ledger, cfg(1, 0), local(2026, 6, 11, 0, 0, 0, 0)).ok, true);
  const midnight = [local(2026, 6, 11, 0, 0, 0, 0)];
  const v = core.evaluatePassLimit(midnight, cfg(1, 0), local(2026, 6, 11, 0, 0, 0, 1));
  assert.equal(v.ok, false);
  assert.equal(v.passesUsedToday, 1);
});

test("leap day and year boundary: resetsAt is the next calendar midnight", () => {
  process.env.TZ = "Europe/London";
  assert.equal(core.evaluatePassLimit([local(2028, 2, 28, 10)], cfg(1, 0), local(2028, 2, 28, 12)).resetsAt, local(2028, 2, 29));
  assert.equal(core.evaluatePassLimit([local(2028, 2, 29, 10)], cfg(1, 0), local(2028, 2, 29, 12)).resetsAt, local(2028, 3, 1));
  assert.equal(core.evaluatePassLimit([local(2027, 2, 28, 10)], cfg(1, 0), local(2027, 2, 28, 12)).resetsAt, local(2027, 3, 1));
  assert.equal(core.evaluatePassLimit([local(2026, 12, 31, 23)], cfg(1, 0), local(2026, 12, 31, 23, 30)).resetsAt, local(2027, 1, 1));
  assert.equal(core.evaluatePassLimit([local(2026, 12, 31, 23)], cfg(1, 0), local(2027, 1, 1, 0, 1)).ok, true);
});

test("a timezone hop never wedges the limit for more than two days", () => {
  const zones = ["Pacific/Kiritimati", "Etc/GMT+12", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Chatham", "UTC"];
  const seed = 0x51ab3;
  const rand = mulberry32(seed);
  for (let i = 0; i < 300; i += 1) {
    process.env.TZ = zones[Math.floor(rand() * zones.length)];
    const grantedAt = Date.UTC(2026, 5, 10) + Math.floor(rand() * 72 * HOUR);
    process.env.TZ = zones[Math.floor(rand() * zones.length)];
    const now = grantedAt + Math.floor(rand() * 6 * HOUR);
    const v = core.evaluatePassLimit([grantedAt], cfg(1, 0), now);
    if (!v.ok) {
      assert.ok(v.nextPassAt > now && v.nextPassAt - now <= 49 * HOUR, `seed ${seed} iteration ${i}: nextPassAt ${v.nextPassAt - now}ms away`);
    }
  }
});

test("hostile ledgers never throw and never wedge", () => {
  process.env.TZ = "UTC";
  const now = local(2026, 6, 10, 12);
  const hostile = [
    "str", 5, null, {}, [NaN, Infinity, -Infinity, -1, 0, "123", null, [], {}, 1e300, 8.64e15, true],
    [now + 73 * HOUR, now + 1e12], new Array(100000).fill(now), Object.create(null)
  ];
  for (const ledger of hostile) {
    const v = core.evaluatePassLimit(ledger, cfg(5, 30), now);
    assert.equal(typeof v.ok, "boolean");
    assert.ok(Number.isFinite(v.nextPassAt));
    assert.ok(core.appendPassLedger(ledger, now).length <= 64);
  }
  assert.equal(core.evaluatePassLimit([now - 1, now - 1], cfg(5, 0), now).passesUsedToday, 2);
  assert.equal(core.evaluatePassLimit([now + 71 * HOUR], cfg(1, 0), now).ok, false);
  assert.equal(core.evaluatePassLimit([now + 73 * HOUR], cfg(1, 0), now).ok, true);
});

test("hostile settings: prototype keys and strings cannot raise the cap", () => {
  const polluted = JSON.parse('{"__proto__":{"passDailyLimit":0},"passDailyLimit":"3","passCooldownMinutes":"1e9"}');
  const v = core.evaluatePassLimit([], polluted, Date.now());
  assert.equal(v.limit, 3);
  assert.ok(v.cooldownMinutes <= 240);
  assert.equal(core.evaluatePassLimit([], { passCooldownMinutes: 1e9 }, Date.now()).cooldownMinutes, 240);
  assert.equal(({}).passDailyLimit, undefined);
  assert.equal(core.readSettings({ passDailyLimit: 9999 }).passDailyLimit, 20);
  assert.equal(core.readSettings({ passDailyLimit: -5, passCooldownMinutes: NaN }).passDailyLimit, 0);
});

// ===========================================================================
// 2. Storage growth
// ===========================================================================

test("ledger stays capped over 10k grant attempts (pure)", () => {
  process.env.TZ = "UTC";
  const rand = mulberry32(0xbeef);
  let ledger = [];
  let now = local(2026, 1, 1, 0);
  for (let i = 0; i < 10000; i += 1) {
    now += Math.floor(rand() * 3 * HOUR);
    if (core.evaluatePassLimit(ledger, cfg(20, 1), now).ok) ledger = core.appendPassLedger(ledger, now);
    assert.ok(ledger.length <= 64, `seed 0xbeef iteration ${i}`);
  }
  assert.ok(JSON.stringify(ledger).length < 2000);
});

test("ledger stays capped over 2.5k attempts through the worker (the 10k run is the pure one above; the worker costs ~6ms each), refused ones write nothing", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 2 });
  const clock = installClock(bg, local(2026, 3, 4, 8));
  let granted = 0;
  for (let i = 0; i < 2500; i += 1) {
    if (i % 4 === 0) clock.advance(7 * HOUR);
    const before = JSON.stringify(bg.store.passLedger || []);
    const r = await grant(bg);
    if (r.granted) granted += 1;
    else assert.equal(JSON.stringify(bg.store.passLedger || []), before, `refused attempt ${i} mutated the ledger`);
    assert.ok((bg.store.passLedger || []).length <= 64);
    assert.ok((bg.store.passes || []).length <= 50, "passes list grew without bound");
  }
  assert.ok(granted > 0 && granted < 10000);
});

// ===========================================================================
// 3. Worker: bypass attempts
// ===========================================================================

test("50 parallel grants over every preset and site grant exactly the limit", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 3 });
  installClock(bg, local(2026, 3, 4, 12));
  const presets = core.PASS_PRESET_IDS;
  const sites = ["delivery-doordash-com", "fast-food-kfc-com", "delivery-ubereats-com"];
  const jobs = [];
  for (let i = 0; i < 50; i += 1) jobs.push(grant(bg, sites[i % 3], presets[i % presets.length]));
  const results = await Promise.all(jobs);
  assert.equal(results.filter((r) => r.granted).length, 3, JSON.stringify(results.filter((r) => !r.granted).slice(0, 3)));
  assert.equal(bg.store.passLedger.length, 3);
});

test("category and all-site passes cost one of the day's passes like a site pass", async () => {
  process.env.TZ = "UTC";
  let exercised = 0;
  for (const preset of core.PASS_PRESET_IDS) {
    const bg = loadBackground({ passDailyLimit: 1 });
    installClock(bg, local(2026, 3, 4, 12));
    const first = await grant(bg, "delivery-doordash-com", preset);
    if (!first.granted) continue;
    exercised += 1;
    for (const other of core.PASS_PRESET_IDS) {
      const r = await grant(bg, "fast-food-kfc-com", other);
      assert.notEqual(r.granted, true, `${preset} then ${other} slipped past limit 1`);
      assert.equal(r.reason, "daily-limit");
    }
  }
  assert.ok(exercised >= 2);
});

test("a refused grant mutates nothing at all", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1, passCooldownMinutes: 10 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  clock.advance(5 * MIN);
  await bg.message({ type: "getBlockState" });
  const before = snap(bg);
  const r = await grant(bg, "fast-food-kfc-com", "all30");
  assert.equal(r.ok, false);
  assert.deepEqual(snap(bg), before, "a refusal must not change storage (stats, passes, history, ledger)");
});

test("forged messages cannot carry a limit override or a ledger", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  const forged = [
    { passDailyLimit: 0 }, { passLedger: [] }, { settings: { passDailyLimit: 0 } },
    { preview: "true" }, { preview: 1 }, { presetId: "__proto__" }, { presetId: "constructor" },
    { tabId: -1 }, { tabId: "7" }, { force: true, bypass: true, limit: 99 }
  ];
  for (const extra of forged) {
    const r = await grant(bg, "delivery-doordash-com", "site10", extra);
    assert.notEqual(r.granted, true, JSON.stringify(extra));
  }
  assert.equal(bg.store.passLedger.length, 1);
  for (const type of ["setLedger", "clearLedger", "resetPassLimit", "refreshBlocking", "storageClear"]) {
    const r = await bg.message({ type }).catch((e) => ({ ok: false, error: String(e) }));
    assert.notEqual(r && r.ok, true, type);
  }
  assert.equal(bg.store.passLedger.length, 1);
});

test("a message claiming preview cannot dodge the limit: the page address decides preview", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  const before = snap(bg);
  for (let i = 0; i < 5; i += 1) {
    const r = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10", preview: true });
    assert.notEqual(r.granted, true);
    assert.equal(r.reason, "daily-limit");
  }
  assert.deepEqual(snap(bg), before);
});

test("master switch off or toggled never refunds or bypasses", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  for (const enabled of [false, true, false, true]) {
    bg.store.enabled = enabled;
    assert.equal((await grant(bg)).reason, "daily-limit", `enabled=${enabled}`);
  }
  assert.equal(bg.store.passLedger.length, 1);
  const off = loadBackground({ passDailyLimit: 1, enabled: false });
  installClock(off, local(2026, 3, 4, 12));
  assert.equal((await grant(off)).granted, true);
  assert.equal((await grant(off)).reason, "daily-limit");
});

test("the schedule override refusal costs nothing and does not hide the limit state", async () => {
  process.env.TZ = "UTC";
  const now = local(2026, 3, 4, 12);
  const bg = loadBackground({ passDailyLimit: 2, schedule: { until: now + 6 * HOUR } });
  installClock(bg, now);
  await bg.message({ type: "getBlockState" });
  const before = snap(bg);
  const r = await grant(bg, "delivery-doordash-com", "allTomorrow");
  assert.equal(r.reason, "scheduleOverride");
  assert.deepEqual(snap(bg), before);
  assert.equal((await bg.message({ type: "getBlockState" })).passesLeftToday, 2);
  assert.equal((await grant(bg)).granted, true);
});

test("clock steps: getBlockState, getBlockContext and the refusal always agree", async () => {
  process.env.TZ = "America/New_York";
  const bg = loadBackground({ passDailyLimit: 2, passCooldownMinutes: 20 });
  const clock = installClock(bg, local(2026, 3, 7, 22, 0));
  const check = async (label) => {
    const state = await bg.message({ type: "getBlockState" });
    const ctx = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });
    for (const key of ["passesLeftToday", "nextPassAt", "passLimitReason", "passesUsedToday"]) {
      assert.equal(ctx[key], state[key], `${label}: ${key}`);
    }
    return state;
  };
  assert.equal((await check("start")).passesLeftToday, 2);
  assert.equal((await grant(bg)).granted, true);
  let s = await check("after first");
  assert.equal(s.passLimitReason, "cooldown");
  const refused = await grant(bg);
  assert.equal(refused.nextPassAt, s.nextPassAt);
  assert.equal(refused.passesLeftToday, s.passesLeftToday);
  clock.set(s.nextPassAt);
  s = await check("exactly at nextPassAt");
  assert.equal(s.passLimitReason, "", "a pass must be available exactly at nextPassAt");
  assert.equal((await grant(bg)).granted, true);
  s = await check("limit reached");
  assert.equal(s.passLimitReason, "daily-limit");
  assert.equal(s.nextPassAt, local(2026, 3, 8, 0, 0));
  clock.set(s.nextPassAt);
  assert.equal((await check("new day")).passLimitReason, "");
});

test("a corrupted stored ledger heals on the next grant and never blocks forever", async () => {
  process.env.TZ = "UTC";
  for (const bad of ["oops", { a: 1 }, [NaN, null, "x"], 42, [Number.MAX_VALUE, -1]]) {
    const bg = loadBackground({ passDailyLimit: 3, passLedger: bad });
    installClock(bg, local(2026, 3, 4, 12));
    assert.equal((await grant(bg)).granted, true, JSON.stringify(bad));
    assert.ok(Array.isArray(bg.store.passLedger));
    assert.ok(bg.store.passLedger.every((n) => Number.isFinite(n) && n > 0));
  }
});

test("switching the limit off mid-day lifts a reached limit and the grants are never counted", { todo: "DEFECT: settings.js:865-868 and an imported file write passDailyLimit with no friction, and grantPass (background.js:1520) writes the ledger only while a limit is set, so grants made while it is off are never counted. Set 0, take passes, set the limit back: the day's allowance is unlimited. Suggested fix: apply a loosening (lower limit, 0, shorter cooldown) from the next local midnight, or record grants whenever a limit has ever been set. Owner: privacy-security-engineer (engine/worker) with ui-ux-engineer (settings copy)." }, async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 1 });
  installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  assert.equal((await grant(bg)).reason, "daily-limit");
  bg.store.passDailyLimit = 0; // what the Settings input or an imported file does
  const loophole = await grant(bg);
  assert.notEqual(loophole.granted, true, "a limit reached today must not be lifted by switching it off today");
});

test("setting the cooldown to 0 skips a running cooldown", { todo: "DEFECT: same root cause as the previous one; the cooldown is read from live settings so zeroing it releases a running cooldown at once, and the grant taken meanwhile is not recorded." }, async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passCooldownMinutes: 60 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  assert.equal((await grant(bg)).granted, true);
  clock.advance(10 * MIN);
  bg.store.passCooldownMinutes = 0;
  assert.notEqual((await grant(bg)).granted, true);
});

function fakeChrome(store, hooks = {}) {
  return { storage: { local: {
    get: async (k) => { const o = {}; const keys = k === null ? Object.keys(store) : [].concat(k); keys.forEach((x) => { if (x in store) o[x] = store[x]; }); return o; },
    set: async (v) => { if (hooks.failSets) throw new Error("QUOTA_BYTES"); Object.assign(store, v); },
    remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); },
    clear: async () => { if (hooks.onClear) hooks.onClear(); Object.keys(store).forEach((x) => delete store[x]); }
  } } };
}

test("importing a crafted file cannot carry or clear the ledger; a crafted limit is clamped", async () => {
  const store = { passLedger: [111, 222] };
  global.chrome = fakeChrome(store);
  try {
    const crafted = JSON.stringify({ type: backup.BACKUP_TYPE, schemaVersion: backup.SCHEMA_VERSION, settings: {
      passLedger: [], appUnlockLedger: "[]", passDailyLimit: 1e12, passCooldownMinutes: -4,
      ["__proto__"]: { passLedger: [] }, constructor: { prototype: { passLedger: [] } }
    } });
    let parsed = null;
    try { parsed = backup.parseBackup(crafted); } catch (e) { parsed = null; }
    if (parsed) await backup.applyImport(backup.normalizeImported(parsed));
    assert.deepEqual(store.passLedger, [111, 222]);
    assert.equal("appUnlockLedger" in store, false);
    if (parsed) assert.ok(store.passDailyLimit === undefined || (store.passDailyLimit >= 0 && store.passDailyLimit <= 20));
  } finally {
    delete global.chrome;
  }
});

test("resetAll loses the ledger when the restoring write fails", { todo: "DEFECT: backup.js:560-568 reads the ledger, calls storage.clear(), then set(); if the set rejects (quota, worker killed between the two awaits) the ledger is gone and the day's limit is refunded. Fix: get(null), then remove every key except the ledger, so there is no instant at which the ledger is absent. Owner: privacy-security-engineer." }, async () => {
  const store = { passLedger: [111, 222], stats: { a: 1 } };
  const hooks = { failSets: false, onClear() { hooks.failSets = true; } };
  global.chrome = fakeChrome(store, hooks);
  try {
    await backup.resetAll().catch(() => {});
    assert.deepEqual(store.passLedger, [111, 222]);
  } finally {
    delete global.chrome;
  }
});

// ===========================================================================
// 4. UI honesty
// ===========================================================================

async function renderWarning(context, grantReply) {
  const document = makeLazyDocument(read("warning.html"));
  const intervals = [];
  const win = {
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout, clearTimeout
  };
  const store = new Map();
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => {
          if (m.type === "getBlockContext") return { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, ...context };
          if (m.type === "grantPass") return grantReply || { ok: true, destination: "https://doordash.com/" };
          return { ok: true };
        }
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    FitShieldRecipes: { loadCatalog: async () => { throw new Error("no catalog"); } },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  const finishPause = async () => { for (let i = 0; i < 5; i += 1) intervals.forEach((fn) => fn()); await settle(); };
  return { $: (id) => document.getElementById(id), finishPause, win };
}

const LIMITED = { passDailyLimit: 3, passesLeftToday: 2, passesUsedToday: 1, nextPassAt: 0, passLimitReason: "", passCooldownMinutes: 10 };

test("block page stays locked after the cooldown ends, until a reload", { todo: "DEFECT: warning.js:333-336 and :357 trust passLimitReason forever; nothing re-evaluates when nextPassAt passes, so a user who waits on the block page sees 'Next pass available at <past time>' and a dead Continue. Fix: schedule a timeout for nextPassAt - Date.now() that clears passLimitReason (or refetches getBlockContext), calls renderPassLimit and renderStaticText, and re-enables the pass options disabled at warning.js:1034. Owner: ui-ux-engineer." }, async () => {
  const p = await renderWarning({ ...LIMITED, nextPassAt: Date.now() + 250, passLimitReason: "cooldown" });
  await p.finishPause();
  assert.equal(p.$("continue").disabled, true);
  await wait(600);
  await p.finishPause();
  assert.equal(p.$("continue").disabled, false, "cooldown is over; Continue must work without a reload");
  assert.doesNotMatch(p.$("hint").textContent, /passCooldownActive|Next pass available/);
});

test("block page: a refused grant locks every option, adopts the worker's numbers and leaves Never mind working", async () => {
  const at = Date.now() + 3 * HOUR;
  const p = await renderWarning(LIMITED, { ok: false, reason: "daily-limit", passesLeftToday: 0, nextPassAt: at, resetsAt: at });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  assert.ok(options.length > 0);
  await options[0].click();
  await settle();
  assert.ok(options.every((b) => b.disabled));
  assert.equal(p.$("passCancel").disabled, false);
  assert.equal(p.$("passLimitNote").textContent, "0 of 3 passes left today");
  assert.equal(p.win.location.href, "", "a refused pass must not navigate");
});

async function popupLine(state) {
  const document = makeLazyDocument(read("popup.html"));
  const fn = /function renderPassLimitLine\(state\) \{[\s\S]*?\n\}\n\nfunction tOrFallback[\s\S]*?\n\}\n/.exec(read("popup.js"))[0];
  const sandbox = { document, Date, Number, String, t: (k) => k };
  vm.createContext(sandbox);
  vm.runInContext(fn + "; this.run = renderPassLimitLine;", sandbox);
  sandbox.run(state);
  return document.getElementById("passLimitLine");
}

test("popup keeps saying 'Next pass available at <past time>' after that time has passed", { todo: "DEFECT: popup.js:884-889 prints the refusal for any nextPassAt, including one already in the past, and refreshStatusOnly (popup.js:629, 1 s tick) never re-renders the line, so it stays until the popup is reopened. Fix: treat the reason as cleared when nextPassAt <= Date.now() and re-render when the tick crosses nextPassAt. Owner: ui-ux-engineer." }, async () => {
  const line = await popupLine({ passDailyLimit: 3, passesLeftToday: 2, passLimitReason: "cooldown", nextPassAt: Date.now() - 60 * 1000 });
  assert.doesNotMatch(line.textContent, /Next pass available/);
});

async function androidPause(info) {
  const base = { brandId: "mcdonalds", displayName: "McDonald's", category: "fast_food", foodCategory: "burger", foodType: "fast_food", specialties: ["burgers"], packageId: "com.mcdonalds.app", unlockMinutes: 5, timerSeconds: 0 };
  const calls = [];
  const page = await web.loadPage({
    page: "block.html", script: "block.js", store: {},
    bridge: { getInfo: () => JSON.stringify({ ...base, ...info }), unlock: (m) => { calls.push(m); return JSON.stringify({ ok: true }); }, leave() {}, openFitShield() {} }
  });
  return { page, calls, btn: page.document.getElementById("openAnyway"), msg: page.document.getElementById("passLimitMsg") };
}

test("Android 'Open anyway' stays disabled after the cooldown ends", { todo: "DEFECT: android/app/src/main/assets/web/block.js:265-277 sets a sticky `refused` flag that nothing clears, and startTimer's enable() (line 297) re-asserts it. A user who waits out the cooldown on the block screen is stuck until they leave and reopen. Fix: setTimeout at nextPassAt that sets refused=false, clears #passLimitMsg and enables the button (also in the unlock() refusal path, line 353). Owner: ui-ux-engineer (hand-written web file)." }, async () => {
  const p = await androidPause({ passesLeftToday: 2, nextPassAt: Date.now() + 250 });
  assert.equal(p.btn.disabled, true);
  await wait(700);
  assert.equal(p.btn.disabled, false, "cooldown over; the button must come back");
  await p.btn.dispatch("click");
  assert.deepEqual(p.calls, [5]);
});

test("Android: an expired or garbage nextPassAt never disables the button", async () => {
  for (const nextPassAt of [0, -5, "x", null, NaN, Date.now() - 1]) {
    const p = await androidPause({ passesLeftToday: 1, nextPassAt });
    assert.equal(p.btn.disabled, false, String(nextPassAt));
  }
});

// ===========================================================================
// 5. Android native bypass surface (source-level; Kotlin is compiled on CI)
// ===========================================================================

test("Android: no page-facing bridge method can write or erase the unlock ledger", () => {
  const bridge = kt("WebAppBridge.kt");
  const block = kt("BlockPageBridge.kt");
  assert.match(bridge, /fun storageRemove[\s\S]{0,700}KEY_UNLOCK_LEDGER[\s\S]{0,80}protected_key/);
  assert.match(bridge, /isPageProtected[\s\S]{0,600}KEY_UNLOCK_LEDGER/);
  assert.match(block, /DEVICE_LOCAL_KEYS \|\| WebAppBridge\.isPageProtected/);
  const clear = /fun storageClear\(\)[\s\S]*?\n    }\n/.exec(bridge)[0];
  assert.ok(clear.indexOf("putString(AppBlockPolicy.KEY_UNLOCK_LEDGER") > clear.indexOf("clear()"), "ledger restored in the same editor as clear()");
  assert.match(clear, /editor\.commit\(\)/);
  for (const file of fs.readdirSync(KT_DIR)) {
    const src = kt(file);
    if (/\.clear\(\)/.test(src) && file !== "WebAppBridge.kt" && /prefs|SharedPreferences|edit\(\)/.test(src)) {
      assert.match(src, /KEY_UNLOCK_LEDGER|DEVICE_LOCAL_KEYS/, `${file} clears preferences without sparing the ledger`);
    }
  }
});

test("Android: only AppBlockPolicy.unlock writes the unlock map", () => {
  for (const file of fs.readdirSync(KT_DIR)) {
    if (file === "AppBlockPolicy.kt") continue;
    assert.doesNotMatch(kt(file), /putString\(\s*(AppBlockPolicy\.)?KEY_UNLOCKS/, `${file} writes unlocks outside the limit gate`);
  }
});
