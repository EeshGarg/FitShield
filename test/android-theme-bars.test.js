"use strict";

// The Android system bars are painted natively (ThemeBars.kt) from the theme the
// page draws (theme.js), so the two preset tables must agree. Also: a backup
// carrying Android's untouched light theme restores as a preset, not a custom one.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const backup = require("../extension/backup.js");

const sandbox = {};
new Function("self", read("android/app/src/main/assets/web/theme.js"))(sandbox);
const { PRESETS, resolveColors } = sandbox.FitShieldTheme;
const kotlin = read("android/app/src/main/java/com/usha/fitshield/ThemeBars.kt");

const quad = (p) => [p.bg, p.panel, p.text, p.accent];

test("ThemeBars.kt holds the same presets as theme.js", () => {
  const found = [...kotlin.matchAll(/Preset\("(#\w+)", "(#\w+)", "(#\w+)", "(#\w+)"\)/g)].map((m) => m.slice(1, 5));
  const byBg = new Map(found.map((p) => [p[0], p]));
  assert.deepEqual(found[0], quad(PRESETS.dark));
  assert.deepEqual(found[1], quad(PRESETS.light));
  // Every Kotlin preset is one theme.js treats as untouched: in system mode it follows the phone.
  for (const [bg, panel, text, accent] of byBg.values()) {
    assert.equal(resolveColors({ bg, panel, text, accent }, "system").bg, PRESETS.dark.bg, bg);
  }
  assert.equal(found.length, 5);
});

test("an Android backup with the untouched light theme does not import a custom theme", () => {
  const importText = (themeColors) => backup.normalizeImported(backup.parseBackup(JSON.stringify({
    _type: "fitshield-settings-backup", schema: 2,
    settings: { themeColors, themeMode: "light", timerSeconds: 30 }
  })));
  const out = importText({ ...PRESETS.light });
  assert.equal(out.theme, undefined);
  assert.equal(out.themeMode, "light");
  assert.deepEqual(backup.notCarried(out), []);
  assert.equal(importText({ ...PRESETS.light, bg: "#102030" }).theme.bg, "#102030");
});
