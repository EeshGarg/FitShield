"use strict";
/**
 * Breaker round 45: onInstalled reads the profile and writes it back. Anything
 * recorded between the two (a block, a pass, a custom site) must survive.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

const quiet = async (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

// Run onInstalled("update"), hold its profile read once the snapshot is taken,
// send `message` into that window, then let the update finish.
async function sendDuringUpdate(message) {
  const bg = loadBackground({
    schemaVersion: 2,
    stats: { totals: { interruptions: 7 }, history: [] },
    customSites: [{ domain: "mine.example", enabled: true }],
    passes: []
  });
  const local = bg.context.chrome.storage.local;
  const realGet = local.get;
  let release;
  let held;
  const gate = new Promise((resolve) => { release = resolve; });
  const reading = new Promise((resolve) => { held = resolve; });
  let armed = true;

  local.get = async (keys) => {
    const snapshot = await realGet(keys);
    // The only read that asks for the whole settings set plus `legacy`.
    if (armed && Array.isArray(keys) && keys.includes("legacy") && keys.includes("stats")) {
      armed = false;
      held();
      await gate;
    }
    return snapshot;
  };

  await quiet(async () => {
    const update = bg.listeners.installed({ reason: "update" });
    await reading;
    const sent = bg.message(message);
    // Long enough for an unserialised writer to finish inside the window.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    const reply = await sent;
    assert.equal(reply.ok, true, JSON.stringify(reply));
    await update;
  });
  return bg;
}

test("a block recorded during an update is still counted", async () => {
  const bg = await sendDuringUpdate({ type: "recordInterruption" });
  assert.equal(bg.store.stats.totals.interruptions, 8);
});

test("a pass granted during an update is still there", async () => {
  const bg = await sendDuringUpdate({ type: "grantPass", site: "custom-mine-example", presetId: "site10" });
  assert.deepEqual(Array.from(bg.store.passes, (p) => p.target), ["mine.example"]);
});

test("a custom site added during an update is still listed", async () => {
  const bg = await sendDuringUpdate({ type: "addCustomSite", domain: "second.example" });
  assert.deepEqual(Array.from(bg.store.customSites, (s) => s.domain), ["mine.example", "second.example"]);
});

// Settings, Popup, Welcome and preferences write storage directly, off every
// worker chain. The profile here is one a previous install already seeded.
async function updateWith(pageWrite) {
  const bg = loadBackground({});
  await quiet(() => bg.listeners.installed({ reason: "install" }));
  assert.equal(bg.store.enabled, true, "the first install seeded the profile");

  const local = bg.context.chrome.storage.local;
  const { get, set } = local;
  const written = [];
  let armed = true;
  local.set = (changes) => { written.push(...Object.keys(changes)); return set(changes); };
  local.get = async (keys) => {
    const snapshot = await get(keys);
    if (armed && Array.isArray(keys) && keys.includes("legacy") && keys.includes("stats")) {
      armed = false;
      if (pageWrite) await set(pageWrite);
    }
    return snapshot;
  };

  await quiet(() => bg.listeners.installed({ reason: "update" }));
  assert.equal(armed, false, "the update read the profile");
  return { bg, written };
}

for (const [key, value] of Object.entries({
  enabled: false,
  pantry: ["eggs"],
  dietPreference: "vegan",
  quickAccessCountries: ["CA"],
  timerSeconds: 45
})) {
  test(`a page's ${key} change during an update survives it`, async () => {
    const { bg } = await updateWith({ [key]: value });
    assert.equal(JSON.stringify(bg.store[key]), JSON.stringify(value));
  });
}

test("an update of an unchanged profile writes none of its settings back", async () => {
  const { written } = await updateWith(null);
  assert.deepEqual(written.filter((key) => key !== "lastSeenVersion"), []);
});
