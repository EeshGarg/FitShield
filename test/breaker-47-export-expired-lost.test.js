"use strict";
/**
 * Breaker round 47: an encrypted export whose Activity was recreated under the
 * save picker is reported (export_expired) by the NEW Activity as soon as the
 * picker returns, while its WebView is still loading the page. The event has no
 * listener yet, so the page only has Android.lastResult() to learn about it.
 *
 * Real index.html + theme.js + app.js in the shared vm harness. No randomness.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const EXPIRED = { action: "exportSettings", ok: false, reason: "export_expired" };

async function load(lastResult) {
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  bridge.fitshield.theme = { getMode: async () => "system", setMode: async () => {} };
  const done = () => Promise.resolve({ ok: true });
  bridge.fitshield.importExport = { export: done, import: done, importWithPassphrase: done, cancelImport: done };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = {};
  page.sb.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  page.sb.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
  page.sb.Android = { lastResult: () => lastResult, resultListenerReady() {} };
  for (const f of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f });
  }
  await page.settle(20);
  page.fire = async (detail) => {
    (listeners["fitshield:native-result"] || []).forEach((fn) => fn({ detail }));
    await page.settle();
  };
  return page;
}

test("breaker-47: export_expired recorded before the page listened must still be shown", async () => {
  const live = await load("");
  await live.fire(EXPIRED);
  assert.match(live.$("nativeToast").textContent, /restarted/, "premise: the page has a text for it");

  // Recreated Activity: the result is already in lastResult() when the page starts.
  const recreated = await load(JSON.stringify(EXPIRED));
  assert.match(recreated.$("nativeToast").textContent || "", /restarted/,
    "the user only gets the native 'the file could not be written' toast; the export_expired text is never shown");
});
