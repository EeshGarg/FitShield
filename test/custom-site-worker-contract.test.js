"use strict";
/**
 * The page tests answer custom-site messages with test/helpers/custom-site-worker.js.
 * This replays the same scripted messages against that stand-in and against the
 * real extension/background.js and requires identical replies and identical
 * stored lists, so the stand-in cannot drift from the worker.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { handleCustomSiteMessage } = require("./helpers/custom-site-worker.js");

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

// Runs `script` (an array of messages, or arrays of messages sent concurrently) on both sides.
async function replay(seed, script) {
  const bg = loadBackground(JSON.parse(JSON.stringify(seed)));
  const store = JSON.parse(JSON.stringify(seed));
  // A Settings or popup page, not the block page: the worker takes `preview` from a block page's URL, never the body.
  const real = (m) => bg.message(m, { id: "test", url: "chrome-extension://test/settings.html" });
  const stand = (m) => handleCustomSiteMessage(store, m);
  const out = { real: [], stand: [] };
  for (const step of script) {
    const group = Array.isArray(step) ? step : [step];
    out.real.push(await Promise.all(group.map(real)));
    out.stand.push(await Promise.all(group.map(stand)));
    assert.deepEqual(plain(store.customSites), plain(bg.store.customSites), `stored list after ${JSON.stringify(step)}`);
  }
  return out;
}

function assertSame(out) {
  out.real.forEach((group, i) => assert.deepEqual(plain(out.stand[i]), plain(group), `step ${i}`));
}

const add = (domain) => ({ type: "addCustomSite", domain });
const toggle = (domain, enabled) => ({ type: "setCustomSiteEnabled", domain, enabled });
const remove = (domain) => ({ type: "removeCustomSite", domain });

test("contract: add, toggle and remove replies and stored lists match the real worker", async () => {
  const out = await replay({}, [
    add("https://www.Shop.Fixture.test/menu"),
    add("shop.fixture.test."),
    toggle("shop.fixture.test", false),
    toggle("shop.fixture.test", false),
    toggle("SHOP.fixture.test", true),
    add("b.fixture.test"),
    remove("shop.fixture.test"),
    remove("shop.fixture.test"),
    toggle("shop.fixture.test", true),
    add("bücher.example"),
    add("xn--bcher-kva.example")
  ]);
  assertSame(out);
  // Pin a few shapes so a drift that changes both sides equally still fails.
  assert.deepEqual(plain(out.stand[1][0]), { ok: true, customSites: [{ domain: "shop.fixture.test", enabled: true }], existed: true });
  assert.equal(out.stand[8][0].error, "not-found");
  assert.ok(Array.isArray(out.stand[8][0].customSites), "not-found carries the unchanged list");
});

test("contract: invalid input, public suffixes, invalid-enabled and preview match", async () => {
  const out = await replay({ customSites: [{ domain: "keep.fixture.test", enabled: true }] }, [
    add(undefined), add(""), add("not a host"), add("file:///c:/x"), add(5), add("localhost"), add("10.0.0.1"),
    add("co.uk"), add("com.au"), add("com"),
    toggle("co.uk", true), remove("co.uk"),
    toggle("keep.fixture.test", "yes"), toggle("keep.fixture.test", undefined), toggle("keep.fixture.test", 1),
    toggle("not a host", "yes"),
    { type: "addCustomSite", domain: "preview.fixture.test", preview: true },
    { type: "removeCustomSite", domain: "keep.fixture.test", preview: true },
    { type: "addCustomSite", domain: "co.uk", preview: true },
    { type: "addCustomSite" }
  ]);
  assertSame(out);
  assert.deepEqual(plain(out.stand[7][0]), { ok: false, error: "public-suffix" });
  assert.deepEqual(plain(out.stand[12][0]), { ok: false, error: "invalid-enabled" });
  assert.deepEqual(plain(out.stand[16][0]), { ok: true, preview: true });
});

test("contract: normalises a messy stored list the way the worker does", async () => {
  const messy = ["A.fixture.test", { domain: "a.fixture.test", enabled: true }, { domain: "b.fixture.test", enabled: false }, 5, null, { domain: "co.uk" }];
  const out = await replay({ customSites: messy }, [add("c.fixture.test"), toggle("b.fixture.test", true), remove("a.fixture.test")]);
  assertSame(out);
});

test("contract: the cap, existing sites at the cap and the error shape match", async () => {
  const sites = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `s${i}.fixture.test`, enabled: i !== 7 }));
  const out = await replay({ customSites: sites }, [add("overflow.fixture.test"), add("s3.fixture.test"), add("s7.fixture.test"), remove("s0.fixture.test"), add("overflow.fixture.test")]);
  assertSame(out);
  assert.equal(out.stand[0][0].error, "limit");
  assert.equal(out.stand[0][0].customSites.length, core.MAX_CUSTOM_SITES);
  assert.equal(out.stand[1][0].existed, true);
  assert.equal(out.stand[4][0].ok, true);
});

test("contract: concurrent messages are serialised and applied in order on both sides", async () => {
  const out = await replay({ customSites: [{ domain: "a.fixture.test", enabled: true }, { domain: "b.fixture.test", enabled: true }] }, [
    [add("n1.fixture.test"), toggle("a.fixture.test", false), remove("b.fixture.test"), add("n1.fixture.test"), add("n2.fixture.test"), toggle("b.fixture.test", true)]
  ]);
  assertSame(out);
  assert.equal(out.stand[0][3].existed, true);
  assert.equal(out.stand[0][5].error, "not-found");
});
