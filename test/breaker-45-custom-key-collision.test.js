"use strict";
/**
 * Breaker round 45: two different custom sites that differ only in "." versus
 * "-" share one site key (background.js getCustomSiteKey), so both redirect
 * rules carry the same ?site= value and the block page resolves the second site
 * as the first.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

const quiet = async (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

const FIRST = "my.shop-example.com";
const SECOND = "my-shop-example.com";

async function boot() {
  const bg = loadBackground({
    schemaVersion: 2,
    enabled: true,
    deliverySitesEnabled: false,
    fastFoodSitesEnabled: false,
    customSites: [FIRST, SECOND].map((domain) => ({ domain, enabled: true }))
  });
  await quiet(() => bg.evalIn("refreshBlockingState()"));
  const siteKeyFor = (domain) => {
    const rule = bg.rules().find((r) => r.condition.requestDomains.includes(domain));
    assert.ok(rule, `${domain} has a redirect rule`);
    return new URL(rule.action.redirect.url).searchParams.get("site");
  };
  return { bg, siteKeyFor };
}

test("each custom site's redirect rule carries its own site key", async () => {
  const { siteKeyFor } = await boot();
  assert.notEqual(siteKeyFor(SECOND), siteKeyFor(FIRST));
});

test("the block page for the second site names it, and Continue passes it", async () => {
  const { bg, siteKeyFor } = await boot();
  const site = siteKeyFor(SECOND);

  const context = await quiet(() => bg.message({ type: "getBlockContext", site }));
  assert.equal(context.site.domain, SECOND, "block page names a different site");

  await quiet(() => bg.message({ type: "grantPass", site, presetId: "site10" }));
  // The worker's arrays come from the vm realm; Array.from copies them into this
  // realm so the strict comparison does not fail on prototype identity.
  assert.deepStrictEqual(Array.from(bg.store.passes || [], (p) => p.target), [SECOND], "pass granted for a different site");
});
