"use strict";
/**
 * Breaker 55: after a successful import MainActivity calls reportResult() (which
 * queues the event on the CURRENT page) and then webView.reload(). The old page
 * shows the "could not be carried over" line, marks the result id as shown, and
 * is thrown away. The reloaded page reads lastResult(), finds the mark and says
 * nothing, so the line is on screen only for the instant before the reload.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

async function load(store, lastResult) {
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  const done = () => Promise.resolve({ ok: true });
  bridge.fitshield.importExport = { export: done, import: done, importWithPassphrase: done, cancelImport: done };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  page.sb.localStorage = store;
  page.sb.Android = { lastResult: () => (lastResult() ? JSON.stringify(lastResult()) : ""), resultListenerReady() {} };
  for (const f of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f });
  }
  await page.settle(20);
  page.toast = () => page.$("nativeToast").textContent || "";
  page.fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  return page;
}

test("the not-carried line is still on screen after the reload that follows an import", async () => {
  const m = new Map();
  const store = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
  let last = null;
  const before = await load(store, () => last);
  before.$("importBtn").click();
  await before.settle();
  last = { action: "importSettings", ok: true, count: 3, notCarried: ["schedule"], id: "1700000000000-1" };
  await before.fire(last);               // evaluateJavascript runs on the old page
  const after = await load(store, () => last); // webView.reload()
  assert.equal(after.toast(), H.MESSAGES.importNotCarriedSchedule.message);
});
