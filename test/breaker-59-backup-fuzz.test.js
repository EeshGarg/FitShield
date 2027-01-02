"use strict";
// Seeded fuzz of backup import: hostile values for every durable key (prototype
// names, IDN and dotted hosts, huge numbers, lone surrogates). A refusal must be
// a translatable backup error, and an accepted import must be a fixed point.
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const ATOMS = [null, true, false, 0, -1, 1, 1e308, "", "a", "__proto__", "constructor", "toString", "valueOf", "19:00",
  "2026-01-01", "例え.jp", "WWW.Exämple.COM.:8080", "http://u:p@x.co.uk./p", "co.uk", "a.b", [], {}, "5", " 5 ", 3.7, "\ud800"];
const NAMES = ["toString", "valueOf", "constructor", "__proto__", "domain", "enabled", "day", "id", "title", "totals",
  "history", "mode", "windows", "start", "end", "days", "until", "bg", "panel", "text", "interruptions", "name",
  "ingredients", "steps"];

test("random hostile settings files are refused cleanly or restore to a fixed point", () => {
  for (let n = 1; n <= 8000; n += 1) {
    const seed = n * 7919 + 1;
    let s = seed;
    const rand = () => (s = (s * 48271) % 2147483647) / 2147483647;
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const value = (depth) => {
      if (depth > 3 || rand() < 0.5) return pick(ATOMS);
      if (rand() < 0.5) return Array.from({ length: Math.floor(rand() * 4) }, () => value(depth + 1));
      const out = {};
      for (let i = 0; i < rand() * 5; i += 1) out[pick(NAMES)] = value(depth + 1);
      return out;
    };
    const file = {};
    const keys = 1 + Math.floor(rand() * 5);
    for (let i = 0; i < keys; i += 1) file[pick([...backup.DURABLE_KEYS, "themeColors"])] = value(0);
    const text = JSON.stringify(file);
    let out;
    try {
      out = backup.normalizeImported(backup.parseBackup(text));
    } catch (error) {
      assert.ok(error.i18nKey, `seed ${seed}: ${error.stack}\n${text}`);
      continue;
    }
    core.readSettings(out);
    const again = backup.normalizeImported(backup.parseBackup(JSON.stringify(out)));
    for (const key of Object.keys(out)) {
      // Ids are re-issued with a timestamp, so alternatives are not compared.
      if (key === "customAlternatives") continue;
      assert.deepEqual(again[key], out[key], `seed ${seed}: ${key} changed on a second import\n${text}`);
    }
    assert.equal({}.domain, undefined, `seed ${seed}: prototype polluted`);
  }
});

test("custom sites past the 500 cap are preserved under legacy, not discarded", () => {
  const sites = Array.from({ length: 600 }, (_, i) => `s${i}.com`);
  const out = backup.normalizeImported(backup.parseBackup(JSON.stringify({ customSites: sites })));
  assert.equal(out.customSites.length, 500);
  assert.deepEqual(out.legacy.customSites, sites.slice(500));
});
