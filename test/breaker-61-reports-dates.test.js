"use strict";

// Breaker round 61: trimmed()/notCarried() false positives on legitimate profiles,
// notice combinations, isDayKey, and the 24 h pending-alternative tolerance.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");

const SEED = Number(process.env.BREAKER_SEED) || 61;
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const restore = (settings) =>
  backup.normalizeImported(backup.parseBackup(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings })));

test(`seed ${SEED}: a legitimate profile is never reported as trimmed or left out`, () => {
  const rand = prng(SEED);
  const int = (n) => Math.floor(rand() * n);
  const pick = (list) => list[int(list.length)];
  const some = (list, n) => Array.from({ length: int(n + 1) }, () => pick(list));
  const words = ["Toast", "Ärger", "İstanbul", "ＡＢＣ", "مرحبا", "寿司", "👨‍👩‍👧 bowl", "می‌خواهم", "  spaced   out  "];
  const codes = ["US", "us", "Gb", "DE", "TR", "İN", "日本", "global"];
  const hosts = ["bücher.de", "XN--BCHER-KVA.de", "EXAMPLE.com.", "www.пример.рф", "https://user@shop.co.uk:8443/x", "例え.jp"];
  const day = () => new Date(Date.UTC(2026, 0, 1 + int(60))).toISOString().slice(0, 10);

  for (let round = 0; round < 250; round += 1) {
    const profile = {
      enabledCountries: some(codes, 6),
      quickAccessCountries: some(codes, 6),
      enabledCategories: some(words, 6),
      customSites: some(hosts, 6),
      pantry: some(core.PANTRY_ITEMS.map((p) => (rand() < 0.3 ? p.toUpperCase() : p)), 8),
      equipment: some(core.EQUIPMENT_ITEMS, 4),
      avoidAllergens: some(["gluten", "dairy", "egg", "peanut", "tree-nut", "soy", "fish", "shellfish", "sesame"], 3),
      alternativeFavorites: some(["a", "b", "custom-1", " c "], 5),
      customAlternatives: Array.from({ length: int(5) }, (_, i) => ({
        id: `c${round}-${i}`,
        title: pick(words),
        description: pick(words),
        ingredients: some(words, 4),
        steps: [pick(words)],
        categories: some(words, 3),
        cravings: some(words, 3),
        equipment: some(core.EQUIPMENT_ITEMS, 2)
      })),
      blockedByDomain: { "bücher.de": int(9) + 1, "a.com": "3" },
      blockedByCountry: { [pick(codes)]: int(9) + 1 },
      stats: { totals: { interruptions: int(99) }, history: some([0, 1, 2], 10).map(() => ({ day: day(), left: int(5) })) },
      schedule: { mode: "windows", windows: [{ start: "18:00", end: "02:00", days: [0, "6", 3] }] },
      uiLanguage: pick(["", "system", "pt_BR", "zh-Hant-TW"]),
      currency: pick(["USD", "eur", ""])
    };
    const first = restore(profile);
    assert.deepEqual(backup.trimmed(first), [], `seed ${SEED} round ${round} ${JSON.stringify(profile)}`);
    assert.deepEqual(backup.notCarried(first), [], `seed ${SEED} round ${round} ${JSON.stringify(profile)}`);
    const again = restore(first);
    assert.deepEqual([backup.trimmed(again), backup.notCarried(again)], [[], []], `seed ${SEED} round ${round}`);
  }
});

test(`seed ${SEED}: no key is reported both as left out and as trimmed`, () => {
  const rand = prng(SEED + 1);
  const junk = [1, "x", null, {}, [], ["x"], [{}], { a: -1 }, "18:00", true, ["US", 3], { bg: "#000", q: 1 }];
  const keys = backup.DURABLE_KEYS.filter((k) => k !== "schemaVersion").concat("themeColors");
  for (let round = 0; round < 2000; round += 1) {
    const settings = {};
    for (let i = 0; i < 6; i += 1) settings[keys[Math.floor(rand() * keys.length)]] = junk[Math.floor(rand() * junk.length)];
    const out = restore(settings);
    const both = backup.trimmed(out).filter((k) => backup.notCarried(out).includes(k));
    assert.deepEqual(both, [], `seed ${SEED} round ${round} ${JSON.stringify(settings)}`);
  }
});

test("isDayKey accepts exactly the real days of common, leap and century years", () => {
  for (const year of [0, 1, 1899, 1900, 2000, 2024, 2026, 2100, 9999]) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for (let month = 0; month <= 13; month += 1) {
      for (let date = 0; date <= 32; date += 1) {
        const key = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
        const real = month >= 1 && month <= 12 && date >= 1 && date <= days[month - 1];
        assert.equal(core.isDayKey(key), real, key);
      }
    }
  }
  for (const bad of ["2026-01-01\n", " 2026-01-01", "2026-1-1", "+002026-01-01", "", "NaN-01-01"]) {
    assert.equal(core.isDayKey(bad), false, JSON.stringify(bad));
  }
});

test("pending alternatives: exact 24 h and 48 h edges, and clock jumps without a write lose nothing", () => {
  const bg = loadBackground({});
  const fresh = (at, now) => bg.evalIn(`freshPendingAlternatives([{ id: "a", at: ${at} }], ${now}).length`);
  const at = 1_800_000_000_000;
  const hour = 3600000;
  assert.equal(fresh(at, at - 24 * hour), 1);
  assert.equal(fresh(at, at - 24 * hour - 1), 0);
  assert.equal(fresh(at, at + 48 * hour), 1);
  assert.equal(fresh(at, at + 48 * hour + 1), 0);
  for (let i = 0; i < 50; i += 1) assert.equal(fresh(at, at + (i % 2 ? 47 : -23) * hour), 1);
});

test("colours that were carried over are not also reported as not carried over", () => {
  // Settings turns `theme` in notCarried() into "Your theme colors couldn't be carried over."
  const out = restore({ theme: "dark", themeColors: { bg: "#102030", panel: "#203040", text: "#ffffff", accent: "#00ff88" } });
  assert.equal(out.theme.bg, "#102030");
  assert.deepEqual(backup.notCarried(out), []);
});
