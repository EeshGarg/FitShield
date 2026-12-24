"use strict";
/**
 * The pantry, equipment and craving chips in Settings are translatable.
 *
 * They printed the raw stored value ("canned beans", "air fryer") in every
 * language: unlike the allergen chips beside them, none had a message key, so
 * the 82 non-English locales could never translate them. Each value now has an
 * English key, the chips render through it, and a locale without the string
 * still shows the old English text.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const EXT = path.join(__dirname, "..", "extension");
const PREFERENCES = fs.readFileSync(path.join(EXT, "preferences.js"), "utf8");
const EN = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));

const CRAVINGS = JSON.parse(
  `[${/const CUSTOM_CRAVINGS = \[([\s\S]*?)\];/.exec(PREFERENCES)[1]}]`
);
const slug = (value) => value.replace(/\W+/g, "_");

test("every pantry, equipment and craving value has an English string that reads as it did", () => {
  [
    ["pantry", core.PANTRY_ITEMS],
    ["equipment", core.EQUIPMENT_ITEMS],
    ["craving", CRAVINGS]
  ].forEach(([prefix, values]) => {
    assert.ok(values.length > 0, `${prefix}: no values found`);
    values.forEach((value) => {
      const key = `${prefix}_${slug(value)}`;
      assert.ok(EN[key], `${key} is missing from English`);
      assert.equal(EN[key].message, value.replace(/-/g, " "), `${key}: the English chip text changed`);
    });
  });
});

function element(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    className: "",
    textContent: "",
    title: "",
    type: "",
    value: "",
    hidden: false,
    get childElementCount() {
      return this.children.length;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren() {
      this.children = [];
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    focus() {},
    reset() {}
  };
}

async function chipsIn(messages) {
  const ids = ["dietSelect", "allergenChips", "equipmentChips", "pantryChips"];
  const elements = new Map(ids.map((id) => [id, element(id === "dietSelect" ? "select" : "div")]));
  const sandbox = {
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => element(tag),
      documentElement: { lang: "xx" },
      querySelectorAll: () => [],
      addEventListener() {}
    },
    console: { error() {}, warn() {}, log() {} },
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
      runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) }
    },
    FitShieldCore: core,
    FitShieldI18n: {
      t: (key) => (messages[key] ? messages[key].message : key),
      ready: Promise.resolve(),
      onChange() {}
    },
    Date,
    Intl,
    Math,
    setTimeout,
    clearTimeout,
    Promise
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PREFERENCES, sandbox, { filename: "preferences.js" });
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const labels = (id) => elements.get(id).children.map((chip) => chip.textContent);
  return { pantry: labels("pantryChips"), equipment: labels("equipmentChips") };
}

test("a locale that translates the chips shows its own words", async () => {
  const messages = {
    pantry_canned_beans: { message: "feijão enlatado" },
    equipment_air_fryer: { message: "air fryer (fritadeira)" }
  };
  const { pantry, equipment } = await chipsIn(messages);

  assert.equal(pantry[core.PANTRY_ITEMS.indexOf("canned beans")], "feijão enlatado");
  assert.equal(equipment[core.EQUIPMENT_ITEMS.indexOf("air fryer")], "air fryer (fritadeira)");
});

test("a locale without the strings still shows the English chips, never a key", async () => {
  const { pantry, equipment } = await chipsIn({});

  assert.deepEqual(pantry, core.PANTRY_ITEMS);
  assert.deepEqual(equipment, core.EQUIPMENT_ITEMS);
  [...pantry, ...equipment].forEach((label) => assert.ok(!/^(pantry|equipment)_/.test(label), label));
});

test("in English the chips read exactly as they did before", async () => {
  const { pantry, equipment } = await chipsIn(EN);
  assert.deepEqual(pantry, core.PANTRY_ITEMS);
  assert.deepEqual(equipment, core.EQUIPMENT_ITEMS);
});
