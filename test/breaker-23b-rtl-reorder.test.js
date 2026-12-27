"use strict";
/**
 * Breaker round 23b: the settings section-reorder handle must follow reading
 * direction. BEHAVIOUR: the real settings.js runs on test/helpers/settings-dom.js,
 * the handle's keydown listener is fired, and the resulting section order is read.
 * In RTL, ArrowRight moves a section earlier and ArrowLeft later; Up/Down never swap.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings } = require("./helpers/settings-dom.js");

process.on("unhandledRejection", () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(dir) {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  d.document.dir = dir;
  await sleep(60);
  // The shared fake DOM's insertBefore does not detach a node from its old slot
  // (a real DOM moves it) and has no nextSibling; give the layout real semantics.
  const layout = d.document.querySelector(".layout");
  for (const sec of layout.children) {
    Object.defineProperty(sec, "nextSibling", { get: () => layout.children[layout.children.indexOf(sec) + 1] || null, configurable: true });
  }
  const realInsert = layout.insertBefore.bind(layout);
  layout.insertBefore = (node, ref) => {
    const i = layout.children.indexOf(node);
    if (i >= 0) layout.children.splice(i, 1);
    return realInsert(node, ref);
  };
  const handles = d.document.querySelectorAll(".drag-handle");
  assert.ok(handles.length >= 3, "reorder handles were created");
  return { d, handles };
}
const order = (d) => d.document.querySelectorAll(".section").map((s) => s.attributes.id);
function press(handle, key) {
  let prevented = false;
  for (const fn of handle._listeners.keydown || []) fn({ key, preventDefault() { prevented = true; } });
  return prevented;
}

for (const [dir, earlier, later] of [["ltr", "ArrowLeft", "ArrowRight"], ["rtl", "ArrowRight", "ArrowLeft"]]) {
  test(`reorder handle (${dir}): ${earlier} moves a section earlier, ${later} later`, async () => {
    const { d, handles } = await setup(dir);
    const before = order(d);
    const h = handles[1];
    const id = h.parentNode.attributes.id;
    assert.ok(press(h, later));
    const after = order(d);
    assert.equal(after.indexOf(id), before.indexOf(id) + 1, `${later} moved it later`);
    assert.ok(press(h, earlier));
    assert.deepEqual(order(d), before, `${earlier} moved it back`);
    assert.ok(press(h, earlier));
    assert.equal(order(d).indexOf(id), before.indexOf(id) - 1, `${earlier} moved it earlier`);
  });
}

test("reorder handle: ArrowUp/ArrowDown keep their meaning under rtl", async () => {
  const { d, handles } = await setup("rtl");
  const before = order(d);
  const h = handles[1];
  const id = h.parentNode.attributes.id;
  press(h, "ArrowDown");
  assert.equal(order(d).indexOf(id), before.indexOf(id) + 1);
  press(h, "ArrowUp");
  assert.deepEqual(order(d), before);
});
