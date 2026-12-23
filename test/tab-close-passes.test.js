"use strict";
/**
 * Closing a tab ends its tab-scoped passes ON THE PASS CHAIN.
 *
 * Every writer of `passes` (grantPass, revokeAllPasses, the expiry prune) runs
 * through `queuePassUpdate`, because each is a read-modify-write of one list.
 * The tabs.onRemoved handler was the one exception: it read the list, filtered
 * out the closed tab's passes and wrote it back on its own. A tab closing while
 * a grant or "End all passes" was in flight wrote back a list read before that
 * change, so a pass just granted in another tab was dropped (that tab was
 * blocked again on the page it had just been let through to), or a revoked pass
 * came back.
 *
 * Writes of `passes` are held and released by the test, so the overlap is
 * produced on purpose rather than left to timing.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

const plain = (value) => JSON.parse(JSON.stringify(value || []));

// Hold every write of `passes` until the test releases it, so the overlap the
// handler has to survive is produced on purpose instead of left to timing.
async function gatedWorker(initialStore) {
  const bg = loadBackground(initialStore);
  await bg.context.queueRefreshBlockingState();
  bg.evalIn(`(() => {
    const write = chrome.storage.local.set;
    globalThis.__passWrites = [];
    chrome.storage.local.set = (obj) => (globalThis.__gateOpen || !("passes" in obj))
      ? write(obj)
      : new Promise((resolve) => globalThis.__passWrites.push(() => write(obj).then(resolve)));
  })()`);
  bg.evalIn("globalThis.__gateOpen = true");
  return bg;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function heldWrites(bg, count) {
  for (let i = 0; i < 200 && bg.evalIn("__passWrites.length") < count; i += 1) {
    await tick();
  }
  return bg.evalIn("__passWrites.length");
}

// Release held writes one at a time, in the order they were made, until none
// are left (a released write can let a queued writer make the next one).
async function releaseAll(bg) {
  for (let i = 0; i < 20; i += 1) {
    await tick();
    if (bg.evalIn("__passWrites.length") === 0) {
      continue;
    }
    await bg.evalIn("__passWrites.shift()()");
  }
  bg.evalIn("globalThis.__gateOpen = true");
}

test("closing a tab while another tab is granted a pass keeps the new pass", async () => {
  const bg = await gatedWorker();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "tab", tabId: 1 });
  assert.equal(plain(bg.store.passes).length, 1, "precondition: tab 1 holds a tab-scoped pass");

  bg.evalIn("globalThis.__gateOpen = false");
  const grant = bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  assert.equal(await heldWrites(bg, 1), 1, "the grant is writing its list");

  // Tab 1 closes now: after the grant read the list, before its write landed.
  bg.listeners.tabRemoved(1);
  await releaseAll(bg);
  const result = await grant;

  assert.equal(result.granted, true);
  const targets = plain(bg.store.passes).map((pass) => pass.target);
  assert.deepEqual(targets, ["kfc.com"], "the closed tab's pass is gone and the new grant is kept");
});

test("closing a tab while all passes are being ended does not bring any back", async () => {
  const bg = await gatedWorker();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "tab", tabId: 1 });
  await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  assert.equal(plain(bg.store.passes).length, 2, "precondition: two passes");

  bg.evalIn("globalThis.__gateOpen = false");
  const revoke = bg.message({ type: "revokeAllPasses" });
  assert.equal(await heldWrites(bg, 1), 1, "End all passes is writing its list");

  bg.listeners.tabRemoved(1);
  await releaseAll(bg);
  await revoke;

  assert.deepEqual(plain(bg.store.passes), [], "End all passes must stay ended");
});

test("closing a tab with no tab-scoped pass writes nothing", async () => {
  const bg = await gatedWorker();
  await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  const before = JSON.stringify(bg.store.passes);

  bg.evalIn("globalThis.__gateOpen = false");
  bg.listeners.tabRemoved(7);
  assert.equal(await heldWrites(bg, 1), 0, "no write is made for a tab with no pass");
  await releaseAll(bg);

  assert.equal(JSON.stringify(bg.store.passes), before);
});
