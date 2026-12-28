"use strict";
/**
 * Android: a backup result recorded before the page listened is read back from
 * Android.lastResult() on load. Only the two "expired" failures are replayed, each
 * once (marked in localStorage), and starting a new export or import forgets the
 * mark so a later identical failure is news again.
 *
 * Real index.html + theme.js + app.js in the shared vm harness. No randomness.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const toastText = (key) => H.MESSAGES[key].message;
const CASES = [
  { kind: "export", action: "exportSettings", reason: "export_expired", text: toastText("exportExpired") },
  { kind: "import", action: "importSettings", reason: "import_expired", text: toastText("importExpired") }
];

/** localStorage survives the page: one instance is shared by successive loads. */
function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); }
  };
}

async function load(store, lastResult) {
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  const done = () => Promise.resolve({ ok: true });
  bridge.fitshield.importExport = { export: done, import: done, importWithPassphrase: done, cancelImport: done };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  page.sb.localStorage = store;
  page.sb.Android = { lastResult: () => (lastResult ? JSON.stringify(lastResult) : ""), resultListenerReady() {} };
  for (const f of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f });
  }
  await page.settle(20);
  page.toast = () => page.$("nativeToast").textContent || "";
  page.fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  return page;
}

async function start(page, kind) {
  if (kind === "export") {
    page.$("exportBtn").click();
    page.$("backupExportForm").dispatch("submit");
  } else {
    page.$("importBtn").click();
  }
  await page.settle();
  assert.equal(page.$(kind + "Btn").getAttribute("aria-disabled"), "true", "premise: the request is under way");
}

for (const c of CASES) {
  const result = { action: c.action, ok: false, reason: c.reason };

  test(`${c.reason} is shown on the first load after the result and not on the second`, async () => {
    const store = memStorage();
    assert.equal((await load(store, result)).toast(), c.text);
    assert.equal((await load(store, result)).toast(), "");
  });

  test(`starting a new ${c.kind} forgets the mark, so the same failure shows again`, async () => {
    const store = memStorage();
    await load(store, result);
    const second = await load(store, result);
    assert.equal(second.toast(), "", "premise: already shown");
    await start(second, c.kind);
    assert.equal((await load(store, result)).toast(), c.text);
  });
}

test("a write_failed result is not replayed on load", async () => {
  const failed = { action: "exportSettings", ok: false, reason: "write_failed" };
  const live = await load(memStorage(), null);
  await live.fire(failed);
  assert.equal(live.toast(), toastText("androidFailureWriteFailed"), "premise: the page has a text for it");
  assert.equal((await load(memStorage(), failed)).toast(), "");
});
