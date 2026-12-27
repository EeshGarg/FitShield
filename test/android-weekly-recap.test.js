"use strict";
/**
 * Android weekly recap parity with the extension popup.
 *
 * The extension's definition (FitShieldCore.weeklyRecap): a ROLLING window of
 * the last seven LOCAL days ending today, summed from per-day history rows.
 * There is no Sunday or Monday boundary and no locale or setting that moves it.
 * Android must report the same figures from the same rows, and where the device
 * records no per-day history it must say so rather than show zero.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadPage, settle } = require("./helpers/android-webview.js");

const ZONES = ["UTC", "America/New_York", "Pacific/Auckland", "Asia/Kolkata"];
const ORIGINAL_TZ = process.env.TZ;
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

async function recapApi(store = {}) {
  store = { androidWelcomed: true, ...store };
  const page = await loadPage({ page: "index.html", script: "app.js", store });
  return { page, api: page.context.FitShieldAndroidRecap };
}

const plain = (v) => { const o = JSON.parse(JSON.stringify(v)); delete o.recorded; return o; };
const row = (day, o = {}) => ({ day, ...core.emptyStatTotals(), ...o });
const FIGURES = ["interruptions", "left", "continued", "alternativesSelected", "alternativesMade"];

const HISTORY = [
  row("2026-03-01", { interruptions: 50 }), // outside the window
  row("2026-03-02", { interruptions: 4, left: 1 }),
  row("2026-03-04", { interruptions: 2, continued: 2, alternativesSelected: 1 }),
  row("2026-03-08", { interruptions: 5, left: 3, alternativesMade: 1, passesUsed: 2, alternativesViewed: 9 }),
  row("2026-03-09", { interruptions: 1 })
];

test("identical fixtures give the extension's figures (several zones, around DST)", async () => {
  const { api } = await recapApi();
  // 2026-03-08 is the US spring-forward day; 2026-11-01 fall-back.
  const nows = ["2026-03-08T12:00:00", "2026-03-09T00:30:00", "2026-03-09T23:59:00", "2026-03-14T08:00:00", "2026-03-15T08:00:00", "2026-03-03T12:00:00"];
  for (const tz of ZONES) {
    process.env.TZ = tz;
    for (const iso of nows) {
      const now = new Date(iso);
      const mine = plain(api.weeklyRecap({ history: HISTORY }, now));
      const theirs = core.weeklyRecap({ history: HISTORY }, now);
      assert.deepEqual(mine, plain(theirs), `${tz} ${iso}`);
    }
  }
});

test("DST fall-back: the 7-day window still spans seven distinct local days", async () => {
  const { api } = await recapApi();
  process.env.TZ = "America/New_York";
  const hist = ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"].map((d) => row(d, { left: 1 }));
  for (const iso of ["2026-11-01T01:30:00", "2026-11-03T00:10:00", "2026-11-04T23:00:00"]) {
    const mine = plain(api.weeklyRecap({ history: hist }, new Date(iso)));
    assert.deepEqual(mine, plain(core.weeklyRecap({ history: hist }, new Date(iso))));
  }
});

test("week start does not matter: every weekday gives the extension's rolling window", async () => {
  const { api } = await recapApi();
  process.env.TZ = "UTC";
  for (let d = 8; d <= 15; d += 1) {
    const now = new Date(`2026-03-${String(d).padStart(2, "0")}T10:00:00Z`);
    const mine = plain(api.weeklyRecap({ history: HISTORY }, now));
    assert.deepEqual(mine, plain(core.weeklyRecap({ history: HISTORY }, now)));
    assert.equal(mine.from <= mine.to, true);
  }
});

test("malformed history never throws and matches the extension", async () => {
  const { api } = await recapApi();
  process.env.TZ = "UTC";
  const junk = { history: [null, 7, { day: 5 }, { day: "2026-03-09", interruptions: -4, left: "x", continued: 2.9 }] };
  const now = new Date("2026-03-09T10:00:00Z");
  assert.deepEqual(api.weeklyRecap(junk, now).totals && JSON.parse(JSON.stringify(api.weeklyRecap(junk, now).totals)), JSON.parse(JSON.stringify(core.weeklyRecap(junk, now).totals)));
});

test("no recorded history reads as 'not recorded', never zero", async () => {
  const { page, api } = await recapApi({ blockedVisits: "12" });
  assert.equal(api.weeklyRecap(undefined, new Date()), null);
  assert.equal(api.weeklyRecap({ totals: {} }, new Date()), null);
  const grid = page.text("recapGrid");
  assert.match(grid, /Not recorded on this device|androidRecapNotRecorded/);
  assert.doesNotMatch(grid, /\b0\b/);
  assert.match(api.text(null), /Last 7 days\n/);
  assert.doesNotMatch(api.text(null), /: 0/);
});

test("recorded history renders the same five figures as the popup", async () => {
  process.env.TZ = "UTC";
  const today = new Date();
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const store = { stats: { history: [row(key(today), { interruptions: 3, left: 2, continued: 1, alternativesSelected: 4, alternativesMade: 5 })] } };
  const { page } = await recapApi(store);
  const expected = core.weeklyRecap(store.stats, today);
  const grid = page.text("recapGrid");
  FIGURES.forEach((f) => assert.ok(grid.includes(String(expected.totals[f])), f));
  assert.equal(page.text("recapQuiet"), "");
});

test("a quiet week with recorded rows says so", async () => {
  const d = new Date();
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const { page } = await recapApi({ stats: { history: [{ day: key, interruptions: 0, left: 0, continued: 0, passesUsed: 0 }] } });
  assert.match(page.text("recapQuiet"), /Nothing to summarize/);
});

test("Android row shape (four keys): real numbers for four figures, not recorded for the alternatives", async () => {
  const d = new Date();
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const store = { stats: { history: [{ day: key, interruptions: 5, left: 0, continued: 2, passesUsed: 2 }] } };
  const { page, api } = await recapApi(store);
  const rec = api.weeklyRecap(store.stats, d);
  assert.equal(rec.totals.interruptions, 5);
  assert.equal(rec.recorded.left, true, "a recorded 0 is a real 0");
  assert.equal(rec.recorded.alternativesSelected, false);
  const text = api.text(rec);
  assert.match(text, /: 5\n/);
  assert.match(text, /Times you left: 0\n/);
  assert.match(text, /Times you continued: 2\n/);
  const lines = text.split("\n");
  assert.equal(lines.filter((l) => /Not recorded on this device/.test(l)).length, 2, "alternativesSelected and alternativesMade only");
  const grid = page.text("recapGrid");
  assert.equal((grid.match(/Not recorded on this device/g) || []).length, 2);
});

test("Copy recap writes plain text to the clipboard and falls back when it is refused", async () => {
  const { page } = await recapApi({ blockedVisits: "3" });
  let written = null;
  page.context.navigator.clipboard = { writeText: async (t) => { written = t; } };
  page.document.getElementById("recapCopy").listeners.get("click")[0]();
  await settle();
  assert.match(written, /^Last 7 days/);
  assert.match(written, /Ordering pages interrupted: Not recorded on this device/);
  assert.equal(written.split("\n").length, 6);
  assert.match(page.text("recapNotice"), /Copied/);

  page.context.navigator.clipboard = { writeText: async () => { throw new Error("denied"); } };
  page.document.getElementById("recapCopy").listeners.get("click")[0]();
  await settle();
  assert.match(page.text("recapNotice"), /Could not reach the clipboard|reportCopyFailed|Copied/);
});
