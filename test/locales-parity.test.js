"use strict";
/**
 * The locale tests that need a full run of tools/locale-parity.js.
 *
 * That analysis is the most expensive thing in the locale suite (tens of seconds
 * on a CI runner, minutes under load) and was run twice, in two tests inside
 * test/locales.test.js, serialised behind that file's other 50 tests. It now
 * runs ONCE here, shared by both tests, in its own file so that `node --test`
 * executes it in parallel with the rest of the locale suite. Every assertion is
 * the one that lived in locales.test.js; none was weakened.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const localesDir = path.join(__dirname, "..", "extension", "_locales");
const en = JSON.parse(fs.readFileSync(path.join(localesDir, "en", "messages.json"), "utf8"));
const enSet = new Set(Object.keys(en));

let report;
const parityReport = () => (report = report || require("../tools/locale-parity.js")());

test("a key written ahead of its page script is declared, not hidden", () => {
  // Locale files and page scripts have different owners, so a string cannot land
  // in both at once. Without a way to say "this has no reader YET", the two
  // halves deadlock — which is how sixteen customer-visible diagnostics
  // sentences stayed hardcoded in English inside diagnostics.js, unreachable by
  // any locale. An English entry may therefore name its consumer in its own
  // description, and that marker is the ONLY thing it excuses.
  const prune = require("../tools/locale-prune.js");
  const staged = prune.stagedKeys();

  // Every marker names a real file, or it would exempt its key forever.
  assert.deepEqual(
    prune.stagedInvalid(),
    [],
    "a [staged: …] marker names a file that does not exist in extension/"
  );

  for (const [key, file] of staged) {
    assert.ok(enSet.has(key), `${key} is staged but not defined in English`);
    assert.match(
      en[key].description || "",
      prune.STAGED_MARKER,
      `${key}'s marker must live in its English description, where a reviewer reads it`
    );
  }

  // Staging suppresses the unused-key scan and nothing else: a staged key is
  // still parity-checked, still placeholder-checked, and still offered to
  // translators, so it cannot be used to smuggle a string past review.
  const parity = parityReport();
  assert.deepEqual(parity.errors, [], `staged keys must not silence any error:\n  ${parity.errors.join("\n  ")}`);

  for (const [key] of staged) {
    assert.ok(
      parity.warnings.some((warning) => warning.includes(`"${key}" is staged`)),
      `${key} must be reported on every validation run until its consumer catches up`
    );
  }
});


test("locale coverage is reported, not silently ignored", () => {
  // The audit must surface untranslated keys as warnings so the debt is visible.
  const reporter = parityReport();

  assert.deepEqual(reporter.errors, [], `locale audit errors:\n  ${reporter.errors.join("\n  ")}`);
  assert.ok(
    reporter.notes.some((note) => /translated/.test(note)),
    "the audit must report translation coverage"
  );
});

