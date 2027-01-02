"use strict";
/**
 * Breaker round 39: worker writes behind the "did you make it?" answer and the
 * alternative rotation lists.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");

test("breaker-39: a 'Yes, I made it' whose count cannot be saved keeps the question askable", async () => {
  const bg = loadBackground({ schemaVersion: 2, pendingAlternatives: [{ id: "naan-pizza", at: Date.now() }] });
  await bg.message({ type: "getBlockState" });
  const local = bg.context.chrome.storage.local;
  const real = local.set;
  local.set = async (obj) => {
    if ("stats" in obj) throw new Error("QUOTA_BYTES quota exceeded");
    return real(obj);
  };
  const reply = await bg.message({ type: "markAlternativeMade", id: "naan-pizza" });
  assert.equal(reply.ok, false, "premise: the failure is reported");
  assert.deepEqual(Array.from(bg.store.pendingAlternatives, (p) => p.id), ["naan-pizza"], "answer dropped and never counted");
});

for (const [type, key] of [["recordAlternativeDismissed", "dismissedAlternatives"], ["recordAlternativeShown", "recentAlternatives"]]) {
  test(`breaker-39: two block pages sending ${type} at once keep both ids`, async () => {
    const bg = loadBackground({ schemaVersion: 2 });
    await bg.message({ type: "getBlockState" });
    await Promise.all([bg.message({ type, id: "first" }), bg.message({ type, id: "second" })]);
    assert.deepEqual([...(bg.store[key] || [])].sort(), ["first", "second"]);
  });
}
