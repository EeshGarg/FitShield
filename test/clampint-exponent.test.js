"use strict";
// The integer clamp reads a number as a number. It used to read parseInt(String(v)),
// so 1e21 (text "1e+21") became 1 and 1e-7 became 1: a huge limit was the smallest.
// The Android adapter clamps the whole double; tools/gen-logic-parity.js fixtures the cases.
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");

const lim = (v) => core.evaluatePassLimit([], { passDailyLimit: v, passCooldownMinutes: v }, 1e12);

test("exponent-form numbers clamp as numbers", () => {
  assert.equal(lim(1e21).limit, 20);
  assert.equal(lim(1e21).cooldownMinutes, 240);
  assert.equal(lim(-1e21).limit, 0);
  assert.equal(lim(1e-7).limit, 0);
  assert.equal(lim(1.5e300).cooldownMinutes, 240);
});

test("behaviour inside the old domain is unchanged", () => {
  assert.equal(lim(2.9).limit, 2);
  assert.equal(lim(-0.5).limit, 0);
  assert.equal(lim(4294967296).limit, 20);
  assert.equal(lim("7").limit, 7);
  assert.equal(lim("7px").limit, 7);
  assert.equal(lim("1e3").limit, 1); // strings keep the parseInt reading
  assert.equal(lim(NaN).limit, 0);
  assert.equal(lim(Infinity).limit, 0);
  assert.equal(lim(-Infinity).limit, 0);
  assert.equal(lim(null).limit, 0);
  assert.equal(lim(true).limit, 0);
  assert.equal(core.normalizeTimerSeconds(1e21), 900);
  assert.equal(core.normalizeTimerSeconds(NaN), core.normalizeTimerSeconds(undefined));
});

test("resolvePassLimits clamps an exponent request the same way", () => {
  const r = core.resolvePassLimits({ stored: { passDailyLimit: 1e21, passCooldownMinutes: 1e-7 }, enforced: { passDailyLimit: 5, passCooldownMinutes: 10 }, explicit: true, now: 1e12 });
  assert.equal(r.effective.passDailyLimit, 5); // 20 is looser than 5: held, not applied
  assert.equal(r.pending.passDailyLimit, 20);
  assert.equal(r.pending.passCooldownMinutes, 0);
});
