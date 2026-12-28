"use strict";

// legacy.* is where migration parks data the current build cannot use (refused
// custom sites, old passes, old calories). Importing a file that has no
// `legacy` key but one refused custom site now synthesizes legacy.customSites
// and writes it over the whole `legacy` object of the profile.

const test = require("node:test");
const assert = require("node:assert/strict");

const store = {
  legacy: { customSites: ["profile-only entry"], caloriesAvoided: 1234 }
};
const pick = (keys) =>
  Object.fromEntries((keys == null ? Object.keys(store) : [].concat(keys))
    .filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => pick(keys),
      set: async (values) => { Object.assign(store, structuredClone(values)); },
      remove: async (keys) => { [].concat(keys).forEach((key) => delete store[key]); }
    }
  }
};

const backup = require("../extension/backup.js");

test("a restore keeps what the profile had preserved under legacy", async () => {
  const file = JSON.stringify({
    type: "fitshield-settings-backup",
    settings: { customSites: ["example.com", "file-only entry"] }
  });
  await backup.applyImport(backup.normalizeImported(backup.parseBackup(file)));

  assert.equal(store.legacy.caloriesAvoided, 1234);
  assert.ok(store.legacy.customSites.includes("profile-only entry"),
    `profile's preserved site is gone: ${JSON.stringify(store.legacy)}`);
  assert.ok(store.legacy.customSites.includes("file-only entry"));
});
