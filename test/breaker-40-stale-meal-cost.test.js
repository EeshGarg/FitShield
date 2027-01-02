"use strict";
/**
 * Breaker round 40: Settings reads avgMealCost / mealStatsCustomized once and
 * never again (its storage.onChanged handler ignores both). While the tab still
 * believes the cost is not customized, a currency or language change re-seeds
 * and WRITES the locale default over a cost the user set in another tab or
 * restored from a backup.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

async function openSettings() {
  const store = {};
  const doc = renderSettings(store, undefined);
  // The load seeds the locale default and persists it.
  assert.ok(await waitFor(() => "avgMealCost" in store), "premise: the page seeded a default cost");
  await settle();
  return { store, doc };
}

// What a second Settings tab (or an import) stores; this page's onChanged ignores these keys.
const saveCostElsewhere = (store) => Object.assign(store, { avgMealCost: 42, mealStatsCustomized: true });

test("breaker-40: changing currency in an older Settings tab keeps the meal cost saved in another tab", async () => {
  const { store, doc } = await openSettings();
  saveCostElsewhere(store);

  const select = doc.getById("currencyMode");
  select.value = "EUR";
  for (const fn of select._listeners.change) await fn({ target: select });
  await settle();

  assert.equal(store.currency, "EUR", "premise: the currency change was saved");
  assert.equal(store.avgMealCost, 42, "the user's own meal cost was replaced by the locale default");
});

test("breaker-40: a language change in an older Settings tab keeps the meal cost saved in another tab", async () => {
  const { store, doc } = await openSettings();
  saveCostElsewhere(store);

  // Same path i18n.js takes when another tab changes uiLanguage.
  await doc.globals.FitShieldI18n.setLanguage("de");
  await settle();

  assert.equal(store.avgMealCost, 42, "the user's own meal cost was replaced by the locale default");
});
