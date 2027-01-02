"use strict";

// The page fallbacks used when no worker answers must not release a pass limit:
// "Reset blocking options" removes passDailyLimit and passCooldownMinutes, and
// an unrecorded limit has to be recorded as enforced before its value goes.

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { renderPopup, settle } = require("./helpers/popup-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const SENDER = { id: "test", url: "chrome-extension://test/settings.html", frameId: 0 };
const LIMITS = { passDailyLimit: 2, passCooldownMinutes: 30 };

/** No worker from here on, and removals that really remove. */
function dropWorker(chrome, store) {
  chrome.runtime.sendMessage = async () => {
    throw new Error("Could not establish connection. Receiving end does not exist.");
  };
  chrome.storage.local.remove = async (keys) => {
    [].concat(keys).forEach((key) => delete store[key]);
  };
}

const fire = (element) => element._listeners.click.forEach((fn) => fn({ target: element, preventDefault() {} }));

for (const [name, enforced] of [["a string", "junk"], ["missing", undefined]]) {
  test(`Reset blocking options with no worker keeps the limits when passLimitEnforced is ${name}`, async () => {
    const store = { schemaVersion: Core.SCHEMA_VERSION };
    const page = renderSettings(store, { ok: true });
    const $ = (id) => page.getById(id);
    await new Promise((done) => setTimeout(done, 100));
    Object.assign(store, LIMITS);
    if (enforced === undefined) delete store.passLimitEnforced;
    else store.passLimitEnforced = enforced;
    dropWorker(page.globals.chrome, store);

    fire($("resetBlocking"));
    fire($("confirmOk"));
    assert.ok(await waitFor(() => !("passDailyLimit" in store)), "the reset never removed the values");

    assert.equal("passCooldownMinutes" in store, false);
    assert.deepEqual({ ...store.passLimitEnforced }, LIMITS);

    const bg = loadBackground({ ...store });
    await bg.evalIn("ensureMigrated()");
    const state = await bg.message({ type: "getBlockState" }, SENDER);
    assert.equal(state.passDailyLimit, 2);
    assert.equal(state.passCooldownMinutes, 30);
  });
}

test("the popup's no-worker fallback cannot remove a pass limit", async () => {
  const rendered = renderPopup({ uiLanguage: "en" }, { enabled: true, passes: [] });
  await settle();
  const { store, sandbox } = rendered;
  Object.assign(store, LIMITS, { passLimitEnforced: "junk" });
  dropWorker(sandbox.chrome, store);

  await sandbox.writeSettings({ timerSeconds: 30 }, Object.keys(LIMITS));

  assert.equal(store.timerSeconds, 30, "premise: the fallback wrote directly");
  assert.equal(store.passDailyLimit, 2);
  assert.equal(store.passCooldownMinutes, 30);
});
