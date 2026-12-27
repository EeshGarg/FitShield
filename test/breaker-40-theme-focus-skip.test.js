"use strict";
/**
 * Breaker round 40: the theme storage.onChanged listener in settings.js ignores
 * another tab's theme while a theme control here has focus, and never retries.
 * The page keeps the old colours, and the next edit writes all of them back.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const MINE = { bg: "#101010", panel: "#202020", border: "#303030", text: "#f0f0f0", muted: "#b0b0b0", accent: "#70e0a0", radius: 16, popupWidth: 516 };
const OTHER_BG = "#223344";

// The harness discards storage listeners, so collect them as the context is made.
function openSettings(store) {
  const listeners = [];
  const createContext = vm.createContext;
  vm.createContext = (sandbox, ...rest) => {
    sandbox.chrome.storage.onChanged.addListener = (fn) => listeners.push(fn);
    return createContext.call(vm, sandbox, ...rest);
  };
  try {
    return { doc: renderSettings(store, undefined), listeners };
  } finally {
    vm.createContext = createContext;
  }
}

const fire = async (el, type) => {
  for (const fn of el._listeners[type] || []) await fn({ type, target: el, currentTarget: el });
};

// Another tab saves a new background while `focused` says whether a control here is held.
async function otherTabChangesBackground({ focused }) {
  const store = { theme: { ...MINE }, themeMode: "dark" };
  const { doc, listeners } = openSettings(store);
  const bg = doc.getById("bgColor");
  assert.ok(await waitFor(() => bg.value === MINE.bg && "avgMealCost" in store), "premise: the page loaded");

  if (focused) doc.document.activeElement = bg;
  store.theme = { ...MINE, bg: OTHER_BG };
  listeners.forEach((fn) => fn({ theme: { oldValue: MINE, newValue: store.theme } }, "local"));
  await settle();
  return { store, doc, bg };
}

async function leaveFocus(doc, el) {
  doc.document.activeElement = doc.document.body;
  for (const type of ["change", "blur", "focusout"]) await fire(el, type);
  await settle();
}

async function editAccent(doc) {
  const accent = doc.getById("accentColor");
  doc.document.activeElement = accent;
  accent.value = "#ff8800";
  await fire(accent, "input");
  await settle();
}

test("breaker-40 control: with no theme control focused, the other tab's colour survives a later edit", async () => {
  const { store, doc } = await otherTabChangesBackground({ focused: false });
  await editAccent(doc);
  assert.equal(store.theme.accent, "#ff8800");
  assert.equal(store.theme.bg, OTHER_BG);
});

test("breaker-40: the page shows the other tab's colour once focus leaves", async () => {
  const { doc, bg } = await otherTabChangesBackground({ focused: true });
  await leaveFocus(doc, bg);
  assert.equal(bg.value, OTHER_BG);
});

test("breaker-40: a later edit to another colour keeps the other tab's background", async () => {
  const { store, doc, bg } = await otherTabChangesBackground({ focused: true });
  await leaveFocus(doc, bg);
  await editAccent(doc);
  assert.equal(store.theme.accent, "#ff8800", "premise: this tab's edit was saved");
  assert.equal(store.theme.bg, OTHER_BG, "the other tab's background was written back to the old colour");
});
