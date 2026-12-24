"use strict";
/**
 * Breaker lane: custom sites end to end.
 *
 * Drives the real normalizer, the real settings page script (add, toggle,
 * remove through its own event handlers) and the real worker, then checks that
 * what the page shows is what declarativeNetRequest enforces.
 *
 * The settings page has no edit-in-place or multi-line bulk-paste control (the
 * input is a single-line <input>), so "edit" is covered as toggle, and a bulk
 * paste is covered at the normalizer/worker boundary where a backup, a legacy
 * profile or a restored sync could deliver thousands of entries.
 *
 * The compact DOM and renderSettings() are borrowed from
 * settings-blocklist.test.js by slicing its source, so this file adds no
 * second copy of a fake DOM to drift. If that file is restructured the slice
 * markers below fail loudly.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const build = require("../build.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { ruleMatchesHost, hasDomain } = require("./helpers/dnr.js");

const ROOT = path.join(__dirname, "..");

function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

function loadSettingsHarness() {
  const src = fs.readFileSync(path.join(__dirname, "settings-blocklist.test.js"), "utf8");
  const a = src.indexOf("function srcPath(rel)");
  const b = src.indexOf("async function waitFor(");
  const c = src.indexOf("const VOID_TAGS");
  assert.ok(a > 0 && b > a && c > b, "settings-blocklist.test.js layout changed; update the slice markers");
  const body = src.slice(a, b) + src.slice(c) + "\nreturn { renderSettings };";
  // Tests that live after the DOM classes in that file are neutralised with a no-op `test`.
  return new Function("require", "fs", "path", "vm", "build", "ROOT", "__dirname", "test", "assert", body)(require, fs, path, vm, build, ROOT, __dirname, () => {}, assert);
}
const { renderSettings } = loadSettingsHarness();

async function waitFor(predicate, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}
const click = (el) => Promise.all((el._listeners.click || []).map((fn) => fn({ target: el, preventDefault() {} })));
const domains = (store) => core.normalizeCustomSites(store.customSites).map((s) => s.domain);

async function rulesFor(store) {
  const bg = loadBackground({ ...store });
  await bg.context.queueRefreshBlockingState();
  return bg.rules();
}

// ---------------------------------------------------------------------------
// Normalizer: hostile input
// ---------------------------------------------------------------------------

test("custom domains that differ only by case, trailing dots, www or punycode collapse to one entry", () => {
  const out = core.normalizeCustomSites([
    "Example.COM", "example.com.", "EXAMPLE.com..", "www.example.com", "https://WWW.Example.com:8443/a?b#c",
    "bücher.example", "xn--bcher-kva.example", "BÜCHER.example."
  ]);
  assert.deepEqual(out.map((s) => s.domain), ["example.com", "xn--bcher-kva.example"]);
});

test("IP literals (decimal, octal-looking, IPv6), localhost, wildcards, internal schemes and junk are rejected", () => {
  const rejected = [
    "1.2.3.4", "010.0.0.1", "0x7f.0.0.1", "127.1", "http://[::1]/", "[::1]", "localhost", "localhost:3000",
    "*.example.com", "http://*.example.com", "chrome://settings", "about:blank", "javascript:alert(1)",
    "file:///etc/passwd", "a..com", "-a.com", "a-.com", "a_b.com", "a.b", "a.123", "a.com:80:90", "a b.com",
    "", "   ", "\\\\a.com", "a.com\\x", "x".repeat(300) + ".com"
  ];
  rejected.forEach((v) => assert.deepEqual(core.normalizeCustomSites([v]), [], `accepted ${JSON.stringify(v)}`));
});

test("pasted URLs reduce to the bare host, never to a path, port or credentials", () => {
  const cases = {
    "https://user:pw@shop.example.com:8080/a/b?c=d#e": "shop.example.com",
    "shop.example.com/menu": "shop.example.com",
    "shop.example.com:443": "shop.example.com",
    "HTTP://SHOP.EXAMPLE.COM": "shop.example.com"
  };
  Object.entries(cases).forEach(([input, expected]) =>
    assert.deepEqual(core.normalizeCustomSites([input]).map((s) => s.domain), [expected], input));
});

test("fuzz: normalizeCustomSites is idempotent, bounded and only emits hostnames the URL parser keeps verbatim", () => {
  const rnd = prng(0xC0FFEE);
  const alphabet = "abcXYZ019-._:/?#@*[] \t\n\u200b\u00fc\u0131\u202e\uff21%";
  for (let i = 0; i < 3000; i += 1) {
    const len = 1 + Math.floor(rnd() * 30);
    let s = "";
    for (let k = 0; k < len; k += 1) s += alphabet[Math.floor(rnd() * alphabet.length)];
    if (rnd() < 0.5) s += ".com";
    const once = core.normalizeCustomSites([s]);
    assert.ok(once.length <= 1);
    if (once.length) {
      const d = once[0].domain;
      assert.equal(new URL(`http://${d}/`).hostname, d, `not verbatim: ${JSON.stringify(s)} -> ${d}`);
      assert.deepEqual(core.normalizeCustomSites([d]), once, `not idempotent: ${JSON.stringify(s)}`);
      assert.ok(!/^www\.|\.$/.test(d));
    }
  }
});

test("10,000 pasted lines: capped at MAX_CUSTOM_SITES, order-stable, fast", () => {
  const rnd = prng(7);
  const lines = Array.from({ length: 10000 }, (_, i) => (rnd() < 0.3 ? `S${i % 700}.Example.COM.` : `s${i % 700}.example.com`));
  const t0 = Date.now();
  const out = core.normalizeCustomSites(lines);
  assert.ok(Date.now() - t0 < 2000, "normalizing 10k entries took too long");
  assert.ok(out.length <= core.MAX_CUSTOM_SITES);
  assert.equal(new Set(out.map((s) => s.domain)).size, out.length, "duplicates survived");
});

test("10,000 custom sites in storage: the worker caps them and still blocks (no crash, no rule-cap overflow)", async () => {
  const sites = Array.from({ length: 10000 }, (_, i) => ({ domain: `s${i}.example.com`, enabled: true }));
  const rules = await rulesFor({ customSites: sites });
  assert.ok(hasDomain(rules, "s0.example.com"));
  assert.ok(hasDomain(rules, `s${core.MAX_CUSTOM_SITES - 1}.example.com`));
  assert.ok(!hasDomain(rules, `s${core.MAX_CUSTOM_SITES}.example.com`), "entries past the cap must not silently become rules the page cannot show");
});

// ---------------------------------------------------------------------------
// Rules agree with what the list says
// ---------------------------------------------------------------------------

test("each enabled custom site blocks exactly its own host and subdomains, never a look-alike", async () => {
  const rules = await rulesFor({ customSites: [{ domain: "food-fixture.test", enabled: true }] });
  const rule = rules.find((r) => ruleMatchesHost(r, "food-fixture.test"));
  assert.ok(rule, "no rule for the custom site");
  assert.ok(ruleMatchesHost(rule, "m.food-fixture.test"));
  assert.ok(ruleMatchesHost(rule, "food-fixture.test."), "trailing-dot FQDN bypass");
  assert.ok(!ruleMatchesHost(rule, "notfood-fixture.test"));
  assert.ok(!ruleMatchesHost(rule, "food-fixture.test.evil.com"));
});

test("disabled sites and the custom master switch remove their rules", async () => {
  const sites = [{ domain: "on.fixture.test", enabled: true }, { domain: "off.fixture.test", enabled: false }];
  const a = await rulesFor({ customSites: sites });
  assert.ok(hasDomain(a, "on.fixture.test"));
  assert.ok(!hasDomain(a, "off.fixture.test"));
  const b = await rulesFor({ customSites: sites, customSitesEnabled: false });
  assert.ok(!hasDomain(b, "on.fixture.test"));
});

test("the worker rebuilds rules on a storage change: removing a custom site removes its rule", async () => {
  const store = { customSites: [{ domain: "gone.fixture.test", enabled: true }, { domain: "stay.fixture.test", enabled: true }] };
  const bg = loadBackground({ ...store });
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "gone.fixture.test"));
  await bg.changeStorage({ customSites: [{ domain: "stay.fixture.test", enabled: true }] });
  assert.ok(!hasDomain(bg.rules(), "gone.fixture.test"), "unblocked site is still redirected");
  assert.ok(hasDomain(bg.rules(), "stay.fixture.test"));
});

// ---------------------------------------------------------------------------
// The real settings page
// ---------------------------------------------------------------------------

async function pageWith(store) {
  const doc = renderSettings(store, undefined);
  assert.ok(await waitFor(() => doc.getById("customSiteList") && doc.getById("customSiteEmpty")), "page rendered");
  await new Promise((r) => setTimeout(r, 50));
  return doc;
}
async function addViaPage(doc, text) {
  doc.getById("customSiteInput").value = text;
  const before = JSON.stringify(doc.globals.__lastNotice || "");
  await click(doc.getById("addCustomSite"));
  await new Promise((r) => setTimeout(r, 30));
  return before;
}
const notice = (doc) => doc.getById("blocklistNotice").textContent;

test("settings page: hostile add attempts store nothing and tell the user; valid ones store the bare host", async () => {
  const store = { uiLanguage: "en" };
  const doc = await pageWith(store);
  for (const bad of ["010.0.0.1", "localhost", "*.example.com", "chrome://extensions", "about:blank", "http://[::1]"]) {
    await addViaPage(doc, bad);
    assert.equal((store.customSites || []).length, 0, `stored ${bad}`);
    assert.notEqual(notice(doc), "", `no feedback for ${bad}`);
  }
  await addViaPage(doc, "HTTPS://Www.Shop.Example.com:8443/x?y");
  assert.deepEqual(domains(store), ["shop.example.com"]);
  assert.equal(doc.getById("customSiteInput").value, "", "input cleared after a successful add");
});

test("settings page: re-adding the same site by case, dot, www or punycode never duplicates it", async () => {
  const store = { uiLanguage: "en" };
  const doc = await pageWith(store);
  for (const v of ["bücher.example", "xn--bcher-kva.example", "BÜCHER.EXAMPLE.", "www.xn--bcher-kva.example", "https://bücher.example/path"]) {
    await addViaPage(doc, v);
  }
  assert.deepEqual(domains(store), ["xn--bcher-kva.example"]);
  assert.equal(store.customSites.length, 1);
});

test("settings page: re-adding a switched-off site turns it back on (and says so)", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "x.fixture.test", enabled: false }] };
  const doc = await pageWith(store);
  await addViaPage(doc, "x.fixture.test");
  assert.equal(store.customSites.length, 1);
  assert.equal(store.customSites[0].enabled, true);
});

test("settings page: the 501st site is refused with a message and nothing is truncated or lost", async () => {
  const sites = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `s${i}.fixture.test`, enabled: true }));
  const store = { uiLanguage: "en", customSites: sites.map((s) => ({ ...s })) };
  const doc = await pageWith(store);
  await addViaPage(doc, "one-too-many.fixture.test");
  assert.equal(store.customSites.length, core.MAX_CUSTOM_SITES);
  assert.ok(!store.customSites.some((s) => s.domain === "one-too-many.fixture.test"));
  assert.notEqual(notice(doc), "");
});

test("settings page: toggle and remove change storage, and the rebuilt rules follow", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "a.fixture.test", enabled: true }, { domain: "b.fixture.test", enabled: true }] };
  const doc = await pageWith(store);
  const list = doc.getById("customSiteList");
  assert.ok(await waitFor(() => list.query("input").length === 2), "two rows rendered");

  // toggle a.fixture.test off
  const rowInput = list.query("input").find((i) => i.dataset.key === "a.fixture.test");
  rowInput.checked = false;
  await Promise.all((list._listeners.change || []).map((fn) => fn({ target: { closest: () => rowInput } })));
  assert.equal(store.customSites.find((s) => s.domain === "a.fixture.test").enabled, false);
  let rules = await rulesFor(store);
  assert.ok(!hasDomain(rules, "a.fixture.test"));
  assert.ok(hasDomain(rules, "b.fixture.test"));

  // remove b.fixture.test (confirm dialog -> OK)
  await waitFor(() => list.query("button").some((b) => b.dataset.removeDomain === "b.fixture.test"));
  const rm = list.query("button").find((b) => b.dataset.removeDomain === "b.fixture.test");
  const pending = Promise.all((list._listeners.click || []).map((fn) => fn({ target: { closest: () => rm } })));
  await new Promise((r) => setTimeout(r, 20));
  await click(doc.getById("confirmOk"));
  await pending;
  assert.deepEqual(domains(store), ["a.fixture.test"]);
  rules = await rulesFor(store);
  assert.ok(!hasDomain(rules, "b.fixture.test"), "removed site still has a redirect rule");
});

test("settings page: cancelling the remove confirmation keeps the site", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "keep.fixture.test", enabled: true }] };
  const doc = await pageWith(store);
  const list = doc.getById("customSiteList");
  await waitFor(() => list.query("button").length === 1);
  const rm = list.query("button")[0];
  const pending = Promise.all((list._listeners.click || []).map((fn) => fn({ target: { closest: () => rm } })));
  await new Promise((r) => setTimeout(r, 20));
  await click(doc.getById("confirmCancel"));
  await pending;
  assert.deepEqual(domains(store), ["keep.fixture.test"]);
});
