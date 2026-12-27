"use strict";
/**
 * No reset or import is a way past the daily pass limit: the grant ledger
 * survives them. Only uninstalling clears it.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const backup = require("../extension/backup.js");

function fakeStorage(initial) {
  const store = { ...initial };
  return {
    store,
    local: {
      get: async (keys) => {
        const list = keys === null ? Object.keys(store) : [].concat(keys);
        const out = {};
        list.forEach((k) => { if (k in store) out[k] = store[k]; });
        return out;
      },
      set: async (v) => { Object.assign(store, v); },
      remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); },
      clear: async () => { Object.keys(store).forEach((k) => delete store[k]); }
    }
  };
}

test("applyImport (Replace) keeps today's ledger and a file can never carry one", async () => {
  const storage = fakeStorage({ passLedger: [111, 222], passes: [{ id: "x" }], timerSeconds: 20 });
  global.chrome = { storage };
  try {
    const file = JSON.stringify({ settings: { timerSeconds: 45, passDailyLimit: 2, passLedger: [] } });
    const parsed = backup.parseBackup(file);
    assert.equal("passLedger" in parsed, false);
    await backup.applyImport(backup.normalizeImported(parsed));
    assert.deepEqual(storage.store.passLedger, [111, 222]);
    assert.equal(storage.store.passes, undefined, "live passes are still cleared by an import");
    assert.equal(storage.store.passDailyLimit, 2);
    assert.equal(backup.EXCLUDED_KEYS.includes("passLedger"), false);
  } finally {
    delete global.chrome;
  }
});

test("resetAll erases everything except the ledger, and works with no ledger", async () => {
  const storage = fakeStorage({ passLedger: [5], passDailyLimit: 3, stats: { a: 1 } });
  global.chrome = { storage };
  try {
    await backup.resetAll();
    assert.deepEqual(Object.keys(storage.store), ["passLedger", "passLimitEnforced"], "the limit is kept in force as a hold record");
    assert.deepEqual(storage.store.passLimitEnforced, { passDailyLimit: 3, passCooldownMinutes: 0 });
    assert.deepEqual(storage.store.passLedger, [5]);
    const empty = fakeStorage({ stats: { a: 1 } });
    global.chrome = { storage: empty };
    await backup.resetAll();
    assert.deepEqual(Object.keys(empty.store), []);
  } finally {
    delete global.chrome;
  }
});

test("Android: factory reset and key removal keep the unlock ledger", () => {
  const dir = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
  const bridge = fs.readFileSync(path.join(dir, "WebAppBridge.kt"), "utf8");
  const clear = /fun storageClear\(\)[\s\S]*?\n    }\n/.exec(bridge)[0];
  assert.match(clear, /getString\(AppBlockPolicy\.KEY_UNLOCK_LEDGER/);
  assert.match(clear, /putString\(AppBlockPolicy\.KEY_UNLOCK_LEDGER, ledger\)/);
  assert.ok(clear.indexOf("clear()") < clear.indexOf("putString(AppBlockPolicy.KEY_UNLOCK_LEDGER"));
  const remove = /fun storageRemove\([\s\S]*?\n    }\n/.exec(bridge)[0];
  assert.match(remove, /KEY_UNLOCK_LEDGER\) return report\("storageRemove", false, "protected_key"\)/);
  // Import only ever puts accepted keys, and the ledger is a device-local key it rejects.
  assert.match(fs.readFileSync(path.join(dir, "SettingsJson.kt"), "utf8"), /KEY_UNLOCK_LEDGER/);
});
