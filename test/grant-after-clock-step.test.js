"use strict";
/**
 * A grant that starts the backward-clock-step observation itself must not be
 * refused by its own observation, while a concurrent revoke still wins and a
 * step must never extend or preserve a pass.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) {
      if (args.length === 0) super(wall);
      else super(...args);
    }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  return { set: (ms) => { wall = ms; } };
}

const START = new Date(2026, 5, 10, 12, 0).getTime();
const grant = (bg, site) => bg.message({ type: "grantPass", site, presetId: "site10" });

async function stepped() {
  const bg = loadBackground();
  const clock = installClock(bg, START);
  assert.equal((await grant(bg, "delivery-doordash-com")).granted, true);
  clock.set(START - 3 * DAY);
  return { bg, clock };
}

test("the first grant after a backward step succeeds, dated from the new clock", async () => {
  const { bg } = await stepped();
  const r = await grant(bg, "delivery-ubereats-com");
  assert.equal(r.granted, true, `refused: ${r.reason}`);
  assert.equal(bg.store.passes.length, 1);
  assert.equal(bg.store.passes[0].expiresAt, START - 3 * DAY + 10 * MIN);
});

test("older passes are still revoked by the step", async () => {
  const { bg } = await stepped();
  await grant(bg, "delivery-ubereats-com");
  const targets = JSON.stringify(bg.store.passes);
  assert.ok(!targets.includes("doordash"), `old pass survived: ${targets}`);
  assert.equal(bg.store.passes.length, 1);
});

test("a revokeAllPasses that interleaves mid-grant still wins", async () => {
  const { bg } = await stepped();
  const pending = grant(bg, "delivery-ubereats-com");
  const revoked = bg.message({ type: "revokeAllPasses" });
  const [r] = await Promise.all([pending, revoked]);
  assert.notEqual(r.granted, true);
  assert.equal(r.reason, "revoked");
  assert.equal((bg.store.passes || []).length, 0);
});

test("a revokeAllPasses mid-grant wins with no clock step too", async () => {
  const bg = loadBackground();
  installClock(bg, START);
  await grant(bg, "delivery-doordash-com");
  const pending = grant(bg, "delivery-ubereats-com");
  const revoked = bg.message({ type: "revokeAllPasses" });
  const [r] = await Promise.all([pending, revoked]);
  assert.equal(r.reason, "revoked");
  assert.equal((bg.store.passes || []).length, 0);
});
