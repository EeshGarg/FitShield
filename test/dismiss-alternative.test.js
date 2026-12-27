"use strict";

// dismissAlternative: the popup's "not this time". It forgets a pending choice on
// the worker's serialised chain and counts nothing.

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");

async function warm(store) {
  const bg = loadBackground(store || {});
  await bg.context.queueRefreshBlockingState();
  return bg;
}

const ids = (bg) => Array.from(bg.store.pendingAlternatives || [], (p) => p.id).sort();

test("dismissAlternative removes only that id and counts nothing", async () => {
  const bg = await warm({});
  await bg.message({ type: "recordAlternativeSelected", id: "a" });
  await bg.message({ type: "recordAlternativeSelected", id: "b" });
  const before = JSON.stringify(bg.store.stats.totals);
  const reply = await bg.message({ type: "dismissAlternative", id: "a" });
  assert.deepEqual({ ok: reply.ok, removed: reply.removed }, { ok: true, removed: true });
  assert.deepEqual(ids(bg), ["b"]);
  assert.equal(JSON.stringify(bg.store.stats.totals), before);
});

test("dismissAlternative with an unknown id is a no-op", async () => {
  const bg = await warm({});
  await bg.message({ type: "recordAlternativeSelected", id: "a" });
  const reply = await bg.message({ type: "dismissAlternative", id: "zzz" });
  assert.deepEqual({ ok: reply.ok, removed: reply.removed }, { ok: true, removed: false });
  assert.deepEqual(ids(bg), ["a"]);
  const empty = await bg.message({ type: "dismissAlternative" });
  assert.equal(empty.removed, false);
});

test("a select and a dismiss at the same moment both apply", async () => {
  const bg = await warm({});
  await bg.message({ type: "recordAlternativeSelected", id: "old" });
  const replies = await Promise.all([
    bg.message({ type: "recordAlternativeSelected", id: "new1" }),
    bg.message({ type: "dismissAlternative", id: "old" }),
    bg.message({ type: "recordAlternativeSelected", id: "new2" })
  ]);
  assert.equal(replies[1].removed, true);
  assert.deepEqual(ids(bg), ["new1", "new2"]);
});

test("dismissAlternative in preview mode changes nothing", async () => {
  const bg = await warm({});
  await bg.message({ type: "recordAlternativeSelected", id: "a" });
  const url = await bg.blockPageUrl("&preview=1");
  const reply = await bg.message({ type: "dismissAlternative", id: "a" }, { id: "test", url, frameId: 0 });
  assert.equal(reply.preview, true);
  assert.deepEqual(ids(bg), ["a"]);
});
