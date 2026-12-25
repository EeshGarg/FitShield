"use strict";
/**
 * Breaker round 20: every path that removes or rewrites user data.
 *
 *   1. export -> import round-trip fidelity (seeded), version skew, Android format
 *   2. reset / clear paths: each touches ONLY what it says, confirms, and a
 *      storage failure is not reported as success
 *   3. index-based deletion against stale renders and other tabs
 *   4. onInstalled on an existing profile (reinstall / update / downgrade)
 *
 * Held invariants are plain tests. A reproduced defect asserts the CORRECT
 * behaviour and is marked { todo: "breaker-20: <file:line> <what goes wrong>" }
 * so the suite stays green until the owning lane fixes it (then the todo flag is
 * removed). Deterministic: a seeded PRNG; the seed is part of every assertion
 * message. Override with FS_BREAKER_SEED.
 *
 * Harness notes: the settings page is the real settings.html + scripts on the
 * shared fake DOM (test/helpers/settings-dom.js). That harness's storage.remove
 * is a no-op, so each page boot below swaps in a real one over the same store.
 * Cross-realm vm arrays are compared by JSON, never by deepEqual.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const SEED = Number(process.env.FS_BREAKER_SEED) || 20201224;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (v) => JSON.stringify(v);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// backup.js against an in-memory chrome.storage.local
// ---------------------------------------------------------------------------

function withStorage(store, fn, hooks) {
  const h = hooks || {};
  const prev = global.chrome;
  const log = { sets: 0, removes: 0 };
  global.chrome = {
    runtime: { getManifest: () => ({ version: "1.0" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return JSON.parse(J(store));
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = JSON.parse(J(store[k])); });
          return out;
        },
        set: async (obj) => {
          log.sets += 1;
          if (h.failSet) throw new Error("QUOTA_BYTES exceeded");
          Object.assign(store, JSON.parse(J(obj)));
        },
        remove: async (keys) => {
          log.removes += 1;
          if (h.failRemove) throw new Error("storage fault");
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]);
        }
      }
    }
  };
  return Promise.resolve(fn(log)).finally(() => { global.chrome = prev; });
}

/** A profile whose every durable setting is valid and normalized. */
function makeProfile(seed) {
  const r = rng(seed);
  const int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const bool = () => r() < 0.5;
  const hhmm = () => String(int(0, 23)).padStart(2, "0") + ":" + pick(["00", "15", "30", "45"]);
  const windows = Array.from({ length: int(1, 4) }, () => ({
    days: [...new Set(Array.from({ length: int(1, 7) }, () => int(0, 6)))].sort((a, b) => a - b),
    start: hhmm(),
    end: hhmm()
  }));
  const raw = {
    enabled: bool(),
    timerSeconds: int(5, 300),
    passDurationMinutes: int(1, 60),
    passDailyLimit: int(0, 5),
    passCooldownMinutes: int(0, 60),
    frictionProfile: pick(["light", "standard", "strict", "custom"]),
    askIntent: bool(),
    repeatFrictionEnabled: bool(),
    repeatExtraSeconds: int(0, 120),
    schedule: { mode: "windows", windows, until: null },
    deliverySitesEnabled: bool(),
    fastFoodSitesEnabled: bool(),
    customSitesEnabled: bool(),
    disabledDeliverySiteKeys: [],
    disabledFastFoodSiteKeys: [],
    customSites: Array.from({ length: int(0, 6) }, (_, i) => ({ domain: `site${i}-${int(0, 99)}.example.com`, enabled: bool() })),
    enabledCountries: [pick(["US", "GB", "DE"])],
    enabledCategories: [pick(["burger", "pizza"])],
    quickAccessCountries: ["US"],
    quickAccessCategories: ["pizza"],
    dietPreference: pick(["omnivore", "vegetarian", "vegan"]),
    pantry: ["eggs", "rice"],
    equipment: ["stove", "oven"],
    avoidAllergens: pick([[], ["peanuts"]]),
    stats: {
      totals: {
        interruptions: int(0, 500), left: int(0, 100), continued: int(0, 100), passesUsed: int(0, 10),
        alternativesViewed: int(0, 10), alternativesSelected: int(0, 10), alternativesMade: int(0, 10)
      },
      history: [{ day: "2026-12-01", interruptions: 3 }, { day: "2026-12-02", left: 2 }]
    },
    blockedByDomain: { "a.com": int(1, 9) },
    blockedByCategory: { burger: int(1, 9) },
    blockedByCountry: { US: int(1, 9) },
    showEstimates: bool(),
    recapEnabled: bool(),
    theme: { bg: "#112233", accent: "#ff8800", radius: int(0, 20) },
    themeMode: pick(["dark", "light"])
  };
  const canon = core.readSettings(raw);
  const store = {};
  Object.keys(raw).forEach((k) => { store[k] = canon[k]; });
  store.scheduleEnabled = canon.scheduleEnabled;
  store.scheduleStart = canon.scheduleStart;
  store.scheduleEnd = canon.scheduleEnd;
  store.schemaVersion = core.SCHEMA_VERSION;
  store.uiLanguage = pick(["en", "fr", "pt-BR", "ar"]);
  store.currency = pick(["USD", "EUR", "JPY"]);
  store.avgMealCost = int(1, 60);
  store.avgMealCalories = int(100, 2000);
  store.mealStatsCustomized = true;
  store.cardOrder = ["alpha", "beta"];
  store.alternativeFavorites = canon.alternativeFavorites;
  store.customAlternatives = core.normalizeCustomAlternatives([
    { title: `Eggs ${int(0, 9)}`, steps: ["crack", "fry"], ingredients: ["egg"], totalMinutes: int(1, 30) }
  ]);
  return store;
}

// ===========================================================================
// 1. Export -> import
// ===========================================================================

test("round trip: every durable key survives export then import into a fresh profile (seeded)", async () => {
  for (let i = 0; i < 40; i += 1) {
    const seed = SEED + i;
    const source = makeProfile(seed);
    const exported = await withStorage(JSON.parse(J(source)), () => backup.collectBackup());
    const text = J(exported);
    const dest = {};
    await withStorage(dest, () => backup.importFromText(text));

    const diffs = [];
    backup.DURABLE_KEYS.forEach((key) => {
      if (key in source && J(source[key]) !== J(dest[key])) {
        diffs.push(`${key}: ${J(source[key]).slice(0, 80)} -> ${J(dest[key]).slice(0, 80)}`);
      }
    });
    assert.deepEqual(diffs, [], `seed ${seed}: keys changed by a round trip`);

    // Nothing but the derived pass-limit bookkeeping may appear that was not exported.
    const extra = Object.keys(dest).filter((k) => !(k in source) && k !== "passLimitEnforced");
    assert.deepEqual(extra, [], `seed ${seed}: keys invented by import`);

    // A second trip is a fixed point.
    const again = await withStorage(JSON.parse(J(dest)), () => backup.collectBackup());
    assert.equal(J(again.settings), J(exported.settings), `seed ${seed}: second export differs`);
  }
});

test("export never carries passes, ledger or install-local keys", async () => {
  const store = makeProfile(SEED);
  store.passes = [{ expiresAt: Date.now() + 60000, domain: "x.example" }];
  store.passLedger = [Date.now()];
  store.repeatHistory = { "x.example": [1] };
  store.lastSeenVersion = "1.0";
  store.siteBypasses = [{ a: 1 }];
  const exported = await withStorage(store, () => backup.collectBackup());
  ["passes", "passLedger", "repeatHistory", "lastSeenVersion", "siteBypasses", "passLimitEnforced"].forEach((k) => {
    assert.ok(!(k in exported.settings), `${k} leaked into the export`);
  });
});

test("import into a populated profile: keys the file lacks are kept, passes cleared, ledger kept", async () => {
  const dest = { customSites: [{ domain: "mine.example", enabled: true }], passes: [{ x: 1 }], passLedger: [111], theme: { bg: "#010101" }, uiLanguage: "de" };
  await withStorage(dest, () => backup.importFromText(J({ _type: backup.BACKUP_TYPE, schema: 2, settings: { timerSeconds: 90 } })));
  assert.equal(dest.timerSeconds, 90);
  assert.equal(J(dest.customSites), J([{ domain: "mine.example", enabled: true }]));
  assert.equal(dest.uiLanguage, "de");
  assert.equal(J(dest.theme), J({ bg: "#010101" }));
  assert.ok(!("passes" in dest), "an imported profile must not inherit a live pass");
  assert.equal(J(dest.passLedger), J([111]), "an import must not refund today's passes");
});

test("a looser pass limit in a backup is held, never applied instantly", async () => {
  const dest = { passDailyLimit: 2, passCooldownMinutes: 30, passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 30 } };
  await withStorage(dest, () => backup.importFromText(J({ _type: backup.BACKUP_TYPE, schema: 2, settings: { passDailyLimit: 0, passCooldownMinutes: 0 } })));
  assert.equal(dest.passDailyLimit, 2, "a backup lifted the daily limit immediately");
  assert.equal(dest.passCooldownMinutes, 30);
  assert.ok(dest.passLimitPending, "the loosening should be recorded as pending");
});

test("old formats: a pre-schema bare file and a v1 file import with their counters translated", async () => {
  const bare = { blockedVisits: 41, recipesChosen: 7, timerSeconds: 45 };
  const dest = {};
  await withStorage(dest, () => backup.importFromText(J(bare)));
  assert.equal(dest.timerSeconds, 45);
  assert.equal(dest.stats.totals.interruptions, 41, "legacy blockedVisits was lost");
  assert.equal(dest.stats.totals.alternativesSelected, 7);

  const v1 = { schemaVersion: 1, blockedVisits: 5, enabled: false };
  const dest2 = { stats: { totals: { interruptions: 900 }, history: [] } };
  await withStorage(dest2, () => backup.importFromText(J(v1)));
  assert.equal(dest2.enabled, false);
  assert.equal(dest2.schemaVersion, core.SCHEMA_VERSION);
});

test("a newer format is refused before anything is written (wrapper and bare)", async () => {
  const before = { enabled: true, customSites: [{ domain: "keep.example", enabled: true }], passes: [{ keep: 1 }] };
  for (const file of [
    { _type: backup.BACKUP_TYPE, schema: core.SCHEMA_VERSION + 1, settings: { enabled: false } },
    { schemaVersion: core.SCHEMA_VERSION + 5, enabled: false },
    { _type: backup.BACKUP_TYPE, schema: 2, settings: { schemaVersion: 99, enabled: false } }
  ]) {
    const dest = JSON.parse(J(before));
    const log = await withStorage(dest, async (l) => {
      await assert.rejects(() => backup.importFromText(J(file)), (e) => e.i18nKey === "backupErrorNewerFormat" || /newer/i.test(e.message));
      return l;
    });
    assert.equal(log.sets + log.removes, 0, `${J(file)} wrote to storage before refusing`);
    assert.equal(J(dest), J(before));
  }
});

test("a backup from a newer app version at the same schema drops only unknown keys, keeping every known one", async () => {
  const dest = {};
  await withStorage(dest, () => backup.importFromText(J({
    _type: backup.BACKUP_TYPE, schema: 2, version: "9.9",
    settings: { timerSeconds: 77, futureFeature: { a: 1 }, __proto__x: 1, themeMode: "light" }
  })));
  assert.equal(dest.timerSeconds, 77);
  assert.equal(dest.themeMode, "light");
  assert.ok(!("futureFeature" in dest));
  assert.equal(Object.getPrototypeOf(dest), Object.prototype);
});

test("Android backup into the extension: schedule hours carried, a text theme never wipes the object theme", async () => {
  const dest = { theme: { bg: "#abcdef", accent: "#123456" }, themeMode: "dark" };
  const android = {
    scheduleEnabled: true, scheduleStart: "19:30", scheduleEnd: "02:00",
    theme: "dark", themeMode: "dark", blockedByApp: { "com.x": 3 }, appBlockEnabled: true
  };
  const detailed = await withStorage(dest, () => backup.importFromTextDetailed(J(android)));
  assert.equal(J(dest.theme), J({ bg: "#abcdef", accent: "#123456" }), "Android's text theme overwrote the user's own theme");
  assert.ok(detailed.notCarried.includes("theme"));
  assert.equal(dest.schedule.windows[0].start, "19:30");
  assert.equal(dest.schedule.windows[0].end, "02:00");
  assert.ok(!("blockedByApp" in dest), "an Android-only key was written into the extension profile");
});

test("extension export keeps the flat schedule mirror consistent with the structured schedule (what Android reads)", async () => {
  for (let i = 0; i < 20; i += 1) {
    const store = makeProfile(SEED + 1000 + i);
    const legacy = core.scheduleToLegacy(store.schedule);
    const exported = await withStorage(store, () => backup.collectBackup());
    assert.equal(exported.settings.scheduleEnabled, legacy.scheduleEnabled, `seed ${SEED + 1000 + i}`);
    assert.equal(exported.settings.scheduleStart, legacy.scheduleStart);
    assert.equal(exported.settings.scheduleEnd, legacy.scheduleEnd);
  }
});

test("a failed write during import changes nothing (passes and settings intact)", async () => {
  const dest = { timerSeconds: 30, passes: [{ keep: 1 }] };
  const before = J(dest);
  await withStorage(dest, async () => {
    await assert.rejects(() => backup.importFromText(J({ timerSeconds: 99 })), /QUOTA/);
  }, { failSet: true });
  assert.equal(J(dest), before);
});

test("import: free-text and numeric pass-through keys are validated like the rest (not stored raw)",
  { todo: "breaker-20: extension/backup.js:520-526 uiLanguage, currency, avgMealCost, avgMealCalories, mealStatsCustomized and cardOrder are not in core.readSettings, so normalizeImported copies the raw value (object, array, NaN, string) into storage" },
  () => {
    const hostile = {
      uiLanguage: { a: 1 },
      currency: ["x"],
      avgMealCost: "abc",
      avgMealCalories: -5,
      mealStatsCustomized: "yes",
      cardOrder: "zz"
    };
    const out = backup.normalizeImported(backup.parseBackup(J(hostile)));
    const okOrAbsent = (key, check) => out[key] === undefined || check(out[key]);
    assert.ok(okOrAbsent("uiLanguage", (v) => typeof v === "string"), `uiLanguage stored as ${J(out.uiLanguage)}`);
    assert.ok(okOrAbsent("currency", (v) => typeof v === "string"), `currency stored as ${J(out.currency)}`);
    assert.ok(okOrAbsent("avgMealCost", (v) => Number.isFinite(v) && v >= 0), `avgMealCost stored as ${J(out.avgMealCost)}`);
    assert.ok(okOrAbsent("avgMealCalories", (v) => Number.isFinite(v) && v >= 0), `avgMealCalories stored as ${J(out.avgMealCalories)}`);
    assert.ok(okOrAbsent("mealStatsCustomized", (v) => typeof v === "boolean"), `mealStatsCustomized stored as ${J(out.mealStatsCustomized)}`);
    assert.ok(okOrAbsent("cardOrder", (v) => Array.isArray(v) && v.every((x) => typeof x === "string")), `cardOrder stored as ${J(out.cardOrder)}`);
  });

// ===========================================================================
// 2. Reset and clear paths (backup.resetAll and the settings page)
// ===========================================================================

test("resetAll erases everything except the pass ledger, and a failed removal erases nothing", async () => {
  const store = { ...makeProfile(SEED), passes: [{ a: 1 }], passLedger: [1, 2, 3], passLimitEnforced: { passDailyLimit: 1, passCooldownMinutes: 0 } };
  const snapshot = J(store);
  await withStorage(store, async () => {
    await assert.rejects(() => backup.resetAll(), /storage fault/);
  }, { failRemove: true });
  assert.equal(J(store), snapshot, "a failed reset left a half-erased profile");

  await withStorage(store, () => backup.resetAll());
  assert.deepEqual(Object.keys(store), ["passLedger"]);
  assert.equal(J(store.passLedger), J([1, 2, 3]));

  // Twice is the same as once.
  await withStorage(store, () => backup.resetAll());
  assert.deepEqual(Object.keys(store), ["passLedger"]);
});

const SETTINGS_IDS = [
  "resetBlocking", "resetAppearance", "resetPreferences", "factoryReset", "resetNotice",
  "confirmOk", "confirmCancel", "confirmOverlay", "confirmMessage", "customSiteList", "deliveryList",
  "fastFoodList", "scheduleWindows", "addScheduleWindow", "customAltList", "customAltForm", "customAltName",
  "customAltSteps", "customAltMinutes", "customAltDiet", "customAltDescription", "customAltIngredients",
  "blocklistNotice", "customAltNotice", "timerDisplay"
];

test("every element id these tests drive exists in settings.html", () => {
  const html = fs.readFileSync(path.join(EXT, "settings.html"), "utf8");
  SETTINGS_IDS.forEach((id) => assert.ok(html.includes(`id="${id}"`), `settings.html has no #${id}`));
});

async function boot(store, hooks) {
  const h = hooks || {};
  const doc = renderSettings(store);
  const local = doc.globals.chrome.storage.local;
  const log = { removes: [], sets: 0, reloads: 0 };
  const realSet = local.set;
  local.set = async (obj) => {
    log.sets += 1;
    if (h.setDelay) await sleep(h.setDelay);
    return realSet(obj);
  };
  local.remove = async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    log.removes.push(list.slice());
    if (h.failRemove) throw new Error("storage fault");
    list.forEach((k) => delete store[k]);
  };
  doc.globals.window.location.reload = () => { log.reloads += 1; };
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""), "settings page did not render");
  await sleep(400);
  return { doc, log, local };
}

/** Invoke every listener of `type`, collecting rejections instead of crashing the runner. */
async function fire(el, type, ev) {
  const rejected = [];
  await Promise.all((el._listeners[type] || []).map((fn) =>
    Promise.resolve().then(() => fn({ target: el, currentTarget: el, preventDefault() {}, ...(ev || {}) }))
      .catch((e) => rejected.push(String(e && e.message)))));
  return rejected;
}

/** Click a reset control, answer its confirmation dialog, wait for it to settle. */
async function resetVia(doc, buttonId, answer) {
  const pending = fire(doc.getById(buttonId), "click");
  await sleep(30);
  const dialogShown = doc.getById("confirmOverlay").hidden === false;
  const message = doc.getById("confirmMessage").textContent;
  await fire(doc.getById(answer ? "confirmOk" : "confirmCancel"), "click");
  const rejected = await pending;
  await sleep(60);
  return { dialogShown, message, rejected };
}

function fullStore(seed) {
  const store = makeProfile(seed);
  store.uiLanguage = "en";
  store.passes = [{ expiresAt: Date.now() + 60000, domain: "x.example" }];
  store.passLedger = [Date.now()];
  store.passLimitEnforced = { passDailyLimit: 2, passCooldownMinutes: 0 };
  store.recapEnabled = true;
  store.repeatHistory = { "x.example": [1] };
  store.recentAlternatives = ["r1"];
  store.dismissedAlternatives = ["r2"];
  store.pendingAlternatives = [{ id: "r3" }];
  store.recapDismissedFor = "2026-12-01";
  store.alternativeFavorites = ["fav-1"];
  store.lastSeenVersion = "1.0";
  store.blockedVisits = 3;
  store.recipesChosen = 1;
  store.caloriesAvoided = 100;
  store.disabledDeliverySiteKeys = ["k-1"];
  return store;
}

const keysOf = (o) => Object.keys(o).sort();
const withoutKeys = (o, drop) => { const c = JSON.parse(J(o)); drop.forEach((k) => delete c[k]); return c; };

// The page's own lists, restated here so the test checks the promise rather than the constant.
const BLOCKING_PROMISE = [
  "enabled", "timerSeconds", "passDurationMinutes", "passDailyLimit", "passCooldownMinutes", "scheduleEnabled",
  "scheduleStart", "scheduleEnd", "deliverySitesEnabled", "fastFoodSitesEnabled", "customSitesEnabled",
  "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys", "customSites", "passes", "schedule", "frictionProfile",
  "askIntent", "repeatFrictionEnabled", "repeatExtraSeconds", "repeatHistory", "enabledCountries",
  "enabledCategories", "quickAccessCountries", "quickAccessCategories"
];
// "Your theme, language, and saved stats are kept." Plus everything that is content, not a blocking setting.
const KEPT_BY_BLOCKING_RESET = [
  "theme", "themeMode", "cardOrder", "uiLanguage", "stats", "blockedByDomain", "blockedByCategory", "blockedByCountry",
  "customAlternatives", "pantry", "equipment", "dietPreference", "avoidAllergens", "alternativeFavorites", "currency",
  "avgMealCost", "avgMealCalories", "mealStatsCustomized", "showEstimates", "recapEnabled", "passLedger",
  "passLimitEnforced", "lastSeenVersion", "blockedVisits", "recipesChosen", "caloriesAvoided", "schemaVersion"
];

test("Reset blocking settings: confirms, removes the blocking keys and nothing the confirmation says is kept", async () => {
  const store = fullStore(SEED);
  const { doc, log } = await boot(store);
  const before = JSON.parse(J(store));

  const cancelled = await resetVia(doc, "resetBlocking", false);
  assert.ok(cancelled.dialogShown, "no confirmation dialog was shown");
  assert.equal(J(store), J(before), "cancelling still changed storage");
  assert.equal(log.removes.length, 0);

  const done = await resetVia(doc, "resetBlocking", true);
  assert.ok(done.dialogShown);
  assert.deepEqual(done.rejected, []);
  KEPT_BY_BLOCKING_RESET.forEach((k) => {
    if (k in before) assert.equal(J(store[k]), J(before[k]), `Reset blocking changed ${k}`);
  });
  BLOCKING_PROMISE.forEach((k) => assert.ok(!(k in store), `Reset blocking left ${k}`));
});

test("Reset appearance removes exactly theme, themeMode and cardOrder", async () => {
  const store = fullStore(SEED + 1);
  const { doc } = await boot(store);
  const before = JSON.parse(J(store));
  await resetVia(doc, "resetAppearance", true);
  assert.deepEqual(keysOf(store), keysOf(withoutKeys(before, ["theme", "themeMode", "cardOrder"])));
  Object.keys(store).forEach((k) => assert.equal(J(store[k]), J(before[k]), `Reset appearance changed ${k}`));
});

test("Reset statistics keeps the blocklist, schedule, kitchen, own recipes, passes and ledger it says it keeps", async () => {
  const store = fullStore(SEED + 2);
  const { doc } = await boot(store);
  const before = JSON.parse(J(store));
  const done = await resetVia(doc, "resetPreferences", true);
  assert.deepEqual(done.rejected, []);
  [
    "customSites", "schedule", "disabledDeliverySiteKeys", "enabledCountries", "pantry", "equipment", "dietPreference",
    "avoidAllergens", "customAlternatives", "theme", "themeMode", "uiLanguage", "passes", "passLedger", "passLimitEnforced",
    "timerSeconds", "recapEnabled", "frictionProfile"
  ].forEach((k) => assert.equal(J(store[k]), J(before[k]), `Reset statistics changed ${k}`));
  ["stats", "blockedByDomain", "blockedByCategory", "blockedByCountry", "alternativeFavorites", "avgMealCost", "currency"].forEach((k) =>
    assert.ok(!(k in store), `Reset statistics left ${k}`));
});

test("Factory reset confirms, erases everything but the pass ledger, and cancelling erases nothing", async () => {
  const store = fullStore(SEED + 3);
  const { doc } = await boot(store);
  const before = J(store);
  await resetVia(doc, "factoryReset", false);
  assert.equal(J(store), before);
  const done = await resetVia(doc, "factoryReset", true);
  assert.deepEqual(done.rejected, []);
  assert.deepEqual(Object.keys(store), ["passLedger"]);
});

test("a rejected removal in Reset is not reported as success and erases nothing", async () => {
  const store = fullStore(SEED + 4);
  const { doc, log } = await boot(store, { failRemove: true });
  const before = J(store);
  await resetVia(doc, "resetBlocking", true);
  await sleep(850);
  assert.equal(J(store), before, "a failed reset changed storage");
  assert.equal(log.reloads, 0, "the page reloaded as if the reset had worked");
  assert.notEqual(doc.getById("resetNotice").textContent, "Settings reset.", "success notice shown after a failure");
  assert.ok(!/reset/i.test(doc.getById("resetNotice").textContent) || /could not|failed/i.test(doc.getById("resetNotice").textContent));
});

test("a rejected removal in Reset tells the user it failed instead of failing silently",
  { todo: "breaker-20: extension/settings.js:2580-2583 resetKeys awaits storage.local.remove with no catch; a rejected removal is an unhandled rejection and the user sees nothing at all (same for factoryReset at settings.js:2610-2617)" },
  async () => {
    for (const id of ["resetBlocking", "resetAppearance", "resetPreferences", "factoryReset"]) {
      const store = fullStore(SEED + 5);
      const { doc } = await boot(store, { failRemove: true });
      const done = await resetVia(doc, id, true);
      assert.deepEqual(done.rejected, [], `${id}: the click handler rejected (unhandled rejection)`);
      const visible = `${doc.getById("resetNotice").textContent} ${doc.getById("blocklistNotice").textContent}`.trim();
      assert.match(visible, /could not|failed|try again/i, `${id}: no failure message was shown`);
    }
  });

test("a second Reset opened while a confirmation is showing must not ride on the first confirmation",
  { todo: "breaker-20: extension/settings.js:2412-2490 confirmAction does not close an already-open dialog, so one click on Confirm resolves BOTH pending promises; the user confirmed only the last message shown but both resets run" },
  async () => {
    const store = fullStore(SEED + 6);
    const { doc } = await boot(store);
    const before = JSON.parse(J(store));
    const first = fire(doc.getById("resetAppearance"), "click");
    await sleep(20);
    const second = fire(doc.getById("resetPreferences"), "click");
    await sleep(20);
    const shown = doc.getById("confirmMessage").textContent;
    await fire(doc.getById("confirmOk"), "click");
    await Promise.all([first, second]);
    await sleep(60);
    const statsGone = !("stats" in store);
    const themeGone = !("theme" in store);
    assert.ok(!(statsGone && themeGone), `one confirmation ("${shown.slice(0, 40)}...") ran both resets`);
    assert.ok("blockedByDomain" in before);
  });

test("double-pressing Factory reset is the same as pressing it once", async () => {
  const store = fullStore(SEED + 7);
  const { doc } = await boot(store);
  const first = fire(doc.getById("factoryReset"), "click");
  const second = fire(doc.getById("factoryReset"), "click");
  await sleep(30);
  await fire(doc.getById("confirmOk"), "click");
  await Promise.all([first, second]);
  await sleep(60);
  assert.deepEqual(Object.keys(store), ["passLedger"]);
});

test("revoking passes (worker) touches only `passes`, keeps the ledger, and is idempotent", async () => {
  const store = fullStore(SEED + 8);
  store.passes = [{ domain: "x.example", expiresAt: Date.now() + 60000, grantedAt: Date.now() }];
  store.passLimitEnforced = { passDailyLimit: store.passDailyLimit, passCooldownMinutes: store.passCooldownMinutes };
  delete store.repeatHistory; // the worker prunes its own bookkeeping on every refresh
  const bg = loadBackground(JSON.parse(J(store)));
  const before = JSON.parse(J(bg.store));
  const r1 = await bg.message({ type: "revokeAllPasses" });
  const r2 = await bg.message({ type: "revokeAllPasses" });
  assert.equal(r1 && r1.ok, true);
  assert.equal(r2 && r2.ok, true);
  assert.equal(J(bg.store.passes), "[]");
  assert.equal(J(bg.store.passLedger), J(before.passLedger), "revoking refunded today's passes");
  Object.keys(before).filter((k) => k !== "passes").forEach((k) =>
    assert.equal(J(bg.store[k]), J(before[k]), `revoke changed ${k}`));
});

// ===========================================================================
// 3. Index-based deletion
// ===========================================================================

const WINDOWS = [
  { days: [1, 2], start: "08:00", end: "09:00" },
  { days: [3, 4], start: "12:00", end: "13:00" },
  { days: [5, 6], start: "20:00", end: "21:00" }
];
const startsOf = (store) => store.schedule.windows.map((w) => w.start);
const removeButton = (doc, row) => doc.getById("scheduleWindows").children[row].children[3].children[1];
const scheduleStore = () => ({ uiLanguage: "en", schedule: { mode: "windows", windows: WINDOWS.map((w) => ({ ...w, days: w.days.slice() })), until: null } });

test("schedule: double-clicking one Remove deletes exactly that window, not the next one", async () => {
  const store = scheduleStore();
  const { doc } = await boot(store, { setDelay: 40 });
  assert.equal(doc.getById("scheduleWindows").children.length, 3);
  const button = removeButton(doc, 1);
  await Promise.all([fire(button, "click"), fire(button, "click")]);
  await sleep(250);
  assert.equal(J(startsOf(store)), J(["08:00", "20:00"]), "double click removed the wrong window");
});

test("schedule: removing the only window falls back to always-on, never to a window-less schedule", async () => {
  const store = { uiLanguage: "en", schedule: { mode: "windows", windows: [WINDOWS[0]], until: null } };
  const { doc } = await boot(store);
  await fire(removeButton(doc, 0), "click");
  await sleep(150);
  assert.equal(store.schedule.mode, "always");
});

test("schedule: Remove acts on the window as stored now, so a delete made in another tab is not undone",
  { todo: "breaker-20: extension/preferences.js:333-336 the Remove handler filters the render-time `settings.schedule.windows` by index and writes the whole list back; it is not serialized through updateWindow's queue and never rereads storage, so a stale tab resurrects windows another tab deleted (and index N may now be a different window)" },
  async () => {
    const store = scheduleStore();
    const { doc } = await boot(store);
    // Another tab deletes the first window; this tab's render is now stale.
    store.schedule = { mode: "windows", windows: WINDOWS.slice(1).map((w) => ({ ...w })), until: null };
    // This tab: Remove on the 2nd row it shows (the 12:00 window).
    await fire(removeButton(doc, 1), "click");
    await sleep(150);
    assert.equal(J(startsOf(store)), J(["20:00"]), `window another tab deleted came back: ${J(startsOf(store))}`);
  });

test("schedule: two quick Removes on different rows delete both, not just the last one",
  { todo: "breaker-20: extension/preferences.js:333-336 each Remove computes from `settings` as of its click, and `settings` only updates after the write round trip, so the second write overwrites the first and the first deleted window comes back" },
  async () => {
    const store = scheduleStore();
    const { doc } = await boot(store, { setDelay: 40 });
    const first = removeButton(doc, 0);
    const second = removeButton(doc, 1);
    await Promise.all([fire(first, "click"), fire(second, "click")]);
    await sleep(300);
    assert.equal(J(startsOf(store)), J(["20:00"]), `got ${J(startsOf(store))}`);
  });

const RECIPES = ["R0", "R1", "R2", "R3"].map((title, i) => ({
  id: `own-${i}`, title, description: "", ingredients: [`ing ${i}`], steps: [`step ${i}`], totalMinutes: 10,
  activeMinutes: 5, equipment: ["stove"], diet: "omnivore", categories: [], cravings: [], favorite: false, createdAt: 1000 + i
}));
const recipeStore = (n) => ({ uiLanguage: "en", customAlternatives: RECIPES.slice(0, n).map((r) => JSON.parse(J(r))) });
const recipeRow = (doc, i) => doc.getById("customAltList").children[i].children[1];
const titles = (store) => store.customAlternatives.map((e) => e.title);

test("custom recipes: Remove deletes by position, so duplicate ids cannot take siblings with them", async () => {
  const store = recipeStore(3);
  store.customAlternatives.forEach((e) => { e.id = "dup"; });
  const { doc } = await boot(store);
  await fire(recipeRow(doc, 1).children[1], "click");
  await sleep(150);
  assert.equal(J(titles(store)), J(["R0", "R2"]));
});

test("custom recipes: deleting a recipe while editing another must not overwrite a different recipe on Save",
  { todo: "breaker-20: extension/preferences.js:631,660,693 editingIndex is a bare position that the Remove handler (preferences.js:561-572) never adjusts; after deleting an earlier row, Save writes the edited recipe over whatever now sits at that position (R2 here) with that recipe's id, destroying it" },
  async () => {
    const store = recipeStore(4);
    const { doc } = await boot(store);
    doc.getById("customAltForm").reset = () => {};
    await fire(recipeRow(doc, 1).children[0], "click"); // Edit R1 (position 1)
    await sleep(50);
    await fire(recipeRow(doc, 0).children[1], "click"); // Remove R0 while R1 is open for editing
    await sleep(150);
    assert.equal(J(titles(store)), J(["R1", "R2", "R3"]), "premise: R0 removed");
    doc.getById("customAltName").value = "R1 edited";
    await fire(doc.getById("customAltForm"), "submit");
    await sleep(150);
    assert.equal(J(titles(store)), J(["R1 edited", "R2", "R3"]), `Save overwrote the wrong recipe: ${J(titles(store))}`);
  });

test("custom recipes: Remove acts on what is stored now, so another tab's delete is not undone",
  { todo: "breaker-20: extension/preferences.js:561-572 same stale full-list write-back as the schedule Remove: the recipe list is rebuilt from the render-time `settings` and written whole, resurrecting recipes deleted in another tab" },
  async () => {
    const store = recipeStore(3);
    const { doc } = await boot(store);
    store.customAlternatives = store.customAlternatives.slice(1); // another tab deleted R0
    await fire(recipeRow(doc, 1).children[1], "click"); // this tab: Remove the 2nd row it shows (R1)
    await sleep(150);
    assert.equal(J(titles(store)), J(["R2"]), `got ${J(titles(store))}`);
  });

test("custom sites: Remove is by domain from fresh storage, confirms, and cancelling keeps the site", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }] };
  const { doc } = await boot(store);
  const button = { dataset: { removeDomain: "alpha.example" } };
  const target = { closest: (sel) => (sel.includes("button[data-remove-domain]") ? button : null) };
  const list = doc.getById("customSiteList");

  let pending = fire(list, "click", { target });
  await sleep(30);
  await fire(doc.getById("confirmCancel"), "click");
  await pending;
  assert.equal(store.customSites.length, 2, "cancel still removed the site");

  store.customSites = [...store.customSites, { domain: "gamma.example", enabled: true }]; // another tab adds one
  pending = fire(list, "click", { target });
  await sleep(30);
  await fire(doc.getById("confirmOk"), "click");
  await pending;
  await sleep(100);
  assert.equal(J(store.customSites.map((s) => s.domain)), J(["beta.example", "gamma.example"]));
});

/** Boot the page and reveal the delivery brand rows (the list is collapsed until a search or the toggle). */
async function bootWithBrands(store) {
  const page = await boot(store);
  page.doc.globals.applyBlocklistSearch("a");
  await waitFor(() => page.doc.getById("deliveryList").query("input").length >= 2, 3000);
  return page;
}

test("brand toggle premise: the delivery brand rows render and carry their keys", async () => {
  const { doc } = await bootWithBrands({ uiLanguage: "en" });
  const inputs = doc.getById("deliveryList").query("input").filter((i) => i.dataset.category === "delivery");
  assert.ok(inputs.length >= 2, `only ${inputs.length} delivery rows rendered`);
  assert.ok(inputs[0].dataset.key && inputs[0].dataset.key !== inputs[1].dataset.key);
});

test("brand toggle: switching one brand off keeps a brand another tab switched off",
  { todo: "breaker-20: extension/settings.js:1066-1100 the delivery and fast-food toggles rebuild the full disabled-keys list from the render-time `latestBlockState` snapshot (the custom-site handlers re-read storage, these do not, and onChanged only refreshes on customSites), so a brand disabled in another tab is silently re-enabled" },
  async () => {
    const store = { uiLanguage: "en" };
    const { doc } = await bootWithBrands(store);
    const inputs = doc.getById("deliveryList").query("input").filter((i) => i.dataset.category === "delivery");
    const [a, b] = [inputs[0], inputs[1]];
    assert.ok(a && b && a.dataset.key !== b.dataset.key, "premise: two brand rows");
    store.disabledDeliverySiteKeys = [a.dataset.key]; // another tab disabled brand A
    b.checked = false;
    await fire(doc.getById("deliveryList"), "change", { target: { closest: () => b } });
    await sleep(200);
    const stored = (store.disabledDeliverySiteKeys || []).slice().sort();
    assert.equal(J(stored), J([a.dataset.key, b.dataset.key].sort()), `got ${J(stored)}`);
  });

// ===========================================================================
// 4. Install / reinstall / update semantics (worker onInstalled)
// ===========================================================================

test("onInstalled on an existing current-schema profile rewrites none of the user's settings (seeded)", async () => {
  for (let i = 0; i < 6; i += 1) {
    const seed = SEED + 2000 + i;
    const store = makeProfile(seed);
    const before = JSON.parse(J(store));
    const bg = loadBackground(JSON.parse(J(store)));
    await bg.listeners.installed({ reason: i % 2 ? "install" : "update" });
    Object.keys(before).forEach((k) => assert.equal(J(bg.store[k]), J(before[k]), `seed ${seed}: onInstalled changed ${k}`));
  }
});

test("onInstalled with an unreadable profile writes no defaults over it", async () => {
  const store = { schemaVersion: 2, customSites: [{ domain: "keep.example", enabled: true }], timerSeconds: 123 };
  const before = J(store);
  let failing = false;
  const bg = loadBackground(JSON.parse(before), { onStorageGet: () => { if (failing) throw new Error("storage unreadable"); } });
  failing = true;
  await bg.listeners.installed({ reason: "update" });
  failing = false;
  assert.equal(J(bg.store), before, "onInstalled seeded defaults over a profile it could not read");
});

test("onInstalled on a newer-schema profile (downgrade) keeps the fields this build does not know",
  { todo: "breaker-20: extension/background.js:2029-2051 onInstalled re-writes customSites, schedule and stats from core.readSettings even when the stored schema is newer (the stamp is protected, the content is not), stripping unknown fields such as a custom site's `note`, a window's `label` and extra stat counters; upgrading again cannot get them back" },
  async () => {
    const store = {
      schemaVersion: core.SCHEMA_VERSION + 1,
      customSites: [{ domain: "a.example", enabled: true, note: "mine" }],
      schedule: { mode: "windows", windows: [{ days: [1], start: "10:00", end: "11:00", label: "lunch" }], until: null },
      stats: { totals: { interruptions: 4, newCounter: 9 }, history: [] },
      uiLanguage: "fr"
    };
    const before = JSON.parse(J(store));
    const bg = loadBackground(JSON.parse(J(store)));
    await bg.listeners.installed({ reason: "update" });
    ["customSites", "schedule", "stats"].forEach((k) =>
      assert.equal(J(bg.store[k]), J(before[k]), `onInstalled rewrote ${k} of a newer-schema profile`));
    assert.equal(bg.store.schemaVersion, before.schemaVersion);
  });

test("Android install keeps nothing off the device: backup and device-transfer rules exclude every domain", () => {
  const res = path.join(__dirname, "..", "android", "app", "src", "main", "res", "xml");
  const manifest = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
  assert.match(manifest, /android:allowBackup="false"/);
  for (const file of ["backup_rules.xml", "data_extraction_rules.xml"]) {
    const xml = fs.readFileSync(path.join(res, file), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    assert.ok(!/<include\b/.test(xml), `${file} includes something`);
    ["root", "file", "database", "sharedpref", "external"].forEach((d) =>
      assert.ok(new RegExp(`<exclude domain="${d}"`).test(xml), `${file} does not exclude ${d}`));
  }
});
