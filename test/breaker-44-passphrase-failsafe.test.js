"use strict";
/**
 * The 5 minute failsafe around an encrypted-backup restore, and the double-tap
 * guard on the reset buttons (index.html + app.js in the shared vm harness).
 *
 * The failsafe exists for a lost native result. It must not run while the page
 * is waiting for the user to type, and when it does fire it must say so.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const PAST_FAILSAFE = 6 * 60 * 1000;

async function load() {
  const calls = [];
  const bridge = H.appBridge({ stored: { androidWelcomed: true, blockedVisits: 4 } });
  const rec = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve({ ok: true }); };
  bridge.fitshield.importExport = {
    export: rec("exportSettings"), import: rec("importSettings"),
    importWithPassphrase: rec("importWithPassphrase"), cancelImport: rec("cancelImport")
  };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  ["languages.js", "theme.js", "app.js"].forEach((f) => vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f }));
  await page.settle();
  const fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  return Object.assign(page, bridge, { calls, fire });
}

async function atPrompt() {
  const p = await load();
  p.$("importBtn").click(); await p.settle();
  await p.fire({ action: "import", status: "needs_passphrase" });
  assert.ok(!p.$("backupImportDialog").hidden, "setup: passphrase prompt open");
  return p;
}
async function submit(p, value) {
  p.$("backupImportPass").value = value;
  p.$("backupImportForm").dispatch("submit");
  await p.settle();
}
const sent = (p) => p.calls.filter((c) => c[0] === "importWithPassphrase").map((c) => c[1]);
const inFlight = (p) => p.$("importBtn").getAttribute("aria-disabled") === "true";

async function assertStillRestores(p, passphrases) {
  assert.ok(!p.$("backupImportDialog").hidden, "prompt still open");
  assert.ok(inFlight(p), "pending import not cleared");
  await submit(p, "right");
  assert.deepEqual(sent(p), passphrases, "the passphrase reached native");
  await p.fire({ action: "importSettings", ok: true });
  assert.ok(p.$("backupImportDialog").hidden, "the result ends the restore");
  assert.ok(!inFlight(p));
}

test("waiting over 5 minutes at the passphrase prompt, then submitting, still restores", async () => {
  const p = await atPrompt();
  await p.advance(PAST_FAILSAFE);
  await assertStillRestores(p, ["right"]);
});

test("waiting over 5 minutes at the prompt after a wrong passphrase still restores", async () => {
  const p = await atPrompt();
  await submit(p, "wrong");
  await p.fire({ action: "import", ok: false, reason: "wrongPassphraseOrCorrupt" });
  await p.advance(PAST_FAILSAFE);
  await assertStillRestores(p, ["wrong", "right"]);
});

test("submit with no result: the failsafe closes the dialog and releases the buttons", async () => {
  const p = await atPrompt();
  await p.advance(PAST_FAILSAFE);   // time at the prompt does not count
  await submit(p, "right");
  await p.advance(5 * 60 * 1000 - 1);
  assert.ok(!p.$("backupImportDialog").hidden, "not before the failsafe time, counted from submit");
  await p.advance(1);
  assert.ok(p.$("backupImportDialog").hidden, "dialog closed");
  assert.ok(!inFlight(p), "Restore usable again");
  assert.equal(p.$("backupImportPass").value, "");
  p.$("importBtn").click(); await p.settle();
  assert.equal(p.calls.filter((c) => c[0] === "importSettings").length, 2);
});

test("submit with no result: the user is told when the failsafe fires", async () => {
  const p = await atPrompt();
  await submit(p, "right");
  assert.equal(p.$("nativeToast").textContent, "", "setup: nothing said yet");
  await p.advance(5 * 60 * 1000);
  assert.notEqual(p.$("nativeToast").textContent.trim(), "", "the dialog vanished without a word");
});

test("reset: a confirming tap 60 ms after arming does nothing, one at 600 ms confirms", async () => {
  const p = await load();
  const btn = p.$("resetStats");
  const original = btn.textContent;
  btn.click();
  await p.advance(60);
  btn.click(); await p.settle();
  assert.equal(p.storage.calls.remove.length, 0, "the second half of a double tap removes nothing");
  assert.equal(btn.textContent, "Tap again to confirm", "still armed");
  await p.advance(540);
  btn.click(); await p.settle();
  assert.equal(p.storage.calls.remove.length, 1);
  assert.equal(p.$("resetNote").textContent, "Stats reset.");
  assert.equal(btn.textContent, original);
});
