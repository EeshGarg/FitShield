"use strict";

/**
 * A custom site saved before its suffix was refused ("com.zm", "co.uk") is the
 * user's data: it stays in storage through every rewrite, is marked tooBroad for
 * the pages, can be switched off or removed, and never becomes a blocking rule.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const { loadBackground } = require("./helpers/background-harness.js");

const plain = (v) => JSON.parse(JSON.stringify(v));
const page = { id: "test", url: "chrome-extension://test/settings.html", frameId: 0 };
const BROAD = ["com.zm", "co.uk"];
const seed = () => ({
  schemaVersion: core.SCHEMA_VERSION,
  deliverySitesEnabled: false,
  fastFoodSitesEnabled: false,
  customSites: [{ domain: "com.zm", enabled: true }, "co.uk", { domain: "kfc.com", enabled: true }]
});
const domains = (sites) => sites.map((s) => (typeof s === "string" ? s : s.domain));
const assertKept = (sites, when) => BROAD.forEach((d) => assert.ok(domains(sites).includes(d), `${d} lost after ${when}`));

function assertNoBroadRule(bg) {
  const rules = JSON.stringify(bg.rules());
  assert.ok(rules.includes("kfc.com"), "the ordinary custom site is still blocked");
  BROAD.forEach((d) => assert.ok(!rules.includes(d), `a rule was built for ${d}`));
}

test("normalizing marks a stored suffix and keeps it", () => {
  assert.deepEqual(core.normalizeCustomSites(seed().customSites, true), [
    { domain: "com.zm", enabled: true, tooBroad: true },
    { domain: "co.uk", enabled: true, tooBroad: true },
    { domain: "kfc.com", enabled: true }
  ]);
  // Without the flag (typed input) a suffix is still refused.
  assert.deepEqual(core.normalizeCustomSites(seed().customSites), [{ domain: "kfc.com", enabled: true }]);
  assert.deepEqual(core.readSettings(seed()).customSites, core.normalizeCustomSites(seed().customSites, true));
});

test("add, toggle and remove keep the other suffix entries and build no rule for them", async () => {
  const bg = loadBackground(seed());
  const send = (payload) => bg.message(payload, page);
  const step = async (payload) => {
    const reply = await send(payload);
    assert.equal(reply.ok, true, `${JSON.stringify(payload)} -> ${JSON.stringify(reply)}`);
    await bg.changeStorage({ customSites: bg.store.customSites });
    assertKept(bg.store.customSites, payload.type);
    assertNoBroadRule(bg);
  };

  await step({ type: "addCustomSite", domain: "new.fixture.test" });
  await step({ type: "setCustomSiteEnabled", domain: "kfc.com", enabled: true });
  await step({ type: "setCustomSiteEnabled", domain: "com.zm", enabled: false });
  await step({ type: "setCustomSiteEnabled", domain: "com.zm", enabled: true });
  await step({ type: "removeCustomSite", domain: "new.fixture.test" });

  // Adding the suffix is still refused, and does not switch the stored entry.
  assert.equal((await send({ type: "addCustomSite", domain: "com.zm" })).error, "public-suffix");
  assert.equal((await send({ type: "addCustomSite", domain: "com.au" })).error, "public-suffix");
  assertKept(bg.store.customSites, "refused add");

  // The user can still delete their own entry.
  assert.equal((await send({ type: "removeCustomSite", domain: "com.zm" })).ok, true);
  assert.deepEqual(plain(domains(bg.store.customSites)), ["co.uk", "kfc.com"]);
});

test("Settings receives the kept entries from the worker", async () => {
  const bg = loadBackground(seed());
  const state = await bg.message({ type: "getBlockState" }, page);
  assertKept(state.customSites, "getBlockState");
});

test("an extension update keeps suffix entries", async () => {
  const bg = loadBackground(seed());
  await bg.listeners.installed({ reason: "update", previousVersion: "1.0.0" });
  assertKept(bg.store.customSites, "onInstalled");
  assertNoBroadRule(bg);
});

test("diagnostics says a host under a stored suffix is too broad, not blocked", async () => {
  const bg = loadBackground(seed());
  const reply = await bg.message({ type: "getDiagnostics", domain: "shop.com.zm" }, page);
  assert.equal(reply.test.blocked, false, JSON.stringify(reply.test));
  assert.equal(reply.test.reason, "public-suffix");
});

test("a backup round-trip keeps suffix entries", async () => {
  let store = seed();
  global.chrome = {
    runtime: { getManifest: () => ({ version: "1.0.1" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return plain(store);
          return plain(Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]])));
        },
        set: async (values) => { Object.assign(store, plain(values)); },
        remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); }
      }
    }
  };
  try {
    const text = JSON.stringify(await backup.collectBackup());
    store = {};
    await backup.importFromText(text);
    assertKept(store.customSites, "backup import");
    assert.ok(domains(store.customSites).includes("kfc.com"));
  } finally {
    delete global.chrome;
  }
});
