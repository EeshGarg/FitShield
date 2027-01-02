"use strict";
/**
 * Breaker 55: results that arrive around the user being somewhere else.
 *  1. More than 5 minutes in the file picker: the page's failsafe forgets the
 *     request, so the later needs_passphrase prompt for an encrypted backup is
 *     ignored. No dialog, no message; the chosen file just does nothing.
 *  2. Leaving the app during a decrypt: onStop() reports import_expired while
 *     the page is hidden. The 9 s toast timer runs out unseen, and the result is
 *     already marked shown, so the user returns to a vanished dialog and no text.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

async function load() {
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  const done = () => Promise.resolve({ ok: true });
  bridge.fitshield.importExport = { export: done, import: done, importWithPassphrase: done, cancelImport: done };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  for (const file of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, file), "utf8"), page.sb, { filename: file });
  }
  await page.settle(20);
  page.toast = () => page.$("nativeToast").textContent || "";
  page.fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  return page;
}

test("an encrypted file chosen after 6 minutes in the picker is not silently ignored", async () => {
  const page = await load();
  page.$("importBtn").click();
  await page.settle();
  await page.advance(6 * 60 * 1000);
  await page.fire({ action: "import", ok: true, status: "needs_passphrase", id: "1-1" });
  assert.ok(!page.$("backupImportDialog").hidden || page.toast() !== "", "no passphrase dialog and no message");
});

test("import_expired reported while the app is in the background is still there on return", async () => {
  const page = await load();
  page.$("importBtn").click();
  await page.settle();
  await page.fire({ action: "import", ok: true, status: "needs_passphrase", id: "1-1" });
  page.$("backupImportPass").value = "correct horse";
  page.$("backupImportForm").dispatch("submit");
  await page.settle();
  page.doc.hidden = true;
  await page.fire({ action: "importSettings", ok: false, reason: "import_expired", id: "1-2" });
  assert.equal(page.toast(), H.MESSAGES.importExpired.message, "premise: written while hidden");
  await page.advance(30 * 1000);
  page.doc.hidden = false;
  (page.doc.listeners.get("visibilitychange") || []).forEach((fn) => fn());
  await page.settle(20);
  assert.equal(page.toast(), H.MESSAGES.importExpired.message);
});
