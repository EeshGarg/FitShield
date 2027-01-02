"use strict";
/**
 * Editing "Your own alternatives" in Settings, driven by EXECUTING
 * extension/preferences.js against a stub DOM.
 *
 * The edit form remembers the entry it is editing by POSITION (ids are not
 * guaranteed unique, so the delete and update paths deliberately work by
 * position). That made the position a liability the moment the list changed
 * underneath an open edit:
 *
 *   - Edit B in [A, B, C], Remove A, Save: the list is now [B, C], position 1
 *     is C, and Save wrote B's edited text over C. C was gone, no undo.
 *   - Edit the last entry, Remove one above it, Save: position 2 no longer
 *     existed, so Save appended a duplicate.
 *   - With two Settings tabs open, a Remove or a Save in one tab acted on a
 *     list the other tab had already changed.
 *
 * Each case is pinned here by what ends up in storage.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");

const PREFERENCES = fs.readFileSync(path.join(__dirname, "..", "extension", "preferences.js"), "utf8");
const EN = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "extension", "_locales", "en", "messages.json"), "utf8")
);

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    dataset: {},
    listeners: {},
    style: {},
    className: "",
    id: "",
    type: "",
    value: "",
    hidden: false,
    _text: "",
    get childElementCount() {
      return this.children.length;
    },
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    },
    set textContent(value) {
      this.children = [];
      this._text = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((node) => this.children.push(node));
    },
    replaceChildren(...nodes) {
      this.children = nodes.slice();
      this._text = "";
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    async fire(type) {
      for (const fn of this.listeners[type] || []) {
        await fn({ target: this, preventDefault() {} });
      }
    },
    focus() {},
    reset() {},
    all(predicate, out = []) {
      this.children.forEach((child) => {
        if (predicate(child)) {
          out.push(child);
        }
        child.all(predicate, out);
      });
      return out;
    }
  };
}

const FORM_IDS = [
  "customAltForm",
  "customAltList",
  "customAltEmpty",
  "customAltName",
  "customAltDescription",
  "customAltIngredients",
  "customAltSteps",
  "customAltMinutes",
  "customAltDiet",
  "customAltEquipment",
  "customAltCravings",
  "customAltCancel",
  "customAltSave",
  "customAltNotice"
];

async function settled() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

async function bootSettings(store) {
  const elements = new Map();
  FORM_IDS.forEach((id) => {
    const node = makeElement(id === "customAltForm" ? "form" : "div");
    node.id = id;
    elements.set(id, node);
  });

  const data = { ...store };
  const sandbox = {
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeElement(tag),
      documentElement: { lang: "en" },
      querySelectorAll: () => [],
      addEventListener() {}
    },
    console: { error() {}, warn() {}, log() {} },
    chrome: {
      storage: {
        local: {
          get(keys) {
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((key) => {
              if (key in data) {
                out[key] = JSON.parse(JSON.stringify(data[key]));
              }
            });
            return Promise.resolve(out);
          },
          set(partial) {
            Object.assign(data, JSON.parse(JSON.stringify(partial)));
            return Promise.resolve();
          }
        },
        onChanged: { addListener() {} }
      },
      runtime: { getURL: (p) => p, sendMessage: () => Promise.resolve({ ok: true }) }
    },
    FitShieldCore: core,
    FitShieldI18n: {
      t(key, subs) {
        const entry = EN[key];
        return entry
          ? String(entry.message).replace(/\$(\d)/g, (_, n) => String((subs || [])[Number(n) - 1] ?? ""))
          : key;
      },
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
  await settled();

  const el = (id) => elements.get(id);
  const button = (label, title) => {
    const found = el("customAltList").all((node) => node.getAttribute("aria-label") === `${label}: ${title}`);
    assert.equal(found.length, 1, `expected one "${label}" button for ${title}`);
    return found[0];
  };

  return {
    data,
    el,
    edit: async (title) => {
      await button(EN.editButton.message, title).fire("click");
      await settled();
    },
    remove: async (title) => {
      await button(EN.removeButton.message, title).fire("click");
      await settled();
    },
    save: async () => {
      await el("customAltForm").fire("submit");
      await settled();
    },
    titles: () => data.customAlternatives.map((entry) => entry.title)
  };
}

function recipe(id, title) {
  const result = core.sanitizeCustomAlternative({
    id,
    name: title,
    ingredients: ["1 thing"],
    steps: [`Make ${title}.`],
    totalMinutes: 10,
    diet: "omnivore",
    equipment: ["stove"],
    cravings: [],
    categories: []
  });
  assert.ok(result.ok);
  return result.value;
}

const three = () => [recipe("custom-a", "A"), recipe("custom-b", "B"), recipe("custom-c", "C")];

test("editing an entry still updates it in place", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("B");
  ui.el("customAltName").value = "B edited";
  await ui.save();

  assert.deepEqual(ui.titles(), ["A", "B edited", "C"]);
  assert.equal(ui.data.customAlternatives[1].id, "custom-b", "the edited entry keeps its id");
});

test("removing an entry ABOVE the one being edited does not make Save overwrite another recipe", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("B");
  ui.el("customAltName").value = "B edited";
  await ui.remove("A");
  await ui.save();

  assert.deepEqual(ui.titles(), ["B edited", "C"], "C must survive; B's edit must land on B");
  assert.deepEqual(
    ui.data.customAlternatives.map((entry) => entry.id),
    ["custom-b", "custom-c"]
  );
});

test("removing an entry above the LAST one being edited does not add a duplicate", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("C");
  ui.el("customAltName").value = "C edited";
  await ui.remove("A");
  await ui.save();

  assert.deepEqual(ui.titles(), ["B", "C edited"]);
});

test("removing an entry BELOW the one being edited leaves the edit on target", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("A");
  ui.el("customAltName").value = "A edited";
  await ui.remove("C");
  await ui.save();

  assert.deepEqual(ui.titles(), ["A edited", "B"]);
});

test("removing the entry being edited ends the edit, and Save then adds rather than overwrites", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("B");
  await ui.remove("B");

  assert.equal(ui.el("customAltCancel").hidden, true, "the form must leave edit mode");
  assert.equal(ui.el("customAltSave").textContent, EN.customAltSave.message);

  ui.el("customAltName").value = "New one";
  ui.el("customAltSteps").value = "Do it.";
  await ui.save();

  assert.deepEqual(ui.titles(), ["A", "C", "New one"]);
});

test("Remove in a stale tab deletes the recipe that was clicked, not whatever moved into its row", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  // Another Settings tab removes A. This tab still shows [A, B, C].
  ui.data.customAlternatives = ui.data.customAlternatives.slice(1);
  await ui.remove("B");

  assert.deepEqual(ui.titles(), ["C"], "B was clicked, so B goes; C must stay");
});

test("Remove in a stale tab does nothing when the clicked recipe is already gone", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  ui.data.customAlternatives = [ui.data.customAlternatives[0], ui.data.customAlternatives[2]];
  await ui.remove("B");

  assert.deepEqual(ui.titles(), ["A", "C"]);
});

test("Save in a stale tab writes the edit onto the right recipe and keeps the other tab's additions", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("C");
  ui.el("customAltName").value = "C edited";

  // Another tab removes A and adds D while this edit is open.
  ui.data.customAlternatives = [...ui.data.customAlternatives.slice(1), recipe("custom-d", "D")];
  await ui.save();

  assert.deepEqual(ui.titles(), ["B", "C edited", "D"]);
});

test("Save keeps an edit whose entry was removed in another tab, as a new entry", async () => {
  const ui = await bootSettings({ customAlternatives: three() });

  await ui.edit("B");
  ui.el("customAltName").value = "B edited";
  ui.data.customAlternatives = [ui.data.customAlternatives[0], ui.data.customAlternatives[2]];
  await ui.save();

  assert.deepEqual(ui.titles(), ["A", "C", "B edited"], "nothing is overwritten and the typed edit is not lost");
  assert.notEqual(ui.data.customAlternatives[2].id, "custom-c");
});

test("with duplicate ids, Remove still deletes exactly the clicked row", async () => {
  const twins = [recipe("custom-x", "First"), recipe("custom-x", "Second"), recipe("custom-y", "Other")];
  const ui = await bootSettings({ customAlternatives: twins });

  await ui.remove("Second");

  assert.deepEqual(ui.titles(), ["First", "Other"]);
});
