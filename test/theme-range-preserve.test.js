"use strict";
/**
 * A range input clamps and step-snaps the value it is given. No theme control
 * other than the slider itself may write that clamped value over the stored one.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { renderSettings } = require("./helpers/settings-dom.js");
const { loadApp } = require("./helpers/android-ui-harness.js");
const core = require("../extension/fitshield-core.js");

const settle = () => new Promise((r) => setTimeout(r, 150));
const fire = (el, type) => Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, preventDefault() {} })));

// The shared fake input keeps any string; a browser range does not.
function clampLikeARange(el) {
  const { min, max, step = 1 } = el.attributes;
  let value = el.value;
  Object.defineProperty(el, "value", {
    get: () => value,
    set: (v) => {
      const lo = Number(min), s = Number(step) || 1;
      const snapped = lo + Math.round((Number(v) - lo) / s) * s;
      value = String(Math.min(Number(max), Math.max(lo, snapped)));
    }
  });
}

async function openSettings(radius, popupWidth) {
  const store = { uiLanguage: "en", themeMode: "dark", theme: { ...core.THEME_MODE_PRESETS.dark, radius, popupWidth } };
  const doc = renderSettings(store);
  // Before the first await, so the first populate already meets a real range.
  clampLikeARange(doc.getById("radiusRange"));
  clampLikeARange(doc.getById("popupWidthRange"));
  await settle();
  return { store, $: doc.getById, modeButton: (m) => doc.document.querySelectorAll("[data-theme-mode]").find((b) => b.dataset.themeMode === m) };
}

const layoutOf = (store) => ({ radius: store.theme.radius, popupWidth: store.theme.popupWidth });

for (const radius of [0, 100]) {
  const kept = { radius, popupWidth: 517 };

  test(`settings: a colour edit keeps a stored radius of ${radius} and width of 517`, async () => {
    const p = await openSettings(radius, 517);
    p.$("accentColor").value = "#123456";
    await fire(p.$("accentColor"), "input");
    await settle();
    assert.equal(p.store.theme.accent, "#123456");
    assert.deepEqual(layoutOf(p.store), kept);
  });

  test(`settings: switching light/dark keeps a stored radius of ${radius} and width of 517`, async () => {
    const p = await openSettings(radius, 517);
    assert.equal(p.$("radiusValue").textContent, String(radius), "the stored number is shown");
    assert.equal(p.$("popupWidthValue").textContent, "517");
    await fire(p.modeButton("light"), "click");
    await settle();
    assert.equal(p.store.themeMode, "light");
    assert.deepEqual(layoutOf(p.store), kept);
  });
}

test("settings: a moved slider writes its value, and a later mode switch keeps it", async () => {
  const p = await openSettings(100, 517);
  p.$("radiusRange").value = "20";
  await fire(p.$("radiusRange"), "input");
  await settle();
  assert.deepEqual(layoutOf(p.store), { radius: 20, popupWidth: 517 });
  p.$("popupWidthRange").value = "600";
  await fire(p.$("popupWidthRange"), "input");
  await fire(p.modeButton("light"), "click");
  await settle();
  assert.deepEqual(layoutOf(p.store), { radius: 20, popupWidth: 600 });
});

async function openApp(radius) {
  const p = await loadApp({ stored: { themeMode: "dark", themeColors: { bg: "#000000", panel: "#111111", text: "#ffffff", accent: "#7ef0a8", radius } } });
  const range = p.$("radiusRange");
  let value = String(Math.min(28, Math.max(0, radius)));
  Object.defineProperty(range, "value", { get: () => value, set: (v) => { value = String(Math.min(28, Math.max(0, Number(v)))); } });
  return p;
}
const storedRadius = async (p) => (await p.fitshield.storage.get(["themeColors"])).themeColors.radius;

for (const radius of [0, 100]) {
  test(`android: a colour edit or mode switch keeps a stored radius of ${radius}`, async () => {
    const p = await openApp(radius);
    p.$("accentColor").value = "#123456";
    await p.$("accentColor").dispatch("input");
    await p.settle();
    assert.equal(await storedRadius(p), radius);
    p.$("themeMode").value = "light";
    await p.$("themeMode").dispatch("change");
    await p.settle();
    assert.equal(await storedRadius(p), radius);
  });
}

test("android: a moved radius slider writes its value", async () => {
  const p = await openApp(100);
  p.$("radiusRange").value = "12";
  await p.$("radiusRange").dispatch("input");
  await p.settle();
  assert.equal(await storedRadius(p), 12);
});

test("welcome: picking a theme keeps a stored radius and popup width", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "..", "extension", "welcome.js"), "utf8");
  const setTheme = /async function setTheme\(mode\) \{[\s\S]*?\n\}/.exec(source)[0];
  const written = [];
  const sandbox = {
    chrome: { storage: { local: { get: async () => ({ theme: { radius: 100, popupWidth: 517 } }) } } },
    THEME_PRESETS: core.THEME_MODE_PRESETS,
    resolveMode: (m) => m,
    writeSettings: async (s) => { written.push(s); },
    applyTheme() {}, announceSaveFailure() {}, console
  };
  vm.createContext(sandbox);
  vm.runInContext(setTheme, sandbox);
  await sandbox.setTheme("light");
  assert.equal(written[0].theme.radius, 100);
  assert.equal(written[0].theme.popupWidth, 517);
  assert.equal(written[0].theme.bg, core.THEME_MODE_PRESETS.light.bg);
});
