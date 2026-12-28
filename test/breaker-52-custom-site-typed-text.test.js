"use strict";
/**
 * Breaker 52: the custom-site add must not wipe what was typed while it was in
 * flight. A second Enter during the first add is ignored (one add at a time),
 * and the first reply then empties the field, so the second site is neither
 * added nor left on screen. The worker reply is held here to stand for a
 * suspended worker waking up. Deterministic: the reply is released by hand.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("breaker-52: a site typed while an earlier add is pending is not erased by that add's reply", async () => {
  const store = { uiLanguage: "en" };
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);

  const runtime = doc.globals.chrome.runtime;
  const send = runtime.sendMessage;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  runtime.sendMessage = async (message) => {
    if (message.type === "addCustomSite") await gate;
    return send(message);
  };

  const input = doc.getById("customSiteInput");
  const button = doc.getById("addCustomSite");
  const press = () => (button._listeners.click || []).map((fn) => fn({ target: button, preventDefault() {} }));

  input.value = "first.example";
  const first = press();
  input.value = "second.example";
  const second = press();
  release();
  await Promise.all([...first, ...second]);
  await sleep(300);

  const added = (store.customSites || []).map((site) => site.domain);
  assert.ok(added.includes("first.example"), "premise: the first add landed");
  assert.ok(added.includes("second.example") || input.value === "second.example",
    `second.example was not added and the field reads "${input.value}"`);
});
