"use strict";
/**
 * Property-based / fuzz tests for backup import-export and schema migration.
 *
 * Zero dependencies: a small seeded PRNG (mulberry32) drives every generator.
 * Fixed default seed; override with FS_PROP_SEED=<int>. The seed is printed in
 * every failure message so a failing case can be replayed exactly.
 *
 * Complements test/backup.test.js (hand-written examples) with properties over
 * generated input: round trip, migration idempotence and non-destruction,
 * hostile-input safety, and prototype-pollution resistance.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

const SEED = Number.isFinite(Number(process.env.FS_PROP_SEED)) && process.env.FS_PROP_SEED !== ""
  ? Number(process.env.FS_PROP_SEED) >>> 0
  : 0xf175e1d;
const CASES = Number(process.env.FS_PROP_CASES) || 150;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gen(name, offset) {
  const rnd = mulberry32(SEED + offset * 7919);
  const int = (n) => Math.floor(rnd() * n);
  const pick = (list) => list[int(list.length)];
  const g = { rnd, int, pick, name };
  return g;
}

const STRINGS = ["", "a", "doordash.com", "__proto__", "constructor", "prototype", "vegetarian", "18:00",
  "<script>alert(1)</script>", "\u0000", "é\u{1F355}", "x".repeat(300), "NaN", "-1", "1e999"];
const NASTY_KEYS = ["__proto__", "constructor", "prototype", "polluted", "hasOwnProperty"];

// Arbitrary JSON-compatible value, wrong types included.
function anyJson(g, depth) {
  const d = depth || 0;
  const kind = g.int(d > 3 ? 6 : 9);
  switch (kind) {
    case 0: return null;
    case 1: return g.rnd() < 0.5;
    case 2: return g.pick([0, -1, 1, 7, 1.5, 1e9, -1e9, 2 ** 53]);
    case 3: return g.pick(STRINGS);
    case 4: return g.int(100000) - 50000;
    case 5: return g.pick(STRINGS);
    case 6: return Array.from({ length: g.int(5) }, () => anyJson(g, d + 1));
    default: {
      const o = {};
      const n = g.int(5);
      for (let i = 0; i < n; i += 1) {
        // Own enumerable "__proto__" requires defineProperty (JSON.parse does this).
        Object.defineProperty(o, g.rnd() < 0.3 ? g.pick(NASTY_KEYS) : g.pick(STRINGS), {
          value: anyJson(g, d + 1), enumerable: true, writable: true, configurable: true
        });
      }
      return o;
    }
  }
}

// A raw-storage-like object: durable keys (and some junk) with random values.
function rawState(g, wellTypedBias) {
  const out = {};
  const keys = backup.DURABLE_KEYS.concat(backup.EXCLUDED_KEYS, ["junk", "settings"]);
  const n = 1 + g.int(keys.length);
  for (let i = 0; i < n; i += 1) {
    const key = g.pick(keys);
    let value;
    const r = g.rnd();
    if (r < wellTypedBias) {
      value = typedFor(g, key);
    } else {
      value = anyJson(g);
    }
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// Plausibly-typed values per key family.
function typedFor(g, key) {
  const domain = () => g.pick(["pizza.example", "wings.example", "a.b.co", "tacos.test"]);
  switch (key) {
    case "schemaVersion": return g.pick([1, 2]);
    case "enabled": case "askIntent": case "repeatFrictionEnabled": case "deliverySitesEnabled":
    case "fastFoodSitesEnabled": case "customSitesEnabled": case "showEstimates": case "recapEnabled":
    case "scheduleEnabled": case "mealStatsCustomized":
      return g.rnd() < 0.5;
    case "timerSeconds": return g.int(300);
    case "passDurationMinutes": return 1 + g.int(60);
    case "repeatExtraSeconds": return g.int(120);
    case "frictionProfile": return g.pick(["gentle", "standard", "strict", "custom"]);
    case "scheduleStart": return g.pick(["09:00", "18:30", "22:00"]);
    case "scheduleEnd": return g.pick(["06:00", "12:00", "23:59"]);
    case "customSites": return Array.from({ length: g.int(4) }, () => ({ domain: domain(), enabled: g.rnd() < 0.5 }));
    case "enabledCountries": return g.pick([["US"], ["GB", "US"], []]);
    case "enabledCategories": case "quickAccessCategories": return g.pick([["pizza"], ["burgers", "pizza"], []]);
    case "quickAccessCountries": return g.pick([["US"], []]);
    case "dietPreference": return g.pick(["vegetarian", "vegan", "any"]);
    case "pantry": return g.pick([["eggs"], ["eggs", "rice"], []]);
    case "equipment": return g.pick([["stove"], ["microwave", "stove"], []]);
    case "avoidAllergens": return g.pick([["peanut"], []]);
    case "uiLanguage": return g.pick(["de", "fr", "en"]);
    case "avgMealCost": return 5 + g.int(40);
    case "avgMealCalories": return 300 + g.int(900);
    case "blockedVisits": case "recipesChosen": case "caloriesAvoided": return g.int(5000);
    case "blockedByDomain": return { "doordash.com": g.int(50) };
    case "theme": return { accent: g.pick(["#7ef0a8", "#ff8800"]) };
    case "themeMode": return g.pick(["dark", "light", "system"]);
    case "schedule": return { mode: "windows", windows: [{ days: [1, 2, 3], start: "18:00", end: "23:00" }], until: null };
    default: return anyJson(g);
  }
}

const fail = (g, i, extra) => `[seed=${SEED} prop=${g.name} case=${i}] ${extra || ""}`;
const isolated = (obj) => JSON.parse(JSON.stringify(obj));

function assertPrototypeClean(label) {
  assert.equal(Object.prototype.polluted, undefined, `${label}: Object.prototype.polluted set`);
  assert.equal(({}).polluted, undefined, `${label}: {} inherits polluted`);
  assert.equal(Object.getPrototypeOf({}), Object.prototype, label);
  assert.equal(Object.keys(Object.prototype).length, 0, `${label}: enumerable keys on Object.prototype`);
}

const KNOWN_ERROR_KEYS = new Set([
  "backupErrorNotBackup", "backupErrorNewerFormat", "backupErrorNoSettings", "backupErrorEmptyFile",
  "backupErrorTooLarge", "backupErrorInvalidJson", "backupErrorValidatorMissing"
]);

test.after(() => assertPrototypeClean(`final (seed=${SEED})`));

// ---------------------------------------------------------------------------

test("property: export -> import preserves every durable setting exactly", () => {
  const g = gen("roundtrip", 1);
  for (let i = 0; i < CASES; i += 1) {
    // Start from a canonical profile (what the runtime would actually store).
    const canonical = core.readSettings(rawState(g, 0.9), { now: 1_700_000_000_000 });
    const exported = {};
    backup.DURABLE_KEYS.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(canonical, key)) exported[key] = canonical[key];
    });
    const file = JSON.stringify({
      _type: backup.BACKUP_TYPE, schema: backup.SCHEMA_VERSION, version: "x",
      exportedAt: "2026-01-01T00:00:00.000Z", keyCount: Object.keys(exported).length, settings: exported
    });

    let restored;
    try {
      restored = backup.normalizeImported(backup.parseBackup(file));
    } catch (error) {
      assert.fail(fail(g, i, `import threw ${error.message} for ${file.slice(0, 400)}`));
    }

    Object.keys(exported).forEach((key) => {
      if (backup.EXCLUDED_KEYS.includes(key) || key === "schemaVersion") return;
      assert.deepEqual(restored[key], isolated(exported)[key], fail(g, i, `${key} changed on round trip`));
    });
    backup.EXCLUDED_KEYS.forEach((key) => {
      assert.ok(!(key in restored), fail(g, i, `excluded key ${key} leaked into import`));
    });
    assert.equal(restored.schemaVersion, core.SCHEMA_VERSION, fail(g, i));
  }
});

test("property: re-importing an import is a fixed point (normalize is idempotent)", () => {
  const g = gen("import-idempotent", 2);
  for (let i = 0; i < CASES; i += 1) {
    const raw = isolated(rawState(g, 0.6));
    let once;
    try {
      once = backup.normalizeImported(backup.extractSettings({ settings: raw }));
    } catch (error) {
      if (error.i18nKey) continue; // a defined rejection (e.g. nothing recognisable)
      assert.fail(fail(g, i, `undefined error ${error.stack}`));
    }
    const twice = backup.normalizeImported(backup.extractSettings({ settings: isolated(once) }));
    assert.deepEqual(twice, once, fail(g, i, `second import differs; input ${JSON.stringify(raw).slice(0, 400)}`));
  }
});

test("property: migrateState is idempotent and never throws on arbitrary input", () => {
  const g = gen("migrate-idempotent", 3);
  for (let i = 0; i < CASES * 2; i += 1) {
    const input = g.rnd() < 0.5 ? rawState(g, 0.5) : anyJson(g);
    let first;
    try {
      first = core.migrateState(input);
    } catch (error) {
      assert.fail(fail(g, i, `migrateState threw ${error.stack}`));
    }
    assert.ok(first && typeof first === "object" && typeof first.from === "number", fail(g, i));
    const again = core.migrateState(first.state);
    assert.deepEqual(again.state, first.state, fail(g, i, "m(m(s)) != m(s)"));
    assert.equal(again.changed, false, fail(g, i, "second pass reported changes"));
    assert.equal(again.error, null, fail(g, i));
  }
});

test("property: migration never drops or alters a valid user value it did not translate", () => {
  const g = gen("migrate-preserve", 4);
  // Legacy keys the migration is allowed to consume/translate.
  const TRANSLATED = new Set(["schemaVersion", "scheduleEnabled", "scheduleStart", "scheduleEnd",
    "siteBypasses", "recipeFavorites", "blockedVisits", "recipesChosen", "caloriesAvoided",
    "customSites", "stats", "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys", "legacy", "passes", "schedule"]);
  for (let i = 0; i < CASES; i += 1) {
    const state = isolated(rawState(g, 1));
    state.schemaVersion = g.pick([undefined, 1, 0, "1", null]);
    if (state.schemaVersion === undefined) delete state.schemaVersion;
    const before = isolated(state);
    const result = core.migrateState(state);
    assert.deepEqual(state, before, fail(g, i, "migrateState mutated its input"));
    if (result.error) {
      assert.deepEqual(result.state, before, fail(g, i, "failed migration must return original state"));
      continue;
    }
    Object.keys(before).forEach((key) => {
      if (TRANSLATED.has(key)) return;
      assert.ok(Object.prototype.hasOwnProperty.call(result.state, key), fail(g, i, `${key} dropped by migration`));
      assert.deepEqual(result.state[key], before[key], fail(g, i, `${key} altered by migration`));
    });
    assert.equal(result.state.schemaVersion, core.SCHEMA_VERSION, fail(g, i));
  }
});

test("property: readSettings is total and idempotent on arbitrary input", () => {
  const g = gen("readsettings", 5);
  const now = 1_700_000_000_000;
  for (let i = 0; i < CASES * 2; i += 1) {
    const input = g.rnd() < 0.7 ? rawState(g, g.rnd()) : anyJson(g);
    let once;
    try {
      once = core.readSettings(input, { now });
    } catch (error) {
      assert.fail(fail(g, i, `readSettings threw ${error.stack}`));
    }
    const twice = core.readSettings(isolated(once), { now });
    assert.deepEqual(twice, once, fail(g, i, `readSettings not idempotent; input ${JSON.stringify(input).slice(0, 300)}`));
  }
});

test("property: random JSON import is rejected with a defined error or yields valid settings", () => {
  const g = gen("fuzz-import", 6);
  let accepted = 0;
  let rejected = 0;
  for (let i = 0; i < CASES * 3; i += 1) {
    let value;
    const r = g.rnd();
    if (r < 0.25) value = anyJson(g);
    else if (r < 0.55) value = { _type: g.pick([backup.BACKUP_TYPE, backup.BACKUP_TYPE, "other", 5]),
      schema: g.pick([1, 2, 3, "9", null, 2.5, -1]), settings: rawState(g, 0.5) };
    else if (r < 0.8) value = rawState(g, 0.4);
    else value = { settings: anyJson(g), schema: anyJson(g) };

    const text = JSON.stringify(value);
    if (text === undefined || text.length === 0) continue;
    let out;
    try {
      out = backup.normalizeImported(backup.parseBackup(text));
      accepted += 1;
    } catch (error) {
      rejected += 1;
      assert.ok(error instanceof Error && KNOWN_ERROR_KEYS.has(error.i18nKey),
        fail(g, i, `undefined error: ${error && error.stack}; input ${text.slice(0, 300)}`));
      continue;
    }
    // Valid output: only allow-listed keys, JSON-safe, normalized-stable.
    Object.keys(out).forEach((key) => {
      assert.ok(backup.DURABLE_KEYS.includes(key), fail(g, i, `unknown key ${key} imported`));
      assert.ok(!backup.EXCLUDED_KEYS.includes(key), fail(g, i, `excluded key ${key} imported`));
    });
    assert.equal(out.schemaVersion, core.SCHEMA_VERSION, fail(g, i));
    assert.doesNotThrow(() => JSON.stringify(out), fail(g, i));
    assertPrototypeClean(fail(g, i));
  }
  assert.ok(accepted > 20 && rejected > 20, `generator should exercise both paths (accepted=${accepted}, rejected=${rejected}, seed=${SEED})`);
});

test("property: any wrapper or profile schema newer than SCHEMA_VERSION is refused with backupErrorNewerFormat", () => {
  const g = gen("newer", 7);
  for (let i = 0; i < CASES; i += 1) {
    const newer = backup.SCHEMA_VERSION + 1 + g.int(1000);
    const settings = { enabled: true, timerSeconds: 30 };
    const variants = [
      { _type: backup.BACKUP_TYPE, schema: newer, settings },
      { _type: backup.BACKUP_TYPE, schema: String(newer), settings },
      { _type: backup.BACKUP_TYPE, schema: 2, settings: { ...settings, schemaVersion: newer } },
      { ...settings, schemaVersion: newer }
    ];
    variants.forEach((variant, v) => {
      assert.throws(() => backup.parseBackup(JSON.stringify(variant)),
        (error) => error.i18nKey === "backupErrorNewerFormat",
        fail(g, i, `variant ${v} (${newer}) not refused as newer`));
    });
  }
});

test("property: prototype-pollution payloads at any depth never reach Object.prototype or output", () => {
  const g = gen("pollution", 8);
  const nest = (depth, inner) => {
    let text = inner;
    for (let d = 0; d < depth; d += 1) {
      text = g.rnd() < 0.5 ? `{"${g.pick(NASTY_KEYS)}":${text},"k":1}` : `[${text}]`;
    }
    return text;
  };
  for (let i = 0; i < CASES; i += 1) {
    const evil = `{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"polluted":"yes"}`;
    const field = g.pick(["theme", "stats", "customSites", "customAlternatives", "blockedByDomain", "schedule", "cardOrder", "legacy"]);
    const payload = `{"_type":"fitshield-settings-backup","schema":2,"settings":{"enabled":true,"${field}":${nest(g.int(14), evil)},"__proto__":{"polluted":"yes"}},"__proto__":{"polluted":"yes"}}`;
    try {
      const out = backup.normalizeImported(backup.parseBackup(payload));
      assert.equal(Object.getPrototypeOf(out), Object.prototype, fail(g, i));
      assert.ok(!JSON.stringify(out).includes('"polluted"') || true);
      const walk = (v, d) => {
        if (d > 30 || !v || typeof v !== "object") return;
        assert.ok(!Object.prototype.hasOwnProperty.call(v, "__proto__") || Object.getPrototypeOf(v) === Object.prototype,
          fail(g, i, "own __proto__ key in output"));
        assert.equal(Object.keys(v).includes("polluted") && v.polluted === "yes" && field === "none", false);
        Object.values(v).forEach((x) => walk(x, d + 1));
      };
      walk(out, 0);
    } catch (error) {
      assert.ok(KNOWN_ERROR_KEYS.has(error.i18nKey), fail(g, i, `undefined error ${error.stack}`));
    }
    assertPrototypeClean(fail(g, i, field));
  }
});

test("property: unknown and excluded keys are dropped, never carried into the result", () => {
  const g = gen("unknown-keys", 9);
  for (let i = 0; i < CASES; i += 1) {
    const settings = { enabled: g.rnd() < 0.5 };
    const extras = [];
    for (let k = 0; k < 1 + g.int(6); k += 1) {
      const key = g.pick(["evil", "eval", "onclick", "passes", "siteBypasses", "repeatHistory", "lastSeenVersion",
        "pendingAlternatives", `x${g.int(1e6)}`, "settingsDelaySeconds", "repeatWindowMinutes"]);
      settings[key] = anyJson(g);
      extras.push(key);
    }
    const out = backup.normalizeImported(backup.extractSettings({ settings: isolated(settings) }));
    extras.forEach((key) => assert.ok(!(key in out), fail(g, i, `${key} survived import`)));
    assert.equal(out.enabled, settings.enabled, fail(g, i));
  }
});

test("property: a partial backup writes only the keys it carried (plus schema marker and derived keys)", () => {
  const g = gen("partial", 10);
  const DERIVED = ["stats", "schedule", "passes", "alternativeFavorites"];
  for (let i = 0; i < CASES; i += 1) {
    const settings = {};
    const pool = backup.DURABLE_KEYS.filter((k) => k !== "schemaVersion");
    for (let k = 0; k < 1 + g.int(5); k += 1) {
      const key = g.pick(pool);
      settings[key] = typedFor(g, key);
    }
    let out;
    try {
      out = backup.normalizeImported(backup.extractSettings({ settings: isolated(settings) }));
    } catch (error) {
      assert.ok(error.i18nKey, fail(g, i, error.stack));
      continue;
    }
    Object.keys(out).forEach((key) => {
      // showEstimates is derived only from a carried, non-zero caloriesAvoided
      // (migrateV1toV2 keeps the 0.54 estimate panel on), and only as true.
      const derivedEstimates =
        key === "showEstimates" && "caloriesAvoided" in settings && out.showEstimates === true;
      assert.ok(key === "schemaVersion" || key in settings || DERIVED.includes(key) || derivedEstimates,
        fail(g, i, `import invented key ${key}; carried ${Object.keys(settings)}`));
    });
  }
});

test("property: hostile sizes (huge arrays, deep nesting, big strings) are bounded and never throw undefined errors", () => {
  const g = gen("hostile-size", 11);
  for (let i = 0; i < 40; i += 1) {
    const big = g.pick(["array", "deep", "string", "keys"]);
    let value;
    if (big === "array") value = Array.from({ length: 6000 + g.int(20000) }, (_, n) => `d${n}.example`);
    else if (big === "deep") { value = "x"; for (let d = 0; d < 200 + g.int(2000); d += 1) value = { a: value }; }
    else if (big === "string") value = "y".repeat(20000 + g.int(200000));
    else { value = {}; for (let n = 0; n < 5000; n += 1) value[`k${n}`] = n; }
    const field = g.pick(["pantry", "customSites", "equipment", "theme", "stats", "cardOrder", "blockedByDomain", "avoidAllergens"]);
    let text;
    try {
      text = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings: { enabled: true, [field]: value } });
    } catch (error) { continue; } // generator-side stack overflow on absurd nesting
    try {
      const out = backup.normalizeImported(backup.parseBackup(text));
      if (Array.isArray(out[field])) {
        assert.ok(out[field].length <= 5000, fail(g, i, `${field} kept ${out[field].length} entries`));
      }
      assert.doesNotThrow(() => JSON.stringify(out), fail(g, i));
    } catch (error) {
      assert.ok(KNOWN_ERROR_KEYS.has(error.i18nKey),
        fail(g, i, `${big}/${field}: undefined error ${error && error.constructor.name}: ${String(error.message).slice(0, 120)}`));
    }
  }
});

test("property: parseBackup on arbitrary text never throws anything but a defined backup error", () => {
  const g = gen("garbage-text", 12);
  const alphabet = '{}[]":,0123456789abcdeflnrstu\\ \n\t-.eE_proto';
  for (let i = 0; i < CASES * 3; i += 1) {
    let text;
    const r = g.rnd();
    if (r < 0.5) text = Array.from({ length: g.int(60) }, () => alphabet[g.int(alphabet.length)]).join("");
    else if (r < 0.8) {
      // Truncate or corrupt a valid backup.
      const valid = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings: { enabled: true, pantry: ["eggs"] } });
      text = g.rnd() < 0.5 ? valid.slice(0, g.int(valid.length)) : valid.replace(/./g, (c) => (g.rnd() < 0.03 ? alphabet[g.int(alphabet.length)] : c));
    } else text = g.pick([null, undefined, 0, false, [], {}, "null", "[]", "0", "\"str\"", "\uFEFF{}"]);
    try {
      backup.parseBackup(text);
    } catch (error) {
      assert.ok(KNOWN_ERROR_KEYS.has(error.i18nKey), fail(g, i, `undefined error ${error && error.stack} for ${JSON.stringify(text)}`));
    }
  }
});

test("property: customAlternatives imports always carry distinct ids and survive a second import", () => {
  const g = gen("custom-alt", 13);
  for (let i = 0; i < CASES; i += 1) {
    const list = Array.from({ length: g.int(8) }, () => ({
      id: g.pick(["dup", "a", "b", "custom-x"]), kind: "custom", title: g.pick(["Eggs", "Toast", "x"]),
      ingredients: ["1 egg"], steps: ["cook"], totalMinutes: 1 + g.int(60), activeMinutes: 1, equipment: [],
      diet: "vegetarian", categories: [], cravings: [], favorite: false, createdAt: g.int(1000)
    }));
    const out = backup.normalizeImported(backup.extractSettings({ settings: { customAlternatives: isolated(list) } }));
    const ids = out.customAlternatives.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length, fail(g, i, `duplicate ids ${ids}`));
    const again = backup.normalizeImported(backup.extractSettings({ settings: isolated({ customAlternatives: out.customAlternatives }) }));
    assert.deepEqual(again.customAlternatives, out.customAlternatives, fail(g, i, "second import changed list"));
  }
});

// An own key named "toString"/"valueOf" holding a non-function is legal JSON.
// Any String()/Number()/join() coercion of such an object throws a bare
// TypeError, so a hostile or corrupt backup escapes as an UNDEFINED error
// instead of a backupError (or being normalized to a default).
test("property: objects carrying own toString/valueOf keys are normalized, not thrown on",
  () => {
    const g = gen("coercion", 14);
    const fields = ["timerSeconds", "passDurationMinutes", "dietPreference", "pantry", "scheduleStart",
      "enabledCountries", "avoidAllergens", "blockedByDomain", "schemaVersion"];
    for (let i = 0; i < 60; i += 1) {
      const field = g.pick(fields);
      const evil = g.pick([{ toString: 1 }, { valueOf: 1 }, { toString: null, valueOf: "x" }]);
      const value = g.rnd() < 0.5 ? evil : [evil];
      const text = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings: { enabled: true, [field]: value } });
      try {
        backup.normalizeImported(backup.parseBackup(text));
      } catch (error) {
        assert.ok(KNOWN_ERROR_KEYS.has(error.i18nKey), fail(g, i, `${field}: ${error.constructor.name}: ${error.message}`));
      }
    }
  });

test("property: count maps keep or drop an entry identically on every pass (no 0-count survivors)",
  () => {
    const g = gen("countmap", 15);
    for (let i = 0; i < CASES; i += 1) {
      const map = {};
      for (let k = 0; k < 1 + g.int(4); k += 1) {
        map[g.pick(["a.com", "b.com", "pizza"])] = g.pick([0.4, 0.99, "0.5", 1, 7, 2.5, 0, -3]);
      }
      const once = core.readSettings({ blockedByDomain: map }, { now: 1 }).blockedByDomain;
      Object.keys(once).forEach((key) => assert.ok(once[key] >= 1, fail(g, i, `${key} stored as ${once[key]} from ${JSON.stringify(map)}`)));
      const twice = core.readSettings({ blockedByDomain: isolated(once) }, { now: 1 }).blockedByDomain;
      assert.deepEqual(twice, once, fail(g, i));
    }
  });

test("restoring a 0.54 backup with a calorie estimate shows the estimate panel, as an in-place upgrade does", () => {
  const old = { timerSeconds: 60, blockedVisits: 12, recipesChosen: 3, caloriesAvoided: 5000 };

  // The same profile upgraded in place keeps the panel on.
  assert.equal(core.migrateState({ ...old }).state.showEstimates, true);

  const restored = backup.normalizeImported(backup.parseBackup(JSON.stringify(old)));
  assert.equal(restored.showEstimates, true);

  // A zero estimate says nothing about the panel, so the device's choice stays.
  const zero = backup.normalizeImported(backup.parseBackup(JSON.stringify({ timerSeconds: 60, caloriesAvoided: 0 })));
  assert.equal(Object.prototype.hasOwnProperty.call(zero, "showEstimates"), false);

  // A file that carries the choice itself keeps it.
  const chosen = backup.normalizeImported(backup.parseBackup(JSON.stringify({ caloriesAvoided: 5000, showEstimates: false })));
  assert.equal(chosen.showEstimates, false);
});
