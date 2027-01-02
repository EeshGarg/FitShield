"use strict";
/**
 * Breaker 43: the popup's "did you make it?" buttons ignore a worker error.
 * The prompt just reappears; every other popup setter reports the failure.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderPopup, settle, waitFor } = require("./helpers/popup-dom.js");

for (const [buttonId, type] of [["markMade", "markAlternativeMade"], ["dismissMade", "dismissAlternative"]]) {
  test(`breaker-43 popup: a failed ${type} is reported to the user`, async () => {
    const store = { uiLanguage: "en", pendingAlternatives: [{ id: "naan-pizza", at: Date.now() }] };
    const page = renderPopup(store, { enabled: true, passes: [] });
    const prompt = () => page.document.getElementById("madePrompt");
    assert.ok(await waitFor(() => prompt().hidden === false && prompt().dataset.alternativeId), "premise: prompt shown");

    const runtime = page.sandbox.chrome.runtime;
    const real = runtime.sendMessage;
    // What background.js replies when storage.local.set rejects.
    runtime.sendMessage = async (m) =>
      m.type === type ? { ok: false, error: "QUOTA_BYTES quota exceeded" } : real(m);

    const button = page.document.getElementById(buttonId);
    for (const fn of button._listeners.click || []) await fn({ target: button, preventDefault() {} });
    await settle(200);

    assert.match(page.document.getElementById("quickAddResult").textContent, /could not save/i);
  });
}
