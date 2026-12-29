"use strict";
// Sites past the custom-site cap are parked under legacy and are not blocked, so
// the import must report them as not carried instead of implying a full restore.
const test = require("node:test");
const assert = require("node:assert/strict");
const backup = require("../extension/backup.js");

const restore = (file) => backup.normalizeImported(backup.parseBackup(JSON.stringify(file)));
const sites = (n) => Array.from({ length: n }, (_, i) => `s${i}.com`);

test("an import that parks sites past the cap reports the parked sites as not carried", () => {
  const out = restore({ customSites: sites(600) });
  assert.equal(out.legacy.customSites.length, 100);
  assert.deepEqual(backup.notCarried(out), ["legacy.customSites"]);
  assert.equal(backup.restoredCount(out), 1, "the 500 sites that fit are still restored");
});

test("a list that fits, duplicates included, reports nothing", () => {
  assert.deepEqual(backup.notCarried(restore({ customSites: [...sites(500), "s0.com"] })), []);
  assert.deepEqual(backup.notCarried(restore({ customSites: sites(2), legacy: { customSites: ["x"] } })), []);
});

test("unusable history dates do not take the lifetime totals with them", () => {
  const out = restore({ stats: { totals: { interruptions: 9 }, history: [{ day: "day-00" }, { day: "2026-02-30" }] } });
  assert.equal(out.stats.totals.interruptions, 9);
  assert.deepEqual(out.stats.history, []);
});
