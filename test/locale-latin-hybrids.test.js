"use strict";

// Behaviour tests for findLatinHybrids in tools/locale-hybrid-audit.js: English
// words left standing inside a Latin-script translation. The tool reads catalogs
// from extension/_locales by path, so these tests overlay chosen locale files
// in memory (a scoped fs.readFileSync shim); nothing on disk is touched.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const audit = require("../tools/locale-hybrid-audit.js");
const { findLatinHybrids, LATIN_ALLOWED } = audit;

const LOCALES = path.join(__dirname, "..", "extension", "_locales");
const read = (code) => JSON.parse(fs.readFileSync(path.join(LOCALES, code, "messages.json"), "utf8"));

/** Run fn with per-locale message overrides: { code: { key: "text" } }. */
function withOverrides(overrides, fn) {
  const real = fs.readFileSync;
  const files = new Map();
  Object.keys(overrides).forEach((code) => {
    const data = read(code);
    Object.keys(overrides[code]).forEach((key) => {
      data[key] = { ...(data[key] || {}), message: overrides[code][key] };
    });
    files.set(path.resolve(LOCALES, code, "messages.json"), JSON.stringify(data));
  });
  fs.readFileSync = function (file, ...rest) {
    const hit = typeof file === "string" && files.get(path.resolve(file));
    return hit !== undefined && hit !== false ? hit : real.call(this, file, ...rest);
  };
  try { return fn(); } finally { fs.readFileSync = real; }
}

test("shipped catalogs contain no Latin hybrids", () => {
  const found = findLatinHybrids();
  assert.deepEqual([...found.entries()], [], "hybrids: " + JSON.stringify([...found.entries()]));
});

test("injected hybrids are flagged with locale and key", () => {
  const found = withOverrides(
    { af: { languageSystem: "Stelsel default" }, nl: { languageSystem: "Systeem default" } },
    findLatinHybrids
  );
  assert.ok(found.get("af") && found.get("af").includes("languageSystem"), "af not flagged");
  assert.ok(found.get("nl") && found.get("nl").includes("languageSystem"), "nl not flagged");
});

test("a hybrid in one locale does not implicate another", () => {
  const found = withOverrides({ af: { languageSystem: "Stelsel default" } }, findLatinHybrids);
  assert.deepEqual([...found.keys()], ["af"]);
  assert.deepEqual(found.get("af"), ["languageSystem"]);
});

test("correct translations are not flagged", () => {
  const found = withOverrides(
    { af: { languageSystem: "Stelselstandaard" }, nl: { languageSystem: "Systeemstandaard" } },
    findLatinHybrids
  );
  assert.equal(found.size, 0);
});

test("accented words are one word: Importér is not English Import", () => {
  const clean = withOverrides({ fr: { importSettingsButton: "Importér les données et réglages" } }, findLatinHybrids);
  assert.ok(!(clean.get("fr") || []).includes("importSettingsButton"), "Importér read as Import");

  // Control: the same sentence with the bare English word IS a hybrid, so the
  // case above passes because of tokenizing, not because the key is exempt.
  const dirty = withOverrides({ fr: { importSettingsButton: "Import les données et réglages" } }, findLatinHybrids);
  assert.ok((dirty.get("fr") || []).includes("importSettingsButton"), "bare English Import was not flagged");
});

test("allowlisted keys are exempt even when they hold English words", () => {
  const found = withOverrides({ af: { catLabelFastCasual: "Fast casual" } }, findLatinHybrids);
  assert.ok(!(found.get("af") || []).includes("catLabelFastCasual"));
});

test("allowlist integrity: every entry refers to something that exists", () => {
  const en = read("en");
  const enText = Object.values(en).map((entry) => entry.message.toLowerCase()).join("\n");
  const has = (text, word) => new RegExp(`(?:^|[^\\p{L}])${word}(?:[^\\p{L}]|$)`, "u").test(text);

  Object.keys(LATIN_ALLOWED.keys).forEach((key) => {
    assert.ok(en[key], `LATIN_ALLOWED.keys.${key} is not an English message key`);
    assert.ok(LATIN_ALLOWED.keys[key].trim().length > 10, `LATIN_ALLOWED.keys.${key} needs a reason`);
  });

  LATIN_ALLOWED.everywhere.forEach((word) => {
    assert.ok(has(enText, word), `LATIN_ALLOWED.everywhere "${word}" appears in no English message`);
  });

  Object.keys(LATIN_ALLOWED.words).forEach((code) => {
    assert.ok(fs.existsSync(path.join(LOCALES, code, "messages.json")), `LATIN_ALLOWED.words.${code}: no such locale`);
    const own = read(code);
    const ownText = Object.keys(own)
      .filter((key) => en[key] && own[key].message !== en[key].message)
      .map((key) => own[key].message.toLowerCase())
      .join("\n");
    LATIN_ALLOWED.words[code].forEach((word) => {
      assert.ok(has(enText, word), `LATIN_ALLOWED.words.${code} "${word}" appears in no English message`);
      assert.ok(has(ownText, word), `LATIN_ALLOWED.words.${code} "${word}" is not used in any translated ${code} message (stale entry)`);
    });
  });
});

test("allowlist does not grow silently", () => {
  const size =
    Object.keys(LATIN_ALLOWED.keys).length +
    LATIN_ALLOWED.everywhere.length +
    Object.values(LATIN_ALLOWED.words).reduce((n, list) => n + list.length, 0);
  // 13: + no "pass", sv "pass" (native words, reasons in tools/locale-hybrid-audit.js).
  // 14: + nl "back" (from the native loanword "back-up", round 49).
  assert.equal(size, 14,
    "LATIN_ALLOWED changed size: an addition needs a written reason in tools/locale-hybrid-audit.js and a deliberate update of this pinned number");
});
