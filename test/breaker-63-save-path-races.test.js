"use strict";

// Breaker round 63. Seeded interleavings of resetAll, importBackup, setSettings
// removals, pass grants, limit changes and custom-site edits, with every storage
// call delayed by a random amount. The pass ledger and the limits in force
// survive all of them, and nothing comes back after a reset that was sent last.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");
const Backup = require("../extension/backup.js");

const from = (page) => ({ id: "test", url: `chrome-extension://test/${page}`, frameId: 0 });

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jitter(bg, random) {
  const local = bg.context.chrome.storage.local;
  for (const name of ["get", "set", "remove"]) {
    const real = local[name];
    local[name] = async (arg) => {
      // Same-tick bursts and multi-turn gaps both occur.
      const turns = Math.floor(random() * 4);
      for (let i = 0; i < turns; i += 1) await new Promise((done) => setImmediate(done));
      const snapshot = arg === undefined || arg === null ? arg : JSON.parse(JSON.stringify(arg));
      return real(snapshot);
    };
  }
}

const backupText = JSON.stringify({
  _type: Backup.BACKUP_TYPE,
  schema: Backup.SCHEMA_VERSION,
  settings: { enabled: false, passDailyLimit: 20, passCooldownMinutes: 0, customSites: [{ domain: "imported.example" }] }
});

const OPS = [
  (bg) => bg.message({ type: "resetAll" }, from("settings.html")),
  (bg) => bg.message({ type: "importBackup", text: backupText }, from("welcome.html")),
  (bg) => bg.message({ type: "setSettings", remove: ["passDailyLimit", "passCooldownMinutes", "passes", "customSites", "stats"] }, from("settings.html")),
  (bg) => bg.message({ type: "setSettings", settings: { enabled: true } }, from("popup.html")),
  (bg) => bg.message({ type: "grantPass", site: "doordash.com", domain: "doordash.com" }, from("popup.html")),
  (bg) => bg.message({ type: "setPassLimits", passDailyLimit: 0, passCooldownMinutes: 0 }, from("settings.html")),
  (bg) => bg.message({ type: "addCustomSite", domain: "added.example" }, from("popup.html")),
  (bg) => bg.message({ type: "recordInterruption" }, from("popup.html")),
  (bg) => bg.message({ type: "getBlockState" }, from("popup.html"))
];

test("the ledger and the limits in force survive any interleaving", { timeout: 120000 }, async () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const random = prng(seed);
    const ledger = [Date.now() - 1000];
    const bg = loadBackground({
      schemaVersion: Core.SCHEMA_VERSION,
      passLedger: ledger.slice(),
      passDailyLimit: 2,
      passCooldownMinutes: 5,
      passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 5 }
    });
    bg.context.console = { log() {}, warn() {}, error() {} };
    await bg.evalIn("ensureMigrated()");
    jitter(bg, random);

    const picked = [];
    const running = [];
    for (let i = 0; i < 8; i += 1) {
      const op = Math.floor(random() * OPS.length);
      picked.push(op);
      running.push(OPS[op](bg));
      const gap = Math.floor(random() * 6);
      for (let j = 0; j < gap; j += 1) await new Promise((done) => setImmediate(done));
    }
    await Promise.all(running);
    await bg.message({ type: "getBlockState" }, from("popup.html"));

    const where = `seed ${seed} ops ${picked}`;
    assert.ok((bg.store.passLedger || []).includes(ledger[0]), `${where}: the day's grant record was lost`);
    const enforced = bg.store.passLimitEnforced || {};
    assert.equal(enforced.passDailyLimit, 2, `${where}: daily limit loosened before midnight`);
    assert.equal(enforced.passCooldownMinutes, 5, `${where}: cooldown loosened before midnight`);
  }
});

test("a reset sent last leaves no earlier pass, site, statistic or setting", { timeout: 120000 }, async () => {
  for (let seed = 101; seed <= 160; seed += 1) {
    const random = prng(seed);
    const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
    bg.context.console = { log() {}, warn() {}, error() {} };
    await bg.evalIn("ensureMigrated()");
    jitter(bg, random);

    const picked = [];
    const running = [];
    // Only writers that queue at once: import, removals, settings, sites, grants.
    for (let i = 0; i < 6; i += 1) {
      const op = [1, 2, 3, 4, 6][Math.floor(random() * 5)];
      picked.push(op);
      running.push(OPS[op](bg));
      const gap = Math.floor(random() * 6);
      for (let j = 0; j < gap; j += 1) await new Promise((done) => setImmediate(done));
    }
    const reset = OPS[0](bg);
    await Promise.all([...running, reset]);
    for (let j = 0; j < 100; j += 1) await new Promise((done) => setImmediate(done));

    const where = `seed ${seed} ops ${picked}`;
    assert.equal((bg.store.passes || []).length, 0, `${where}: a pass came back`);
    assert.equal((bg.store.customSites || []).length, 0, `${where}: custom sites came back`);
    assert.notEqual(bg.store.enabled, false, `${where}: the imported switch came back`);
  }
});
