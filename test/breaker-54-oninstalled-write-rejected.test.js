"use strict";

// Breaker round 54. onInstalled seeds missing defaults and then refreshes the
// rules inside one try block, so a refused seed write also skips the refresh.
// On a fresh install that leaves no rules at all; after an update it leaves the
// previous version's rules and no newly armed alarms.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

for (const reason of ["install", "update"]) {
  test(`rules are installed on ${reason} even when the seed write is refused`, async () => {
    // Current schema, so the migration writes nothing and the seed is what is refused.
    const bg = loadBackground({ schemaVersion: require("../extension/fitshield-core.js").SCHEMA_VERSION });
    bg.context.chrome.storage.local.set = async () => {
      throw new Error("QUOTA_BYTES quota exceeded");
    };
    const realError = console.error;
    console.error = () => {};
    try {
      await bg.listeners.installed({ reason });
      await bg.evalIn("refreshChain").catch(() => {});
    } finally {
      console.error = realError;
    }

    assert.ok(bg.rules().length > 0, "no blocking rules were installed");
  });
}
