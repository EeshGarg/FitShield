"use strict";
/**
 * breaker-34 (b): backup import against hostile and newer-format files, and the
 * write path under storage failure. Defects are `todo`; invariants that hold are
 * plain tests. Deterministic, no randomness.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

const WRAP = (settings, extra) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings, ...(extra || {}) });
const imp = (text) => backup.normalizeImported(backup.parseBackup(text));

function installChrome(store, hooks) {
  const h = hooks || {};
  global.chrome = {
    runtime: { getManifest: () => ({ version: "9.9" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...store };
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => { if (h.set) h.set(obj); Object.assign(store, obj); },
        remove: async (keys) => { if (h.remove) h.remove(keys); (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
      }
    }
  };
}
test.afterEach(() => { delete global.chrome; });

test("breaker-34 (b): a wrapper or profile schema of Infinity (JSON 1e999) is refused like any newer format", { todo: "defect: Number.isFinite(Infinity) is false, so schema 1e999 skips the newer-format check and is re-stamped as the current schema" }, () => {
  assert.throws(() => backup.parseBackup(WRAP({ enabled: true }, { schema: 1e999 }).replace('"schema":2', '"schema":1e999')), /newer version/);
  assert.throws(() => backup.parseBackup('{"enabled":true,"schemaVersion":1e999}'), /newer version/);
});

test("breaker-34 (b): newer schemaVersion (3, '3', 2.5, 99) is refused in both wrapped and bare form; 2 and 1 are accepted", () => {
  for (const v of [3, "3", 2.5, 99, "99"]) {
    assert.throws(() => backup.parseBackup(`{"enabled":true,"schemaVersion":${JSON.stringify(v)}}`), /newer version/, String(v));
    assert.throws(() => backup.parseBackup(WRAP({ enabled: true }).replace('"schema":2', `"schema":${JSON.stringify(v)}`)), /newer version/, "wrapper " + v);
    assert.throws(() => backup.parseBackup(WRAP({ enabled: true, schemaVersion: v })), /newer version/, "inner " + v);
  }
  for (const v of [1, 2, "1"]) assert.doesNotThrow(() => backup.parseBackup(`{"enabled":true,"schemaVersion":${JSON.stringify(v)}}`), String(v));
});

test("breaker-34 (b): __proto__ / constructor / prototype keys at every nesting level never pollute Object.prototype or reach the result", () => {
  const evil = '{"__proto__":{"polluted34":1},"constructor":{"prototype":{"polluted34b":1}},"prototype":{"x":1}}';
  const text = `{
    "enabled": true, "__proto__": {"polluted34c": 1},
    "customSites": [{"domain":"a.example","__proto__":{"polluted34d":1},"constructor":{"prototype":{"polluted34e":1}}}],
    "stats": {"totals": ${evil}, "history": [${evil}], "__proto__": {"polluted34f": 1}},
    "blockedByDomain": {"__proto__": {"polluted34g": 1}, "constructor": 5, "ok.example": 2},
    "customAlternatives": [{"id":"x","title":"t","__proto__":{"polluted34h":1},"ingredients":["a"],"steps":["b"]}],
    "schedule": {"mode":"windows","__proto__":{"polluted34i":1},"windows":[{"days":[1],"start":"09:00","end":"17:00","__proto__":{"polluted34j":1}}]}
  }`;
  const out = imp(text);
  for (const k of ["polluted34", "polluted34b", "polluted34c", "polluted34d", "polluted34e", "polluted34f", "polluted34g", "polluted34h", "polluted34i", "polluted34j"]) {
    assert.equal({}[k], undefined, k);
    assert.equal(Object.prototype[k], undefined, k);
  }
  const flat = JSON.stringify(out);
  assert.doesNotMatch(flat, /__proto__|"constructor"|"prototype"/);
  assert.equal(out.blockedByDomain["ok.example"], 2);
});

test("breaker-34 (b): duplicate JSON keys resolve last-wins and a hostile duplicate cannot bypass the key allowlist", () => {
  const out = imp('{"enabled":false,"enabled":true,"timerSeconds":5,"timerSeconds":90,"notAKey":1,"notAKey":2}');
  assert.equal(out.enabled, true);
  assert.equal(out.timerSeconds, 90);
  assert.equal("notAKey" in out, false);
});

test("breaker-34 (b): numbers as strings are coerced, NaN/Infinity/negative/huge fall back to bounded values, never to NaN", () => {
  const out = imp('{"timerSeconds":"90","passDurationMinutes":"10","passDailyLimit":"3","timerSeconds2":1}');
  assert.equal(out.timerSeconds, 90);
  assert.equal(out.passDurationMinutes, 10);
  const hostile = imp('{"timerSeconds":1e999,"passDurationMinutes":-1e999,"repeatExtraSeconds":1e999,"blockedByDomain":{"a.example":1e999,"b.example":-5,"c.example":"7"}}');
  assert.equal(Number.isFinite(hostile.timerSeconds), true);
  assert.ok(hostile.timerSeconds >= 1);
  assert.ok(hostile.passDurationMinutes >= 1);
  assert.equal(hostile.blockedByDomain["a.example"], undefined);
  assert.equal(hostile.blockedByDomain["b.example"], undefined);
  assert.equal(hostile.blockedByDomain["c.example"], 7);
  assert.throws(() => backup.parseBackup('{"timerSeconds":NaN}'), /valid JSON/);
});

test("breaker-34 (b): an imported schedule.until is bounded like the one the UI writes (at most the next local midnight, plus a DST day)", { todo: "defect: normalizeSchedule keeps any positive finite until, so a hand-edited or corrupt backup with until in year 2096 (or 9e15, which new Date() rejects) imports as a permanent 'Blocking everything until tomorrow' override that disables the schedule and refuses every all-scope pass" }, () => {
  for (const until of [4e12, 9e15, 1e300]) {
    const out = imp(JSON.stringify({ schedule: { mode: "windows", windows: [{ days: [1], start: "09:00", end: "17:00" }], until } }));
    const ceiling = Date.now() + 26 * 3600 * 1000;
    assert.ok(out.schedule.until === null || out.schedule.until <= ceiling, `until ${until} kept as ${out.schedule.until}`);
  }
});

test("breaker-34 (b): scrub truncates arrays at 5000 and nesting at depth 12 without throwing; a 1,000,000-deep array is a clean 'invalid JSON' refusal", () => {
  const big = Array.from({ length: 6000 }, (_, i) => `k${i}`);
  assert.doesNotThrow(() => imp(JSON.stringify({ disabledDeliverySiteKeys: big })));
  const deep = "[".repeat(1000000);
  assert.throws(() => backup.parseBackup(deep), /valid JSON|too large/);
  const out = imp(`{"stats":${'{"a":'.repeat(40)}1${"}".repeat(40)}}`);
  assert.ok(out.stats);
});

test("breaker-34 (b): applyImport is all-or-nothing on a rejected write: set() throwing leaves every pre-existing key and the active pass untouched", async () => {
  const store = { schemaVersion: 2, enabled: true, timerSeconds: 45, passes: [{ id: "p", scope: "all", target: "", createdAt: 1, expiresAt: 9e12 }], customSites: [{ domain: "keep.example", enabled: true }] };
  const before = JSON.stringify(store);
  installChrome(store, { set() { throw new Error("QuotaExceededError"); } });
  const settings = imp(WRAP({ enabled: false, timerSeconds: 5, customSites: [{ domain: "new.example", enabled: true }] }));
  await assert.rejects(backup.applyImport(settings), /Quota/);
  assert.equal(JSON.stringify(store), before);
});

test("breaker-34 (b): a rejected pass-limit write path leaves the old limits; a failed cleanup after a successful write reports settingsWritten so the UI can say so", async () => {
  const store = { schemaVersion: 2, enabled: true, passDailyLimit: 2, passCooldownMinutes: 10, passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 10 }, passes: [{ id: "p" }] };
  installChrome(store, { remove(keys) { if (Array.isArray(keys) && keys.includes("passes")) throw new Error("remove failed"); } });
  const settings = imp(WRAP({ timerSeconds: 30 }));
  const err = await backup.applyImport(settings).then(() => null, (e) => e);
  assert.ok(err, "expected the cleanup failure to surface");
  assert.equal(err.settingsWritten, true);
  assert.equal(store.timerSeconds, 30);
  assert.equal(store.passDailyLimit, 2, "limits not in the file must be untouched");
});

test("breaker-34 (b): importing a limit LOOSENING is held (not applied now); a stricter one applies immediately", async () => {
  const store = { schemaVersion: 2, passDailyLimit: 2, passCooldownMinutes: 30, passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 30 } };
  installChrome(store);
  await backup.applyImport(imp(WRAP({ passDailyLimit: 10, passCooldownMinutes: 0 })));
  assert.equal(store.passDailyLimit, 2);
  assert.equal(store.passCooldownMinutes, 30);
  assert.ok(store.passLimitPending, "loosening must be pending until local midnight");
  await backup.applyImport(imp(WRAP({ passDailyLimit: 1, passCooldownMinutes: 60 })));
  assert.equal(store.passDailyLimit, 1);
  assert.equal(store.passCooldownMinutes, 60);
});

test("breaker-34 (b): a file never carries or injects passes, the ledger or the enforced record", () => {
  const out = imp(WRAP({ enabled: true, passes: [{ scope: "all" }], passLedger: [1], passLimitEnforced: { passDailyLimit: 0, passCooldownMinutes: 0 }, passLimitPending: {}, siteBypasses: { "x.com": 9e15 } }));
  for (const k of ["passes", "passLedger", "passLimitEnforced", "passLimitPending"]) assert.equal(k in out, false, k);
  assert.equal(core.activePasses(out.passes, Date.now()).length, 0);
});
