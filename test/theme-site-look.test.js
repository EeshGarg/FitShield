"use strict";
// The light preset follows the website; themes stored by earlier releases still
// resolve sanely and are never rewritten by resolution.
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");

const OLD_LIGHT = { bg: "#f4f6fa", panel: "#ffffff", border: "#d6dde6", text: "#1b2430", muted: "#5a6675", accent: "#15a05a" };
const { light: LIGHT, dark: DARK } = core.THEME_MODE_PRESETS;

test("the light preset is the website palette and survives normalizeTheme unchanged", () => {
  assert.deepEqual(LIGHT, { bg: "#f2f2ee", panel: "#fffdf7", border: "#161616", text: "#161616", muted: "#55524c", accent: "#22b14c" });
  assert.deepEqual(core.normalizeTheme(LIGHT), LIGHT);
});

test("a stored old light preset follows Light and System", () => {
  const stored = Object.freeze({ ...OLD_LIGHT, radius: 12, popupWidth: 516 });
  assert.equal(core.shouldUseResolvedPreset(stored, "light"), true);
  assert.equal(core.shouldUseResolvedPreset(stored, "system"), true);
  assert.equal(core.shouldUseResolvedPreset({ ...OLD_LIGHT, bg: "#F4F6FA" }, "light"), true);
  assert.equal(core.shouldUseResolvedPreset(stored, "dark"), false);
});

test("no stored theme draws the light preset in Light and leaves Dark alone", () => {
  assert.equal(core.shouldUseResolvedPreset(undefined, "light"), true);
  assert.equal(core.shouldUseResolvedPreset(undefined, "dark"), false);
});

test("hand-picked and malformed themes are left alone", () => {
  for (const theme of [
    { ...OLD_LIGHT, accent: "#123456" }, { ...LIGHT, bg: "#000000" }, { bg: "#f4f6fa" },
    DARK, {}, "light", 5, ["#f4f6fa"], { ...OLD_LIGHT, text: null }
  ]) {
    assert.equal(core.shouldUseResolvedPreset(theme, "light"), false, JSON.stringify(theme));
  }
});
