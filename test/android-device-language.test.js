"use strict";
/**
 * The Android app follows the phone's language, region and script included.
 *
 * Android has no chrome.i18n, so i18n.js picks the language from the bridge's
 * getUiLanguage(), which reports the device's full tag with "_" ("fr_FR",
 * "zh_Hans_CN"). Only an exact match with a shipped locale was accepted, so a
 * French, German or Japanese phone loaded English, and an Arabic phone was also
 * laid out left to right. Only bare tags like "fr" or "pt_BR" worked.
 *
 * These tests run the Android copy of i18n.js, the file the app really loads.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const ANDROID_I18N = path.join(ROOT, "android", "app", "src", "main", "assets", "web", "i18n.js");
const LOCALES = path.join(ROOT, "extension", "_locales");

// A first launch on a phone: nothing stored, no chrome.i18n, bundled _locales.
async function languageOnPhone(deviceTag) {
  const store = {};
  const fitshield = {
    i18n: { getUILanguage: () => deviceTag },
    runtime: { getURL: (p) => `file:///android_asset/web/${p}` },
    storage: {
      get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
      set: async (obj) => { Object.assign(store, obj); },
      onChanged: () => {}
    }
  };
  const fetchImpl = async (url) => {
    const rel = url.replace("file:///android_asset/web/_locales/", "");
    const file = path.join(LOCALES, rel);
    return fs.existsSync(file)
      ? { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, "utf8")) }
      : { ok: false, status: 404, json: async () => ({}) };
  };
  const sandbox = {
    fitshield, fetch: fetchImpl, console: { log() {}, warn() {}, error() {}, info() {} },
    document: { documentElement: { lang: "en", dir: "ltr" }, querySelectorAll: () => [] }, Intl, Promise, Object, Array, String, JSON, Set, Map, Math, Number, Date, RegExp, Error
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInContext(fs.readFileSync(ANDROID_I18N, "utf8"), vm.createContext(sandbox), { filename: "i18n.js" });
  await sandbox.FitShieldI18n.ready;
  sandbox.FitShieldI18n.documentDir = () => sandbox.document.documentElement.dir;
  return sandbox.FitShieldI18n;
}

test("a phone set to a regional language gets that language", async () => {
  const cases = {
    fr_FR: "fr",
    de_DE: "de",
    ja_JP: "ja",
    ko_KR: "ko",
    ar_EG: "ar",
    en_US: "en",
    pt_BR: "pt_BR",
    fr: "fr"
  };
  for (const [tag, expected] of Object.entries(cases)) {
    const i18n = await languageOnPhone(tag);
    assert.equal(i18n.getLanguage(), expected, `${tag} should load ${expected}`);
  }
});

test("an Arabic phone is laid out right to left", async () => {
  const i18n = await languageOnPhone("ar_EG");
  assert.equal(i18n.isRtl(i18n.getLanguage()), true);
  assert.equal(i18n.documentDir(), "rtl", "the page itself is stamped right to left");
});

test("Chinese, Portuguese and Spanish pick the variant FitShield ships", async () => {
  const resolve = (await languageOnPhone("en")).resolveDeviceLocale;
  assert.equal(typeof resolve, "function");
  const cases = {
    zh_Hans_CN: "zh_CN",
    zh_CN: "zh_CN",
    zh_Hant_TW: "zh_TW",
    zh_HK: "zh_TW",
    zh_Hant_HK: "zh_TW",
    zh: "zh_CN",
    pt_PT: "pt_PT",
    pt_AO: "pt_PT",
    pt: "pt_BR",
    es_ES: "es",
    es: "es",
    es_MX: "es_419",
    es_US: "es_419",
    "es-419": "es_419"
  };
  for (const [tag, expected] of Object.entries(cases)) {
    assert.equal(resolve(tag), expected, tag);
  }
});

test("older and alternate language codes still land on the right language", async () => {
  const resolve = (await languageOnPhone("en")).resolveDeviceLocale;
  assert.equal(resolve("iw_IL"), "he");
  assert.equal(resolve("in_ID"), "id");
  assert.equal(resolve("nb_NO"), "no");
  assert.equal(resolve("fil_PH"), "tl");
});

test("a language FitShield does not ship still falls back to English", async () => {
  const resolve = (await languageOnPhone("en")).resolveDeviceLocale;
  assert.equal(resolve("xx_YY"), "");
  assert.equal(resolve(""), "");
  const i18n = await languageOnPhone("xx_YY");
  assert.equal(i18n.getLanguage(), "en");
});
