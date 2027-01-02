"use strict";
// The import scrubber used to cut every array at 5,000 entries, before the code that
// parks or sums them ran, so the rest of a long list vanished without a word.
const test = require("node:test");
const assert = require("node:assert/strict");
const backup = require("../extension/backup.js");

const restore = (settings) => backup.normalizeImported(backup.parseBackup(JSON.stringify(settings)));
const sites = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}.com`);
const domainOf = (entry) => (typeof entry === "string" ? entry : entry.domain);
const held = (out) =>
  new Set([...(out.customSites || []), ...((out.legacy && out.legacy.customSites) || [])].map(domainOf));
const lost = (out, wanted) => wanted.filter((domain) => !held(out).has(domain));

test("5,200 custom sites are all restored or kept under legacy, and reported", () => {
  const all = sites("s", 5200);
  const out = restore({ customSites: all });
  assert.deepEqual(lost(out, all), []);
  assert.equal(out.customSites.length, 500);
  assert.deepEqual(backup.notCarried(out), ["legacy.customSites"]);
});

test("5,200 legacy.customSites are all kept", () => {
  const parked = sites("p", 5200);
  assert.deepEqual(lost(restore({ legacy: { customSites: parked } }), parked), []);

  const active = sites("s", 600);
  assert.deepEqual(lost(restore({ customSites: active, legacy: { customSites: parked } }), [...active, ...parked]), []);
});

test("history past 5,000 rows keeps the newest day and every duplicate's count", () => {
  const rows = Array.from({ length: 5200 }, () => ({ day: "2026-01-01", interruptions: 1 }));
  rows.push({ day: "2026-01-02", interruptions: 7 });
  const out = restore({ stats: { totals: { interruptions: 5207 }, history: rows } });
  assert.deepEqual(out.stats.history.map((row) => [row.day, row.interruptions]), [["2026-01-01", 5200], ["2026-01-02", 7]]);
});

test("custom alternatives past the cap are kept under legacy, through a repeat restore", () => {
  const alternatives = Array.from({ length: 75 }, (_, i) => ({ id: `custom-${i}`, name: `Dish ${i}`, steps: ["cook"] }));
  const out = restore({ customAlternatives: alternatives });
  const names = [...out.customAlternatives.map((entry) => entry.title), ...out.legacy.customAlternatives.map((entry) => entry.name)];
  assert.deepEqual(names, alternatives.map((entry) => entry.name));

  const records = require("../extension/blocklist-records.js");
  const merged = records.mergeLegacy({ customAlternatives: [{ name: "Older" }] }, out.legacy);
  assert.equal(merged.customAlternatives.length, 16, "what the profile already parked stays");
  assert.deepEqual(records.mergeLegacy(merged, out.legacy), merged);
});
