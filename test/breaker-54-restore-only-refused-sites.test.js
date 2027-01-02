"use strict";

// Breaker round 54. A backup whose ONLY setting is a custom-site list this build
// refuses entirely holds nothing that can be restored. The settings page must say
// so and leave the profile, including its passes and preserved data, as it was.

const test = require("node:test");
const assert = require("node:assert/strict");

const backup = require("../extension/backup.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const EN = require("../extension/_locales/en/messages.json");

const file = JSON.stringify({
  _type: "fitshield-settings-backup",
  schema: 2,
  settings: { customSites: ["intranet"] }
});

test("a list with every entry refused counts as nothing restorable", () => {
  const settings = backup.normalizeImported(backup.parseBackup(file));
  assert.equal(backup.restoredCount(settings), 0);
  assert.equal("customSites" in settings, false, "the profile's own list must not be replaced");
});

test("importing it changes no profile data and says nothing was restored", async () => {
  const store = {
    uiLanguage: "en",
    timerSeconds: 30,
    customSites: [{ domain: "example.com", enabled: true }],
    legacy: { customSites: ["older-entry"], caloriesAvoided: 12 },
    passes: [{ id: "active", expiresAt: Date.now() + 60000 }],
    pendingAlternatives: [{ id: "did-you-make-it" }]
  };
  const doc = renderSettings(store, undefined);
  assert.ok(await waitFor(() => doc.getById("timerDisplay").textContent === "30s"), "settings rendered");
  const before = structuredClone(store);

  const input = doc.getById("importSettingsInput");
  input.files = [{ text: async () => file }];
  await Promise.all((input._listeners.change || []).map((fn) => fn({})));

  assert.equal(doc.getById("backupNotice").textContent, EN.importNothingRestored.message);
  assert.deepEqual(store, before);
});
