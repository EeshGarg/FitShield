"use strict";
/**
 * Breaker lane: i18n on the real settings page.
 *
 * test/locales.test.js and property-locale-robustness.test.js already cover the
 * catalogs (key parity, positional placeholders, retired wording) and the
 * stamping module in isolation. What they do not do is render a page: this loads
 * the real settings page under RTL and CJK locales and checks what ends up in
 * the tree. No locale defines a named ($COUNT$) placeholder today; the first
 * test makes that an enforced invariant so a named one cannot slip in unnoticed
 * (Chrome would show it literally unless it is declared).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const build = require("../build.js");
const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");

function loadSettingsHarness() {
  const src = fs.readFileSync(path.join(__dirname, "settings-blocklist.test.js"), "utf8");
  const a = src.indexOf("function srcPath(rel)");
  const b = src.indexOf("async function waitFor(");
  const c = src.indexOf("const VOID_TAGS");
  assert.ok(a > 0 && b > a && c > b, "settings-blocklist.test.js layout changed; update the slice markers");
  const body = src.slice(a, b) + src.slice(c) + "\nreturn { renderSettings };";
  return new Function("require", "fs", "path", "vm", "build", "ROOT", "__dirname", "test", "assert", body)(require, fs, path, vm, build, ROOT, __dirname, () => {}, assert);
}
const { renderSettings } = loadSettingsHarness();

const en = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));
const locales = fs.readdirSync(path.join(EXT, "_locales"));

test("every message in all locales uses only positional $1..$9 placeholders that are declared", () => {
  assert.ok(locales.length >= 83);
  const bad = [];
  for (const loc of locales) {
    const m = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", loc, "messages.json"), "utf8"));
    for (const [k, v] of Object.entries(m)) {
      const named = [...String(v.message).matchAll(/\$([A-Za-z_@][A-Za-z0-9_@]*)\$/g)].map((x) => x[1].toLowerCase());
      const declared = Object.keys(v.placeholders || {}).map((x) => x.toLowerCase());
      named.filter((n) => !declared.includes(n)).forEach((n) => bad.push(`${loc}.${k}: $${n}$ undeclared`));
      declared.filter((n) => !named.includes(n)).forEach((n) => bad.push(`${loc}.${k}: ${n} declared but unused`));
      Object.entries(v.placeholders || {}).forEach(([n, p]) => {
        if (!/^\$[1-9]$/.test(p.content || "")) bad.push(`${loc}.${k}.${n}: content ${p.content}`);
      });
    }
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test("every data-i18n key of every shipped page resolves in en (and no key is empty)", () => {
  const pages = fs.readdirSync(EXT).filter((f) => f.endsWith(".html"));
  assert.ok(pages.length >= 6);
  const missing = [];
  for (const p of pages) {
    const html = fs.readFileSync(path.join(EXT, p), "utf8");
    for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
      if (!en[m[1]] || !String(en[m[1]].message).trim()) missing.push(`${p}:${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

async function rendered(lang) {
  const doc = renderSettings({ uiLanguage: lang }, undefined);
  const want = lang.split("_")[0].toLowerCase();
  const start = Date.now();
  while (Date.now() - start < 20000 && !(doc.document.documentElement.lang || "").toLowerCase().startsWith(want)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 500));
  return doc;
}

for (const lang of ["ar", "he", "fa", "ur"]) {
  test(`settings page under ${lang}: dir=rtl, lang stamped, no leaked placeholders or raw keys in any localized element`, async () => {
    const doc = await rendered(lang);
    const html = doc.document.documentElement;
    assert.equal(html.dir, "rtl", `${lang} page must be right-to-left`);
    assert.equal(html.lang, lang);
    // Prove the catalog really was applied (otherwise the leak scan below is vacuous).
    const cat = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", lang, "messages.json"), "utf8"));
    assert.equal(doc.getById("exportSettings").textContent, cat.exportSettingsButton.message, "button not localized");
    const leaks = [];
    doc.document.querySelectorAll("[data-i18n]").forEach((el) => {
      const text = el.textContent;
      const key = el.getAttribute("data-i18n");
      if (/\$\d|\$[A-Z]+\$|undefined|\[object|NaN/.test(text)) leaks.push(`${key}: ${text}`);
      if (text.trim() === "") leaks.push(`${key}: blank`);
      if (text.trim() === key) leaks.push(`${key}: raw key shown`);
    });
    assert.deepEqual(leaks.slice(0, 10), []);
  });
}

test("settings page under a LTR CJK locale and a region-tagged locale stays ltr and stamped", async () => {
  for (const [lang, expectLang] of [["ja", "ja"], ["zh_CN", "zh-CN"], ["pt_BR", "pt-BR"]]) {
    const doc = await rendered(lang);
    assert.equal(doc.document.documentElement.dir, "ltr", lang);
    assert.equal(doc.document.documentElement.lang, expectLang, lang);
  }
});
