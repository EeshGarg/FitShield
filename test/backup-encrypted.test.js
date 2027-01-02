"use strict";
/** Passphrase-encrypted backups: round trip, every failure mode, nothing written on failure. */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");
const backup = require("../extension/backup.js");

const IT = { iterations: 1000, minIterations: 1000 };
const LOW = { minIterations: 1000 };
const PLAIN = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { enabled: true, timerSeconds: 20 } });

function fakeStorage() {
  const writes = [];
  global.chrome = {
    storage: { local: {
      get: async () => ({}),
      set: async (v) => { writes.push(["set", v]); },
      remove: async (v) => { writes.push(["remove", v]); }
    } }
  };
  return writes;
}
const b64flip = (b64, index) => {
  const bytes = Buffer.from(b64, "base64");
  bytes[index] ^= 1;
  return bytes.toString("base64");
};
const tamper = (text, mutate) => { const e = JSON.parse(text); mutate(e); return JSON.stringify(e); };
const code = async (p) => { try { await p; return "none"; } catch (e) { return e.code; } };

test("round trip returns the exact plaintext and counts settings", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "hunter two", IT);
  assert.equal(await backup.decryptEnvelope(env, "hunter two", LOW), PLAIN);
  const result = await backup.importAny(env, "hunter two", LOW);
  assert.equal(result.count, 2);
  assert.ok(writes.some((w) => w[0] === "set" && w[1].timerSeconds === 20));
});

test("envelope shape, fresh salt and iv, default iterations", async () => {
  const a = JSON.parse(await backup.exportEncrypted(PLAIN, "pw pw", IT));
  const b = JSON.parse(await backup.exportEncrypted(PLAIN, "pw pw", IT));
  assert.equal(a.format, "fitshield-backup-encrypted");
  assert.equal(a.v, 1);
  assert.equal(a.kdf.name, "PBKDF2-SHA256");
  assert.equal(a.cipher.name, "AES-GCM-256");
  assert.equal(Buffer.from(a.kdf.salt, "base64").length, 16);
  assert.equal(Buffer.from(a.cipher.iv, "base64").length, 12);
  assert.notEqual(a.kdf.salt, b.kdf.salt);
  assert.notEqual(a.data, b.data);
  assert.ok(!JSON.stringify(a).includes("timerSeconds"));
});

test("wrong passphrase fails closed with a stable code and writes nothing", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  assert.equal(await code(backup.importAny(env, "wrong one", LOW)), "wrongPassphraseOrCorrupt");
  assert.equal(writes.length, 0);
});

test("tampering any region fails, writes nothing", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  const cases = {
    salt: (e) => { e.kdf.salt = b64flip(e.kdf.salt, 0); },
    saltLast: (e) => { e.kdf.salt = b64flip(e.kdf.salt, 15); },
    iv: (e) => { e.cipher.iv = b64flip(e.cipher.iv, 3); },
    dataFirst: (e) => { e.data = b64flip(e.data, 0); },
    dataTag: (e) => { const n = Buffer.from(e.data, "base64").length; e.data = b64flip(e.data, n - 1); },
    iterations: (e) => { e.kdf.iterations += 1; }
  };
  for (const [name, fn] of Object.entries(cases)) {
    assert.equal(await code(backup.importAny(tamper(env, fn), "right one", LOW)), "wrongPassphraseOrCorrupt", name);
  }
  assert.equal(writes.length, 0);
});

test("truncation and bad base64 are invalidEnvelope or corrupt, never written", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  const e = JSON.parse(env);
  const shortData = tamper(env, (x) => { x.data = Buffer.from(x.data, "base64").subarray(0, 5).toString("base64"); });
  assert.equal(await code(backup.importAny(shortData, "right one", LOW)), "invalidEnvelope");
  const cut = tamper(env, (x) => { x.data = Buffer.from(e.data, "base64").subarray(0, -3).toString("base64"); });
  assert.equal(await code(backup.importAny(cut, "right one", LOW)), "wrongPassphraseOrCorrupt");
  assert.equal(await code(backup.importAny(tamper(env, (x) => { x.data = "!!!notbase64"; }), "right one", LOW)), "invalidEnvelope");
  assert.equal(await code(backup.importAny(tamper(env, (x) => { x.kdf.salt = "AAAA"; }), "right one", LOW)), "invalidEnvelope");
  assert.equal(await code(backup.importAny(tamper(env, (x) => { delete x.cipher; }), "right one", LOW)), "unsupportedVersion");
  await assert.rejects(backup.importAny(env.slice(0, env.length - 10), "right one", LOW), /valid JSON/);
  assert.equal(writes.length, 0);
});

test("unknown version and method are unsupportedVersion", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  assert.equal(await code(backup.importAny(tamper(env, (x) => { x.v = 2; }), "right one", LOW)), "unsupportedVersion");
  assert.equal(await code(backup.importAny(tamper(env, (x) => { x.cipher.name = "AES-CBC"; }), "right one", LOW)), "unsupportedVersion");
  assert.equal(writes.length, 0);
});

test("hostile iteration counts are rejected before any key derivation", { timeout: 60000 }, async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  for (const bad of [5000001, 1e12, 0, -1, 1.5, "1000", null, Infinity]) {
    const cpu = startCpuClock();
    assert.equal(await code(backup.importAny(tamper(env, (x) => { x.kdf.iterations = bad; }), "right one", LOW)), "invalidEnvelope", String(bad));
    assert.ok(cpu() < 1000);
  }
  // production floor: a 1000-iteration file is refused without the test override
  assert.equal(await code(backup.importAny(env, "right one")), "invalidEnvelope");
  assert.equal(writes.length, 0);
});

test("empty, whitespace and non-string passphrases are rejected", async () => {
  for (const pw of ["", "   ", "\t\n", null, undefined, 5]) {
    assert.equal(await code(backup.exportEncrypted(PLAIN, pw, IT)), "passphraseEmpty");
  }
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  assert.equal(await code(backup.decryptEnvelope(env, "   ", LOW)), "passphraseEmpty");
});

test("encrypted file without a passphrase asks for one and writes nothing", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(PLAIN, "right one", IT);
  assert.deepEqual(await backup.importAny(env), { needsPassphrase: true });
  assert.deepEqual(await backup.importAny(env, ""), { needsPassphrase: true });
  assert.equal(writes.length, 0);
});

test("unencrypted backups import unchanged through importAny", async () => {
  fakeStorage();
  const viaAny = await backup.importAny(PLAIN);
  const viaOld = await backup.importFromTextDetailed(PLAIN);
  assert.deepEqual(viaAny, viaOld);
  assert.equal(backup.isEncrypted(PLAIN), false);
});

test("a valid envelope whose inner payload is not a backup is rejected after decrypt, nothing written", async () => {
  const writes = fakeStorage();
  const env = await backup.exportEncrypted(JSON.stringify({ hello: "world" }), "right one", IT);
  await assert.rejects(backup.importAny(env, "right one", LOW), /no FitShield settings/);
  assert.equal(writes.length, 0);
});

test("passphrase is NFC-normalized so composed and decomposed forms match", async () => {
  const env = await backup.exportEncrypted(PLAIN, "caf\u00e9 pass", IT);
  assert.equal(await backup.decryptEnvelope(env, "cafe\u0301 pass", LOW), PLAIN);
});

test("passphrase and plaintext are never logged or stored", async () => {
  const writes = fakeStorage();
  const seen = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => seen.push(a.join(" "));
  try {
    const env = await backup.exportEncrypted(PLAIN, "s3cret phrase", IT);
    await backup.importAny(env, "s3cret phrase", LOW);
    await code(backup.importAny(env, "bad phrase", LOW));
  } finally { Object.assign(console, orig); }
  assert.equal(seen.join("\n").includes("s3cret"), false);
  assert.equal(JSON.stringify(writes).includes("s3cret"), false);
});

test("cross-platform vector: fixed salt and iv match the Android logic test", async () => {
  const salt = Uint8Array.from({ length: 16 }, (_, i) => i);
  const iv = Uint8Array.from({ length: 12 }, (_, i) => 100 + i);
  const env = await backup.exportEncrypted('{"a":1}', "correct horse", { iterations: 100000, salt, iv });
  assert.equal(env, '{"format":"fitshield-backup-encrypted","v":1,"kdf":{"name":"PBKDF2-SHA256","iterations":100000,"salt":"AAECAwQFBgcICQoLDA0ODw=="},"cipher":{"name":"AES-GCM-256","iv":"ZGVmZ2hpamtsbW5v"},"data":"L3zyIwwxmwhWxBz+iufjnvXB9BH4tCs="}');
  assert.equal(await backup.decryptEnvelope(env, "correct horse"), '{"a":1}');
});
