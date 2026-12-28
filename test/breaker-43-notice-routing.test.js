"use strict";
/**
 * A failed preferences save is announced beside its own section, not in the
 * distant blocklist notice; a newer save in that section clears the message; a
 * page without the section region still announces in the blocklist notice.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REGIONS = ["frictionNotice", "kitchenNotice", "recapNotice", "customAltNotice", "blocklistNotice"];
const FAILED = /could not save/i;

async function boot() {
  const doc = renderSettings({ uiLanguage: "en" });
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  return doc;
}

async function fire(el, type) {
  await Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, currentTarget: el, preventDefault() {} })));
  await sleep(200);
}

function failWrites(doc) {
  const local = doc.globals.chrome.storage.local;
  const real = local.set;
  local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  return () => { local.set = real; };
}

const text = (doc, id) => doc.getById(id).textContent;
const lastChip = (doc, id) => doc.getById(id).children[doc.getById(id).children.length - 1];

function toggle(doc, id) {
  const input = doc.getById(id);
  input.checked = !input.checked;
  return fire(input, "change");
}

const CONTROLS = [
  ["friction preset", "frictionNotice", (doc) => fire(lastChip(doc, "frictionPresets"), "click")],
  ["ask-intent toggle", "frictionNotice", (doc) => toggle(doc, "askIntentToggle")],
  ["repeat-friction toggle", "frictionNotice", (doc) => toggle(doc, "repeatFrictionToggle")],
  ["diet select", "kitchenNotice", (doc) => fire(doc.getById("dietSelect"), "change")],
  ["allergen chip", "kitchenNotice", (doc) => fire(lastChip(doc, "allergenChips"), "click")],
  ["equipment chip", "kitchenNotice", (doc) => fire(lastChip(doc, "equipmentChips"), "click")],
  ["pantry chip", "kitchenNotice", (doc) => fire(lastChip(doc, "pantryChips"), "click")],
  ["recap toggle", "recapNotice", (doc) => toggle(doc, "recapEnabled")]
];

for (const [label, region, use] of CONTROLS) {
  test(`preferences: a failed ${label} save is announced in ${region} and cleared by the next save`, async () => {
    const doc = await boot();
    const restore = failWrites(doc);
    await use(doc);
    restore();
    for (const id of REGIONS) {
      if (id === region) assert.match(text(doc, id), FAILED);
      else assert.doesNotMatch(text(doc, id), FAILED, id);
    }

    await use(doc);
    assert.equal(text(doc, region), "");
  });
}

test("preferences: a new save empties the section's stale message before the write settles", async () => {
  const doc = await boot();
  const restore = failWrites(doc);
  await toggle(doc, "recapEnabled");
  restore();
  assert.match(text(doc, "recapNotice"), FAILED, "premise");

  const local = doc.globals.chrome.storage.local;
  const real = local.set;
  let during = null;
  local.set = async (value) => { during = text(doc, "recapNotice"); return real(value); };
  await toggle(doc, "recapEnabled");
  local.set = real;
  assert.equal(during, "");
});

test("preferences: a save in one section leaves another section's message", async () => {
  const doc = await boot();
  const restore = failWrites(doc);
  await toggle(doc, "askIntentToggle");
  restore();
  await toggle(doc, "recapEnabled");
  assert.match(text(doc, "frictionNotice"), FAILED);
});

for (const [label, region, use] of CONTROLS) {
  test(`preferences: without ${region} a failed ${label} save falls back to the blocklist notice`, async () => {
    const doc = await boot();
    const find = doc.globals.document.getElementById;
    doc.globals.document.getElementById = (id) => (id === region ? null : find(id));
    const restore = failWrites(doc);
    await use(doc);
    restore();
    assert.match(text(doc, "blocklistNotice"), FAILED);
  });
}
