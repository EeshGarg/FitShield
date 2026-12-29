"use strict";

// A list or map that is written with some of the file's entries missing is named in
// trimmed(); notCarried() keeps meaning "not written at all".

const test = require("node:test");
const assert = require("node:assert");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const restore = (settings) => backup.normalizeImported(backup.parseBackup(JSON.stringify(settings)));
const report = (settings) => backup.trimmed(restore(settings)).sort();
const alternative = (extra) => ({ id: "custom-a", title: "Toast", steps: ["toast it"], ...extra });
const day = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);

const DAMAGED = {
  alternativeFavorites: ["toast", { id: "x" }],
  enabledCountries: ["US", 7, ["GB"]],
  enabledCategories: ["pizza", true],
  quickAccessCountries: Array.from({ length: 101 }, (_, i) => `C${i}`),
  quickAccessCategories: ["pizza", {}],
  disabledDeliverySiteKeys: Array.from({ length: 5001 }, (_, i) => `k${i}`),
  disabledFastFoodSiteKeys: ["a", false],
  pantry: ["eggs", "unicorn"],
  equipment: ["oven", "forge"],
  avoidAllergens: ["peanut", "kryptonite"],
  blockedByDomain: { "a.com": 2, "b.com": -1 },
  blockedByCategory: { pizza: 1, burgers: "many" },
  blockedByCountry: { US: 1e12 },
  customAlternatives: [alternative(), { title: "no steps" }],
  theme: { bg: "#000000", accent: "url(x)" },
  schedule: { mode: "windows", windows: [{ start: "18:00", end: "20:00" }, { start: "no", end: "20:00" }] },
  stats: { totals: { interruptions: 3 }, history: [{ day: day(0) }, { day: "soon" }] }
};

for (const [key, value] of Object.entries(DAMAGED)) {
  test(`${key}: a dropped entry is reported and the key is still written`, () => {
    const out = restore({ [key]: value });
    assert.ok(key in out);
    assert.deepStrictEqual(backup.trimmed(out), [key]);
    assert.deepStrictEqual(backup.notCarried(out), []);
  });
}

test("cuts inside a kept value are reported", () => {
  const cut = [
    { customAlternatives: [alternative({ steps: Array(13).fill("stir") })] },
    { customAlternatives: [alternative({ title: "x".repeat(81) })] },
    { customAlternatives: [alternative({ ingredients: "flour, eggs" })] },
    { schedule: { mode: "windows", windows: [{ start: "18:00", end: "20:00", days: [1, 9] }] } },
    { schedule: { mode: "windows", windows: Array(25).fill({ start: "18:00", end: "20:00" }) } },
    { stats: { history: Array.from({ length: 71 }, (_, i) => ({ day: day(i) })) } },
    { stats: { totals: { interruptions: -4 } } }
  ];
  cut.forEach((settings) => assert.deepStrictEqual(report(settings), Object.keys(settings), JSON.stringify(settings).slice(0, 80)));
  assert.deepStrictEqual(report({ themeColors: { bg: "#000000", accent: "nope" } }), ["theme"]);
});

test("repeats, case, space, blanks and parked entries are not trimmed", () => {
  assert.deepStrictEqual(
    report({
      enabledCountries: ["US", " US ", "US", "", null],
      pantry: ["Eggs", "eggs"],
      avoidAllergens: ["PEANUT"],
      customSites: ["Example.COM", "example.com", "not a host"],
      customAlternatives: Array.from({ length: 63 }, (_, i) => alternative({ id: `custom-${i}`, categories: ["A", "a"] })),
      stats: { history: [{ day: day(0), interruptions: 1 }, { day: day(0), interruptions: 1 }] },
      themeColors: { bg: "#000000", accent: "#ff0000", radius: 8 }
    }),
    []
  );
});

test("a wholly unusable key is notCarried only", () => {
  const out = restore({ pantry: ["unicorn"], enabled: true });
  assert.deepStrictEqual(backup.notCarried(out), ["pantry"]);
  assert.deepStrictEqual(backup.trimmed(out), []);
});

function stubStorage(initial) {
  const store = { ...initial };
  global.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...store };
          return Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]));
        },
        set: async (items) => void Object.assign(store, items),
        remove: async (keys) => [].concat(keys).forEach((k) => delete store[k])
      }
    }
  };
  return store;
}

test("importFromTextDetailed returns trimmed", async () => {
  stubStorage({});
  const result = await backup.importFromTextDetailed(JSON.stringify({ pantry: ["eggs", "unicorn"] }));
  assert.deepStrictEqual(result, { count: 1, notCarried: [], trimmed: ["pantry"] });
  delete global.chrome;
});

// mulberry32
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomProfile(rand, junk) {
  const int = (n) => Math.floor(rand() * n);
  const pick = (list) => list[int(list.length)];
  const many = (n, make) => Array.from({ length: int(n) }, (_, i) => make(i));
  const bad = (good) => () => (junk && rand() < 0.2 ? pick([null, "", "  ", 7, -3, true, {}, [], "Zz ", "x".repeat(300)]) : good());
  const words = (pool, n) => many(n, bad(() => pick(pool)));
  const countries = ["US", "GB", "CA", "DE"];
  const counts = () => Object.fromEntries(many(5, () => [pick(["a.com", "b.com", "c.com"]), bad(() => 1 + int(50))()]));
  const raw = {
    enabledCountries: words(countries, 6),
    enabledCategories: words(["pizza", "burgers"], 4),
    quickAccessCountries: words(countries, 4),
    quickAccessCategories: words(["pizza", "coffee"], 4),
    disabledDeliverySiteKeys: words(["delivery-a-com", "delivery-b-com"], 4),
    disabledFastFoodSiteKeys: words(["fast-food-a-com"], 3),
    alternativeFavorites: words(["toast", "rice-bowl"], 4),
    pantry: words(core.PANTRY_ITEMS, 8),
    equipment: words(core.EQUIPMENT_ITEMS, 5),
    avoidAllergens: words(["peanut", "soy", "tree-nut"], 4),
    blockedByDomain: counts(),
    blockedByCategory: counts(),
    blockedByCountry: counts(),
    customSites: many(4, bad(() => pick(["a.com", "B.org", "news.example.net"]))),
    customAlternatives: many(4, (i) =>
      bad(() => alternative({
        id: `custom-${i}`,
        title: bad(() => "Soup")(),
        ingredients: words(["salt", "rice"], 5),
        steps: ["boil", ...words(["stir", "serve"], junk ? 16 : 5)],
        categories: words(["quick", "Warm"], 4),
        equipment: words(core.EQUIPMENT_ITEMS, 3)
      }))()
    ),
    schedule: { mode: "windows", windows: [{ days: [1, 2], start: "18:00", end: "23:00" }, ...many(3, bad(() => ({ start: "09:00", end: "10:00" })))] },
    stats: { totals: { interruptions: int(100) }, history: many(junk ? 90 : 60, (i) => ({ day: day(i), interruptions: bad(() => int(9))() })) },
    theme: { bg: "#101010", panel: "#202020", text: "#eeeeee", accent: bad(() => "#ff8800")(), radius: int(20), popupWidth: 516 }
  };
  return raw;
}

test("property: an export of a normal profile imports with nothing trimmed", async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const normalized = core.readSettings(randomProfile(prng(seed), false));
    stubStorage(Object.fromEntries(backup.DURABLE_KEYS.filter((k) => k in normalized).map((k) => [k, normalized[k]])));
    const file = await backup.collectBackup();
    assert.deepStrictEqual(report(file), [], `seed ${seed}`);
  }
  delete global.chrome;
});

test("property: whatever a hostile file imports to, its own export trims nothing", async () => {
  let damaged = 0;
  for (let seed = 1; seed <= 150; seed += 1) {
    const first = restore(randomProfile(prng(seed), true));
    damaged += backup.trimmed(first).length ? 1 : 0;
    stubStorage({ ...first });
    const second = restore(await backup.collectBackup());
    assert.deepStrictEqual(backup.trimmed(second), [], `seed ${seed}`);
  }
  assert.ok(damaged > 100, `the generator must damage files (${damaged})`);
  delete global.chrome;
});
