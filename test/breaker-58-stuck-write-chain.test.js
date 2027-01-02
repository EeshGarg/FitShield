"use strict";

// Breaker round 58. A storage write that never settles (neither resolves nor
// rejects) must not stop later rule updates. The refresh awaits its own
// best-effort writes, and queueRefreshBlockingState chains every later refresh
// behind it, so one such write ends all blocking updates for the worker's life.
//
// Only set() hangs here; reads keep working. The waits are long enough for a fix
// that bounds a write with a timeout of up to ~10 s.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const WAIT_MS = 15000;
const LIMIT = { timeout: 30000 };
const MINUTE = 60 * 1000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const blocks = (bg, host) => bg.rules().some((rule) => (rule.condition.requestDomains || []).includes(host));

async function until(predicate) {
  const end = Date.now() + WAIT_MS;
  while (!predicate() && Date.now() < end) await sleep(10);
  return predicate();
}

/** The first set() whose payload matches `match` stays pending until release(). */
function hangWrite(bg, match) {
  const local = bg.context.chrome.storage.local;
  const real = local.set;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const hung = { count: 0, release };
  local.set = (payload) => {
    if (hung.count === 0 && match(payload)) {
      hung.count += 1;
      return pending;
    }
    return real(payload);
  };
  return hung;
}

const sitePass = (target, fromNow, lengthMs) => {
  const createdAt = Date.now() + fromNow;
  const pass = Core.createPass({ presetId: "site10", target, minutes: 10, now: createdAt });
  return { ...pass, expiresAt: createdAt + lengthMs };
};

/** A settled worker with the given live passes. */
async function started(passes, extra) {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, passes, ...(extra || {}) });
  await bg.evalIn("queueRefreshBlockingState()");
  return bg;
}

/** The user adds a custom site: written to storage, then storage.onChanged. */
function addSite(bg, domain) {
  const newValue = [{ domain }];
  bg.store.customSites = newValue;
  bg.listeners.changed({ customSites: { newValue } }, "local");
}

test("a stuck pass-prune write does not stop a later expiry from re-blocking", LIMIT, async () => {
  const bg = await started([sitePass("doordash.com", 0, 10 * MINUTE), sitePass("ubereats.com", 0, 20 * MINUTE)]);
  const [first, second] = bg.store.passes;
  const hung = hangWrite(bg, (payload) => "passes" in payload);

  try {
    bg.store.passes = [{ ...first, createdAt: Date.now() - 11 * MINUTE, expiresAt: Date.now() - MINUTE }, second];
    bg.listeners.alarm({ name: bg.evalIn("PASS_ALARM") });
    assert.ok(await until(() => hung.count === 1), "premise: the prune write is pending");
    assert.ok(blocks(bg, "doordash.com"), "premise: the first expiry was applied");

    bg.store.passes = [{ ...second, createdAt: Date.now() - 21 * MINUTE, expiresAt: Date.now() - MINUTE }];
    bg.listeners.alarm({ name: bg.evalIn("SAFETY_ALARM") });

    assert.ok(await until(() => blocks(bg, "ubereats.com")), "the second expired pass was never re-blocked");
  } finally {
    hung.release();
  }
});

test("a stuck settings-repair write does not stop a later settings change", LIMIT, async () => {
  // A stored pass makes the refresh join the pass chain the repair is holding.
  const bg = loadBackground({
    schemaVersion: Core.SCHEMA_VERSION,
    passes: [sitePass("doordash.com", 0, 10 * MINUTE)]
  });
  const hung = hangWrite(bg, (payload) => "timerSeconds" in payload);

  try {
    bg.listeners.startup();
    assert.ok(await until(() => hung.count === 1), "premise: the repair write is pending");

    addSite(bg, "added-later.example");

    assert.ok(await until(() => blocks(bg, "added-later.example")), "the new custom site never got a rule");
  } finally {
    hung.release();
  }
});

test("a stuck clock-mark write does not keep an expired pass open", LIMIT, async () => {
  const bg = await started([sitePass("doordash.com", 0, 10 * MINUTE)]);
  const [pass] = bg.store.passes;
  assert.equal(blocks(bg, "doordash.com"), false, "premise: the live pass leaves the site open");
  const hung = hangWrite(bg, (payload) => "clockHighWater" in payload);

  try {
    bg.store.passes = [{ ...pass, createdAt: Date.now() - 11 * MINUTE, expiresAt: Date.now() - MINUTE }];
    bg.store.clockHighWater = Date.now() - 11 * MINUTE;
    bg.listeners.alarm({ name: bg.evalIn("PASS_ALARM") });
    assert.ok(await until(() => hung.count === 1), "premise: the clock write is pending");

    assert.ok(await until(() => blocks(bg, "doordash.com")), "the pass expired, yet the site is still not blocked");
  } finally {
    hung.release();
  }
});

test("a stuck repeat-history write does not hold back the rule update", LIMIT, async () => {
  const bg = await started([], { repeatFrictionEnabled: false });
  const hung = hangWrite(bg, (payload) => "repeatHistory" in payload);

  try {
    // Repeat friction is off, so the refresh clears the stored history first.
    bg.store.repeatHistory = { "doordash.com": [Date.now() - MINUTE] };
    addSite(bg, "added-later.example");
    assert.ok(await until(() => hung.count === 1), "premise: the history write is pending");

    assert.ok(await until(() => blocks(bg, "added-later.example")), "the new custom site never got a rule");
  } finally {
    hung.release();
  }
});

test("a stuck default-settings write does not stop the install from blocking", LIMIT, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const hung = hangWrite(bg, (payload) => "timerSeconds" in payload);

  try {
    bg.listeners.installed({ reason: "update" });
    assert.ok(await until(() => hung.count === 1), "premise: the seed write is pending");

    assert.ok(await until(() => blocks(bg, "doordash.com")), "no rules were installed");
  } finally {
    hung.release();
  }
});

test("a stuck migration write does not stop the startup from blocking", LIMIT, async () => {
  const bg = loadBackground({ enabled: true, blockedAttempts: 12 });
  const hung = hangWrite(bg, (payload) => Core.SCHEMA_KEY in payload);

  try {
    bg.listeners.startup();
    assert.ok(await until(() => hung.count === 1), "premise: the migration write is pending");

    assert.ok(await until(() => blocks(bg, "doordash.com")), "no rules were installed");
  } finally {
    hung.release();
  }
});
