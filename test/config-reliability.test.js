"use strict";
/**
 * QA: user-configuration reliability (migration, backup, restore).
 * Tests named "regression:" pin defects that were found and fixed.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

const ROOT = path.join(__dirname, "..");
const rt = (o) => backup.normalizeImported(backup.parseBackup(JSON.stringify(o)));

function fakeChrome(initial, { failSet = false } = {}) {
  const store = { ...initial };
  global.chrome = {
    runtime: { getManifest: () => ({ version: "1.0" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null) return { ...store };
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          list.forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => {
          if (failSet) throw new Error("QUOTA_BYTES quota exceeded");
          Object.assign(store, JSON.parse(JSON.stringify(obj)));
        },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
      }
    }
  };
  return store;
}

test("migrateState: garbage inputs never throw, never mutate input, and are idempotent", () => {
  const inputs = [undefined, null, 5, "x", [], {}, { schemaVersion: "abc" }, { schemaVersion: -3 },
    { customSites: "a.com", schedule: 7, stats: [], passes: "no", siteBypasses: [1, 2], blockedVisits: "NaN" },
    { customSites: [null, 1, {}, { domain: 5 }, " A.COM ", { domain: " B.com ", enabled: false }] }];
  for (const input of inputs) {
    const before = JSON.stringify(input);
    const first = core.migrateState(input);
    assert.equal(JSON.stringify(input), before, "input mutated");
    assert.equal(first.error, null);
    const second = core.migrateState(first.state);
    assert.equal(second.changed, false);
    assert.deepEqual(second.state, first.state);
    assert.equal(first.to, core.SCHEMA_VERSION);
  }
});

test("migrateState: a v1 profile keeps every translated counter and the legacy flat schedule", () => {
  const r = core.migrateState({
    blockedVisits: 12, recipesChosen: 3, caloriesAvoided: 900,
    scheduleEnabled: true, scheduleStart: "22:00", scheduleEnd: "06:00",
    customSites: ["Pizza.EXAMPLE"], timerSeconds: 120
  });
  assert.equal(r.state.stats.totals.interruptions, 12);
  assert.equal(r.state.stats.totals.alternativesSelected, 3);
  assert.equal(r.state.legacy.caloriesAvoided, 900);
  assert.equal(r.state.blockedVisits, 12);
  assert.deepEqual(r.state.customSites, [{ domain: "pizza.example", enabled: true }]);
  assert.equal(r.state.schedule.windows[0].start, "22:00");
});

test("a future-version profile is left untouched by migrateState", () => {
  const future = { schemaVersion: 99, weird: { a: 1 } };
  const r = core.migrateState(future);
  assert.equal(r.changed, false);
  assert.deepEqual(r.state, future);
});

test("import: prototype-pollution keys are stripped at every depth and Object.prototype stays clean", () => {
  const text = '{"settings":{"enabled":true,"customSites":[{"__proto__":{"polluted":1},"domain":"a.com"}],'
    + '"stats":{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}},'
    + '"customAlternatives":[{"id":"x","title":"t","ingredients":["a"],"steps":["b"],"__proto__":{"polluted":1}}]}}';
  const out = backup.normalizeImported(backup.parseBackup(text));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(out, "__proto__"), false);
  assert.equal(JSON.stringify(out).includes("polluted"), false);
});

test("import: malformed / hostile files are rejected with an actionable error", () => {
  const bad = ["", "   ", "{", "null", "[]", "5", '"str"', '{"settings":null}', '{"settings":{}}',
    '{"_type":"other","settings":{"enabled":true}}', '{"schema":3,"settings":{"enabled":true}}',
    '{"unknown":1,"__proto__":{"enabled":true}}', "x".repeat(backup.MAX_BYTES + 1)];
  for (const text of bad) {
    assert.throws(() => backup.parseBackup(text), (e) => e instanceof Error && !!e.i18nKey && e.message.length > 0, text.slice(0, 40));
  }
});

test("import: wrong-typed values are left out and reported, and never reach storage", async () => {
  const settings = { enabled: "yes", timerSeconds: "abc", schedule: 5, customSites: "x", enabledCountries: {}, stats: [], pantry: 7, customAlternatives: [null, 1, "a"] };
  const out = rt({ settings });
  assert.deepEqual(Object.keys(out), [core.SCHEMA_KEY]);
  assert.deepEqual(backup.notCarried(out).sort(), Object.keys(settings).sort());

  const initial = {
    schemaVersion: core.SCHEMA_VERSION, enabled: false, timerSeconds: 77,
    customSites: [{ domain: "keep.example", enabled: true }], enabledCountries: ["us"]
  };
  const store = fakeChrome(initial);
  await backup.importFromText(JSON.stringify({ settings }));
  assert.deepEqual(store, initial);
});

test("import: invalid schedule windows are dropped, valid ones kept", () => {
  const out = rt({ settings: { schedule: { mode: "windows", windows: [
    { days: [9], start: "25:99", end: "x" }, { days: [1], start: "22:00", end: "06:00" }], until: null } } });
  assert.deepEqual(out.schedule.windows.map((w) => w.start), ["22:00"]);
});

test("import: partial backup never widens to defaults (other keys are not clobbered)", async () => {
  const store = fakeChrome({ schemaVersion: 2, timerSeconds: 77, customSites: [{ domain: "keep.example", enabled: true }], passes: [{ id: "p" }] });
  await backup.importFromText(JSON.stringify({ settings: { enabled: false } }));
  assert.equal(store.timerSeconds, 77);
  assert.deepEqual(store.customSites, [{ domain: "keep.example", enabled: true }]);
  assert.equal(store.enabled, false);
  assert.equal(store.passes, undefined, "import clears active passes by design");
});

test("import: duplicate custom-alternative ids are re-issued, nothing dropped", () => {
  const e = (t) => ({ id: "d", title: t, ingredients: ["x"], steps: ["y"] });
  const out = rt({ settings: { customAlternatives: [e("a"), e("b"), e("c")] } });
  assert.equal(out.customAlternatives.length, 3);
  assert.equal(new Set(out.customAlternatives.map((x) => x.id)).size, 3);
});

test("round trip: export -> import reproduces the stored profile, and a second round trip is stable", async () => {
  const seed = rt({ settings: {
    enabled: false, timerSeconds: 90, frictionProfile: "custom", customSites: [{ domain: "pizza.example", enabled: true }],
    enabledCountries: ["US"], dietPreference: "vegan", themeMode: "dark", uiLanguage: "en", currency: "USD",
    schedule: { mode: "windows", windows: [{ days: [1, 2], start: "18:00", end: "23:00" }], until: null },
    customAlternatives: [{ id: "c1", title: "Toast", ingredients: ["bread"], steps: ["toast"] }],
    stats: { totals: { interruptions: 7 }, history: [] }
  } });
  const a = fakeChrome({ ...seed, passes: [{ id: "x" }], repeatHistory: { k: 1 } });
  const exported = await backup.collectBackup();
  assert.equal(exported.keyCount, Object.keys(exported.settings).length);
  assert.ok(!("passes" in exported.settings) && !("repeatHistory" in exported.settings));
  const text = JSON.stringify(exported);
  const b = fakeChrome({});
  await backup.importFromText(text);
  const { passes, repeatHistory, ...expected } = a;
  assert.deepEqual(b, expected);
  const exported2 = await backup.collectBackup();
  assert.deepEqual(exported2.settings, exported.settings);
});

test("restore with a failing storage write rejects (never reports success) and keeps the old settings", async () => {
  const store = fakeChrome({ schemaVersion: 2, timerSeconds: 77 }, { failSet: true });
  await assert.rejects(() => backup.importFromText(JSON.stringify({ settings: { timerSeconds: 30 } })), /quota/i);
  assert.equal(store.timerSeconds, 77);
});

test("a malformed file never touches storage", async () => {
  const store = fakeChrome({ schemaVersion: 2, timerSeconds: 77, passes: [{ id: "p" }] });
  const snapshot = JSON.stringify(store);
  await assert.rejects(() => backup.importFromText("{not json"));
  assert.equal(JSON.stringify(store), snapshot);
});

test("backup and restore code paths make no network calls", () => {
  for (const f of ["extension/backup.js", "extension/fitshield-core.js"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|https?:\/\/(?!www\.w3\.org)/.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), f);
  }
});

// ---------------------------------------------------------------------------
// A settings.schemaVersion newer than this build, carried inside a bare or
// wrapper-without-`schema` file, used to be accepted and RE-STAMPED as current.
// ---------------------------------------------------------------------------
test("regression: import rejects a profile whose settings.schemaVersion is newer than this build", () => {
  assert.throws(() => rt({ settings: { schemaVersion: 99, enabled: false } }), /newer/i);
  assert.throws(() => rt({ schemaVersion: 3, enabled: false }), /newer/i);
});

// ---------------------------------------------------------------------------
// Android import/export. SettingsJson.kt, MainActivity.importSettingsFrom and
// WebAppBridge.exportSettings all depend on org.json (JSONObject/JSONArray) and
// WebAppBridge (android.*), which exist only in the Android SDK. test/helpers/
// kotlin-runner.js can compile only sources that import nothing from Android, so
// behaviour cannot run on this machine; these assert on the exact Kotlin source
// constructs instead. The same behaviour is exercised on a device by the
// androidTest suite in CI.
// ---------------------------------------------------------------------------
const KT = path.join(ROOT, "android/app/src/main/java/com/usha/fitshield");
const stripKt = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const mainActivity = stripKt(fs.readFileSync(path.join(KT, "MainActivity.kt"), "utf8"));
const bridge = stripKt(fs.readFileSync(path.join(KT, "WebAppBridge.kt"), "utf8"));
const settingsJson = stripKt(fs.readFileSync(path.join(KT, "SettingsJson.kt"), "utf8"));
const between = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `missing ${from}`);
  const b = to ? src.indexOf(to, a + from.length) : -1;
  return src.slice(a, b < 0 ? undefined : b);
};
const importBody = between(mainActivity, "private fun importSettingsFrom", "private fun encodeForStore");
const encodeBody = between(mainActivity, "private fun encodeForStore", "private fun toast");
// Export moved from WebAppBridge.exportSettings into BackupExport.build.
const backupExport = stripKt(fs.readFileSync(path.join(KT, "BackupExport.kt"), "utf8"));
const exportBody = between(backupExport, "fun build(context: Context)", "fun writeVerified");
const settingsSchema = stripKt(fs.readFileSync(path.join(KT, "SettingsSchema.kt"), "utf8"));

test("regression: Android import never restores the accessibility-disclosure consent key, and export never writes it", () => {
  assert.match(importBody, /if \(key == WebAppBridge\.ACCESSIBILITY_CONSENT_KEY\) continue/);
  assert.match(exportBody, /k == WebAppBridge\.ACCESSIBILITY_CONSENT_KEY \|\| k in SettingsJson\.DEVICE_LOCAL_KEYS\) return@forEach/);
  // The schema table is a second line of defence: it refuses the consent key and device-local keys.
  assert.match(settingsSchema, /key != WebAppBridge\.ACCESSIBILITY_CONSENT_KEY && key !in SettingsJson\.DEVICE_LOCAL_KEYS/);
  assert.match(settingsJson, /DEVICE_LOCAL_KEYS[^=]*=\s*setOf\(\s*WebAppBridge\.ACCESSIBILITY_CONSENT_KEY/);
});

test("regression: Android import is key-filtered, excludes device-local state and is size/count capped", () => {
  assert.match(importBody, /IMPORT_KEY_PATTERN\.matches\(key\)/);
  assert.match(importBody, /key in IMPORT_EXCLUDED_KEYS/);
  assert.match(importBody, /readNBytesCompat\(MAX_ENCRYPTED_IMPORT_BYTES \+ 1\)/, "must not read an unbounded file");
  assert.match(importBody, /require\(bytes\.size <= importByteCap\(encrypted\)\)/);
  assert.match(importBody, /accepted\.size >= MAX_IMPORT_KEYS\) break/);
  assert.match(importBody, /optString\("_type"\) == "fitshield-settings-backup"/);
  // Read as a double: optInt would wrap a huge schema to 1 and let a newer format through.
  assert.match(importBody, /val schema = backup\.optDouble\("schema", 1\.0\)/);
  assert.match(importBody, /require\(schema <= IMPORT_MAX_SCHEMA\)/);
  assert.doesNotMatch(importBody, /optInt\("schema"/);
  const sizes = fs.readFileSync(path.join(KT, "BackupSizes.kt"), "utf8");
  assert.match(sizes, /MAX_IMPORT_BYTES = 2 \* 1024 \* 1024/, "plaintext keeps the 2 MiB cap");
  assert.match(sizes, /MAX_ENCRYPTED_IMPORT_BYTES = 4 \* 1024 \* 1024/, "an encrypted envelope may be 4 MiB");
  for (const k of ["appUnlocks", "keepAliveEnabled", "passes", "siteBypasses"]) {
    assert.ok(settingsJson.includes(`"${k}"`), `${k} must be device-local`);
  }
});

test("regression: Android import JSON-quotes bare strings (typed/extension) and keeps JSON text only for legacy 1.0 exports", () => {
  const stringArm = encodeBody.split("\n").find((l) => /is String ->/.test(l)) || "";
  assert.match(stringArm, /if \(legacy && SettingsJson\.isJsonText\(value\)\) value\.trim\(\) else JSONObject\.quote\(value\)/);
  // Legacy JSON text is decoded before schema sanitising; the result is always stored through
  // encodeForStore(checked, false), so a typed String is JSON-quoted, never stored bare.
  assert.match(importBody, /if \(legacy && raw is String && SettingsJson\.isJsonText\(raw\)\) raw = SettingsJson\.parseStored\(raw\)/);
  assert.match(importBody, /accepted\[key\] = encodeForStore\(checked, false\)/);
  assert.match(importBody, /val legacy = backup\.optString\("valueFormat"\) != "typed" &&\s*schema == 1\.0 && !backup\.has\("keyCount"\)/);
  assert.match(exportBody, /\.put\("valueFormat", "typed"\)/);
  assert.match(exportBody, /\.put\("keyCount", settings\.length\(\)\)/);
  assert.match(exportBody, /SettingsJson\.parseStored\(s\)/);
});

test("Android isJsonText treats a bare word as non-JSON and requires shaped, parseable text", () => {
  assert.match(settingsJson, /if \(!shaped\) return false/);
  assert.match(settingsJson, /t == "true" \|\| t == "false" \|\| t == "null" \|\| NUMBER\.matches\(t\)/);
  assert.match(settingsJson, /JSONArray\("\[\$t\]"\)\.length\(\) == 1/);
});
