"use strict";

// Breaker round 54. A storage write that is refused (disk full, IO error) must
// not stop the worker updating its rules: refreshBlockingState already says so
// for repeat history. The clock high-water write (observeClock, reached from
// getSettingsObservingClock) is not guarded, so when a pass runs out while writes
// are refused, the refresh rejects before any rule is written and the site the
// pass covered stays open for as long as the writes keep failing.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const blocks = (bg, host) => bg.rules().some((rule) => (rule.condition.requestDomains || []).includes(host));

test("an expired pass is re-blocked even when storage refuses writes", async () => {
  const pass = Core.createPass({ presetId: "site10", target: "doordash.com", minutes: 10, now: Date.now() });
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, passes: [pass] });
  await bg.evalIn("queueRefreshBlockingState()");
  assert.equal(blocks(bg, "doordash.com"), false, "setup: the live pass leaves the site open");
  assert.equal(blocks(bg, "ubereats.com"), true, "setup: other sites are blocked");

  // Eleven minutes later: the pass is over and every write is refused.
  bg.store.passes = [{ ...pass, createdAt: Date.now() - 660000, expiresAt: Date.now() - 60000 }];
  bg.store.clockHighWater = Date.now() - 660000;
  bg.context.chrome.storage.local.set = async () => {
    throw new Error("IO error: No space left on device");
  };

  bg.listeners.alarm({ name: bg.evalIn("PASS_ALARM") });
  await bg.evalIn("refreshChain").catch(() => {});

  assert.equal(blocks(bg, "doordash.com"), true, "the pass expired, yet the site is still not blocked");
});
