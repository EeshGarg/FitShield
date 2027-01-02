"use strict";

// Breaker round 62. syncLegacySchedule (run when the flat scheduleStart/End/
// Enabled keys change) read the schedule, rebuilt it from the flat keys and
// wrote it back outside every write chain. A newer schedule saved between that
// read and that write was overwritten with the older one.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const SYNC_KEYS = "schedule,scheduleEnabled,scheduleStart,scheduleEnd";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The sync's read takes its snapshot at once and answers only on release(). */
function gateSyncRead(bg) {
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  const gate = { reading: false };
  local.get = async (keys) => {
    const snapshot = await real(keys);
    if (!gate.reading && String(keys) === SYNC_KEYS) {
      gate.reading = true;
      await new Promise((resolve) => { gate.release = resolve; });
    }
    return snapshot;
  };
  return gate;
}

test("the legacy sync cannot overwrite a schedule saved while it runs", { timeout: 20000 }, async () => {
  const flat = { scheduleEnabled: true, scheduleStart: "09:00", scheduleEnd: "10:00" };
  const bg = loadBackground({
    schemaVersion: Core.SCHEMA_VERSION,
    schedule: Core.scheduleFromLegacy({ ...flat, scheduleStart: "08:00" }),
    ...flat
  });
  const gate = gateSyncRead(bg);

  bg.listeners.changed({ scheduleStart: { newValue: "09:00" } }, "local");
  for (let i = 0; i < 100 && !gate.reading; i += 1) await sleep(10);
  assert.ok(gate.reading, "premise: the sync is between its read and its write");

  // A weekday-only schedule with its flat mirror, saved on the settings chain.
  const newer = Core.normalizeSchedule({ mode: "windows", windows: [{ days: [1, 2, 3, 4, 5], start: "11:00", end: "14:00" }] });
  const mirror = Core.scheduleToLegacy(newer);
  bg.context.newer = {
    schedule: newer,
    scheduleEnabled: mirror.scheduleEnabled,
    scheduleStart: mirror.scheduleStart,
    scheduleEnd: mirror.scheduleEnd
  };
  const saved = bg.evalIn("serialised(() => storageSet(newer))");
  await sleep(30);
  gate.release();
  await saved;
  bg.listeners.changed({ scheduleStart: { newValue: mirror.scheduleStart } }, "local");
  await sleep(50);

  assert.deepEqual(plain(bg.store.schedule), plain(newer), "the older flat-key rebuild replaced the newer schedule");
  assert.equal(bg.store.scheduleStart, mirror.scheduleStart);
});

test("flat-key edits still reach the structured schedule", { timeout: 20000 }, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  Object.assign(bg.store, { scheduleEnabled: true, scheduleStart: "07:00", scheduleEnd: "08:00" });
  bg.listeners.changed({ scheduleStart: { newValue: "07:00" } }, "local");
  await sleep(50);
  assert.equal(bg.store.schedule.windows[0].start, "07:00");
  assert.equal(bg.store.schedule.mode, "windows");
});
