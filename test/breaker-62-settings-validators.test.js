"use strict";

// Breaker round 62. setSettings must not be stricter, or lossier, than what the
// pages stored before it: the theme is kept exactly as picked (contrast is
// adjusted only when drawing), and a long list is not a refused request.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const from = (page) => ({ id: "test", url: `chrome-extension://test/${page}`, frameId: 0 });
const worker = () => loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
const save = (bg, settings) => bg.message({ type: "setSettings", settings }, from("settings.html"));

// The object 1.0.1's saveTheme stored: the inputs as picked, plus derived tints.
const theme = {
  bg: "#101010", panel: "#161616", border: "#333333",
  text: "#181818", // unreadable on purpose: mid-edit
  muted: "#8b949e", accent: "#15A05A", radius: 16, popupWidth: 516,
  panelSoft: "rgba(24, 24, 24, 0.03)", panelStrong: "rgba(24, 24, 24, 0.045)",
  shadow: "rgba(21, 160, 90, 0.14)", accentDim: "rgba(21, 160, 90, 0.22)"
};

test("a picked theme is stored byte for byte, unreadable text colour included", async () => {
  assert.notEqual(Core.normalizeTheme(theme).text, theme.text, "premise: drawing would adjust this text colour");
  const bg = worker();

  assert.equal((await save(bg, { theme })).ok, true);
  assert.equal(JSON.stringify(bg.store.theme), JSON.stringify(theme));
});

test("theme values that are not colours or layout numbers are left out", async () => {
  const bg = worker();
  const hostile = JSON.parse('{"__proto__":"#fff","bg":"url(https://x.example/a)","panel":{},"radius":"x","note":"hi","accent":"#fff"}');

  assert.equal((await save(bg, { theme: hostile })).ok, true);
  assert.equal(JSON.stringify(bg.store.theme), '{"accent":"#fff"}');
});

test("more shortcuts than the reader shows are stored, not refused", async () => {
  // The catalogs hold over 100 countries and categories, and 1.0.1 capped neither on write.
  const many = Array.from({ length: 150 }, (_, i) => `item-${i}`);
  const bg = worker();
  const reply = await save(bg, { quickAccessCountries: many, quickAccessCategories: many, enabledCategories: many });

  assert.equal(reply.ok, true, `refused ${reply.key}`);
  assert.equal(JSON.stringify(bg.store.quickAccessCountries), JSON.stringify(many));
  assert.equal(Core.readSettings(bg.store).quickAccessCountries.length, 100, "the reader's own cap is unchanged");
});

test("no list is refused below the largest size the core keeps", async () => {
  const keys = [
    "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys", "enabledCountries", "enabledCategories",
    "quickAccessCountries", "quickAccessCategories", "avoidAllergens", "cardOrder", "pantry", "equipment"
  ];
  const long = [...Array.from({ length: 4999 }, (_, i) => `k${i}`), "x".repeat(400)];

  for (const key of keys) {
    assert.equal((await save(worker(), { [key]: long })).ok, true, key);
    assert.equal((await save(worker(), { [key]: [...long, "one-more"] })).ok, false, `${key} is unbounded`);
  }
});

test("custom alternatives are capped by accepted entries, as the core counts them", async () => {
  const recipe = (i) => ({ id: `c${i}`, title: `Dish ${i}`, name: `Dish ${i}`, steps: ["cook"] });
  const full = Array.from({ length: Core.CUSTOM_LIMITS.total }, (_, i) => recipe(i));
  const bg = worker();

  assert.equal((await save(bg, { customAlternatives: [{}, ...full] })).ok, true);
  assert.equal(bg.store.customAlternatives.length, full.length);
  // One usable entry too many would be silently cut, so it is refused.
  assert.equal((await save(bg, { customAlternatives: [...full, recipe(999)] })).ok, false);
});

test("a currency code is accepted in the case a backup may carry", async () => {
  assert.equal((await save(worker(), { currency: "usd" })).ok, true);
});
