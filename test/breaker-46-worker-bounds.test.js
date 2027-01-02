"use strict";
/**
 * The limits of the breaker-46 fixes: the redo after a refresh is bounded even
 * when time keeps overtaking it, and a browser restart ends tab-bound passes only.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");

const MIN = 60 * 1000;

test("breaker-46: a schedule that flips during every refresh is redone twice, then left to an immediate alarm", async () => {
  const opens = new Date(2026, 5, 10, 12, 0, 0).getTime();
  const clock = { now: opens - MIN };
  let refreshes = 0;
  let flipping = false;
  const bg = loadBackground(
    { schemaVersion: 2, schedule: { mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "12:00", end: "13:00" }], until: null } },
    {
      onStorageGet: (keys) => {
        if (flipping && Array.isArray(keys) && keys.length === 1 && keys[0] === "repeatHistory") {
          refreshes += 1;
          // Jump to the other side of the 12:00 opening, mid-refresh, every time.
          clock.now = clock.now < opens ? opens + MIN : opens - MIN;
        }
      }
    }
  );
  bg.context.Date = class extends Date {
    constructor(...a) { super(...(a.length ? a : [clock.now])); }
    static now() { return clock.now; }
  };
  await bg.evalIn("queueRefreshBlockingState()");

  flipping = true;
  await bg.evalIn("queueRefreshBlockingState()");

  assert.equal(refreshes, 3, "one refresh and two redos");
  assert.equal(bg.alarms().scheduleBoundaryReached.when, clock.now, "an immediate refresh stays armed");
});

test("breaker-46: a browser restart keeps live passes that are not bound to a tab", async () => {
  const now = Date.now();
  const base = { createdAt: now - MIN, expiresAt: now + 9 * MIN, maxDurationMs: 10 * MIN };
  const bg = loadBackground({
    schemaVersion: 2,
    passes: [
      { ...base, id: "tab", preset: "tab", scope: "site", target: "doordash.com", tabId: 1 },
      { ...base, id: "site", preset: "site10", scope: "site", target: "mcdonalds.com", tabId: null }
    ]
  });
  bg.listeners.startup();
  await bg.evalIn("refreshChain");
  assert.deepEqual(Array.from(bg.store.passes, (p) => p.id), ["site"]);
});
