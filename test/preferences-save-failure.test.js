"use strict";
/**
 * preferences.js save() failure path: a rejected storage write must not throw out
 * of the handler, must leave storage untouched, must re-render the control from
 * stored state and must announce saveFailedNotice. Covers the friction chips,
 * kitchen chips, schedule and custom alternatives (the toggles, diet select and
 * recap are covered in breaker-8-extension-ui.test.js).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(store) {
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  return doc;
}

async function fire(el, type, ev = {}) {
  const rejected = [];
  await Promise.all((el._listeners[type] || []).map((fn) =>
    Promise.resolve().then(() => fn({ target: el, currentTarget: el, preventDefault() {}, ...ev }))
      .catch((e) => rejected.push(String(e && e.message)))));
  await sleep(200);
  return rejected;
}

const failWrites = (doc) => {
  const local = doc.globals.chrome.storage.local;
  const real = local.set;
  local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  return () => { local.set = real; };
};

const notice = (doc, id) => doc.getById(id).textContent;
const chips = (doc, id) => doc.getById(id).children;

for (const [id, label, region] of [
  ["frictionPresets", "friction chip", "frictionNotice"],
  ["allergenChips", "allergen chip", "kitchenNotice"],
  ["equipmentChips", "equipment chip", "kitchenNotice"],
  ["pantryChips", "pantry chip", "kitchenNotice"]
]) {
  test(`preferences: rejected write on a ${label} announces and keeps the stored state`, async () => {
    const store = { uiLanguage: "en" };
    const doc = await boot(store);
    const button = chips(doc, id)[chips(doc, id).length - 1];
    assert.ok(button, "premise: chip rendered");
    const pressedBefore = button.getAttribute("aria-pressed");
    const before = JSON.stringify(store);
    const restore = failWrites(doc);
    const rejected = await fire(button, "click");
    restore();
    assert.deepEqual(rejected, []);
    assert.equal(JSON.stringify(store), before, "nothing was written");
    assert.match(notice(doc, region), /could not save/i);
    const after = chips(doc, id)[chips(doc, id).length - 1];
    assert.equal(after.getAttribute("aria-pressed"), pressedBefore, "chip still shows the stored state");
  });
}

test("preferences: rejected schedule write announces and does not throw", async () => {
  const store = { uiLanguage: "en" };
  const doc = await boot(store);
  const before = JSON.stringify(store);
  const restore = failWrites(doc);
  const rejected = await fire(doc.getById("addScheduleWindow"), "click");
  restore();
  assert.deepEqual(rejected, []);
  assert.equal(JSON.stringify(store), before);
  assert.match(notice(doc, "scheduleStatus"), /could not save/i);
});

test("preferences: rejected custom alternative write announces and keeps the form", async () => {
  const store = { uiLanguage: "en" };
  const doc = await boot(store);
  doc.getById("customAltName").value = "Toast";
  doc.getById("customAltSteps").value = "Toast the bread.";
  const before = JSON.stringify(store);
  const restore = failWrites(doc);
  const rejected = await fire(doc.getById("customAltForm"), "submit");
  restore();
  assert.deepEqual(rejected, []);
  assert.equal(JSON.stringify(store), before);
  assert.match(notice(doc, "customAltNotice"), /could not save/i);
  assert.equal(doc.getById("customAltName").value, "Toast", "the typed entry is not discarded");
  assert.doesNotMatch(doc.getById("customAltNotice").textContent, /saved/i);
});
