"use strict";
/**
 * Breaker round 47, Android. SOURCE-READ, NOT RUN: there is no JDK here, so
 * these read MainActivity.kt and assert the order of the encrypted-export steps.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const main = fs.readFileSync(
  path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "MainActivity.kt"),
  "utf8"
).replace(/\r\n/g, "\n");

function body(signature) {
  const at = main.indexOf(signature);
  assert.ok(at >= 0, `missing ${signature}`);
  const end = main.indexOf("\n    }\n", at);
  return main.slice(at, end).replace(/\/\/[^\n]*/g, "");
}

const request = body("fun requestExportSettings(");
const encrypt = request.indexOf("ioExecutor.execute");

test("breaker-47 (source-read): the encrypted flag is set before encryption starts", () => {
  // State saved during PBKDF2 would otherwise say "plaintext" for an export whose
  // picker still launches.
  const set = request.indexOf("pendingExportEncrypted = passphrase.isNotEmpty()");
  assert.ok(set > request.indexOf("exportInFlight.compareAndSet"), "set only for the request that owns the export");
  assert.ok(set < encrypt, "set synchronously, not from the encryption callback");
});

test("breaker-47 (source-read): an encryption that ends without a picker clears the flag", () => {
  const failure = request.slice(request.indexOf(".onFailure"));
  assert.match(failure, /pendingExportEncrypted = false/);
  assert.match(failure, /exportInFlight\.set\(false\)/);
});

test("breaker-47 (source-read): a finished Activity gets no ciphertext or picker, and the drop is reported", () => {
  const callback = request.slice(encrypt);
  const start = callback.indexOf("if (isFinishing || isDestroyed) {");
  assert.ok(start >= 0, "the encryption callback does not check that the Activity is alive");
  const end = callback.indexOf("return@runOnUiThread", start);
  assert.ok(end > start, "the guard does not leave the callback");
  const guard = callback.slice(start, end);
  assert.match(guard, /exportInFlight\.set\(false\)/);
  assert.doesNotMatch(guard, /launchExport|pendingExportText/);
  assert.match(guard, /reportResult\("exportSettings", false, "export_expired"/);
  assert.ok(end < callback.indexOf("sealed.onSuccess"), "checked before either outcome");
});
