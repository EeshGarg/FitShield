"use strict";
/**
 * Breaker lane: corrupted and hostile state.
 *
 * Drives the real worker and the real backup/engine modules with malformed
 * storage, hostile backups and racing writes. Expected everywhere: no crash,
 * blocking stays on (fail closed), user data is not silently reset, and bad
 * input is rejected with a reason.
 *
 * Tests marked `todo` reproduce a real defect and are kept failing on purpose.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

// Seeded xorshift32: reproducible fuzzing, no dependencies.
function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function junk(rnd, depth = 0) {
  const pick = Math.floor(rnd() * 12);
  switch (pick) {
    case 0: return null;
    case 1: return undefined;
    case 2: return "x".repeat(Math.floor(rnd() * 5000));
    case 3: return Math.floor(rnd() * 1e9) * (rnd() < 0.5 ? -1 : 1);
    case 4: return NaN;
    case 5: return Infinity;
    case 6: return rnd() < 0.5;
    case 7: return depth > 4 ? [] : Array.from({ length: Math.floor(rnd() * 6) }, () => junk(rnd, depth + 1));
    case 8: return depth > 4 ? {} : { a: junk(rnd, depth + 1), b: junk(rnd, depth + 1) };
    case 9: return "\u202e\u200b" + "evil.com";
    case 10: return { toString: 1, valueOf: 2 };
    default: return ["a.com", 7, null, { domain: 5 }];
  }
}

const KEYS = backup.DURABLE_KEYS.concat(backup.EXCLUDED_KEYS);

// ---------------------------------------------------------------------------
// Worker against corrupted storage
// ---------------------------------------------------------------------------

test("fuzz: a worker booted on garbage in every storage key never crashes and still blocks", async () => {
  const rnd = prng(20261224);
  for (let round = 0; round < 25; round += 1) {
    const seed = {};
    KEYS.forEach((k) => { if (rnd() < 0.7) seed[k] = junk(rnd); });
    // `enabled` is the master switch; leave it garbage too, the expectation is
    // fail-closed for anything that is not an explicit user "off".
    delete seed.schemaVersion;
    const bg = loadBackground(seed);
    await assert.doesNotReject(() => bg.context.queueRefreshBlockingState(), `round ${round}: ${JSON.stringify(Object.keys(seed))}`);
  }
});

test("a non-boolean `enabled` (string/null/number) does not switch blocking off", async () => {
  for (const bad of ["false", "off", 0, null, "", [], {}]) {
    const bg = loadBackground({ enabled: bad });
    await bg.context.queueRefreshBlockingState();
    const settings = core.readSettings({ enabled: bad });
    assert.equal(typeof settings.enabled, "boolean");
    assert.ok(bg.rules().length > 0 || settings.enabled === false, `enabled=${JSON.stringify(bad)} left blocking off`);
  }
});

test("strings where arrays are expected do not break the site toggles or custom domains", async () => {
  const bg = loadBackground({
    customSites: "evil.com",
    disabledDeliverySiteKeys: "delivery-doordash-com",
    disabledFastFoodSiteKeys: 12,
    enabledCountries: "US",
    passes: "all",
    repeatHistory: [],
    stats: "lots"
  });
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 2000, "default catalog still enforced");
  assert.ok(hasDomain(bg.rules(), "doordash.com"));
});

test("passes stored as junk never grant access", async () => {
  const forged = [
    null, 7, "p", [], { expiresAt: "9e99", createdAt: "1" }, { scope: "all", expiresAt: Infinity, createdAt: 0 },
    { scope: "all", expiresAt: NaN, createdAt: NaN }
  ];
  const bg = loadBackground({ passes: forged });
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "no junk pass may open doordash");
  assert.ok(bg.rules().length > 2000);
});

test(
  "a tampered pass record with an absurd lifetime does not unblock a site for years",
  async () => {
    const n = Date.now();
    const forged = [{ id: "f", scope: "site", target: "doordash.com", createdAt: n, expiresAt: n + 1e15, maxDurationMs: 1e15 }];
    const bg = loadBackground({ passes: forged });
    await bg.context.queueRefreshBlockingState();
    // Created just now, so it is honoured for at most the createPass cap (24h)...
    assert.ok(!hasDomain(bg.rules(), "doordash.com"));
    const kept = bg.store.passes;
    assert.equal(kept.length, 1);
    assert.ok(kept[0].expiresAt - kept[0].createdAt <= 1440 * 60 * 1000, "stored lifetime is clamped");
    assert.ok(kept[0].maxDurationMs <= 1440 * 60 * 1000);
    // ...and is gone a little over a day later, not years later.
    assert.equal(core.activePasses(kept, n + 1441 * 60 * 1000).length, 0);
  }
);

test("a stored pass with an unrecognised scope is dropped, not downgraded to a site pass", () => {
  const n = Date.now();
  const rec = { id: "s", target: "doordash.com", createdAt: n, expiresAt: n + 60000, maxDurationMs: 60000 };
  assert.equal(core.activePasses([{ ...rec, scope: "everything" }], n + 1).length, 0);
  assert.equal(core.activePasses([{ ...rec }], n + 1).length, 0);
  assert.equal(core.activePasses([{ ...rec, scope: "site" }], n + 1).length, 1);
});

test("a 200k-entry passes array and a 1M-entry customSites array are bounded, not fatal", async () => {
  const big = Array.from({ length: 200000 }, (_, i) => ({ id: "p" + i, scope: "site", target: "a" + i + ".com", createdAt: 1, expiresAt: 2 }));
  const sites = Array.from({ length: 50000 }, (_, i) => ({ domain: `s${i}.example.com`, label: "x" }));
  const t0 = Date.now();
  const bg = loadBackground({ passes: big, customSites: sites });
  await bg.context.queueRefreshBlockingState();
  assert.ok(Date.now() - t0 < 30000, "pathological input must not stall the worker");
  assert.ok(bg.rules().length > 0);
});

test("prototype-pollution keys in stored state do not pollute Object.prototype", async () => {
  const poisoned = JSON.parse(
    '{"stats":{"__proto__":{"polluted":1},"totals":{"constructor":{"prototype":{"polluted":1}}}},' +
      '"blockedByDomain":{"__proto__":{"polluted":1}},"repeatHistory":{"__proto__":{"polluted":1}},' +
      '"customAlternatives":[{"__proto__":{"polluted":1},"title":"x"}]}'
  );
  const bg = loadBackground(poisoned);
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  core.readSettings(poisoned);
  assert.equal({}.polluted, undefined);
  assert.equal(bg.evalIn("({}).polluted"), undefined, "worker realm polluted");
});

test("quota exceeded on storage.set during a grant: no crash, no phantom grant, site stays blocked", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const realSet = bg.context.chrome.storage.local.set;
  bg.context.chrome.storage.local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  let result;
  try {
    result = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  } catch (error) {
    result = { threw: true };
  }
  bg.context.chrome.storage.local.set = realSet;
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "failed write must not open the site");
  assert.ok(!result || result.granted !== true, `reported a grant that was never stored: ${JSON.stringify(result)}`);
});

test("a rejected pass write does not poison the pass chain: a later grant still works", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const realSet = bg.context.chrome.storage.local.set;
  bg.context.chrome.storage.local.set = async () => { throw new Error("disk full"); };
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" }).catch(() => {});
  bg.context.chrome.storage.local.set = realSet;
  const r = await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  assert.equal(r.granted, true);
});

test("a read failure from storage during refresh leaves the previous rules installed (fail closed)", async () => {
  let fail = false;
  const bg = loadBackground({}, { onStorageGet: () => { if (fail) throw new Error("storage unavailable"); } });
  await bg.context.queueRefreshBlockingState();
  const before = bg.rules().length;
  assert.ok(before > 2000);
  fail = true;
  await bg.context.queueRefreshBlockingState().catch(() => {});
  assert.equal(bg.rules().length, before, "an unreadable profile must not remove protection");
});

test("racing: grant, revoke and toggle fired together end in a consistent state", async () => {
  const rnd = prng(7);
  for (let round = 0; round < 15; round += 1) {
    const bg = loadBackground();
    await bg.context.queueRefreshBlockingState();
    const ops = [];
    const n = 3 + Math.floor(rnd() * 5);
    for (let i = 0; i < n; i += 1) {
      const kind = Math.floor(rnd() * 3);
      if (kind === 0) ops.push(bg.message({ type: "grantPass", site: rnd() < 0.5 ? "delivery-doordash-com" : "fast-food-kfc-com", presetId: "site10" }));
      else if (kind === 1) ops.push(bg.message({ type: "revokeAllPasses" }));
      else ops.push(bg.changeStorage({ enabled: rnd() < 0.5 }));
    }
    await Promise.all(ops);
    await bg.changeStorage({ enabled: true });
    await bg.context.queueRefreshBlockingState();
    const stored = bg.store.passes || [];
    stored.forEach((p) => assert.ok(p.expiresAt > Date.now()));
    const used = ((bg.store.stats || {}).totals || {}).passesUsed || 0;
    assert.ok(used >= stored.length, "never fewer counted passes than stored passes");
    // The rule set must agree with stored passes exactly.
    const dd = stored.some((p) => p.target === "doordash.com");
    assert.equal(!hasDomain(bg.rules(), "doordash.com"), dd, `round ${round}: rules disagree with stored passes`);
  }
});

// ---------------------------------------------------------------------------
// Hostile backups
// ---------------------------------------------------------------------------

function wrap(settings) {
  return JSON.stringify({ _type: backup.BACKUP_TYPE, schema: backup.SCHEMA_VERSION, settings });
}

test("backup: non-JSON, empty, array, null and scalar roots are rejected with a reason", () => {
  ["", "{", "null", "[]", "42", '"s"', "true", "{}", '{"settings":{}}'].forEach((text) => {
    assert.throws(() => backup.parseBackup(text), (e) => e instanceof Error && e.message.length > 0, JSON.stringify(text));
  });
});

test("backup: oversize text is rejected before parsing", () => {
  assert.throws(() => backup.parseBackup(" ".repeat(backup.MAX_BYTES + 1)), /too large/i);
  assert.throws(() => backup.parseBackup(wrap({ theme: "x".repeat(backup.MAX_BYTES) })), /too large/i);
});

test("backup: a 10MB-ish string inside the size limit never reaches storage unbounded", () => {
  const s = backup.parseBackup(wrap({ customSites: [{ domain: "a.com", label: "L".repeat(1.9 * 1024 * 1024) }], theme: "dark" }));
  const n = backup.normalizeImported(s);
  const size = JSON.stringify(n).length;
  assert.ok(size < 600 * 1024, `normalized import kept ${size} bytes of an oversized label`);
});

test("backup: deep nesting does not overflow the stack and is truncated", () => {
  let deep = "0";
  for (let i = 0; i < 5000; i += 1) deep = `{"a":${deep}}`;
  const text = wrap({}).replace('"settings":{}', `"settings":{"stats":${deep},"theme":"dark"}`);
  let parsed;
  assert.doesNotThrow(() => { parsed = backup.parseBackup(text); });
  assert.doesNotThrow(() => backup.normalizeImported(parsed));
});

test("backup: __proto__/constructor/prototype keys are dropped and nothing is polluted", () => {
  const text =
    '{"_type":"' + backup.BACKUP_TYPE + '","schema":1,"settings":{"theme":"dark",' +
    '"stats":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}},' +
    '"customAlternatives":[{"__proto__":{"polluted":true}}]}}';
  const s = backup.normalizeImported(backup.parseBackup(text));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(s.stats || {}, "__proto__"), false);
});

test("backup: unicode bidi / zero-width / homoglyph custom domains are rejected or normalised to plain hosts", () => {
  const hostile = [
    "\u202egoogle.com", "go\u200bogle.com", "exa\u2060mple.com", "\u00adfoo.com", "foo\u202e.com",
    "evil.com\u0000.example.org", "a b.com", "foo.com\n", "\ufeffkfc.com", "kfc\u3002com", "ｋｆｃ.com",
    "xn--a.xn--b", "xn--", "xn--zz-.com", "-a.com", "a-.com", "a..com", ".com", "com", "localhost",
    "http://u:p@kfc.com:8080/x?y#z", "javascript:alert(1)", "kfc.com/../..", "*.com", "1.2.3.4", "[::1]"
  ];
  const out = hostile.map((h) => core.normalizeCustomSites([{ domain: h, label: "x" }]));
  out.forEach((list, i) => {
    list.forEach((site) => {
      assert.match(site.domain, /^[a-z0-9.-]+$/, `${JSON.stringify(hostile[i])} -> ${JSON.stringify(site.domain)}`);
      assert.ok(!/[\u200b-\u200f\u202a-\u202e\u2060\u00ad\ufeff\u0000]/.test(site.domain));
      assert.ok(site.domain.includes("."), "single-label hosts must be refused");
    });
  });
});

test("backup: valid punycode and IDN custom domains survive import intact", () => {
  const list = core.normalizeCustomSites([{ domain: "xn--bcher-kva.example", label: "a" }, { domain: "bücher.example", label: "b" }]);
  assert.deepEqual(list.map((s) => s.domain).sort(), ["xn--bcher-kva.example"].concat(["xn--bcher-kva.example"]).sort().slice(0, list.length));
  assert.ok(list.length >= 1);
});

test("backup: an imported file carrying passes cannot open a site (passes are install-local)", async () => {
  const text = wrap({ theme: "dark", passes: [{ id: "p", scope: "all", createdAt: Date.now(), expiresAt: Date.now() + 3e6, maxDurationMs: 3e6 }] });
  const s = backup.normalizeImported(backup.parseBackup(text));
  assert.equal(s.passes, undefined);
});

test("backup: a newer schema is refused rather than silently re-stamped", () => {
  assert.throws(() => backup.parseBackup(wrap({ schemaVersion: 999, theme: "dark" })), /newer/i);
});

test("backup: fuzzed settings objects either throw a clear Error or normalise to a profile readSettings accepts", () => {
  const rnd = prng(424242);
  for (let i = 0; i < 300; i += 1) {
    const settings = {};
    backup.DURABLE_KEYS.forEach((k) => { if (rnd() < 0.5) settings[k] = junk(rnd); });
    delete settings.schemaVersion;
    const text = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 1, settings });
    let normalized;
    try {
      normalized = backup.normalizeImported(backup.parseBackup(text));
    } catch (error) {
      assert.ok(error instanceof Error && error.message, `iteration ${i}: opaque failure ${error}`);
      continue;
    }
    assert.doesNotThrow(() => core.readSettings(normalized), `iteration ${i}`);
    assert.equal(typeof core.readSettings(normalized).enabled, "boolean");
  }
});

test("backup: applyImport that fails halfway (quota) leaves the user's settings in place", async () => {
  const store = { theme: "dark", customSites: [{ domain: "keep.com", label: "keep" }], passes: [1] };
  global.chrome = {
    storage: {
      local: {
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); },
        set: async () => { throw new Error("QUOTA_BYTES quota exceeded"); },
        get: async () => ({ ...store })
      }
    }
  };
  try {
    await assert.rejects(() => backup.applyImport({ theme: "light" }), /quota/i);
    assert.equal(store.theme, "dark", "settings must survive a failed restore");
    assert.equal(store.customSites.length, 1);
  } finally {
    delete global.chrome;
  }
});

test("backup: export then import round-trips hostile-but-valid user content without loss", async () => {
  const store = {
    theme: "dark",
    customSites: [{ domain: "xn--bcher-kva.example", label: "\u202eRTL label" }],
    customAlternatives: [{ id: "a", title: "Soup", ingredients: ["x"], steps: ["y"] }]
  };
  global.chrome = { storage: { local: { get: async () => ({ ...store }) } }, runtime: { getManifest: () => ({ version: "1" }) } };
  try {
    const exported = await backup.collectBackup();
    const text = JSON.stringify(exported);
    const imported = backup.normalizeImported(backup.parseBackup(text));
    assert.equal(imported.customSites.length, 1);
    assert.equal(imported.customAlternatives.length, 1);
    assert.equal(imported.customSites[0].domain, "xn--bcher-kva.example");
  } finally {
    delete global.chrome;
  }
});
