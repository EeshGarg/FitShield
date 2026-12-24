"use strict";
/**
 * Choosing, showing and dismissing alternatives must not lose each other.
 *
 * `pendingAlternatives` (the "did you make it?" queue), `recentAlternatives`
 * and `dismissedAlternatives` are read-modify-writes of one list each, like the
 * stats counters, but ran outside any queue. Two block pages choosing an
 * alternative at the same moment both read the old pending list; the second
 * write dropped the first choice, and its "did you make it?" question was never
 * asked, the one confirmation the savings estimate is built on.
 *
 * Writes of the list under test are held and released by the test, so the
 * overlap is produced on purpose rather than left to timing.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

const plain = (value) => JSON.parse(JSON.stringify(value || []));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function gatedWorker(key, initialStore) {
  const bg = loadBackground(initialStore);
  await bg.context.queueRefreshBlockingState();
  bg.evalIn(`(() => {
    const write = chrome.storage.local.set;
    globalThis.__held = [];
    globalThis.__gateOpen = false;
    chrome.storage.local.set = (obj) => (globalThis.__gateOpen || !(${JSON.stringify(key)} in obj))
      ? write(obj)
      : new Promise((resolve) => globalThis.__held.push(() => write(obj).then(resolve)));
  })()`);
  return bg;
}

async function releaseAll(bg) {
  for (let i = 0; i < 40; i += 1) {
    await tick();
    if (bg.evalIn("__held.length") > 0) {
      await bg.evalIn("__held.shift()()");
    }
  }
  bg.evalIn("globalThis.__gateOpen = true");
}

test("two alternatives chosen at the same moment both wait for 'did you make it?'", async () => {
  const bg = await gatedWorker("pendingAlternatives");

  const both = Promise.all([
    bg.message({ type: "recordAlternativeSelected", id: "naan-pizza" }),
    bg.message({ type: "recordAlternativeSelected", id: "egg-fried-rice" })
  ]);
  await releaseAll(bg);
  await both;

  const ids = plain(bg.store.pendingAlternatives).map((item) => item.id).sort();
  assert.deepEqual(ids, ["egg-fried-rice", "naan-pizza"]);
  assert.equal(bg.store.stats.totals.alternativesSelected, 2, "and both choices are counted");
});

test("confirming one choice while another is being chosen keeps the other", async () => {
  const now = Date.now();
  const bg = await gatedWorker("pendingAlternatives", {
    pendingAlternatives: [{ id: "naan-pizza", at: now - 60 * 1000 }]
  });

  const both = Promise.all([
    bg.message({ type: "markAlternativeMade", id: "naan-pizza" }),
    bg.message({ type: "recordAlternativeSelected", id: "egg-fried-rice" })
  ]);
  await releaseAll(bg);
  await both;

  assert.deepEqual(plain(bg.store.pendingAlternatives).map((item) => item.id), ["egg-fried-rice"]);
});

test("two alternatives shown at the same moment are both remembered as recent", async () => {
  const bg = await gatedWorker("recentAlternatives");

  const both = Promise.all([
    bg.message({ type: "recordAlternativeShown", id: "naan-pizza" }),
    bg.message({ type: "recordAlternativeShown", id: "egg-fried-rice" })
  ]);
  await releaseAll(bg);
  await both;

  assert.deepEqual(plain(bg.store.recentAlternatives).sort(), ["egg-fried-rice", "naan-pizza"]);
  assert.equal(bg.store.stats.totals.alternativesViewed, 2);
});

test("two alternatives dismissed at the same moment both stay dismissed", async () => {
  const bg = await gatedWorker("dismissedAlternatives");

  const both = Promise.all([
    bg.message({ type: "recordAlternativeDismissed", id: "naan-pizza" }),
    bg.message({ type: "recordAlternativeDismissed", id: "egg-fried-rice" })
  ]);
  await releaseAll(bg);
  await both;

  assert.deepEqual(plain(bg.store.dismissedAlternatives).sort(), ["egg-fried-rice", "naan-pizza"]);
});

// "Not this time" on the popup's "did you make it?" prompt used to be the popup's
// own read-modify-write of pendingAlternatives, outside the worker's queue. A
// choice made on a block page while the popup was clearing another vanished.
// It is now a worker message on the same queue.

test("saying 'not this time' while another alternative is chosen keeps the new one", async () => {
  const now = Date.now();
  const bg = await gatedWorker("pendingAlternatives", {
    pendingAlternatives: [{ id: "naan-pizza", at: now - 60 * 1000 }]
  });

  const both = Promise.all([
    bg.message({ type: "dismissAlternativeMade", id: "naan-pizza" }),
    bg.message({ type: "recordAlternativeSelected", id: "egg-fried-rice" })
  ]);
  await releaseAll(bg);
  await both;

  assert.deepEqual(plain(bg.store.pendingAlternatives).map((item) => item.id), ["egg-fried-rice"]);
});

test("'not this time' clears the prompt and counts nothing", async () => {
  const now = Date.now();
  const bg = loadBackground({
    pendingAlternatives: [{ id: "naan-pizza", at: now - 60 * 1000 }, { id: "egg-fried-rice", at: now - 30 * 1000 }]
  });
  await bg.context.queueRefreshBlockingState();
  const statsBefore = JSON.stringify(bg.store.stats || {});

  const response = await bg.message({ type: "dismissAlternativeMade", id: "egg-fried-rice" });

  assert.equal(response.ok, true);
  assert.deepEqual(plain(bg.store.pendingAlternatives).map((item) => item.id), ["naan-pizza"]);
  assert.equal(JSON.stringify(bg.store.stats || {}), statsBefore, "dismissing is not an event");
});

test("a web page cannot clear the 'did you make it?' prompt", async () => {
  const now = Date.now();
  const bg = loadBackground({ pendingAlternatives: [{ id: "naan-pizza", at: now - 60 * 1000 }] });
  await bg.context.queueRefreshBlockingState();

  const response = await new Promise((resolve) => {
    const handled = bg.listeners.message(
      { type: "dismissAlternativeMade", id: "naan-pizza" },
      { id: "evil", url: "https://evil.example/page" },
      resolve
    );
    if (!handled) resolve({ ok: false });
  });

  assert.equal(response.ok, false);
  assert.deepEqual(plain(bg.store.pendingAlternatives).map((item) => item.id), ["naan-pizza"]);
});
