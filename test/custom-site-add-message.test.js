"use strict";
/** addCustomSite worker message: atomic with toggle/remove, idempotent, validated, capped. */
const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const seed = (sites) => ({ customSites: sites.map((domain) => ({ domain, enabled: true })) });
const plain = (v) => JSON.parse(JSON.stringify(v));
const names = (r) => r.customSites.map((s) => s.domain);

test("addCustomSite: concurrent add, toggle and remove all apply", async () => {
  const bg = loadBackground(seed(["a.fixture.test", "b.fixture.test"]));
  const send = (m) => bg.message(m);
  const results = await Promise.all([
    send({ type: "addCustomSite", domain: "https://www.New.fixture.test/path" }),
    send({ type: "setCustomSiteEnabled", domain: "a.fixture.test", enabled: false }),
    send({ type: "removeCustomSite", domain: "b.fixture.test" }),
    send({ type: "addCustomSite", domain: "second.fixture.test" })
  ]);
  results.forEach((r) => assert.equal(r.ok, true));
  assert.deepEqual(plain(bg.store.customSites), [
    { domain: "a.fixture.test", enabled: false },
    { domain: "new.fixture.test", enabled: true },
    { domain: "second.fixture.test", enabled: true }
  ]);
  assert.deepEqual(plain(names(results[3])), ["a.fixture.test", "new.fixture.test", "second.fixture.test"]);
});

test("addCustomSite: adding an existing domain is idempotent, re-enables it and reports existed", async () => {
  const bg = loadBackground({ customSites: [{ domain: "a.fixture.test", enabled: false }] });
  const first = await bg.message({ type: "addCustomSite", domain: "A.fixture.test." });
  assert.deepEqual(plain(first), { ok: true, customSites: [{ domain: "a.fixture.test", enabled: true }], existed: true });
  const second = await bg.message({ type: "addCustomSite", domain: "a.fixture.test" });
  assert.deepEqual(plain(second), plain(first));
  assert.equal(bg.store.customSites.length, 1);
  const fresh = await bg.message({ type: "addCustomSite", domain: "b.fixture.test" });
  assert.equal("existed" in fresh, false);
});

test("addCustomSite: refuses invalid input and public suffixes without writing", async () => {
  const bg = loadBackground({});
  for (const domain of ["co.uk", "com.au"]) {
    assert.equal((await bg.message({ type: "addCustomSite", domain })).error, "public-suffix", domain);
  }
  for (const domain of [undefined, "", "not a host", "file:///c:/x", 5]) {
    assert.equal((await bg.message({ type: "addCustomSite", domain })).error, "invalid-domain", String(domain));
  }
  assert.equal(bg.store.customSites, undefined);
});

test("addCustomSite: at the cap a new site is refused with error limit, an existing one still succeeds", async () => {
  const cap = core.MAX_CUSTOM_SITES;
  const domains = Array.from({ length: cap }, (_, i) => `site${i}.fixture.test`);
  const bg = loadBackground(seed(domains));
  const refused = await bg.message({ type: "addCustomSite", domain: "overflow.fixture.test" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "limit");
  assert.equal(bg.store.customSites.length, cap);
  const again = await bg.message({ type: "addCustomSite", domain: "site0.fixture.test" });
  assert.equal(again.ok, true);
  assert.equal(again.existed, true);
});

test("addCustomSite: a web page sender is refused", async () => {
  const bg = loadBackground({});
  const refused = await bg.message({ type: "addCustomSite", domain: "x.fixture.test" }, { id: "test", url: "https://evil.example/", frameId: 0 });
  assert.notEqual(refused && refused.ok, true);
  assert.equal(bg.store.customSites, undefined);
});
