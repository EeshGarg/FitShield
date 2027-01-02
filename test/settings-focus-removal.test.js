"use strict";
/**
 * Where keyboard focus lands on the settings page when the control in use is
 * removed or disabled by its own action (breaker round 52 follow-on to
 * breaker-52-settings-focus.test.js), and that a time field keeps the newest of
 * two quick edits.
 *
 * The fake DOM has no focus model, so focus() and isConnected are given one
 * here: a disabled or detached control cannot take focus, as in a browser.
 * No browser is launched.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const core = require("../extension/fitshield-core.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const attached = (doc, node) => {
  const walk = (parent) => (parent.children || []).some((child) => child === node || walk(child));
  return walk(doc.document.documentElement);
};

async function boot(store) {
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  const proto = Object.getPrototypeOf(doc.getById("customSiteInput"));
  proto.focus = function () {
    if (!this.disabled && attached(doc, this)) { doc.document.activeElement = this; }
  };
  Object.defineProperty(proto, "isConnected", { configurable: true, get() { return attached(doc, this); } });
  return doc;
}

const run = (el, type, target = el) =>
  Promise.all((el._listeners[type] || []).map((fn) => fn({ target, currentTarget: el, preventDefault() {} })));

async function fire(el, type, target = el) {
  await run(el, type, target);
  await sleep(300);
}

const focusedIs = (doc, expected, message) => {
  const actual = doc.document.activeElement;
  const name = (node) => (node ? `${node.tagName} ${node.id || JSON.stringify(node.dataset)}` : String(node));
  assert.ok(actual === expected, `${message}: focus is on ${name(actual)}, expected ${name(expected)}`);
};

// ---------------------------------------------------------------------------
// Custom sites
// ---------------------------------------------------------------------------

test("removing a custom site focuses the next row, then the previous row, then the add field", async () => {
  const store = {
    uiLanguage: "en",
    customSites: ["alpha.example", "beta.example", "gamma.example"].map((domain) => ({ domain, enabled: true }))
  };
  const doc = await boot(store);
  await fire(doc.getById("toggleCustomList"), "click");
  const list = doc.getById("customSiteList");
  const removeButton = (domain) => list.querySelectorAll("button").find((n) => n.dataset.removeDomain === domain);

  async function remove(domain) {
    const button = removeButton(domain);
    assert.ok(button, `premise: ${domain} is drawn`);
    button.focus();
    const handled = run(list, "click", { closest: () => button });
    assert.equal(doc.getById("confirmOverlay").hidden, false, "premise: the removal asks first");
    await run(doc.getById("confirmOk"), "click");
    await handled;
    await sleep(300);
    assert.ok(!store.customSites.some((site) => site.domain === domain), `premise: ${domain} was removed`);
  }

  await remove("beta.example");
  focusedIs(doc, removeButton("gamma.example"), "middle row removed, the next row's Remove");

  await remove("gamma.example");
  focusedIs(doc, removeButton("alpha.example"), "last row removed, the previous row's Remove");

  await remove("alpha.example");
  focusedIs(doc, doc.getById("customSiteInput"), "only row removed, the add field");
});

// ---------------------------------------------------------------------------
// Schedule windows
// ---------------------------------------------------------------------------

const everyDay = () => [0, 1, 2, 3, 4, 5, 6];
const windowsSchedule = (starts) => ({
  mode: "windows",
  windows: starts.map((start) => ({ days: everyDay(), start, end: "23:00" })),
  until: null
});

const windowRemove = (doc, index) =>
  doc.getById("scheduleWindows").children[index].querySelectorAll("button")
    .find((n) => n.dataset.focusField === "remove");

test("removing a schedule window focuses the same control on the nearest row, then Add a window", async () => {
  const store = { uiLanguage: "en", schedule: windowsSchedule(["08:00", "12:00", "18:00"]) };
  const doc = await boot(store);
  const starts = () => store.schedule.windows.map((w) => w.start);

  async function remove(index) {
    const button = windowRemove(doc, index);
    button.focus();
    await fire(button, "click");
  }

  await remove(1);
  assert.deepEqual(starts(), ["08:00", "18:00"], "premise: the middle window was removed");
  focusedIs(doc, windowRemove(doc, 1), "middle window removed, Remove on the row that took its place");

  await remove(1);
  assert.deepEqual(starts(), ["08:00"], "premise: the last window was removed");
  focusedIs(doc, windowRemove(doc, 0), "last window removed, Remove on the previous row");

  await remove(0);
  assert.deepEqual(starts(), [], "premise: the only window was removed");
  focusedIs(doc, doc.getById("addScheduleWindow"), "no window left, Add a window");
});

test("reaching the window cap moves focus from Add a window to the last row's Remove", async () => {
  const starts = Array.from({ length: core.MAX_WINDOWS - 1 }, (_, i) => `${String(i % 23).padStart(2, "0")}:00`);
  const store = { uiLanguage: "en", schedule: windowsSchedule(starts) };
  const doc = await boot(store);
  const add = doc.getById("addScheduleWindow");
  assert.equal(add.disabled, false, "premise: one window below the cap");

  add.focus();
  await fire(add, "click");

  assert.equal(store.schedule.windows.length, core.MAX_WINDOWS, "premise: the window was added");
  assert.equal(add.disabled, true, "premise: the button is disabled at the cap");
  focusedIs(doc, windowRemove(doc, core.MAX_WINDOWS - 1), "cap reached, the last row's Remove");
});

test("two quick edits to a time field keep the second one", async () => {
  const store = { uiLanguage: "en", schedule: windowsSchedule(["18:00"]) };
  const doc = await boot(store);
  const input = doc.getById("window-0-start");
  input.focus();

  input.value = "01:00";
  const first = run(input, "change");
  input.value = "01:30";
  const second = run(input, "change");

  // Record anything the page writes into the field from here on: putting the
  // older time back, even briefly, overwrites what the user is typing.
  let shown = input.value;
  const written = [];
  Object.defineProperty(input, "value", {
    configurable: true,
    get: () => shown,
    set: (value) => { shown = String(value); written.push(shown); }
  });

  await Promise.all([first, second]);
  assert.ok(await waitFor(() => store.schedule.windows[0].start === "01:30", 5000), "the second edit was not saved");
  await sleep(300);

  assert.deepEqual(written.filter((value) => value !== "01:30"), [], "the field was reset to an older time");
  assert.equal(doc.getById("window-0-start"), input, "the field was replaced");
  assert.equal(input.value, "01:30");
  focusedIs(doc, input, "the field being edited");
});

// ---------------------------------------------------------------------------
// Custom recipes
// ---------------------------------------------------------------------------

const recipe = (title) => {
  const result = core.sanitizeCustomAlternative({ name: title, ingredients: ["oats"], steps: ["cook"], totalMinutes: 5 });
  assert.ok(result.ok, "premise: a valid recipe");
  return result.value;
};

test("removing a custom recipe focuses the nearest row's Remove, then the recipe name field", async () => {
  const store = { uiLanguage: "en", customAlternatives: ["One", "Two", "Three"].map(recipe) };
  const doc = await boot(store);
  const list = doc.getById("customAltList");
  const titles = () => store.customAlternatives.map((entry) => entry.title);
  const removeButton = (index) =>
    list.children[index].querySelectorAll("button").find((n) => n.dataset.focusField === "remove");

  async function remove(index) {
    const button = removeButton(index);
    button.focus();
    await fire(button, "click");
  }

  await remove(1);
  assert.deepEqual(titles(), ["One", "Three"], "premise: the middle recipe was removed");
  focusedIs(doc, removeButton(1), "middle recipe removed, Remove on the row that took its place");

  await remove(1);
  assert.deepEqual(titles(), ["One"], "premise: the last recipe was removed");
  focusedIs(doc, removeButton(0), "last recipe removed, Remove on the previous row");

  await remove(0);
  assert.deepEqual(titles(), [], "premise: the only recipe was removed");
  focusedIs(doc, doc.getById("customAltName"), "no recipe left, the name field");
});
