"use strict";
// The "did you make it?" question is deleted from storage when the clock is
// corrected backwards after the choice: its `at` is then in the "future", and
// freshPendingAlternatives treats that as expired. Every popup open writes the
// filtered list back, so the question never returns when real time catches up.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness");

const POPUP = { id: "test", url: "chrome-extension://test/popup.html" };
const MIN = 60 * 1000;

function installClock(bg, start) {
  let wall = start;
  const Real = Date;
  bg.context.Date = class extends Real {
    constructor(...args) { if (args.length === 0) super(wall); else super(...args); }
    static now() { return wall; }
  };
  return { advance: (ms) => { wall += ms; } };
}

for (const [label, step] of [["5 seconds", 5000], ["10 minutes", 10 * MIN]]) {
  test(`a clock set back ${label} does not erase the pending meal question`, async () => {
    const bg = loadBackground({});
    const clock = installClock(bg, new Date(2026, 5, 10, 12).getTime());
    await bg.message({ type: "recordAlternativeSelected", id: "toast" });
    assert.equal((bg.store.pendingAlternatives || []).length, 1, "precondition: the choice is pending");
    clock.advance(-step);
    await bg.messageFrom({ type: "getBlockState" }, POPUP);
    assert.equal((bg.store.pendingAlternatives || []).length, 1,
      "the question was deleted by opening the popup after a backward clock step");
  });
}
