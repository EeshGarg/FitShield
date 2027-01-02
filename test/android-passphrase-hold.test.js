"use strict";
/**
 * Android: how long MainActivity keeps the still-encrypted bytes of a backup that
 * is waiting for its passphrase. No Android runtime here, so this pins the
 * structure of the code: a stop keeps them only while every condition of the
 * guard holds, the return checks the deadline again, and each way of abandoning
 * the import clears them and bumps the import generation.
 *
 * FS_MAIN_ACTIVITY points the test at another copy, to check it catches a change.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./helpers/strip-comments");

const FILE = process.env.FS_MAIN_ACTIVITY ||
  path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "MainActivity.kt");
const SRC = stripComments(fs.readFileSync(FILE, "utf8")).replace(/\r\n/g, "\n");

/** The text between the braces that open at or after the first match of `head`. */
function block(head, from = SRC) {
  const m = from.match(head);
  assert.ok(m, `found ${head}`);
  const open = from.indexOf("{", m.index + m[0].length - 1);
  for (let i = open, depth = 0; i < from.length; i++) {
    if (from[i] === "{") depth++;
    else if (from[i] === "}" && --depth === 0) return from.slice(open + 1, i);
  }
  assert.fail(`unbalanced braces after ${head}`);
}
const lines = (body) => body.split("\n").map((l) => l.trim()).filter(Boolean);
const fun = (name) => block(new RegExp(`fun ${name}\\([^)]*\\)[^{=\\n]*\\{`));

test("onStop keeps the held bytes only under all four conditions", () => {
  const body = fun("onStop");
  const guard = body.match(/if \((heldBackup[^\n]*)\) \{\n/);
  assert.ok(guard, "the keep/clear guard");
  assert.deepEqual(guard[1].split("&&").map((c) => c.trim()).sort(),
    ["!decryptDropped", "!isFinishing", "heldBackup != null", "timeLeft > 0"]);
  assert.match(body, /val decryptDropped = decrypting\.get\(\)/);
  assert.match(body, /val timeLeft = heldBackupTimeLeft\(\)/);
  assert.deepEqual(lines(block(/if \(heldBackup[^\n]*\) \{/, body)), ["mainHandler.postDelayed(expireHeldBackup, timeLeft)"]);
  assert.deepEqual(lines(block(/\} else \{/, body)), ["clearHeldBackup()"]);
  // The drop of a running decrypt is read before the clear releases the flag, and reported.
  assert.ok(body.indexOf("decrypting.get()") < body.indexOf("clearHeldBackup()"));
  assert.match(body, /if \(decryptDropped\) reportResult\("importSettings", false, "import_expired"/);
});

test("the deadline is 10 minutes of elapsedRealtime from the pick", () => {
  assert.match(SRC, /HELD_BACKUP_MS = 10 \* 60 \* 1000L\n/);
  assert.match(SRC, /fun heldBackupTimeLeft\(\): Long = heldPickedAt \+ HELD_BACKUP_MS - SystemClock\.elapsedRealtime\(\)\n/);
  assert.match(fun("importSettingsFrom"), /heldPickedAt = SystemClock\.elapsedRealtime\(\)/);
  assert.equal(SRC.match(/^\s*heldPickedAt = /gm).length, 1, "only the pick starts the clock");
});

test("onStart drops the posted expiry and checks the deadline itself", () => {
  const body = lines(fun("onStart"));
  assert.ok(body.includes("mainHandler.removeCallbacks(expireHeldBackup)"));
  assert.ok(body.includes("if (heldBackup != null && heldBackupTimeLeft() <= 0) clearHeldBackup()"));
  assert.match(SRC, /val expireHeldBackup = Runnable \{ clearHeldBackup\(\) \}/);
});

test("clearing zeroes the bytes, forgets them and bumps the generation", () => {
  const body = lines(fun("clearHeldBackup"));
  for (const line of [
    "mainHandler.removeCallbacks(expireHeldBackup)",
    "importGeneration.incrementAndGet()",
    "heldBackup?.fill(0)",
    "heldBackup = null"
  ]) assert.ok(body.includes(line), line);
});

test("Cancel, a new import, a page reload and onDestroy clear the held bytes", () => {
  const clears = (body, what) => assert.ok(lines(body).some((l) => l === "clearHeldBackup()"), what);
  clears(fun("cancelHeldImport"), "Cancel");
  clears(fun("onDestroy"), "onDestroy");
  clears(block(/WebViewSecurity\.client\(this, assetLoader\) \{/), "page reload");
  clears(fun("requestImportSettings"), "new import");
});
