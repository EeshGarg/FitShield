"use strict";

// Breaker round 63 finding: a setSettings removal of a pass limit key released
// the limit at once when `passLimitEnforced` was missing or malformed. The
// removal is a loosening, so the limit holds until the next local midnight.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const SETTINGS = { id: "test", url: "chrome-extension://test/settings.html", frameId: 0 };

async function removeAndRead(limits, remove) {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, ...limits });
  bg.context.console = { log() {}, warn() {}, error() {} };
  await bg.evalIn("ensureMigrated()");
  // Put the record back as the case wants it: the boot reconcile repairs it.
  delete bg.store.passLimitEnforced;
  Object.assign(bg.store, limits);
  const reply = await bg.message({ type: "setSettings", remove }, SETTINGS);
  assert.equal(reply.ok, true);
  const stored = { ...bg.store };
  const state = await bg.message({ type: "getBlockState" }, SETTINGS);
  return { stored, state };
}

for (const [name, enforced] of [
  ["missing", undefined],
  ["a string", "junk"],
  ["a pair of strings", { passDailyLimit: "2", passCooldownMinutes: "30" }],
  ["null", null]
]) {
  for (const remove of [["passDailyLimit"], ["passCooldownMinutes"], ["passDailyLimit", "passCooldownMinutes"]]) {
    test(`removing ${remove} keeps the limits in force when passLimitEnforced is ${name}`, async () => {
      const limits = { passDailyLimit: 2, passCooldownMinutes: 30 };
      if (enforced !== undefined) limits.passLimitEnforced = enforced;
      const { stored, state } = await removeAndRead(limits, remove);

      assert.deepEqual({ ...stored.passLimitEnforced }, { passDailyLimit: 2, passCooldownMinutes: 30 });
      assert.equal(state.passDailyLimit, 2);
      assert.equal(state.passCooldownMinutes, 30);
    });
  }
}

test("a well-formed passLimitEnforced is left as it was and still holds", async () => {
  const enforced = { passDailyLimit: 2, passCooldownMinutes: 30 };
  const { stored, state } = await removeAndRead(
    { ...enforced, passLimitEnforced: enforced }, ["passDailyLimit"]);

  assert.equal("passDailyLimit" in stored, false, "the value itself is removed");
  assert.deepEqual({ ...stored.passLimitEnforced }, enforced);
  assert.equal(state.passDailyLimit, 2);
});

test("removing other settings writes no limit record", async () => {
  const { stored } = await removeAndRead({ passDailyLimit: 2 }, ["passes"]);

  assert.equal("passLimitEnforced" in stored, false);
  assert.equal(stored.passDailyLimit, 2);
});
