"use strict";
/**
 * A saved public-suffix custom site ("co.uk") is kept as
 * {domain, enabled, tooBroad:true}: it can be switched and removed, never added,
 * and never becomes a blocking rule. This replays those sequences against the
 * page tests' stand-in (test/helpers/custom-site-worker.js) and the real worker
 * and requires identical replies and stored lists, and checks the worker's
 * installed rules after every step.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { handleCustomSiteMessage } = require("./helpers/custom-site-worker.js");

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

const add = (domain) => ({ type: "addCustomSite", domain });
const toggle = (domain, enabled) => ({ type: "setCustomSiteEnabled", domain, enabled });
const remove = (domain) => ({ type: "removeCustomSite", domain });

const KEPT = { domain: "co.uk", enabled: true, tooBroad: true };
const KEPT_OFF = { ...KEPT, enabled: false };
const OTHER = { domain: "keep.fixture.test", enabled: true };
const REFUSED = { ok: false, error: "public-suffix" };

/** Rebuilds the real worker's rules from its stored list, then returns the hosts and site keys they cover. */
async function installed(bg) {
  await bg.evalIn("refreshBlockingState()");
  const rules = bg.rules();
  return {
    hosts: new Set(rules.flatMap((r) => r.condition.requestDomains || []).map((d) => d.replace(/\.$/, ""))),
    keys: new Set(rules.map((r) => new URL(r.action.redirect.url).searchParams.get("site"))),
    text: JSON.stringify(rules.map((r) => r.condition))
  };
}

function assertNoKeptRule(rules, label) {
  assert.ok(!rules.hosts.has("co.uk"), `rule requests co.uk ${label}`);
  assert.ok(!rules.keys.has("custom-co-uk"), `rule redirects as custom-co-uk ${label}`);
  assert.ok(!/\|\|co\.uk\b/.test(rules.text), `url filter covers co.uk ${label}`);
}

/**
 * Both sides over one script. Each step returns, per side, the reply, the list
 * stored afterwards and whether storage was written. An array step is sent concurrently.
 */
async function replay(profile, script) {
  // Stamped as current: the stand-in has no migration step (see the unstamped test below).
  const seed = { [core.SCHEMA_KEY]: core.SCHEMA_VERSION, ...profile };
  const bg = loadBackground(JSON.parse(JSON.stringify(seed)));
  const store = JSON.parse(JSON.stringify(seed));
  const sender = { id: "test", url: "chrome-extension://test/settings.html" };
  let standWrites = 0;
  const set = async (o) => { standWrites += 1; Object.assign(store, plain(o)); };
  const steps = [];

  for (const step of script) {
    const group = Array.isArray(step) ? step : [step];
    const label = `after ${JSON.stringify(step)} (step ${steps.length})`;
    const realBefore = bg.store.customSites;
    const writesBefore = standWrites;
    const real = plain(await Promise.all(group.map((m) => bg.message(m, sender))));
    const stand = plain(await Promise.all(group.map((m) => handleCustomSiteMessage(store, m, set))));

    assert.deepEqual(stand, real, `replies ${label}\nstand-in: ${JSON.stringify(stand)}\nworker: ${JSON.stringify(real)}`);
    assert.deepEqual(plain(store.customSites), plain(bg.store.customSites), `stored list ${label}`);
    const realWrote = bg.store.customSites !== realBefore;
    assert.equal(standWrites > writesBefore, realWrote, `one side wrote storage and the other did not ${label}`);

    const rules = await installed(bg);
    assertNoKeptRule(rules, label);
    steps.push({ replies: real, sites: plain(bg.store.customSites), wrote: realWrote, rules });
  }
  return steps;
}

test("control: the rule check sees rules for an enabled custom site and none for the kept entry", async () => {
  const bg = loadBackground({ customSites: [KEPT, OTHER] });
  const rules = await installed(bg);
  assert.ok(rules.hosts.has("keep.fixture.test"), "the worker installs custom rules in this harness");
  assert.ok(rules.keys.has("custom-keep-fixture-test"));
  assertNoKeptRule(rules, "with the kept entry seeded");
});

test("contract: a kept suffix switches off and back on, keeping its mark and its neighbour", async () => {
  const steps = await replay({ customSites: [KEPT, OTHER] }, [
    toggle("co.uk", false),
    toggle("co.uk", false),
    toggle("https://WWW.co.uk./menu", true),
    toggle("co.uk", true),
    toggle("co.uk", "yes")
  ]);
  assert.deepEqual(steps[0].replies[0], { ok: true, customSites: [KEPT_OFF, OTHER] });
  assert.deepEqual(steps[1].replies[0], { ok: true, customSites: [KEPT_OFF, OTHER] });
  assert.equal(steps[1].wrote, false);
  assert.deepEqual(steps[2].replies[0], { ok: true, customSites: [KEPT, OTHER] });
  assert.equal(steps[3].wrote, false);
  assert.deepEqual(steps[4].replies[0], { ok: false, error: "invalid-enabled" });
  assert.deepEqual(steps[4].sites, [KEPT, OTHER]);
});

test("contract: a removed suffix cannot be re-added, switched or removed again, and storage is untouched", async () => {
  const steps = await replay({ customSites: [KEPT, OTHER] }, [
    remove("co.uk"),
    add("co.uk"),
    add("https://www.co.uk/"),
    toggle("co.uk", true),
    remove("co.uk")
  ]);
  assert.deepEqual(steps[0].replies[0], { ok: true, customSites: [OTHER] });
  for (const step of steps.slice(1)) {
    assert.deepEqual(step.replies[0], REFUSED);
    assert.deepEqual(step.sites, [OTHER]);
    assert.equal(step.wrote, false);
  }
});

test("contract: adding a suffix that is still stored is refused and does not switch it on", async () => {
  for (const kept of [KEPT, KEPT_OFF]) {
    const steps = await replay({ customSites: [kept, OTHER] }, [
      add("co.uk"),
      add("CO.UK."),
      { type: "addCustomSite", domain: "co.uk", preview: true }
    ]);
    for (const step of steps.slice(0, 2)) {
      assert.deepEqual(step.replies[0], { ...REFUSED, customSites: [kept, OTHER] });
      assert.deepEqual(step.sites, [kept, OTHER]);
      assert.equal(step.wrote, false);
    }
    assert.deepEqual(steps[2].replies[0], { ok: true, preview: true });
    assert.equal(steps[2].wrote, false);
  }
});

test("contract: a normal site added beside a kept entry leaves it intact", async () => {
  for (const kept of [KEPT, KEPT_OFF]) {
    const steps = await replay({ customSites: [kept] }, [
      add("new.fixture.test"),
      add("shop.co.uk"),
      toggle("shop.co.uk", false),
      remove("new.fixture.test"),
      remove("shop.co.uk")
    ]);
    for (const step of steps) assert.deepEqual(step.sites[0], kept);
    assert.deepEqual(steps[1].sites, [kept, { domain: "new.fixture.test", enabled: true }, { domain: "shop.co.uk", enabled: true }]);
    assert.ok(steps[1].rules.hosts.has("shop.co.uk"), "a real site under the suffix is still blocked");
    assert.deepEqual(steps[4].sites, [kept]);
  }
});

test("contract: a suffix stored without its mark is marked, kept and handled the same way", async () => {
  for (const legacy of ["co.uk", { domain: "co.uk" }, { domain: "https://www.co.uk/", enabled: false, tooBroad: false }]) {
    const steps = await replay({ customSites: [legacy, OTHER] }, [add("new.fixture.test"), add("co.uk"), toggle("co.uk", false)]);
    assert.equal(steps[0].sites[0].tooBroad, true);
    assert.deepEqual(steps[2].sites, [KEPT_OFF, OTHER, { domain: "new.fixture.test", enabled: true }]);
  }
});

test("contract: concurrent messages on a kept entry apply in order on both sides", async () => {
  const [step] = await replay({ customSites: [KEPT, OTHER] }, [
    [toggle("co.uk", false), add("co.uk"), toggle("co.uk", true), remove("co.uk"), add("co.uk"), toggle("co.uk", false), add("new.fixture.test")]
  ]);
  assert.deepEqual(step.replies[1], { ...REFUSED, customSites: [KEPT_OFF, OTHER] });
  assert.deepEqual(step.replies[4], REFUSED);
  assert.deepEqual(step.replies[5], REFUSED);
  assert.deepEqual(step.sites, [OTHER, { domain: "new.fixture.test", enabled: true }]);
});

test("an unstamped profile keeps its suffix through migration, marked in replies and never a rule", async () => {
  // Real worker only: the v1 -> v2 migration rewrites entries as {domain, enabled}, and the mark is re-derived on read.
  const bg = loadBackground({ customSites: ["co.uk", OTHER] });
  const sender = { id: "test", url: "chrome-extension://test/settings.html" };
  const reply = plain(await bg.message(add("co.uk"), sender));
  assert.deepEqual(reply, { ...REFUSED, customSites: [KEPT, OTHER] });
  assert.equal(bg.store[core.SCHEMA_KEY], core.SCHEMA_VERSION);
  assert.deepEqual(plain(core.normalizeCustomSites(bg.store.customSites, true)), [KEPT, OTHER]);
  assertNoKeptRule(await installed(bg), "after migrating an unstamped profile");
});
