"use strict";
/**
 * Breaker round 5: user-data flows (backup, reset, migration, write failures).
 *
 * Every test asserts the CORRECT behaviour, so each one fails until the lane that
 * owns the named file fixes the defect. Behaviour is executed wherever node can
 * run it (the real worker in test/helpers/background-harness.js, the real
 * settings page and the real Android WebView page against stubbed bridges);
 * Kotlin is only read as text, because it cannot run here.
 *
 * Nothing in this file is random: every scenario is a fixed, minimal sequence, so
 * a failure reproduces byte for byte.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const read = (p) => fs.readFileSync(p, "utf8");
const kt = (f) => read(path.join(JAVA, f)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");
const { renderSettings } = require("./helpers/settings-dom.js");
const { loadPage, makeStorage } = require("./helpers/android-page.js");

const HOUR = 3600e3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(10);
  }
  return false;
}

/** A chrome.storage.local over `store` that records the store after EVERY operation. */
function recordingChrome(store, snapshots) {
  const snap = () => snapshots.push(JSON.parse(JSON.stringify(store)));
  return {
    runtime: { getManifest: () => ({ version: "1.0" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return JSON.parse(JSON.stringify(store));
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = JSON.parse(JSON.stringify(store[k])); });
          return out;
        },
        set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); snap(); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); snap(); }
      }
    }
  };
}

/** The daily limit the engine would enforce `afterMs` from now for a raw storage snapshot. */
function limitAfter(snapshot, afterMs) {
  return core.resolvePassLimits({
    stored: snapshot,
    enforced: snapshot.passLimitEnforced,
    pending: snapshot.passLimitPending,
    now: Date.now() + afterMs
  }).effective.passDailyLimit;
}

/** A profile that asked to switch the limit off at midnight, with a limit of 5 in force. */
function profileWithPendingLoosening() {
  return {
    schemaVersion: 2,
    passDailyLimit: 5,
    passCooldownMinutes: 0,
    passLimitEnforced: { passDailyLimit: 5, passCooldownMinutes: 0 },
    passLimitPending: { passDailyLimit: 0, passCooldownMinutes: 0, effectiveAt: Date.now() + HOUR }
  };
}

// ---------------------------------------------------------------------------
// defect 1: a failed migration WRITE stops the worker installing any rule
// ---------------------------------------------------------------------------
// File: extension/background.js ensureMigrated (the `chrome.storage.local.set(result.state)` at ~line 242).
// The branch above it says a failed migration "degrades rather than breaks": blocking
// continues off the legacy keys. A migration whose WRITE is rejected (quota, disk)
// throws instead, so getSettings() rejects and refreshBlockingState installs nothing.
test("defect 1: a rejected migration write does not stop blocking (worker keeps enforcing the legacy profile)", async () => {
  const bg = loadBackground({ timerSeconds: 45, customSites: ["mine.fixture.test"] });
  const local = bg.evalIn("chrome").storage.local;
  local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  try { await bg.context.queueRefreshBlockingState(); } catch (error) { /* the bug: this throws */ }
  assert.ok(bg.rules().length > 0, "no rule was installed because the schema stamp could not be written");
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "a known brand is no longer blocked");
});

// ---------------------------------------------------------------------------
// defect 2: the migration rewrites the WHOLE profile from an earlier snapshot
// ---------------------------------------------------------------------------
// File: extension/background.js ensureMigrated, `get(null)` then `set(result.state)`.
// A user write that lands between the two is overwritten by the stale snapshot.
test("defect 2: a user change made while the one-time migration runs is not overwritten by the stale snapshot", async () => {
  let injected = false;
  const bg = loadBackground({ timerSeconds: 45, enabled: true }, {
    onStorageGet: (keys) => {
      if (keys === null && !injected) {
        injected = true;
        // Runs right after the migration took its snapshot, before it writes.
        Promise.resolve().then(() => { bg.store.enabled = false; bg.store.timerSeconds = 300; });
      }
    }
  });
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.store.enabled, false, "the user's switch-off was overwritten by the migration");
  assert.equal(bg.store.timerSeconds, 300, "the user's new timer was overwritten by the migration");
});

// ---------------------------------------------------------------------------
// defect 3: setPassLimits writes the limits, THEN removes the held change
// ---------------------------------------------------------------------------
// File: extension/background.js writePassLimits (~line 1627-1644): set(...) followed by
// remove([passLimitPending]). A worker killed (or a remove rejected) between them leaves
// the user's new, stricter limit stored next to the OLD looser pending change, which the
// next local midnight applies: the limit goes off although the user tightened it.
// Fix: remove the pending record first, or write it inside the same set() as null.
test("defect 3: no intermediate storage state of a limit tightening lets a stale pending loosening win at midnight (worker)", async () => {
  const bg = loadBackground(profileWithPendingLoosening());
  const snapshots = [];
  const local = bg.evalIn("chrome").storage.local;
  for (const op of ["set", "remove"]) {
    const original = local[op];
    local[op] = async (...args) => { const r = await original(...args); snapshots.push(JSON.parse(JSON.stringify(bg.store))); return r; };
  }
  const reply = await bg.message({ type: "setPassLimits", passDailyLimit: 2 });
  assert.equal(reply.ok, true);
  const persisted = snapshots.filter((s) => s.passDailyLimit === 2);
  assert.ok(persisted.length > 0, "premise: the tightened limit was written");
  persisted.forEach((s, i) => {
    assert.equal(limitAfter(s, 2 * HOUR), 2, `state #${i} (limit 2 stored, pending ${JSON.stringify(s.passLimitPending)}) resolves to ${limitAfter(s, 2 * HOUR)} after midnight`);
  });
});

// ---------------------------------------------------------------------------
// defect 4: the same ordering in backup import
// ---------------------------------------------------------------------------
// File: extension/backup.js applyImport (~line 600-605): `set(toWrite)` then
// `remove([passLimitPending])`.
test("defect 4: no intermediate storage state of a backup import lets a stale pending loosening win at midnight", async () => {
  const store = profileWithPendingLoosening();
  const snapshots = [];
  const previous = global.chrome;
  global.chrome = recordingChrome(store, snapshots);
  try {
    const file = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings: { passDailyLimit: 2, passCooldownMinutes: 0 } });
    await backup.applyImport(backup.normalizeImported(backup.parseBackup(file)));
  } finally {
    global.chrome = previous;
  }
  const persisted = snapshots.filter((s) => s.passDailyLimit === 2);
  assert.ok(persisted.length > 0, "premise: the imported limit was written");
  persisted.forEach((s, i) => {
    assert.equal(limitAfter(s, 2 * HOUR), 2, `state #${i} (limit 2 stored, pending ${JSON.stringify(s.passLimitPending)}) resolves to ${limitAfter(s, 2 * HOUR)} after midnight`);
  });
});

// ---------------------------------------------------------------------------
// defect 5: editing ONE limit field silently cancels the OTHER field's held change
// ---------------------------------------------------------------------------
// Files: extension/background.js setPassLimits (~line 1693), extension/fitshield-core.js
// resolvePassLimits `explicit` branch (~line 344/356). settings.js savePassLimits says it sends
// only the changed field precisely so the other field's pending change survives
// ("sending both would silently undo a looser daily limit that is waiting for
// midnight"). The worker then substitutes the limit in force for the missing field,
// and `explicit` reads that as "the user re-sent the in-force value: cancel".
// Android (PassLimitChange.request) leaves a field that was not requested alone.
const waitingForLimitOff = () => ({
  schemaVersion: 2,
  passDailyLimit: 4,
  passCooldownMinutes: 60,
  passLimitEnforced: { passDailyLimit: 4, passCooldownMinutes: 60 },
  passLimitPending: { passDailyLimit: 0, passCooldownMinutes: 60, effectiveAt: Date.now() + HOUR }
});

test("defect 5a: setPassLimits with only the cooldown keeps the daily limit's waiting change", async () => {
  const bg = loadBackground(waitingForLimitOff());
  const reply = await bg.message({ type: "setPassLimits", passCooldownMinutes: 90 });
  assert.equal(reply.ok, true);
  assert.equal(reply.effective.passCooldownMinutes, 90, "the stricter cooldown applies now");
  assert.ok(reply.pending, "the daily limit's looser change was dropped from the reply");
  assert.equal(reply.pending.passDailyLimit, 0, "the waiting 'no daily limit' change was altered");
  assert.ok(bg.store.passLimitPending && bg.store.passLimitPending.passDailyLimit === 0, "the stored pending change was cancelled");
});

test("defect 5b: importing a file that carries only the cooldown keeps the daily limit's waiting change", async () => {
  const store = waitingForLimitOff();
  const previous = global.chrome;
  global.chrome = recordingChrome(store, []);
  try {
    const file = JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings: { passCooldownMinutes: 90 } });
    await backup.applyImport(backup.normalizeImported(backup.parseBackup(file)));
  } finally {
    global.chrome = previous;
  }
  assert.ok(store.passLimitPending, "the daily limit's looser change was dropped by an import that never mentioned it");
  assert.equal(store.passLimitPending.passDailyLimit, 0);
});

// ---------------------------------------------------------------------------
// defect 6: a rejected write leaves the settings checkbox contradicting storage
// ---------------------------------------------------------------------------
// File: extension/settings.js saveSettings (~line 772) and its callers (954-964, 937-952):
// `await chrome.storage.local.set(...)` rejects, the handler rejects (an unhandled
// rejection in the browser), loadBlocklist() never runs, and the control keeps the
// state the user clicked while storage (and the worker) still hold the old one.
test("defect 6: when storage rejects the write the group switch goes back to what is stored", async () => {
  let armed = false;
  const base = { schemaVersion: 2, deliverySitesEnabled: true };
  const store = new Proxy(base, { set(target, key, value) { if (armed) throw new Error("QUOTA_BYTES"); target[key] = value; return true; } });
  const doc = renderSettings(store, undefined);
  const input = doc.getById("deliverySitesEnabled");
  assert.ok(input, "premise: the switch exists");
  assert.ok(await waitFor(() => input.checked === true), "premise: the page rendered the stored 'on' state");

  armed = true;
  input.checked = false;
  let rejected = null;
  try {
    await Promise.all((input._listeners.change || []).map((fn) => fn({ target: input })));
  } catch (error) {
    rejected = error;
  }
  await sleep(50);
  assert.equal(base.deliverySitesEnabled, true, "premise: nothing was written");
  assert.equal(rejected, null, "the change handler rejected (unhandled rejection) instead of reporting the failed save");
  assert.equal(input.checked, true, "the switch shows OFF while storage and the worker still say ON");
});

// ---------------------------------------------------------------------------
// defect 7: Android timer / unlock / schedule inputs keep text that was not stored
// ---------------------------------------------------------------------------
// File: android/app/src/main/assets/web/app.js renderTiming save (~line 335) and the
// appUnlockMinutes handler (~line 955): the value is clamped before it is stored, but
// the input is never rewritten, so the screen shows 5000 while 900 is in force.
// The pass-limit inputs just below (line ~946) do it right (`$(key).value = value`).
function androidApp(stored) {
  const storage = makeStorage(stored);
  const fitshield = {
    storage,
    blocking: { isEnabled: async () => true, flags: async (spec) => ({ ...spec }), enable: async () => {}, disable: async () => {}, rulesVersion: async () => "1.0" },
    stats: { get: async () => ({ blockedVisits: 0, blockedByApp: {} }) },
    theme: { getMode: async () => "dark", setMode: async () => {} },
    recipes: { loadEntries: async () => [] },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: {
      available: true, accessibilityEnabled: async () => true, overlayEnabled: async () => true, packageCount: async () => 10,
      list: async () => [], openSettings() {}, openOverlaySettings() {}, consentGiven: async () => true, recordConsent: async () => {}
    }
  };
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield });
  return { page, storage };
}

test("defect 7: the Android timer, unlock-minutes and schedule inputs show the value that was actually stored", async () => {
  const { page, storage } = androidApp({ androidWelcomed: true });
  await page.settle();
  const change = async (id, value) => { const el = page.$(id); el.value = value; el.dispatch("change"); await page.settle(); return el; };

  const timer = await change("timerSeconds", "5000");
  assert.equal(storage.data.timerSeconds, 900, "premise: the stored value is clamped to 900");
  assert.equal(String(timer.value), "900", `timer input still reads ${JSON.stringify(timer.value)}`);

  const low = await change("timerSeconds", "5");
  assert.equal(storage.data.timerSeconds, 10, "premise: clamped up to 10");
  assert.equal(String(low.value), "10", `timer input still reads ${JSON.stringify(low.value)}`);

  const unlock = await change("appUnlockMinutes", "9999");
  assert.equal(storage.data.appUnlockMinutes, 240, "premise: clamped to 240");
  assert.equal(String(unlock.value), "240", `unlock input still reads ${JSON.stringify(unlock.value)}`);

  const start = await change("scheduleStart", "");
  assert.equal(storage.data.scheduleStart, "18:00", "premise: an emptied time falls back to 18:00");
  assert.equal(start.value, "18:00", "the emptied time input shows nothing while 18:00 is in force");
});

// ---------------------------------------------------------------------------
// defect 8: storageClear stops the keep-alive service before knowing the reset landed
// ---------------------------------------------------------------------------
// File: android/app/src/main/java/com/usha/fitshield/WebAppBridge.kt storageClear (~line 205-222).
// `AppBlockKeepAliveService.stop(context)` runs whether or not commit() succeeded. When
// the commit fails the preference still says keepAliveEnabled=true (so the switch shows
// on and reconcileKeepAlive restarts it only at the next app open) while the service
// has been killed, and the page is told the reset did not complete.
// Not reachable from LogicTests.kt (it needs SharedPreferences and a Service): the guard
// belongs in androidTest/BridgeResultTest.kt as "storageClear with a failing commit leaves the service running".
test("defect 8: storageClear stops the keep-alive service only after the reset was committed", () => {
  const src = kt("WebAppBridge.kt");
  const body = /fun storageClear\(\)[\s\S]*?\n    }\n/.exec(src)[0];
  const stopAt = body.indexOf("AppBlockKeepAliveService.stop");
  assert.ok(stopAt > 0, "premise: storageClear stops the service");
  const guard = /if\s*\(\s*written\s*\)[^\n]*\n?[^\n]*AppBlockKeepAliveService\.stop|written\s*&&\s*runCatching\s*\{\s*AppBlockKeepAliveService\.stop|if\s*\(\s*written\s*\)\s*\{[^}]*AppBlockKeepAliveService\.stop/;
  assert.match(body, guard, "the service is stopped unconditionally, even when the commit that erased keepAliveEnabled failed");
});

// ---------------------------------------------------------------------------
// defect 9: statistics the app imports cannot be cleared by "Reset statistics"
// ---------------------------------------------------------------------------
// File: android/app/src/main/assets/web/app.js renderReset STATS list (~line 608).
// SettingsSchema.kt accepts the extension's `stats` (per-day history) and `legacy` from
// a backup and BackupExport re-exports them, but neither the STATS nor the SETTINGS list
// removes them: only the factory reset reaches them, and the confirm text for
// "Reset statistics" promises it removes the counts.
test("defect 9: every statistics key the Android import accepts is removed by Reset statistics or Reset settings", () => {
  const schema = kt("SettingsSchema.kt");
  const table = [...schema.matchAll(/^\s*"(\w+)" to /gm)].map((m) => m[1]);
  const app = read(path.join(WEB, "app.js"));
  const list = (name) => JSON.parse(new RegExp(`const ${name} = (\\[.*?\\]);`).exec(app)[1]);
  const covered = new Set([...list("STATS"), ...list("SETTINGS")]);
  const statistics = ["stats", "legacy", "blockedVisits", "blockedByApp", "blockedByDomain", "blockedByCategory", "blockedByCountry", "recipesChosen", "caloriesAvoided"];
  statistics.forEach((key) => assert.ok(table.includes(key), `premise: import accepts ${key}`));
  const orphaned = statistics.filter((key) => !covered.has(key));
  assert.deepEqual(orphaned, [], `imported but unreachable by any partial reset: ${orphaned.join(", ")}`);
});
