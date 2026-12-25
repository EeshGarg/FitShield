"use strict";
// Polls `predicate` until it is truthy or `timeout` ms pass. Resolves true when it
// held, false on timeout; callers assert on their real condition afterwards so a
// timeout reports the behaviour that failed, not "waitFor timed out". Replaces
// fixed sleeps: fast when the machine is idle, still correct when it is loaded.
// Uses the real timers captured at load, so tests that stub globals are unaffected.
const realSetTimeout = global.setTimeout;
async function waitFor(predicate, { timeout = 5000, interval = 25 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => realSetTimeout(r, interval));
  }
}
module.exports = { waitFor };
