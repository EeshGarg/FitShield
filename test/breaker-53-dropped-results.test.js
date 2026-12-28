"use strict";

// Two paths end a native backup action without any result, so the page is never
// told. Source assertions (Kotlin cannot run here).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main",
  "java", "com", "usha", "fitshield", "MainActivity.kt"), "utf8").replace(/\r\n/g, "\n");

// The text of the block that opens at the first "{" at or after `marker`.
function block(marker) {
  const at = source.indexOf(marker);
  assert.ok(at >= 0, `${marker} not found`);
  const open = source.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && (depth -= 1) === 0) return source.slice(open, i + 1);
  }
  throw new Error(`unbalanced block after ${marker}`);
}

// onStop() during PBKDF2 bumps the generation, so the decrypt returns silently.
// The page stays on "submitting" until its failsafe and then blames the bridge.
test("leaving the app during a decrypt reports import_expired", () => {
  const onStop = block("override fun onStop()");
  const decrypt = block("fun importWithPassphrase(");
  const stale = /if \(generation != importGeneration\.get\(\)\)[^\n]*/.exec(decrypt);
  assert.ok(/decrypting/.test(onStop) || (stale && /import_expired/.test(stale[0])),
    "neither onStop() nor the stale-decrypt return reports a result");
});

// A recreation that is not in configChanges (font size, language) during the
// encrypt step destroys the Activity; the export is dropped with no result.
test("an encrypted export dropped by a destroyed Activity reports a result", () => {
  const guard = block("if (isFinishing || isDestroyed) {\n                    pendingExportEncrypted");
  assert.match(guard, /reportResult\(\s*"exportSettings"/,
    "the export ends silently; lastResult() has nothing for the recreated page");
});
