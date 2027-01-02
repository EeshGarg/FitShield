"use strict";

// Breaker round 57. What happens to an update when storage refuses writes (full
// quota, I/O fault). onInstalled fires once per update, so anything it skips is
// only recovered if something else does it later.

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const settle = (bg) => bg.evalIn("refreshChain").catch(() => {});

function refuseWrites(bg) {
  bg.context.chrome.storage.local.set = async () => {
    throw new Error("QUOTA_BYTES quota exceeded");
  };
}

async function quietly(task) {
  const realError = console.error;
  console.error = () => {};
  try {
    return await task();
  } finally {
    console.error = realError;
  }
}

// The install branch opens welcome.html even when its version stamp is refused.
test("the What's-new page opens after an update even when the version stamp cannot be saved", async () => {
  const bg = loadBackground({ schemaVersion: core.SCHEMA_VERSION, lastSeenVersion: "0.40" });
  refuseWrites(bg);

  await quietly(async () => {
    await bg.listeners.installed({ reason: "update" });
    await settle(bg);
  });

  const pages = bg.createdTabs().map((tab) => String(tab.url));
  assert.ok(pages.some((url) => url.endsWith("whats-new.html")), `opened: ${JSON.stringify(pages)}`);
});

// changelog/1.0.2.md: "FitShield still installs or refreshes its blocking rules
// and tries to save them again on the next start."
test("settings refused during an update are saved on the next start", async () => {
  const profile = {
    schemaVersion: core.SCHEMA_VERSION,
    customSites: [{ domain: "kept.example" }, { domain: "192.168.1.20" }]
  };
  const first = loadBackground(profile);
  refuseWrites(first);

  await quietly(async () => {
    await first.listeners.installed({ reason: "update" });
    await settle(first);
  });

  // A browser restart: new worker, same storage, writes working again.
  const second = loadBackground(first.store);
  await second.listeners.startup();
  await settle(second);

  assert.ok(second.store.legacy, "the set-aside custom site was never written to legacy.customSites");
  assert.equal(typeof second.store.enabled, "boolean", "the seeded settings were never written");
});
