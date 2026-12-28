"use strict";
/** Breaker 43: the custom-alternative form must not claim a save that did not happen. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const core = require("../extension/fitshield-core.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(store) {
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  // The harness has no HTMLFormElement.reset(); the page calls it after a save.
  doc.getById("customAltForm").reset = () => {
    ["customAltName", "customAltDescription", "customAltIngredients", "customAltSteps"].forEach((id) => { doc.getById(id).value = ""; });
  };
  return doc;
}

async function fire(el, type) {
  await Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, currentTarget: el, preventDefault() {} })));
  await sleep(200);
}

async function submitRecipe(doc, name) {
  doc.getById("customAltName").value = name;
  doc.getById("customAltSteps").value = "Do the step.";
  doc.getById("customAltMinutes").value = "10";
  await fire(doc.getById("customAltForm"), "submit");
}

test("breaker-43 recipes: a recipe past the 60 cap is not reported as saved and then dropped", async () => {
  const full = Array.from({ length: core.CUSTOM_LIMITS.total }, (_, i) => ({ id: `r${i}`, title: `R${i}`, steps: ["s"] }));
  const store = { uiLanguage: "en", customAlternatives: full };
  const doc = await boot(store);
  await submitRecipe(doc, "Sixty-first");

  const kept = core.readSettings(store).customAlternatives.some((entry) => entry.title === "Sixty-first");
  const claimed = /saved/i.test(doc.getById("customAltNotice").textContent);
  assert.ok(!claimed || kept, `notice "${doc.getById("customAltNotice").textContent}" but the recipe is dropped on read`);
});

test("breaker-43 recipes: a rejected update does not leave the earlier Saved notice standing", async () => {
  const store = { uiLanguage: "en" };
  const doc = await boot(store);
  await submitRecipe(doc, "Toast");
  assert.match(doc.getById("customAltNotice").textContent, /saved/i, "premise: first save announced");

  const local = doc.globals.chrome.storage.local;
  local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  // Second attempt, same name (the user re-adding or correcting it), refused.
  await submitRecipe(doc, "Toast");

  assert.equal(store.customAlternatives.length, 1, "premise: the second write was refused");
  assert.doesNotMatch(doc.getById("customAltNotice").textContent, /saved/i);
});
