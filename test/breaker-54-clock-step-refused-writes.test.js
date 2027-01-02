"use strict";

// Breaker round 54. A backward clock step revokes active passes. When storage
// refuses the write that records the revocation, the pass is still stored, so
// the worker has to remember the revocation itself: the site is blocked at once,
// stays blocked after the clock catches up, and the stored pass is removed once
// writes succeed again.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

test("a pass revoked by a clock step stays revoked while storage refuses writes", async () => {
  const now = Date.now();
  const pass = Core.createPass({ presetId: "site10", target: "doordash.com", minutes: 60, now: now - 60000 });
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, passes: [pass], clockHighWater: now - 60000 });
  const blocked = () => bg.rules().some((rule) => (rule.condition.requestDomains || []).includes("doordash.com"));
  const refresh = () => bg.evalIn("queueRefreshBlockingState()");

  await refresh();
  assert.equal(blocked(), false, "setup: the live pass leaves the site open");

  // The high-water mark an hour ahead is what a clock set back by an hour looks like.
  bg.store.clockHighWater = now + 3600000;
  const local = bg.context.chrome.storage.local;
  const { set } = local;
  local.set = async () => {
    throw new Error("IO error: No space left on device");
  };

  const realError = console.error;
  console.error = () => {};
  try {
    await refresh();
    assert.equal(blocked(), true, "the clock stepped back, yet the pass still holds the site open");
    assert.equal(bg.store.passes.length, 1, "setup: the refused write left the pass stored");

    // The clock catches up: nothing stored says the pass was revoked.
    bg.store.clockHighWater = now;
    await refresh();
    assert.equal(blocked(), true, "the revoked pass came back once the clock caught up");
  } finally {
    console.error = realError;
  }

  local.set = set;
  await refresh();
  assert.equal(blocked(), true);
  assert.deepEqual(bg.store.passes, [], "the revoked pass is removed once storage accepts writes");
});
