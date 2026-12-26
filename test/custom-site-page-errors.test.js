"use strict";
/**
 * Settings page: what the user sees when the worker's custom-site contract
 * answers with an error (public-suffix, limit, not-found). The worker side is a
 * stand-in (test/helpers/custom-site-worker.js) held to the real background.js by
 * custom-site-worker-contract.test.js.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => Promise.all((el._listeners.click || []).map((fn) => fn({ target: el, preventDefault() {} })));
const notice = (doc) => doc.getById("blocklistNotice").textContent;
const rows = (doc) => doc.getById("customSiteList").query("input").map((i) => i.dataset.key);

async function pageWith(store, expectRows) {
  const doc = renderSettings(store, undefined);
  assert.ok(await waitFor(() => doc.getById("customSiteList") && rows(doc).length === expectRows), "page rendered its rows");
  await sleep(50);
  return doc;
}

async function add(doc, text) {
  doc.getById("customSiteInput").value = text;
  await click(doc.getById("addCustomSite"));
  await sleep(30);
}

test("Settings: a public suffix shows the public-suffix notice, flags the field and writes nothing", async () => {
  for (const raw of ["co.uk", "https://com.au/"]) {
    const store = { uiLanguage: "en" };
    const doc = await pageWith(store, 0);
    await add(doc, raw);
    assert.match(notice(doc), /whole domain ending like/, raw);
    assert.equal(doc.getById("customSiteInput").getAttribute("aria-invalid"), "true", raw);
    assert.equal(store.customSites, undefined, raw);
  }
});

test("Settings: at the cap the limit notice shows, the list is intact and the input is kept", async () => {
  const sites = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `s${i}.fixture.test`, enabled: true }));
  const store = { uiLanguage: "en", customSites: sites.map((s) => ({ ...s })) };
  const doc = await pageWith(store, core.MAX_CUSTOM_SITES);
  await add(doc, "overflow.fixture.test");
  assert.match(notice(doc), new RegExp(`limit of ${core.MAX_CUSTOM_SITES} custom sites`));
  assert.equal(store.customSites.length, core.MAX_CUSTOM_SITES);
  assert.ok(!store.customSites.some((s) => s.domain === "overflow.fixture.test"));
  assert.equal(doc.getById("customSiteInput").value, "overflow.fixture.test", "typed value kept");
});

test("Settings: at the cap an existing site is accepted and reported as already listed", async () => {
  const sites = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `s${i}.fixture.test`, enabled: true }));
  const store = { uiLanguage: "en", customSites: sites };
  const doc = await pageWith(store, core.MAX_CUSTOM_SITES);
  await add(doc, "s3.fixture.test");
  assert.doesNotMatch(notice(doc), /limit of/);
  assert.match(notice(doc), /s3\.fixture\.test/);
  assert.equal(doc.getById("customSiteInput").value, "", "input cleared on success");
});

test("Settings: toggling a site another tab already removed reports the failure and re-renders without it", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "a.fixture.test", enabled: true }, { domain: "gone.fixture.test", enabled: true }] };
  const doc = await pageWith(store, 2);
  // Another context removed the site; this page still shows its row.
  store.customSites = [{ domain: "a.fixture.test", enabled: true }];
  const list = doc.getById("customSiteList");
  const input = list.query("input").find((i) => i.dataset.key === "gone.fixture.test");
  input.checked = false;
  await Promise.all((list._listeners.change || []).map((fn) => fn({ target: { closest: () => input } })));
  assert.ok(await waitFor(() => rows(doc).length === 1), "list re-rendered from storage");
  assert.deepEqual(rows(doc), ["a.fixture.test"]);
  assert.match(notice(doc), /Couldn't save that site/);
  assert.deepEqual(store.customSites, [{ domain: "a.fixture.test", enabled: true }], "nothing resurrected");
});
