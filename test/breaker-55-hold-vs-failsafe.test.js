"use strict";
/**
 * Breaker 55: the page's 5 minute failsafe against MainActivity's 10 minute hold
 * of an encrypted backup. The two clocks must never leave the user with a prompt
 * that looks usable but silently does nothing.
 *
 * The page runs for real. The native side is a model of MainActivity's rules
 * (pinned against the Kotlin by android-passphrase-hold.test.js): the hold is
 * timed from the pick, a stop or a return past the deadline drops the bytes
 * without telling the page, and a submit without bytes answers import_expired.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const MIN = 60 * 1000;
const HOLD = 10 * MIN;

async function atPrompt({ inPicker = 0 } = {}) {
  const native = { elapsed: 0, pickedAt: 0, held: false, received: [] };
  const bridge = H.appBridge({ stored: { androidWelcomed: true } });
  const done = () => Promise.resolve({ ok: true });
  const listeners = [];
  let page;
  const fire = async (detail) => { listeners.forEach((fn) => fn({ detail })); await page.settle(); };
  bridge.fitshield.importExport = {
    export: done,
    import: done,
    cancelImport: () => { native.held = false; return done(); },
    importWithPassphrase: (value) => {
      const held = native.held;
      if (held) { native.received.push(value); native.held = false; }
      queueMicrotask(() => fire(held
        ? { action: "importSettings", ok: true, count: 3 }
        : { action: "importSettings", ok: false, reason: "import_expired" }));
      return done();
    }
  };
  page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  for (const f of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f });
  }
  await page.settle();

  const wait = async (ms) => { native.elapsed += ms; await page.advance(ms); };
  page.$("importBtn").click();
  await page.settle();
  await wait(inPicker);
  native.pickedAt = native.elapsed;
  native.held = true;
  await fire({ action: "import", status: "needs_passphrase" });
  /** The user leaves for `ms` and comes back (onStop, then onStart). */
  const away = async (ms) => {
    const expired = () => native.elapsed - native.pickedAt >= HOLD;
    if (expired()) native.held = false;
    await wait(ms);
    if (expired()) native.held = false;
  };
  const submit = async () => {
    page.$("backupImportPass").value = "right";
    page.$("backupImportForm").dispatch("submit");
    await page.settle(20);
  };
  return {
    native, away, submit, wait,
    open: () => !page.$("backupImportDialog").hidden,
    busy: () => page.$("importBtn").getAttribute("aria-disabled") === "true",
    toast: () => page.$("nativeToast").textContent || ""
  };
}

test("back at minute 7: the prompt is still there and the passphrase reaches the held file", async () => {
  const p = await atPrompt();
  await p.away(7 * MIN);
  assert.ok(p.open() && p.busy(), "the page has not given up");
  await p.submit();
  assert.deepEqual(p.native.received, ["right"]);
  assert.ok(!p.open() && !p.busy());
  assert.equal(p.toast(), "");
});

test("6 minutes in the file picker, then 7 away: the hold is timed from the pick, and the prompt works", async () => {
  const p = await atPrompt({ inPicker: 6 * MIN });
  assert.ok(p.open() && p.busy(), "a late pick still opens the prompt");
  await p.away(7 * MIN);
  await p.submit();
  assert.deepEqual(p.native.received, ["right"]);
});

test("back at minute 11: the submit says the file is gone and frees the buttons", async () => {
  const p = await atPrompt();
  await p.away(11 * MIN);
  assert.ok(p.open(), "nothing tells the page at expiry");
  await p.submit();
  assert.deepEqual(p.native.received, []);
  assert.equal(p.toast(), H.MESSAGES.importExpired.message);
  assert.ok(!p.open() && !p.busy());
});

test("11 minutes at the prompt without leaving: native still holds the file", async () => {
  const p = await atPrompt();
  await p.wait(11 * MIN);
  await p.submit();
  assert.deepEqual(p.native.received, ["right"]);
});
