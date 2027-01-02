"use strict";
/**
 * Boundary behaviour in fitshield-core.js that the first mutation run showed no
 * test depended on. Each test names the guarantee, not the line.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");

const T0 = new Date(2026, 2, 4, 12, 0, 0, 0).getTime();
const minutes = (n) => n * 60 * 1000;

test("a grant keeps yesterday's ledger entry even when the clock has stepped back behind the newest one", () => {
  const yesterday = new Date(2026, 2, 3, 12, 0).getTime();
  const tomorrow = new Date(2026, 2, 5, 12, 0).getTime();

  assert.deepEqual(core.appendPassLedger([yesterday, tomorrow], T0), [yesterday, tomorrow, T0]);
});

test("cancelling a pending loosening is reported as a change, so the cancellation gets written", () => {
  const inForce = { passDailyLimit: 3, passCooldownMinutes: 30 };

  const result = core.resolvePassLimits({
    stored: inForce,
    enforced: inForce,
    pending: { passDailyLimit: 10, passCooldownMinutes: 30, effectiveAt: T0 + minutes(60) },
    explicit: true,
    now: T0
  });

  assert.deepEqual(result.effective, inForce);
  assert.equal(result.pending, null);
  assert.equal(result.changed, true);
});

test("a schedule override is over at exactly the instant it was set to end", () => {
  const until = Date.now() + minutes(60);

  assert.equal(core.scheduleOverrideActive({ until }, until - 1), true);
  assert.equal(core.scheduleOverrideActive({ until }, until), false);
});

test("only a tab-bound preset with a real tab id ties a pass to a tab", () => {
  const boundPresets = core.PASS_PRESET_IDS.filter((id) => core.PASS_PRESETS[id].tabBound);
  const freePresets = core.PASS_PRESET_IDS.filter((id) => !core.PASS_PRESETS[id].tabBound);
  assert.ok(boundPresets.length > 0 && freePresets.length > 0);

  freePresets.forEach((presetId) => {
    const pass = core.createPass({ presetId, target: "doordash.com", tabId: 7, now: T0 });
    assert.equal(pass.tabId, null, presetId);
    assert.equal(core.activePasses([pass], T0 + 1, { openTabIds: [] }).length, 1, `${presetId} survives its tab closing`);
  });

  boundPresets.forEach((presetId) => {
    assert.equal(core.createPass({ presetId, tabId: 7, now: T0 }).tabId, 7, presetId);
    assert.equal(core.createPass({ presetId, tabId: "7", now: T0 }).tabId, null, presetId);
    assert.equal(core.createPass({ presetId, now: T0 }).tabId, null, presetId);
  });
});

test("a pass lasts through its granted duration and not a millisecond longer", () => {
  // The record claims a later expiry than the duration that was granted.
  const record = {
    ...core.createPass({ presetId: "site30", target: "doordash.com", now: T0 }),
    expiresAt: T0 + minutes(120)
  };
  const granted = record.maxDurationMs;

  assert.equal(core.activePasses([record], T0 + granted).length, 1);
  assert.equal(core.activePasses([record], T0 + granted + 1).length, 0);
});

test("a legacy key with eight separators is still recovered; nine is refused", () => {
  const host = "a-b-c-d-e-f-g-h.i";

  assert.equal(
    core.recoverLegacyBypassDomain("delivery-a-b-c-d-e-f-g-h-i", (domain) => domain === host),
    host
  );
  assert.equal(core.recoverLegacyBypassDomain("delivery-a-b-c-d-e-f-g-h-i-j", () => true), "");
});

test("migration picks the friction profile with inclusive upper bounds", () => {
  const profileFor = (timerSeconds) => core.migrateState({ timerSeconds }).state.frictionProfile;

  assert.equal(profileFor(30), "light");
  assert.equal(profileFor(31), "standard");
  assert.equal(profileFor(90), "standard");
  assert.equal(profileFor(91), "strict");
});

test("a migrated pass is granted only the time it had left", (t) => {
  t.mock.method(Date, "now", () => T0);

  const migrate = (left) =>
    core.migrateState({ siteBypasses: { "delivery-doordash-com": T0 + left } }).state.passes[0];

  assert.equal(migrate(minutes(10)).maxDurationMs, minutes(10));
  assert.equal(migrate(5000).maxDurationMs, minutes(1), "never below the one-minute floor");
});
