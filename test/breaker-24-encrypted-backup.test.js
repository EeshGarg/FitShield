"use strict";
/**
 * Breaker round 24, part A: passphrase-encrypted backups (extension/backup.js and
 * android/.../BackupCrypto.kt). Hostile envelopes, hostile decrypted payloads, passphrase
 * edge cases, rejection cost, sniffing, nothing written on failure, and JS/Kotlin parity.
 *
 * `todo` tests are confirmed defects: they run, are reported, and do not fail the suite.
 * When the owning lane fixes one, drop the todo option.
 */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const backup = require("../extension/backup.js");

const IT = { iterations: 1000, minIterations: 1000 };
const LOW = { minIterations: 1000 };
const SEED = Number(process.env.BREAKER_SEED || 24024);
const PLAIN = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { enabled: true, timerSeconds: 20 } });
const KT = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "BackupCrypto.kt"), "utf8");

function fakeStorage() {
  const writes = [];
  global.chrome = { storage: { local: {
    get: async () => ({}),
    set: async (v) => { writes.push(["set", v]); },
    remove: async (v) => { writes.push(["remove", v]); }
  } } };
  return writes;
}
const code = async (p) => { try { await p; return "none"; } catch (e) { return e.code || ("E:" + (e && e.message)); } };
const mutate = (text, fn) => { const e = JSON.parse(text); fn(e); return JSON.stringify(e); };
function prng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

let envPromise;
const goodEnv = () => (envPromise = envPromise || backup.exportEncrypted(PLAIN, "right pass", IT));

test("hostile envelope fields all reject as invalidEnvelope, nothing written", async () => {
  const writes = fakeStorage();
  const env = await goodEnv();
  const cases = {
    iterNegative: (e) => { e.kdf.iterations = -600000; },
    iterZero: (e) => { e.kdf.iterations = 0; },
    iterFloat: (e) => { e.kdf.iterations = 100000.5; },
    iterString: (e) => { e.kdf.iterations = "600000"; },
    iterNull: (e) => { e.kdf.iterations = null; },
    iterBelowMin: (e) => { e.kdf.iterations = 999; },
    iterAboveMax: (e) => { e.kdf.iterations = 5000001; },
    iterHuge: (e) => { e.kdf.iterations = 2 ** 53; },
    iterArray: (e) => { e.kdf.iterations = [600000]; },
    saltNumber: (e) => { e.kdf.salt = 5; },
    saltObject: (e) => { e.kdf.salt = {}; },
    saltShort: (e) => { e.kdf.salt = Buffer.alloc(15).toString("base64"); },
    saltLong: (e) => { e.kdf.salt = Buffer.alloc(17).toString("base64"); },
    saltNotB64: (e) => { e.kdf.salt = "!!!!!!!!!!!!!!!!!!!!!!=="; },
    saltUnpadded: (e) => { e.kdf.salt = Buffer.alloc(16).toString("base64").replace(/=+$/, ""); },
    ivShort: (e) => { e.cipher.iv = Buffer.alloc(11).toString("base64"); },
    ivLong: (e) => { e.cipher.iv = Buffer.alloc(13).toString("base64"); },
    ivMissing: (e) => { delete e.cipher.iv; },
    dataTooShort: (e) => { e.data = Buffer.alloc(15).toString("base64"); },
    dataEmpty: (e) => { e.data = ""; },
    dataNumber: (e) => { e.data = 12; },
    dataMissing: (e) => { delete e.data; },
    kdfArray: (e) => { e.kdf = []; },
    kdfNull: (e) => { e.kdf = null; },
    cipherString: (e) => { e.cipher = "AES-GCM-256"; }
  };
  for (const [name, fn] of Object.entries(cases)) {
    // minIterations lowered so the range check, not the default floor, is what is under test for in-range cases
    const got = await code(backup.importAny(mutate(env, fn), "right pass", LOW));
    assert.equal(got, /^(kdf|cipher)/.test(name) ? "unsupportedVersion" : "invalidEnvelope", name + " -> " + got);
  }
  assert.equal(writes.length, 0);
});

test("unknown version, kdf or cipher name reject as unsupportedVersion", async () => {
  const writes = fakeStorage();
  const env = await goodEnv();
  for (const fn of [(e) => { e.v = 2; }, (e) => { e.v = "1"; }, (e) => { e.v = 1.0000001; }, (e) => { delete e.v; },
    (e) => { e.kdf.name = "scrypt"; }, (e) => { e.cipher.name = "AES-CBC"; }]) {
    assert.equal(await code(backup.importAny(mutate(env, fn), "right pass", LOW)), "unsupportedVersion");
  }
  assert.equal(writes.length, 0);
});

test("prototype keys in the envelope never pollute and do not change the outcome", async () => {
  const writes = fakeStorage();
  const env = await goodEnv();
  const raw = env.slice(0, -1) + ',"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}';
  const withKdf = raw.replace('"kdf":{', '"kdf":{"__proto__":{"iterations":1},');
  const res = await backup.importAny(withKdf, "right pass", LOW);
  assert.equal(res.count, 2);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  // a __proto__ key must not stand in for a missing field
  const noIter = '{"format":"fitshield-backup-encrypted","v":1,"__proto__":{"kdf":{"name":"PBKDF2-SHA256","iterations":1000},"cipher":{}}}';
  assert.ok(["invalidEnvelope", "unsupportedVersion"].includes(await code(backup.decryptEnvelope(noIter, "x y", LOW))));
  assert.ok(writes.length > 0);
});

test("a hostile decrypted payload is validated like any import: no pollution, nothing unknown written", async () => {
  const writes = fakeStorage();
  const inner = '{"_type":"fitshield-settings-backup","schema":2,"settings":{"__proto__":{"polluted":1},"constructor":{"prototype":{"p2":1}},"prototype":1,"evil":"x","enabled":true}}';
  const env = await backup.exportEncrypted(inner, "pw pw", IT);
  const res = await backup.importAny(env, "pw pw", LOW);
  assert.equal(res.count, 1);
  const set = writes.find((w) => w[0] === "set")[1];
  assert.deepEqual(Object.keys(set).sort(), ["enabled", "schemaVersion"]);
  assert.equal({}.polluted, undefined);
  assert.equal({}.p2, undefined);
  assert.equal(Object.getPrototypeOf(set), Object.prototype);
});

test("decrypted payloads that are not backups fail closed and write nothing", async () => {
  const writes = fakeStorage();
  const bodies = ["", "null", "[]", "42", "\"str\"", "{", "[".repeat(200000) + "]".repeat(200000),
    JSON.stringify({ _type: "fitshield-settings-backup", schema: 99, settings: {} }),
    "x".repeat(2 * 1024 * 1024 + 1)];
  for (const body of bodies) {
    const env = await backup.exportEncrypted(body, "pw pw", IT);
    const got = await code(backup.importAny(env, "pw pw", LOW));
    assert.notEqual(got, "none", body.slice(0, 20));
  }
  assert.equal(writes.length, 0);
});

test("a nested envelope (encrypted inside encrypted) is not unwrapped twice and writes nothing", async () => {
  const writes = fakeStorage();
  const inner = await backup.exportEncrypted(PLAIN, "pw pw", IT);
  const outer = await backup.exportEncrypted(inner, "pw pw", IT);
  assert.notEqual(await code(backup.importAny(outer, "pw pw", LOW)), "none");
  assert.equal(writes.length, 0);
});

test("oversized and deeply nested outer text rejects cleanly", async () => {
  const writes = fakeStorage();
  const big = '{"format":"fitshield-backup-encrypted","v":1,"data":"' + "A".repeat(4 * 1024 * 1024 + 8) + '"}';
  assert.equal(backup.isEncrypted(big), false);
  assert.equal(await code(backup.decryptEnvelope(big, "pw pw")), "invalidEnvelope");
  const deep = '{"format":"fitshield-backup-encrypted","v":1,"x":' + "[".repeat(100000) + "]".repeat(100000) + "}";
  assert.ok(["invalidEnvelope", "unsupportedVersion"].includes(await code(backup.decryptEnvelope(deep, "pw pw"))));
  assert.equal(await code(backup.decryptEnvelope(undefined, "pw pw")), "invalidEnvelope");
  assert.equal(await code(backup.decryptEnvelope(null, "pw pw")), "invalidEnvelope");
  assert.equal(writes.length, 0);
});

test("rejections that need no key derivation are cheap (iterations above the cap < 50 ms)", { timeout: 60000 }, async () => {
  const env = await goodEnv();
  const over = mutate(env, (e) => { e.kdf.iterations = 5000001; });
  const huge = mutate(env, (e) => { e.kdf.iterations = 2 ** 31; });
  const shortSalt = mutate(env, (e) => { e.kdf.salt = "AAAA"; e.kdf.iterations = 5000000; });
  await code(backup.decryptEnvelope(over, "right pass")); // warm up
  for (const [name, text] of [["over", over], ["huge", huge], ["shortSalt", shortSalt]]) {
    // Best of three: the bound is only a few OS CPU-time ticks, and a garbage
    // collection can land in one attempt. A key derivation would cost all three.
    let ms = Infinity;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cpu = startCpuClock();
      const got = await code(backup.decryptEnvelope(text, "right pass"));
      ms = Math.min(ms, cpu());
      assert.equal(got, "invalidEnvelope", name);
    }
    assert.ok(ms < 50, name + " used " + ms.toFixed(1) + " ms of CPU");
  }
  // the passphrase is only inspected after the envelope passes structural checks
  assert.equal(await code(backup.decryptEnvelope(over, "")), "invalidEnvelope");
});

test("a missing passphrase asks for one without deriving anything; blank passphrase rejects", async () => {
  const writes = fakeStorage();
  const env = await goodEnv();
  assert.deepEqual(await backup.importAny(env), { needsPassphrase: true });
  assert.deepEqual(await backup.importAny(env, ""), { needsPassphrase: true });
  assert.deepEqual(await backup.importAny(env, 123), { needsPassphrase: true });
  assert.equal(await code(backup.importAny(env, "   ", LOW)), "passphraseEmpty");
  assert.equal(await code(backup.exportEncrypted(PLAIN, "\t\n ", IT)), "passphraseEmpty");
  assert.equal(await code(backup.exportEncrypted(PLAIN, null, IT)), "passphraseEmpty");
  assert.equal(writes.length, 0);
});

test("passphrases: NUL, a megabyte, composed versus decomposed all round-trip", async () => {
  fakeStorage();
  for (const pass of ["a\u0000b", "\u0000\u0000\u0000", "x".repeat(1024 * 1024), "é", "e\u0301".repeat(3), "密码🔐"]) {
    const env = await backup.exportEncrypted(PLAIN, pass, IT);
    assert.equal(await backup.decryptEnvelope(env, pass, LOW), PLAIN);
  }
  const env = await backup.exportEncrypted(PLAIN, "caf\u00e9 ok", IT);
  assert.equal(await backup.decryptEnvelope(env, "cafe\u0301 ok", LOW), PLAIN, "NFC normalization");
  assert.equal(await code(backup.decryptEnvelope(env, "cafe ok", LOW)), "wrongPassphraseOrCorrupt");
  assert.equal(await code(backup.decryptEnvelope(await backup.exportEncrypted(PLAIN, "a\u0000b", IT), "a", LOW)), "wrongPassphraseOrCorrupt");
});

test("seeded fuzz: random single-field corruption never decrypts, never throws a non-coded error", async () => {
  const writes = fakeStorage();
  const env = await goodEnv();
  const rnd = prng(SEED);
  const junk = [null, true, -1, 0.5, "", "AAAA", [], {}, "A".repeat(1000), "\u0000", 2 ** 40, NaN];
  for (let i = 0; i < 120; i += 1) {
    const e = JSON.parse(env);
    const targets = [e, e.kdf, e.cipher];
    const t = targets[Math.floor(rnd() * 3)];
    const keys = Object.keys(t);
    const k = keys[Math.floor(rnd() * keys.length)];
    t[k] = junk[Math.floor(rnd() * junk.length)];
    const text = JSON.stringify(e);
    if (text === env) continue;
    let got;
    try { await backup.importAny(text, "right pass", LOW); got = "none"; } catch (err) { got = err.code; }
    assert.ok(["invalidEnvelope", "unsupportedVersion", "wrongPassphraseOrCorrupt"].includes(got) || (!backup.isEncrypted(text) && got !== "none"),
      `seed ${SEED} iteration ${i}: ${text.slice(0, 120)} -> ${got}`);
  }
  assert.equal(writes.length, 0, "seed " + SEED);
});

test("isEncrypted sniffing: plain backups and look-alikes are not mistaken for envelopes", () => {
  assert.equal(backup.isEncrypted(PLAIN), false);
  assert.equal(backup.isEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", settings: { note: "fitshield-backup-encrypted" } })), false);
  assert.equal(backup.isEncrypted('{"format":"fitshield-backup-encrypted-x"}'), false);
  assert.equal(backup.isEncrypted('{"format":["fitshield-backup-encrypted"]}'), false);
  assert.equal(backup.isEncrypted('["fitshield-backup-encrypted"]'), false);
  assert.equal(backup.isEncrypted("fitshield-backup-encrypted"), false);
  for (const v of [undefined, null, 0, {}, [], Symbol.iterator && "", { toString() { throw new Error("x"); } }]) {
    assert.equal(backup.isEncrypted(v), false);
  }
  assert.equal(backup.isEncrypted('  \n{"format":"fitshield-backup-encrypted"}'), true);
  assert.equal(backup.isEncrypted('{"format":"fitshield-backup-encrypted"} trailing'), false);
});

test("isEncrypted is true for an envelope with a BOM (Notepad saves) so a user gets the passphrase path", async () => {
  fakeStorage();
  const env = await goodEnv();
  assert.equal(backup.isEncrypted("\uFEFF" + env), true);
});

test("a passphrase with a lone surrogate must not collide with a different passphrase", async () => {
  fakeStorage();
  // Lone surrogates are refused outright, so no two distinct passphrases can share a key.
  assert.equal(await code(backup.exportEncrypted(PLAIN, "pw\uD800pw", IT)), "passphraseInvalid");
  const env = await backup.exportEncrypted(PLAIN, "pw pw", IT);
  assert.equal(await code(backup.decryptEnvelope(env, "pw\uDFFFpw", LOW)), "passphraseInvalid");
});

test("exportEncrypted refuses parameters that produce a file this app cannot import", async () => {
  fakeStorage();
  for (const options of [{ iterations: 1 }, { iterations: 10000000 }, { iterations: 99999 }]) {
    let env = null;
    try { env = await backup.exportEncrypted(PLAIN, "pw pw", options); } catch (e) { continue; }
    assert.equal(await code(backup.decryptEnvelope(env, "pw pw")), "none", JSON.stringify(options));
  }
});

test("a concurrent import while an export runs: the export is one consistent snapshot, the failed import writes nothing", async () => {
  const store = { enabled: true, timerSeconds: 20 };
  const sets = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  global.chrome = { storage: { local: {
    get: async (k) => { await gate; return k === null ? { ...store } : {}; },
    set: async (v) => { sets.push(v); Object.assign(store, v); },
    remove: async () => {}
  } } };
  const exporting = backup.exportEncrypted(null, "pw pw", IT);
  const bad = backup.importAny(mutate(await goodEnv(), (e) => { e.data = "AAAA"; }), "right pass", LOW);
  assert.equal(await code(bad), "invalidEnvelope");
  assert.equal(sets.length, 0);
  release();
  const env = await exporting;
  const inner = JSON.parse(await backup.decryptEnvelope(env, "pw pw", LOW));
  assert.equal(inner.settings.timerSeconds, 20);
  // and an import that succeeds while a second export is in flight does not tear the first
  const gate2 = new Promise((r) => { release = r; });
  // Hold only the first read, which is the export's. An import reads storage too (the restore-size
  // check), so gating every read would deadlock: the gate opens only after the import returns.
  // The import's own read is answered at once from the store.
  let held = false;
  global.chrome.storage.local.get = async (k) => { if (!held) { held = true; await gate2; } return k === null ? { ...store } : {}; };
  const exp2 = backup.exportEncrypted(null, "pw pw", IT);
  assert.equal(held, true, "the held read is the export's, taken before the import starts");
  await backup.importAny(await backup.exportEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { timerSeconds: 40 } }), "pw pw", IT), "pw pw", LOW);
  release();
  const snap = JSON.parse(await backup.decryptEnvelope(await exp2, "pw pw", LOW));
  assert.ok([20, 40].includes(snap.settings.timerSeconds));
  assert.equal(snap.keyCount, Object.keys(snap.settings).length);
});

test("JS and Kotlin agree on every constant, the AAD and the structural checks", () => {
  const num = (name) => Number(new RegExp(name + "\\s*=\\s*([0-9_]+)").exec(KT)[1].replace(/_/g, ""));
  assert.equal(num("MIN_ITERATIONS"), 100000);
  assert.equal(num("MAX_ITERATIONS"), 5000000);
  assert.equal(num("ITERATIONS"), 600000);
  assert.equal(num("SALT_BYTES"), 16);
  assert.equal(num("IV_BYTES"), 12);
  assert.equal(num("TAG_BYTES"), 16);
  assert.match(KT, /const val FORMAT = "fitshield-backup-encrypted"/);
  assert.match(KT, /const val VERSION = 1/);
  assert.match(KT, /"\$FORMAT:\$VERSION"/);
  assert.match(KT, /PBKDF2WithHmacSHA256/);
  assert.match(KT, /Normalizer\.Form\.NFC/);
  assert.match(KT, /iterations < minIterations \|\| envelope\.iterations > MAX_ITERATIONS/);
  assert.match(KT, /data\.size < TAG_BYTES/);
});

test("JS and Kotlin agree on which passphrases are blank", async () => {
  // One explicit list: Unicode White_Space + U+FEFF + U+001C-001F. Kotlin carries the same ranges.
  const expected = new Set([0x1c, 0x1d, 0x1e, 0x1f, 0xfeff, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]);
  for (let c = 0x9; c <= 0xd; c += 1) expected.add(c);
  expected.add(0x20);
  for (let c = 0x2000; c <= 0x200a; c += 1) expected.add(c);
  const body = /BLANK_RANGES = arrayOf\(([\s\S]*?)\)\n/.exec(KT)[1];
  const kt = new Set();
  for (const m of body.matchAll(/0x([0-9A-F]+)\.\.0x([0-9A-F]+)/g)) {
    for (let c = parseInt(m[1], 16); c <= parseInt(m[2], 16); c += 1) kt.add(c);
  }
  assert.deepEqual([...kt].sort((a, b) => a - b), [...expected].sort((a, b) => a - b), "Kotlin list");
  fakeStorage();
  // every member and its neighbours (a full BMP sweep would derive 60k keys)
  const probe = new Set();
  expected.forEach((c) => { probe.add(c); probe.add(c - 1); probe.add(c + 1); });
  for (const cp of probe) {
    if (cp < 0 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
    const got = await code(backup.exportEncrypted(PLAIN, String.fromCharCode(cp, cp), { iterations: 1000, minIterations: 1000 }));
    assert.equal(got === "passphraseEmpty", expected.has(cp), "U+" + cp.toString(16) + " -> " + got);
  }
});

test("the Kotlin side has no Android imports and rejects structurally before deriving a key", () => {
  assert.doesNotMatch(KT, /import android\./);
  assert.ok(KT.indexOf("throw CryptoException(\"invalidEnvelope\")") < KT.indexOf("key(passphrase, envelope.salt"));
});

test("lone surrogates are rejected as passphraseInvalid; a valid pair is accepted", async () => {
  fakeStorage();
  for (const bad of ["a\uD800", "\uDFFFa", "pw\uD800pw", "\uDC00\uD800"]) {
    assert.equal(await code(backup.exportEncrypted(PLAIN, bad, IT)), "passphraseInvalid");
  }
  assert.equal(await code(backup.exportEncrypted(PLAIN, "ok\uD83D\uDD10", IT)), "none");
});

test("a BOM-prefixed plain backup imports like the unprefixed one", async () => {
  fakeStorage();
  const a = await backup.importAny("\uFEFF" + PLAIN);
  assert.equal(a.count, 2);
});
