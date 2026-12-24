"use strict";
/**
 * A backup made on one platform imported on the other (schedule and theme).
 *
 * Extension side runs the real backup.js. The Kotlin side cannot run here, so its
 * pure mapping is pinned by LogicTests.kt (crossPlatformTests); this file pins the
 * wiring text that makes the app use it, and cross-checks the Kotlin mapping's
 * rules against core's scheduleToLegacy, which it mirrors.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const JAVA = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const kt = (f) => fs.readFileSync(path.join(JAVA, f), "utf8");

function importText(settings) {
  const parsed = backup.parseBackup(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings }));
  return backup.normalizeImported(parsed);
}

test("Android flat schedule keys become a faithful daily window on the extension", () => {
  const out = importText({ scheduleEnabled: true, scheduleStart: "19:30", scheduleEnd: "02:00" });
  assert.equal(out.schedule.mode, "windows");
  assert.deepEqual(out.schedule.windows, [{ days: [0, 1, 2, 3, 4, 5, 6], start: "19:30", end: "02:00" }]);
  assert.deepEqual(backup.notCarried(out), []);
});

test("Android schedule off imports as always blocking, hours kept", () => {
  const out = importText({ scheduleEnabled: false, scheduleStart: "20:00", scheduleEnd: "23:00" });
  assert.equal(out.schedule.mode, "always");
  assert.equal(out.schedule.windows[0].start, "20:00");
});

test("the extension's multi-window schedule is not expressible as the flat trio (so Android must not read the trio)", () => {
  const schedule = {
    mode: "windows",
    windows: [
      { days: [1, 2, 3, 4, 5], start: "11:00", end: "14:00" },
      { days: [0, 6], start: "18:00", end: "23:00" }
    ],
    until: null
  };
  assert.equal(core.scheduleToLegacy(schedule).simple, false);
  // The Kotlin mapping treats exactly this class as not carried and blocks all day.
  const src = kt("CrossPlatformImport.kt");
  assert.match(src, /return Flat\(false, null, null, false\)/);
  const main = kt("MainActivity.kt");
  assert.match(main, /forced\["scheduleEnabled"\] = encodeForStore\(false, false\)/);
  assert.match(main, /notCarried\.add\("schedule"\)/);
  assert.match(main, /plan\.forced\.forEach/);
  assert.match(main, /notCarried = plan\.notCarried/);
  assert.match(kt("WebAppBridge.kt"), /put\("notCarried"/);
});

test("Android's text `theme` does not wipe the extension theme and is reported, not counted", () => {
  const out = importText({ theme: "ocean", timerSeconds: 30 });
  assert.equal("theme" in out, false, "no theme written, so the stored theme is untouched");
  assert.deepEqual(backup.notCarried(out), ["theme"]);
  assert.equal(backup.restoredCount(out), 1);
});

test("Android themeColors map onto the extension theme object", () => {
  const out = importText({ themeColors: { bg: "#102030", panel: "#203040", text: "#ffffff", accent: "#00ff88", radius: 20 } });
  assert.equal(out.theme.bg, "#102030");
  assert.equal(out.theme.accent, "#00ff88");
  assert.equal(out.theme.radius, 20);
  assert.deepEqual(backup.notCarried(out), []);
  assert.equal(backup.restoredCount(out), 1);
});

test("Android's untouched preset colours are the default look: nothing written, nothing claimed", () => {
  const out = importText({ themeColors: { bg: "#0d1117", panel: "#161c25", text: "#f3f8fb", accent: "#7ef0a8", radius: 16 }, themeMode: "dark" });
  assert.equal("theme" in out, false);
  assert.equal(backup.restoredCount(out), 1, "only themeMode counts");
  assert.deepEqual(backup.notCarried(out), []);
});

test("unusable themeColors and a colliding themeColors are reported, never counted", () => {
  const bad = importText({ themeColors: { bg: "url(http://x)" }, timerSeconds: 30 });
  assert.equal("theme" in bad, false);
  assert.deepEqual(backup.notCarried(bad), ["themeColors"]);
  assert.equal(backup.restoredCount(bad), 1);

  const both = importText({ theme: { bg: "#111111" }, themeColors: { bg: "#222222" } });
  assert.equal(both.theme.bg, "#111111", "the extension's own theme wins");
  assert.deepEqual(backup.notCarried(both), ["themeColors"]);
  assert.equal(backup.restoredCount(both), 1);
});

test("a normal extension backup reports nothing as not carried and keeps its theme", () => {
  const out = importText({ theme: { bg: "#111111", accent: "#abcdef" }, schedule: { mode: "always", windows: [], until: null } });
  assert.deepEqual(backup.notCarried(out), []);
  assert.equal(out.theme.accent, "#abcdef");
});

test("importFromTextDetailed returns the count and what was not carried", async () => {
  const store = {};
  global.chrome = {
    storage: { local: { remove: async () => {}, get: async () => ({}), set: async (o) => Object.assign(store, o) } }
  };
  try {
    const text = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { theme: "ocean", timerSeconds: 30 } });
    const r = await backup.importFromTextDetailed(text);
    assert.deepEqual(r, { count: 1, notCarried: ["theme"] });
    assert.equal(store.timerSeconds, 30);
    assert.equal("theme" in store, false);
  } finally {
    delete global.chrome;
  }
});
