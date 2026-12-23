"use strict";
/**
 * Money and currency names follow the display language, for EVERY shipped
 * locale id, including the ones with a region.
 *
 * FitShield's locale ids are Chrome _locales folder names: "pt_BR", "zh_CN",
 * "zh_TW", "pt_PT", "es_419". Settings hands that id straight to currency.js,
 * and Intl rejects an underscore, so every formatter threw and fell back: the
 * savings figure used the browser's own number format ("R$1,234.5" for a
 * Brazilian Portuguese profile, not "R$ 1.234,50") and the currency picker
 * showed bare codes ("BRL") instead of localized names ("Real brasileiro").
 * Language-only ids ("de", "ja") were never affected, which is why it hid.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const currency = require("../extension/currency.js");

const LOCALES = fs
  .readdirSync(path.join(__dirname, "..", "extension", "_locales"))
  .filter((name) => fs.existsSync(path.join(__dirname, "..", "extension", "_locales", name, "messages.json")));

const REGIONAL = LOCALES.filter((name) => name.includes("_"));

test("the shipped locales include the regional ids this is about", () => {
  ["pt_BR", "zh_CN", "zh_TW"].forEach((id) => assert.ok(LOCALES.includes(id), `${id} is no longer shipped`));
  assert.ok(REGIONAL.length >= 3);
});

test("a regional locale id formats money exactly as its Intl tag does", () => {
  REGIONAL.forEach((id) => {
    const tag = id.replace(/_/g, "-");
    const code = currency.localeDefaults(id).currency;

    assert.equal(
      currency.formatMoney(1234.5, code, id),
      new Intl.NumberFormat(tag, { style: "currency", currency: code }).format(1234.5),
      `${id}: money is not formatted for ${tag}`
    );
  });
});

test("a regional locale id names currencies in its own language", () => {
  REGIONAL.forEach((id) => {
    const tag = id.replace(/_/g, "-");
    const code = currency.localeDefaults(id).currency;
    const expected = new Intl.DisplayNames([tag], { type: "currency" }).of(code);

    assert.equal(currency.displayName(code, id), expected, `${id}: the picker would show ${code}`);
    assert.notEqual(currency.displayName(code, id), code);
  });
});

test("the symbol for a regional id is the one its Intl tag uses", () => {
  REGIONAL.forEach((id) => {
    const tag = id.replace(/_/g, "-");
    const code = currency.localeDefaults(id).currency;
    const part = new Intl.NumberFormat(tag, { style: "currency", currency: code })
      .formatToParts(0)
      .find((p) => p.type === "currency");

    assert.equal(currency.symbolFor(code, id), part.value, id);
  });
});

test("Brazilian Portuguese reads the way a Brazilian reader expects", () => {
  // Intl's own output, so the test does not depend on the ICU build's spacing.
  const expected = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(1234.5);
  assert.equal(currency.formatMoney(1234.5, "BRL", "pt_BR"), expected);
  assert.match(expected, /1\.234,50/, "precondition: this ICU build groups and decimals the Brazilian way");
});

test("the hyphenated, language-only and empty forms are unchanged", () => {
  assert.equal(currency.formatMoney(12, "EUR", "de"), new Intl.NumberFormat("de", { style: "currency", currency: "EUR", minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(12));
  assert.equal(currency.formatMoney(12.5, "BRL", "pt-BR"), currency.formatMoney(12.5, "BRL", "pt_BR"));
  assert.equal(currency.formatMoney(12, "USD", ""), currency.formatMoney(12, "USD", "en"));
  assert.equal(currency.displayName("USD", undefined), currency.displayName("USD", "en"));
});
