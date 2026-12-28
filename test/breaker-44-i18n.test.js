"use strict";
/** Breaker round 44: a pinned language whose catalog fails to load. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC = fs.readFileSync(path.join(__dirname, "..", "extension", "i18n.js"), "utf8");

test("with a missing locale file, display names use the language actually shown", async () => {
  const documentElement = {};
  const sb = {
    console: { error() {} }, Intl,
    document: { documentElement, querySelectorAll: () => [] },
    fitshield: {
      storage: { get: async () => ({ uiLanguage: "ar" }), set: async () => {} },
      runtime: { getURL: (p) => p },
      i18n: { getUILanguage: () => "en-US" }
    },
    fetch: async (url) => (url.includes("/en/")
      ? { ok: true, json: async () => ({ a: { message: "A" } }) }
      : { ok: false, status: 404 })
  };
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(SRC, sb);
  await sb.FitShieldI18n.ready;
  assert.equal(documentElement.lang, "en", "control: the page is stamped English");
  assert.equal(documentElement.dir, "ltr");
  assert.equal(sb.FitShieldI18n.countryName("JP"), "Japan", "country names follow the unloaded language");
});
