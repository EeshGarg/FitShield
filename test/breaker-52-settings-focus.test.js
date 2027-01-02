"use strict";
/**
 * Breaker 52: a settings control must keep keyboard focus after its own change.
 * The page redraws the whole list around the control that was just used, so the
 * focused node leaves the document and focus falls back to <body> (top of the
 * page). The Android list already refocuses its row (app.js renderAppList).
 *
 * The fake DOM has no focus model, so focus() is given one here; "focus kept"
 * means document.activeElement is still attached to the document afterwards.
 * No browser is launched, clock or randomness used.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(store) {
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  const proto = Object.getPrototypeOf(doc.getById("customSiteInput"));
  proto.focus = function () { doc.document.activeElement = this; };
  return doc;
}

const attached = (doc, node) => {
  const walk = (parent) => (parent.children || []).some((child) => child === node || walk(child));
  return walk(doc.document.documentElement);
};

async function fire(el, type, target = el) {
  await Promise.all((el._listeners[type] || []).map((fn) => fn({ target, currentTarget: el, preventDefault() {} })));
  await sleep(300);
}

const evenings = () => ({ mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "18:00", end: "23:00" }], until: null });

test("breaker-52: toggling one custom site keeps focus on a control in the page", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }] };
  const doc = await boot(store);
  await fire(doc.getById("toggleCustomList"), "click");
  const list = doc.getById("customSiteList");
  const box = list.querySelectorAll("input").find((n) => n.dataset.key === "beta.example");
  assert.ok(box, "premise: the row is drawn");

  box.focus();
  box.checked = false;
  await fire(list, "change", { closest: () => box });

  assert.equal(store.customSites[1].enabled, false, "premise: the toggle was saved");
  assert.ok(attached(doc, doc.document.activeElement), "the focused checkbox was removed by the redraw and nothing took focus");
});

test("breaker-52: pressing a schedule day keeps focus on a control in the page", async () => {
  const store = { uiLanguage: "en", schedule: evenings() };
  const doc = await boot(store);
  const day = doc.getById("scheduleWindows").querySelectorAll("button").find((n) => n.getAttribute("aria-pressed") === "true");
  assert.ok(day, "premise: the window row is drawn");

  day.focus();
  await fire(day, "click");

  assert.equal(store.schedule.windows[0].days.length, 6, "premise: the day was saved");
  assert.ok(attached(doc, doc.document.activeElement), "the focused day button was removed by the redraw and nothing took focus");
});

test("breaker-52: a time field is not destroyed under the user by its own change event", async () => {
  const store = { uiLanguage: "en", schedule: evenings() };
  const doc = await boot(store);
  const start = doc.getById("window-0-start");
  assert.ok(start, "premise: the start field is drawn");

  // Keyboard entry: a time field can report a change while the user is still in it
  // (hour set, minutes still to be typed).
  start.focus();
  start.value = "01:00";
  await fire(start, "change");

  assert.equal(store.schedule.windows[0].start, "01:00", "premise: the change was saved");
  assert.ok(attached(doc, doc.document.activeElement), "the field being typed in was replaced, so the remaining keystrokes go nowhere");
});
