"use strict";
/**
 * Breaker round 45: a custom blocked site saved by an older build meets the
 * current upgrade path.
 *
 * 0.53 stored whatever `new URL()` accepted (IP addresses, single-label
 * intranet hosts, underscore hosts) and had no list cap. migrateV1toV2 keeps
 * those entries, then onInstalled("update") writes readSettings().customSites
 * back, which holds only what the current parser accepts, capped. The saved
 * entries are gone from storage with no copy under `legacy`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { loadBackground } = require("./helpers/background-harness.js");
const core = require(path.join(__dirname, "..", "extension", "fitshield-core.js"));

const quiet = async (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

// Every domain still findable anywhere in the profile.
const retained = (store) =>
  JSON.stringify([store.customSites, store.legacy && store.legacy.customSites]);

async function upgrade(customSites) {
  const bg = loadBackground({ customSites, enabled: true });
  await quiet(() => bg.listeners.installed({ reason: "update" }));
  assert.equal(bg.store.schemaVersion, core.SCHEMA_VERSION, "the upgrade ran");
  return bg;
}

test("upgrade keeps custom sites an older build accepted but the current parser refuses", async () => {
  const saved = ["192.168.1.10", "intranet", "my_shop.example.com"];
  const bg = await upgrade([...saved, "pizza.com"].map((domain) => ({ domain, enabled: true })));

  const lost = saved.filter((domain) => !retained(bg.store).includes(`"${domain}"`));
  assert.deepEqual(lost, [], "saved custom sites erased by the update");
});

test("upgrade keeps custom sites past the current list cap", async () => {
  const saved = Array.from({ length: core.MAX_CUSTOM_SITES + 3 }, (_, i) => `shop${i}.com`);
  const bg = await upgrade(saved.map((domain) => ({ domain, enabled: true })));

  const kept = retained(bg.store);
  assert.deepEqual(saved.filter((domain) => !kept.includes(`"${domain}"`)), [], "entries over the cap erased by the update");
});
