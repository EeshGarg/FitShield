"use strict";
/**
 * Breaker round 39: tabs.onRemoved rewrites `passes` outside the pass chain.
 * It reads the list, then writes its filtered copy later; anything written in
 * between (End all passes, a new grant) is overwritten by that stale copy.
 * The interleaving is modelled by holding the reply to the listener's read.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pass(id, target, tabId) {
  const now = Date.now();
  return { id, preset: tabId === null ? "site30" : "tab", scope: "site", target, createdAt: now, expiresAt: now + 30 * 60000, maxDurationMs: 30 * 60000, tabId };
}

async function boot(passes) {
  const bg = loadBackground({ schemaVersion: 2, passes }, { openTabs: [{ id: 1 }, { id: 7 }] });
  await bg.message({ type: "getBlockState" });
  await sleep(200);
  return bg;
}

// The next storage read is taken now but delivered only on release().
function holdNextRead(bg) {
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  let release;
  const gate = new Promise((r) => { release = r; });
  local.get = (keys) => {
    local.get = real;
    const snapshot = real(keys);
    return gate.then(() => snapshot);
  };
  return release;
}

test("breaker-39: a tab closing while 'End all passes' runs must not bring passes back", async () => {
  const bg = await boot([pass("a", "doordash.com", 7), pass("b", "ubereats.com", null)]);
  assert.equal(bg.store.passes.length, 2, "premise: both passes live");
  const release = holdNextRead(bg);
  bg.listeners.tabRemoved(7);
  const pending = bg.message({ type: "revokeAllPasses" });
  await sleep(150); // a serialised fix queues this behind the held read, so release before awaiting
  release();
  const reply = await pending;
  assert.equal(reply.ok, true);
  await sleep(300);
  assert.deepEqual(Array.from(bg.store.passes, (p) => p.target), [], "ended passes are back");
});

test("breaker-39: a tab closing while a pass is granted must not erase the new pass", async () => {
  const bg = await boot([pass("a", "ubereats.com", 7)]);
  const release = holdNextRead(bg);
  bg.listeners.tabRemoved(7);
  const pending = bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  await sleep(150); // a serialised fix queues this behind the held read, so release before awaiting
  release();
  const reply = await pending;
  assert.equal(reply.granted, true, JSON.stringify(reply));
  await sleep(300);
  assert.ok(bg.store.passes.some((p) => p.target === "doordash.com"), "granted pass was erased: " + JSON.stringify(bg.store.passes));
});
