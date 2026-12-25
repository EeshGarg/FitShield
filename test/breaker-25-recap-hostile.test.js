"use strict";
/**
 * breaker-25: hostile stored stats against the Android weekly recap (app.js).
 * Tests marked todo FAIL today on a real defect; the rest are regression guards.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");
const { loadPage } = require("./helpers/android-webview.js");

const ORIGINAL_TZ = process.env.TZ;
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
async function recap(store = {}, language = "en") {
  const page = await loadPage({ page: "index.html", script: "app.js", store: { androidWelcomed: true, ...store }, language });
  return { page, api: page.context.FitShieldAndroidRecap };
}
const plain = (v) => { const o = JSON.parse(JSON.stringify(v)); delete o.recorded; return o; };
const NOT = /Not recorded on this device/g;

test("guard: corrupt stats shapes read as not recorded, never zero, never throw", async () => {
  const shapes = ["{not json", "[]", "null", "7", '{"history":{"0":{}}}', '{"history":"x"}', { history: null }, { history: {} }, 42, true, "\u0000"];
  for (const s of shapes) {
    const { page, api } = await recap({ stats: s });
    assert.equal(api.weeklyRecap(s, new Date()), null, JSON.stringify(s));
    const grid = page.text("recapGrid");
    assert.equal((grid.match(NOT) || []).length, 5, JSON.stringify(s));
    assert.doesNotMatch(grid, /\b0\b/);
    assert.equal(page.text("recapQuiet"), "");
  }
});

test("guard: every figure unrecorded when rows exist but carry no counts", async () => {
  const d = new Date();
  const { page, api } = await recap({ stats: { history: [{ day: dayKey(d) }, null, 5, "x", [] ] } });
  const r = api.weeklyRecap({ history: [{ day: dayKey(d) }] }, d);
  assert.ok(Object.values(r.recorded).every((v) => v === false));
  assert.equal((page.text("recapGrid").match(NOT) || []).length, 5);
  assert.equal(page.text("recapQuiet"), "", "no recorded figure means no 'nothing to summarize' claim");
  assert.doesNotMatch(api.text(r), /: 0/);
});

test("breaker-25: a garbage count is not a recorded zero", { todo: "breaker-25: app.js:361 marks a figure recorded when the key merely exists, so null/'x'/-4/Infinity render as a real 0 (Kotlin sanitize drops such fields; the UI should treat them as not recorded)" }, async () => {
  const d = new Date();
  for (const bad of [null, "x", -4, "1e999", NaN, {}, [], true]) {
    const { api } = await recap();
    const r = api.weeklyRecap({ history: [{ day: dayKey(d), interruptions: 3, left: bad }] }, d);
    assert.equal(r.recorded.left, false, `left=${JSON.stringify(bad)}`);
  }
});

test("breaker-25: a week of only garbage counts must not say 'Nothing to summarize'", { todo: "breaker-25: app.js:390 quiet-week claim keys off the same key-exists flag" }, async () => {
  const d = new Date();
  const { page } = await recap({ stats: { history: [{ day: dayKey(d), interruptions: "x", left: null }] } });
  assert.equal(page.text("recapQuiet"), "");
});

test("guard: huge and fractional counts clamp, and sum of seven days stays finite", async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-06-10T10:00:00Z");
  const history = [];
  for (let i = 0; i < 7; i += 1) history.push({ day: `2026-06-${String(4 + i).padStart(2, "0")}`, interruptions: Number.MAX_SAFE_INTEGER, left: 2.9, continued: "1e30" });
  const r = api.weeklyRecap({ history }, now);
  assert.equal(r.totals.interruptions, 7e9);
  assert.equal(r.totals.left, 14);
  assert.ok(Number.isFinite(r.totals.continued));
});

test("guard: DST and odd-offset zones give 7 distinct days and match the extension", async () => {
  const { api } = await recap();
  const hist = [];
  for (let i = 0; i < 20; i += 1) hist.push({ day: new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10), ...core.emptyStatTotals(), interruptions: 1 });
  for (const tz of ["America/New_York", "Australia/Lord_Howe", "Pacific/Kiritimati", "Pacific/Chatham", "Pacific/Apia", "Asia/Kathmandu"]) {
    process.env.TZ = tz;
    for (const iso of ["2026-10-04T00:15:00Z", "2026-10-04T15:45:00Z", "2026-11-01T05:30:00Z", "2026-11-02T06:30:00Z", "2026-04-05T14:30:00Z", "2026-04-04T15:00:00Z"]) {
      const now = new Date(iso);
      const mine = api.weeklyRecap({ history: hist }, now);
      assert.equal(new Set([mine.from, mine.to]).size, 2, `${tz} ${iso}`);
      assert.deepEqual(plain(mine), plain(core.weeklyRecap({ history: hist }, now)), `${tz} ${iso}`);
    }
  }
});

test("guard: backwards clock (rows in the future) are ignored, not summed", async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-03-09T10:00:00Z");
  const hist = [{ day: "2026-03-10", interruptions: 9 }, { day: "2099-01-01", interruptions: 9 }, { day: "2026-03-09", interruptions: 1 }];
  assert.equal(api.weeklyRecap({ history: hist }, now).totals.interruptions, 1);
});

test("guard: unsorted and duplicated rows match the extension (first row for a day wins)", async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-03-09T10:00:00Z");
  const hist = [{ day: "2026-03-09", interruptions: 2 }, { day: "2026-03-01", interruptions: 1 }, { day: "2026-03-09", interruptions: 5 }, { day: "2026-03-08", interruptions: 4 }];
  assert.deepEqual(plain(api.weeklyRecap({ history: hist }, now)), plain(core.weeklyRecap({ history: hist }, now)));
});

test("breaker-25: 70-row cap parity: future rows must not hide today in one engine and not the other", { todo: "breaker-25: app.js:360 searches every stored row while core/Kotlin keep only the newest 70; with 70+ future-dated rows the Android recap shows today's count that the extension (and the next Kotlin write) discards" }, async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-03-09T10:00:00Z");
  const hist = [{ day: "2026-03-09", interruptions: 7 }];
  for (let i = 0; i < 70; i += 1) hist.push({ day: new Date(Date.UTC(2030, 0, 1 + i)).toISOString().slice(0, 10), interruptions: 1 });
  assert.deepEqual(plain(api.weeklyRecap({ history: hist }, now)), plain(core.weeklyRecap({ history: hist }, now)));
});

test("guard: exactly 70 rows ending today keeps today's figure; week spanning the prune edge is consistent", async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-06-10T10:00:00Z");
  const hist = [];
  for (let i = 0; i < 71; i += 1) hist.push({ day: new Date(Date.UTC(2026, 5, 10 - i)).toISOString().slice(0, 10), ...core.emptyStatTotals(), interruptions: 1 });
  const mine = api.weeklyRecap({ history: hist }, now);
  assert.equal(mine.totals.interruptions, 7);
  assert.deepEqual(plain(mine), plain(core.weeklyRecap({ history: hist }, now)));
});

test("guard: prototype-pollution keys in rows do not leak into totals or the page", async () => {
  process.env.TZ = "UTC";
  const { api } = await recap();
  const now = new Date("2026-03-09T10:00:00Z");
  const stats = JSON.parse('{"__proto__":{"polluted":1},"history":[{"day":"2026-03-09","__proto__":{"left":50},"constructor":{"x":1},"interruptions":1}]}');
  const r = api.weeklyRecap(stats, now);
  assert.equal(r.totals.left, 0);
  assert.equal(({}).polluted, undefined);
});

test("guard: RTL locale renders five labelled figures, no raw keys", async () => {
  const d = new Date();
  const { page } = await recap({ stats: { history: [{ day: dayKey(d), interruptions: 3, left: 1, continued: 0, passesUsed: 0 }] } }, "ar");
  const grid = page.text("recapGrid");
  assert.doesNotMatch(grid, /recapInterrupted|recapLeft|recapContinued|recapSelected|recapMade|androidRecapNotRecorded/);
});
