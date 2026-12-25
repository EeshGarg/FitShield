"use strict";
/**
 * Android encrypted-backup UI (index.html + app.js): export passphrase dialog,
 * import passphrase prompt, failure mapping, in-flight guard.
 *
 * The REAL page and script run in the same vm harness as android-ui-behaviour
 * (its helper section is loaded, not copied) against a fake native bridge that
 * records every call and lets the test fire `fitshield:native-result` events.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const MESSAGES = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "en", "messages.json"), "utf8"));

const harnessSrc = fs.readFileSync(path.join(__dirname, "android-ui-behaviour.test.js"), "utf8");
const cut = harnessSrc.indexOf("const reduceMotion");
assert.ok(cut > 0, "harness anchor moved");
const H = new Function("require", "__dirname", "module", harnessSrc.slice(0, cut) + "\nreturn { loadPage, appBridge, settle };")(require, __dirname, { exports: {} });

async function load() {
  const calls = [];
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  const rec = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve({ ok: true }); };
  bridge.fitshield.importExport = {
    export: rec("exportSettings"), import: rec("importSettings"),
    importWithPassphrase: rec("importWithPassphrase"), cancelImport: rec("cancelImport")
  };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  ["languages.js", "theme.js", "app.js"].forEach((f) => vm.runInContext(fs.readFileSync(path.join(WEB, f), "utf8"), page.sb, { filename: f }));
  await page.settle();
  const fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  return Object.assign(page, { calls, fire });
}
const text = (k) => MESSAGES[k].message;
const submit = async (p, id) => { p.$(id).dispatch("submit"); await p.settle(); };

test("export with encryption off sends an empty passphrase", async () => {
  const p = await load();
  p.$("exportBtn").click(); await p.settle();
  const dlg = p.$("backupExportDialog");
  assert.ok(!dlg.hidden);
  assert.equal(dlg.getAttribute("aria-modal"), "true");
  assert.ok(p.doc.activeElement === p.$("backupEncrypt"));
  assert.ok(p.$("backupExportFields").hidden, "passphrase fields hidden while off");
  await submit(p, "backupExportForm");
  assert.deepEqual(p.calls, [["exportSettings", ""]]);
  assert.ok(dlg.hidden);
});

test("export with encryption on: fields, mismatch, blank, then the passphrase is sent and cleared", async () => {
  const p = await load();
  p.$("exportBtn").click(); await p.settle();
  const box = p.$("backupEncrypt");
  box.checked = true; box.dispatch("change");
  assert.ok(!p.$("backupExportFields").hidden);
  const pass = p.$("backupPass"), conf = p.$("backupPassConfirm");
  assert.equal(pass.getAttribute("type"), "password");
  assert.equal(pass.getAttribute("autocomplete"), "new-password");
  assert.ok(p.doc.activeElement === pass);
  // labels tied to inputs, in the catalog's words
  assert.equal(p.doc.body.querySelector('label[for="backupPass"]').textContent, text("backupPassphraseLabel"));
  assert.equal(p.doc.body.querySelector('label[for="backupPassConfirm"]').textContent, text("backupPassphraseConfirmLabel"));

  await submit(p, "backupExportForm");   // blank
  assert.equal(p.$("backupExportError").textContent, text("backupError_passphraseEmpty"));
  assert.equal(pass.getAttribute("aria-invalid"), "true");
  assert.match(pass.getAttribute("aria-describedby"), /backupExportError/);
  assert.equal(p.calls.length, 0);

  pass.value = "correct horse"; conf.value = "correct hoarse";
  await submit(p, "backupExportForm");   // mismatch
  assert.equal(p.$("backupExportError").textContent, text("backupError_passphraseMismatch"));
  assert.equal(conf.getAttribute("aria-invalid"), "true");
  assert.equal(conf.value, "", "confirm cleared");
  assert.ok(p.doc.activeElement === conf);
  assert.equal(p.calls.length, 0);
  assert.ok(!p.$("backupExportDialog").hidden, "dialog stays open for correction");

  conf.value = "correct horse";
  await submit(p, "backupExportForm");
  assert.deepEqual(p.calls, [["exportSettings", "correct horse"]]);
  assert.equal(pass.value, ""); assert.equal(conf.value, "");
  assert.ok(p.$("backupExportDialog").hidden);
  assert.ok(!box.checked, "toggle resets for next time");
});

test("export cancel clears the fields and calls nothing", async () => {
  const p = await load();
  p.$("exportBtn").focus();
  p.$("exportBtn").click(); await p.settle();
  p.$("backupEncrypt").checked = true; p.$("backupEncrypt").dispatch("change");
  p.$("backupPass").value = "secret"; p.$("backupPassConfirm").value = "secret";
  p.$("backupExportCancel").click(); await p.settle();
  assert.ok(p.$("backupExportDialog").hidden);
  assert.equal(p.$("backupPass").value, ""); assert.equal(p.$("backupPassConfirm").value, "");
  assert.equal(p.calls.length, 0);
  assert.ok(p.doc.activeElement === p.$("exportBtn"), "focus returns to the button");
});

test("import: needs_passphrase, wrong passphrase keeps the dialog open, retry succeeds", async () => {
  const p = await load();
  p.$("importBtn").click(); await p.settle();
  assert.deepEqual(p.calls, [["importSettings"]]);
  assert.ok(p.$("backupImportDialog").hidden, "no dialog until native asks");
  await p.fire({ action: "import", status: "needs_passphrase" });
  const dlg = p.$("backupImportDialog"), field = p.$("backupImportPass");
  assert.ok(!dlg.hidden);
  assert.equal(field.getAttribute("autocomplete"), "current-password");
  assert.equal(p.$("backupImportPrompt").textContent, text("backupPassphraseImportPrompt"));
  assert.ok(p.doc.activeElement === field);

  field.value = "wrong";
  await submit(p, "backupImportForm");
  assert.deepEqual(p.calls[1], ["importWithPassphrase", "wrong"]);
  assert.equal(field.value, "", "cleared right after submit");

  await p.fire({ action: "import", ok: false, reason: "wrongPassphraseOrCorrupt" });
  assert.ok(!dlg.hidden, "stays open");
  assert.equal(field.getAttribute("aria-invalid"), "true");
  assert.equal(field.value, "");
  assert.ok(p.doc.activeElement === field);
  assert.equal(p.$("backupImportError").textContent, text("backupError_wrongPassphraseOrCorrupt"));
  assert.match(field.getAttribute("aria-describedby"), /backupImportError/);
  assert.ok(!p.$("backupImportGo").disabled, "can submit again");

  field.value = "right";
  await submit(p, "backupImportForm");
  assert.deepEqual(p.calls[2], ["importWithPassphrase", "right"]);
  await p.fire({ action: "importSettings", ok: true });
  assert.ok(dlg.hidden);
  assert.equal(field.value, "");
  assert.equal(field.getAttribute("aria-invalid"), null);
  p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 2, "import button works again");
});

test("import: every terminal failure code maps to its backupError_ text; fatal ones close the dialog", async () => {
  for (const code of ["invalidEnvelope", "unsupportedVersion", "cryptoUnavailable", "passphraseEmpty", "passphraseInvalid"]) {
    const p = await load();
    p.$("importBtn").click(); await p.settle();
    await p.fire({ action: "import", status: "needs_passphrase" });
    p.$("backupImportPass").value = "x";
    await submit(p, "backupImportForm");
    await p.fire({ action: "import", ok: false, reason: code });
    const retry = code === "passphraseEmpty" || code === "passphraseInvalid";
    assert.equal(p.$("backupImportDialog").hidden, !retry, code);
    const shown = retry ? p.$("backupImportError").textContent : p.$("nativeToast").textContent;
    assert.equal(shown, text("backupError_" + code), code);
    if (!retry) {
      p.$("importBtn").click(); await p.settle();
      assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 2, code + ": guard released");
    }
  }
});

test("import: cancel calls cancelImport, clears the field and releases the guard", async () => {
  const p = await load();
  p.$("importBtn").focus();
  p.$("importBtn").click(); await p.settle();
  await p.fire({ action: "import", status: "needs_passphrase" });
  p.$("backupImportPass").value = "half-typed";
  p.$("backupImportCancel").click(); await p.settle();
  assert.deepEqual(p.calls.map((c) => c[0]), ["importSettings", "cancelImport"]);
  assert.ok(p.$("backupImportDialog").hidden);
  assert.equal(p.$("backupImportPass").value, "");
  assert.ok(p.doc.activeElement === p.$("importBtn"));
  p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 2);
});

test("double tap: a second Import or Export while one is in flight is ignored until a terminal result", async () => {
  const p = await load();
  p.$("importBtn").click(); p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 1);
  p.$("exportBtn").click(); await p.settle();
  assert.ok(p.$("backupExportDialog").hidden, "export blocked while an import is in flight");
  assert.equal(p.$("importBtn").getAttribute("aria-disabled"), "true");
  await p.fire({ action: "exportSettings", ok: true });   // stale: wrong action
  p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 1, "stale result did not release the guard");
  await p.fire({ action: "importSettings", ok: false, reason: "cancelled" });
  assert.equal(p.$("importBtn").getAttribute("aria-disabled"), null);
  p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 2);
});

test("a stale needs_passphrase with no import in flight opens nothing", async () => {
  const p = await load();
  await p.fire({ action: "import", status: "needs_passphrase" });
  assert.ok(p.$("backupImportDialog").hidden);
  p.$("exportBtn").click(); await p.settle();
  await submit(p, "backupExportForm");
  await p.fire({ action: "import", status: "needs_passphrase" });
  assert.ok(p.$("backupImportDialog").hidden, "an export in flight is not an import");
});

test("export guard clears on the terminal result; a failed start is reported and released", async () => {
  const p = await load();
  p.$("exportBtn").click(); await p.settle();
  await submit(p, "backupExportForm");
  p.$("exportBtn").click(); await p.settle();
  assert.ok(p.$("backupExportDialog").hidden, "ignored while in flight");
  await p.fire({ action: "exportSettings", ok: false, reason: "write_failed" });
  assert.match(p.$("nativeToast").textContent, /backup file/i);
  p.$("exportBtn").click(); await p.settle();
  assert.ok(!p.$("backupExportDialog").hidden, "usable again");
});
