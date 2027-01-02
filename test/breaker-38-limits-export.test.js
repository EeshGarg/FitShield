"use strict";
/**
 * breaker-38: pass limits and cooldowns (real worker), CSV export, stats panels
 * with a damaged stats object, and diagnostics against a worker whose storage
 * is dead. Guards unless marked todo.
 */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const { loadBackground } = require("./helpers/background-harness.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3600 * 1000;

async function limitsWorker(store) {
  const bg = loadBackground(store);
  await bg.message({ type: "getBlockState" });
  return bg;
}
const set = (bg, m) => bg.message({ type: "setPassLimits", ...m });

// ---------------- (b) pass limits ----------------

test("lowering the daily limit below today's used count applies at once and leaves no passes left", async () => {
  const now = Date.now();
  const bg = await limitsWorker({ passDailyLimit: 5, passCooldownMinutes: 0, passLedger: [now - 3000, now - 2000, now - 1000] });
  const r = await set(bg, { passDailyLimit: 2 });
  assert.equal(JSON.stringify(r.effective), JSON.stringify({ passDailyLimit: 2, passCooldownMinutes: 0 }));
  assert.equal(r.pending, null);
  const st = await bg.message({ type: "getBlockState" });
  assert.equal(st.passesUsedToday, 3);
  assert.equal(st.passesLeftToday, 0);
});

test("a cooldown of 0 is a loosening: held to the next local midnight, not applied", async () => {
  const bg = await limitsWorker({ passDailyLimit: 0, passCooldownMinutes: 30 });
  const r = await set(bg, { passCooldownMinutes: 0 });
  assert.equal(r.effective.passCooldownMinutes, 30);
  assert.equal(r.pending.passCooldownMinutes, 0);
  assert.equal(r.pending.effectiveAt, core.nextLocalMidnight(new Date()));
  assert.equal(bg.store.passCooldownMinutes, 30, "storage still holds the enforced value");
});

test("hostile limit values are clamped or ignored, never stored raw", async () => {
  const bg = await limitsWorker({ passDailyLimit: 2, passCooldownMinutes: 10 });
  for (const bad of [1e12, Infinity, -Infinity, NaN, "9", null, {}, [], 2 ** 53, -1e9]) {
    await set(bg, { passDailyLimit: bad, passCooldownMinutes: bad });
    for (const k of ["passDailyLimit", "passCooldownMinutes"]) {
      assert.ok(Number.isInteger(bg.store[k]) && bg.store[k] >= 0 && bg.store[k] <= 240, `${k} stored as ${bg.store[k]} after ${String(bad)}`);
    }
    const p = bg.store.passLimitPending;
    if (p) { assert.ok(p.passDailyLimit <= 20 && p.passCooldownMinutes <= 240 && p.passDailyLimit >= 0 && p.passCooldownMinutes >= 0, JSON.stringify(p)); }
  }
  assert.equal((await set(bg, { passCooldownMinutes: 1e12 })).effective.passCooldownMinutes, 240);
});

test("a prototype-pollution-shaped request cannot change the limits or Object.prototype", async () => {
  const bg = await limitsWorker({ passDailyLimit: 2, passCooldownMinutes: 10 });
  await bg.message(JSON.parse('{"type":"setPassLimits","__proto__":{"passDailyLimit":0},"constructor":{"prototype":{"passDailyLimit":0}}}'));
  assert.equal(bg.store.passDailyLimit, 2);
  assert.equal({}.passDailyLimit, undefined);
});

test("three setPassLimits in flight at once serialise: the strictest value is enforced, the looser one is pending, nothing is lost", async () => {
  const bg = await limitsWorker({ passDailyLimit: 5, passCooldownMinutes: 10 });
  await Promise.all([set(bg, { passDailyLimit: 1 }), set(bg, { passDailyLimit: 3 }), set(bg, { passCooldownMinutes: 50 })]);
  assert.equal(bg.store.passDailyLimit, 1);
  assert.equal(bg.store.passCooldownMinutes, 50);
  assert.equal(bg.store.passLimitPending.passDailyLimit, 3);
  assert.equal(bg.store.passLimitPending.passCooldownMinutes, 50);
});

test("a held loosening is applied at the next local midnight, not before, in zones with a DST jump at midnight", () => {
  const prev = process.env.TZ;
  try {
    for (const tz of ["America/New_York", "Asia/Beirut", "America/Havana", "America/Santiago", "Australia/Lord_Howe", "Pacific/Apia", "Europe/London"]) {
      process.env.TZ = tz;
      for (const day of [[2026, 2, 8], [2026, 2, 29], [2026, 10, 1], [2026, 2, 28], [2026, 3, 5], [2026, 9, 4]]) {
        const evening = new Date(day[0], day[1], day[2] - 1, 22, 0).getTime();
        const r = core.resolvePassLimits({ stored: { passDailyLimit: 0, passCooldownMinutes: 0 }, enforced: { passDailyLimit: 3, passCooldownMinutes: 30 }, pending: null, now: evening, explicit: true });
        assert.deepEqual(r.effective, { passDailyLimit: 3, passCooldownMinutes: 30 }, tz);
        const at = r.pending.effectiveAt;
        const midnight = new Date(day[0], day[1], day[2]).getTime();
        assert.equal(at, midnight, `${tz} ${day}`);
        const before = core.resolvePassLimits({ stored: { passDailyLimit: 3, passCooldownMinutes: 30 }, enforced: r.effective, pending: r.pending, now: at - 1 });
        assert.deepEqual(before.effective, { passDailyLimit: 3, passCooldownMinutes: 30 }, `${tz} ${day} held before`);
        const after = core.resolvePassLimits({ stored: { passDailyLimit: 3, passCooldownMinutes: 30 }, enforced: r.effective, pending: r.pending, now: at });
        assert.deepEqual(after.effective, { passDailyLimit: 0, passCooldownMinutes: 0 }, `${tz} ${day} applied at midnight`);
      }
    }
  } finally {
    if (prev === undefined) { delete process.env.TZ; } else { process.env.TZ = prev; }
  }
});

test("the daily pass count follows the local calendar day across a 25-hour and a 23-hour day", () => {
  const prev = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [y, m, d] of [[2026, 10, 1], [2026, 2, 8]]) {
      const first = new Date(y, m, d, 0, 30).getTime();
      const last = new Date(y, m, d, 23, 30).getTime();
      const ledger = [first, last];
      const ev = core.evaluatePassLimit(ledger, { passDailyLimit: 2, passCooldownMinutes: 0 }, last + 1000);
      assert.equal(ev.passesUsedToday, 2);
      assert.equal(ev.ok, false);
      assert.equal(ev.resetsAt, new Date(y, m, d + 1).getTime());
      const next = core.evaluatePassLimit(ledger, { passDailyLimit: 2, passCooldownMinutes: 0 }, ev.resetsAt);
      assert.equal(next.passesUsedToday, 0);
      assert.equal(next.ok, true);
    }
  } finally {
    if (prev === undefined) { delete process.env.TZ; } else { process.env.TZ = prev; }
  }
});

// ---------------- (a) CSV export ----------------

const HEADER = "\uFEFFday,interruptions,left,continued,passesUsed,alternativesViewed,alternativesSelected,alternativesMade\r\n";

test("CSV with 0 rows is exactly the header (BOM, CRLF), for missing, null, array and wrong-typed state", () => {
  for (const state of [undefined, null, {}, [], 5, "x", { stats: null }, { stats: 5 }, { stats: { history: "no" } }, { stats: { history: [null, 1, "a", {}, { day: 5 }] } }]) {
    const f = backup.exportCsv(state, Date.now()).files;
    assert.equal(f["stats-history.csv"], HEADER, JSON.stringify(state));
    assert.equal(f["custom-sites.csv"], "\uFEFFdomain,enabled\r\n");
  }
});

test("CSV with exactly 1 row", () => {
  const f = backup.exportCsv({ stats: { history: [{ day: "2026-03-02", interruptions: 4, left: 1 }] }, customSites: [{ domain: "a.com" }] }, Date.parse("2026-03-03T12:00:00"));
  assert.equal(f.files["stats-history.csv"], HEADER + "2026-03-02,4,1,,,,,\r\n");
  assert.equal(f.files["custom-sites.csv"], "\uFEFFdomain,enabled\r\na.com,true\r\n");
});

test("CSV with 10,000 history rows keeps the newest 70 days, in order, quickly; 10,000 sites are all exported", () => {
  const base = Date.UTC(2000, 0, 1);
  const history = [];
  for (let i = 0; i < 10000; i++) { history.push({ day: new Date(base + i * 86400000).toISOString().slice(0, 10), interruptions: i }); }
  history.reverse();
  const now = Date.UTC(2000, 0, 1) + 10000 * 86400000;
  const cpu = startCpuClock();
  const f = backup.exportCsv({ stats: { history }, customSites: Array.from({ length: 10000 }, (_, i) => ({ domain: `s${i}.example.com`, enabled: i % 2 === 0 })) }, now);
  const ms = cpu();
  assert.ok(ms < 2000, "used " + ms + "ms of CPU");
  const lines = f.files["stats-history.csv"].split("\r\n");
  assert.equal(lines.length, 1 + 70 + 1);
  assert.ok(lines[1] < lines[70], "ascending days");
  assert.equal(f.files["custom-sites.csv"].split("\r\n").length, 10000 + 2);
});

test("CSV of a newer-schema profile still exports its history and sites, ignores unknown fields, and neutralises formulas", () => {
  const f = backup.exportCsv({
    type: "fitshield-backup", schemaVersion: 99, futureThing: { deep: [1, 2, 3] },
    settings: { stats: { history: [{ day: "2026-01-05", interruptions: 2, brandNewCounter: 9 }] }, customSites: [{ domain: "=HYPERLINK(\"x\")", enabled: false, note: "n" }, "b.com"], futureKey: 1 }
  }, Date.parse("2026-02-01"));
  assert.equal(f.files["stats-history.csv"], HEADER + "2026-01-05,2,,,,,,\r\n");
  assert.equal(f.files["custom-sites.csv"], "\uFEFFdomain,enabled\r\n\"'=HYPERLINK(\"\"x\"\")\",false\r\nb.com,true\r\n");
});

test("CSV never throws on hostile getters, huge cells and lone surrogates", () => {
  const evil = { get stats() { throw new Error("boom"); } };
  assert.doesNotThrow(() => backup.exportCsv(evil, 0));
  const f = backup.exportCsv({ customSites: ["a".repeat(100000) + ".com", "\uD800x.com"] }, 0).files["custom-sites.csv"];
  assert.ok(f.length < 10000);
  assert.ok(!/[\uD800-\uDFFF]/.test(f));
});

// ---------------- (a) stats panels with a damaged stats object ----------------

const DAMAGED = [
  {}, { stats: null }, { stats: 7 }, { stats: [] }, { stats: { totals: null } }, { stats: { totals: { interruptions: "x" } } },
  { stats: { history: null } }, { stats: { history: [null, 3, "x", { day: null }, { day: "2026-01-01", interruptions: { a: 1 } }] } },
  { stats: { history: [{ day: "2026-01-01", interruptions: -5, left: Infinity, continued: 1e400 }] } },
  { stats: { totals: { interruptions: 1 }, history: undefined, weekly: 4 }, blockedByDomain: null, blockedByCategory: 5, blockedByCountry: [] },
  { stats: { totals: { interruptions: 3 } }, blockedByDomain: { "__proto__": 5, constructor: "x" }, blockedByCategory: { a: "b" }, blockedByCountry: { US: {} } },
  { blockedVisits: "7", caloriesAvoided: -1, recipesChosen: {}, legacy: [] }
];

test("guard: the Settings stats panels render without an error or unhandled rejection for a stats object missing parts", async () => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on("unhandledRejection", onRej);
  try {
    for (const [i, extra] of DAMAGED.entries()) {
      const store = { uiLanguage: "en", ...JSON.parse(JSON.stringify(extra)) };
      const errors = [];
      const orig = console.error;
      console.error = (...a) => errors.push(a);
      try {
        const doc = renderSettings(store, { ok: true, enabled: true, timerSeconds: 60, passDurationMinutes: 5, deliverySites: [], fastFoodSites: [], customSites: [] });
        await sleep(350);
        void doc;
      } finally { console.error = orig; }
      await sleep(20);
      assert.deepEqual(errors.map((e) => String(e[1] && e[1].message || e[0])), [], `case ${i}: ${JSON.stringify(extra)}`);
    }
  } finally { process.off("unhandledRejection", onRej); }
  assert.deepEqual(rejections.map(String), []);
});

// ---------------- (d) diagnostics with a dead storage ----------------

test("guard: getDiagnostics answers within its deadline, with ok:true or a clear error, when storage reads throw", async () => {
  let dead = false;
  const bg = loadBackground({}, { onStorageGet: () => { if (dead) { throw new Error("storage gone"); } } });
  await bg.message({ type: "getBlockState" });
  dead = true;
  const t0 = Date.now();
  const r = await Promise.race([bg.message({ type: "getDiagnostics" }), sleep(4000).then(() => "HUNG")]);
  assert.notEqual(r, "HUNG", "diagnostics never answered");
  assert.ok(Date.now() - t0 < 3900);
  assert.ok(r && typeof r === "object");
});
