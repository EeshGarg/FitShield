"use strict";
/**
 * breaker-33: the diagnostics "test a domain" answer against the real worker,
 * the custom-site normalizer on suffix-only input, and a dead-control audit of
 * the Settings, popup and diagnostics buttons. `todo` = reproduced defect.
 */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

async function diagnose(store, domain) {
  const bg = loadBackground(store);
  await bg.context.queueRefreshBlockingState();
  const r = await bg.message({ type: "getDiagnostics", domain });
  return { r, bg };
}
const hasRuleFor = (bg, host) => bg.rules().some((rule) => JSON.stringify(rule).includes(host));

test("guard: hostile test-a-domain input never throws, always names a host or an error, and a 1 MB string answers quickly", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const inputs = [
    "a".repeat(1 << 20), "x.".repeat(50000) + "com", "\u0000", "doordash.com\u0000.evil.com", "\u202edoordash.com",
    "http://[::1]:99999/", "http://%zz", "😀.com", "doordash。com", "  \t\n ", "__proto__", "constructor", "a b c", "//", "?", "#"
  ];
  for (const input of inputs) {
    const cpu = startCpuClock();
    const r = await bg.message({ type: "getDiagnostics", domain: input });
    assert.ok(r && r.ok === true, `diagnostics failed for ${JSON.stringify(input.slice(0, 30))}`);
    assert.ok(cpu() < 3000, "slow answer for hostile input");
    if (r.test) assert.ok(r.test.error || typeof r.test.blocked === "boolean");
  }
});

test("guard: a built-in brand is reported blocked however it is dressed (case, dot, userinfo, port, fullwidth, wildcard), and look-alikes are not", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const ask = async (d) => (await bg.message({ type: "getDiagnostics", domain: d })).test;
  for (const d of ["DoorDash.COM.", "http://user:pw@doordash.com:8080/x", "ｄoordash.com", "doordash。com", "*.doordash.com", "www.doordash.com"]) {
    assert.equal((await ask(d)).blocked, true, d);
  }
  for (const d of ["notdoordash.com", "doordash.com.evil.com", "evil.com\\@doordash.com", "doordash.com\u0000.evil.com"]) {
    assert.equal((await ask(d)).blocked, false, d);
  }
});

test("test a domain: a custom site the user blocks is reported as blocked",
  async () => {
    const { r, bg } = await diagnose({ customSites: [{ domain: "mycustom.fixture.test", enabled: true }] }, "mycustom.fixture.test");
    assert.ok(hasRuleFor(bg, "mycustom.fixture.test"), "precondition: the worker blocks it");
    assert.equal(r.test.blocked, true);
  });

test("test a domain: nothing is promised to be interrupted while the master switch or its group is off",
  async () => {
    for (const store of [{ enabled: false }, { deliverySitesEnabled: false }]) {
      const { r, bg } = await diagnose(store, "doordash.com");
      assert.equal(hasRuleFor(bg, "doordash.com"), false, "precondition: no rule for it with " + JSON.stringify(store));
      assert.notEqual(r.test.blocked, true, `says blocked with ${JSON.stringify(store)}`);
    }
  });

test("test a domain: input that is not a hostname is reported as such, not as 'would open normally'",
  async () => {
    const bg = loadBackground({});
    await bg.context.queueRefreshBlockingState();
    for (const d of ["file:///c:/x", "data:text/html,hi", "about:blank", "chrome://settings", "javascript:alert(1)"]) {
      const r = await bg.message({ type: "getDiagnostics", domain: d });
      assert.ok(r.test.error, `${d} -> ${JSON.stringify(r.test)}`);
    }
  });

test("test a domain: every answer names its reason, from the same catalog the rules are built from", async () => {
  const ask = async (store, d) => (await diagnose(store, d)).r.test;
  assert.deepEqual(
    (({ blocked, reason, matchedDomain }) => ({ blocked, reason, matchedDomain }))(await ask({}, "order.doordash.com")),
    { blocked: true, reason: "brand", matchedDomain: "doordash.com" }
  );
  assert.equal((await ask({ customSites: [{ domain: "mycustom.fixture.test", enabled: true }] }, "a.mycustom.fixture.test")).reason, "custom");
  assert.equal((await ask({ enabled: false }, "doordash.com")).reason, "off");
  assert.equal((await ask({ deliverySitesEnabled: false, fastFoodSitesEnabled: false }, "doordash.com")).reason, "category-off");
  assert.equal((await ask({ customSitesEnabled: false, customSites: [{ domain: "mycustom.fixture.test", enabled: true }] }, "mycustom.fixture.test")).reason, "category-off");
  assert.equal((await ask({ customSites: [{ domain: "mycustom.fixture.test", enabled: false }] }, "mycustom.fixture.test")).reason, "brand-off");
  assert.equal((await ask({}, "example.org")).reason, "not-listed");
  assert.equal((await ask({}, "1.2.3.4")).error, "ip-address");
  assert.equal((await ask({}, "doordash.com:8080")).blocked, true);
});

// ---------------------------------------------------------------------------
// Custom-site normalizer: what the user's own extension URL, schemes and suffixes become
// ---------------------------------------------------------------------------

test("guard: the extension's own URL, internal schemes, blob/data/view-source wrappers and IPv6 never become custom sites", () => {
  for (const v of [
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html", "moz-extension://1234-abcd/settings.html",
    "chrome://extensions", "about:debugging", "file:///c:/x", "view-source:https://doordash.com", "blob:https://doordash.com/uuid",
    "data:text/html,doordash.com", "[2001:db8::1]:8080", "http://[::1]/", "javascript:alert(1)"
  ]) {
    assert.deepEqual(core.normalizeCustomSites([{ domain: v, enabled: true }]), [], v);
  }
});

test("guard: lookalike spellings of one host (fullwidth, ideographic dot, soft hyphen, zero-width, #@ tricks) collapse to the host the browser would visit", () => {
  const cases = { "ｄoordash.com": "doordash.com", "doordash。com": "doordash.com", "door\u00addash.com": "doordash.com", "doordash.com\u200b": "doordash.com", "https://doordash.com#@evil.com": "doordash.com", "https://evil.com\\@doordash.com": "evil.com" };
  Object.entries(cases).forEach(([v, d]) => assert.deepEqual(core.normalizeCustomSites([{ domain: v, enabled: true }]).map((s) => s.domain), [d], v));
});

test("a bare public suffix pasted as a custom site is refused (it would block every site under it)",
  () => {
    for (const v of ["co.uk", "com.au", "co.jp", "com.br", "org.uk", "https://www.co.uk/", "CO.UK."]) {
      assert.deepEqual(core.normalizeCustomSites([{ domain: v, enabled: true }]), [], v);
      assert.equal(core.parseCustomDomain(v).reason, "public-suffix", v);
    }
    assert.equal(core.parseCustomDomain("com").reason, "invalid");
    assert.equal(core.parseCustomDomain("").reason, "empty");
    assert.equal(core.parseCustomDomain("shop.co.uk").domain, "shop.co.uk");
    assert.deepEqual(core.normalizeCustomSites([{ domain: "bbc.co.uk", enabled: true }]).map((s) => s.domain), ["bbc.co.uk"]);
  });

// ---------------------------------------------------------------------------
// Worker-side custom-site edits: atomic, so concurrent tabs cannot lose updates.
// ---------------------------------------------------------------------------

test("setCustomSiteEnabled / removeCustomSite: concurrent messages for different sites all apply, and bad input is refused", async () => {
  const sites = ["a.fixture.test", "b.fixture.test", "c.fixture.test", "d.fixture.test"].map((domain) => ({ domain, enabled: true }));
  const bg = loadBackground({ customSites: sites });
  await bg.context.queueRefreshBlockingState();
  const page = { id: "test", url: "chrome-extension://test/settings.html", frameId: 0 };
  const send = (payload) => bg.message(payload, page);

  const replies = await Promise.all([
    send({ type: "setCustomSiteEnabled", domain: "a.fixture.test", enabled: false }),
    send({ type: "removeCustomSite", domain: "b.fixture.test" }),
    send({ type: "setCustomSiteEnabled", domain: "https://www.C.fixture.test/x", enabled: false }),
    send({ type: "setCustomSiteEnabled", domain: "a.fixture.test", enabled: false })
  ]);
  assert.ok(replies.every((r) => r.ok === true), JSON.stringify(replies));
  const expected = [
    { domain: "a.fixture.test", enabled: false },
    { domain: "c.fixture.test", enabled: false },
    { domain: "d.fixture.test", enabled: true }
  ];
  const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
  same(replies[3].customSites, expected);
  same(bg.store.customSites, expected);

  same(await send({ type: "removeCustomSite", domain: "nothere.fixture.test" }), { ok: true, customSites: expected });
  assert.equal((await send({ type: "setCustomSiteEnabled", domain: "nothere.fixture.test", enabled: true })).error, "not-found");
  assert.equal((await send({ type: "setCustomSiteEnabled", domain: "a.fixture.test", enabled: "yes" })).error, "invalid-enabled");
  assert.equal((await send({ type: "removeCustomSite", domain: "co.uk" })).error, "public-suffix");
  assert.equal((await send({ type: "removeCustomSite" })).error, "invalid-domain");
  assert.equal((await send({ type: "removeCustomSite", domain: { toString() { throw new Error("x"); } } })).ok, false);
  same(bg.store.customSites, expected);
  const refused = await bg.message({ type: "removeCustomSite", domain: "c.fixture.test" }, { id: "test", url: "https://evil.example/", frameId: 0 });
  assert.equal(refused.ok, false);
});

// ---------------------------------------------------------------------------
// Dead controls: every static <button id> is wired by a script the page loads.
// ---------------------------------------------------------------------------

for (const page of ["settings", "popup", "diagnostics", "welcome", "warning", "whats-new"]) {
  test(`guard: every button id on ${page}.html is referenced by a script that page loads`, () => {
    if (!fs.existsSync(path.join(EXT, page + ".html"))) return;
    const html = read(page + ".html");
    const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]).filter((s) => fs.existsSync(path.join(EXT, s)));
    const code = scripts.map(read).join("\n");
    const ids = [...html.matchAll(/<button\b([^>]*)>/g)].filter((m) => !/type="submit"/.test(m[1])).map((m) => (/\sid="([^"]+)"/.exec(m[1]) || [])[1]).filter(Boolean);
    const dead = ids.filter((id) => !code.includes(`"${id}"`) && !code.includes(`'${id}'`) && !code.includes("`" + id + "`"));
    assert.deepEqual(dead, [], `buttons no loaded script mentions: ${dead.join(", ")}`);
  });
}
