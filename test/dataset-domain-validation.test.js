"use strict";
/**
 * The blocklist validators refuse domains that would never block, or would block
 * far too much.
 *
 * `isApexDomain` accepted anything `new URL()` could find SOME hostname in,
 * without comparing it to the input, and the duplicate and parent/child checks
 * compared raw strings and ignored aliases. So these all passed
 * validate-datasets and alias-audit with zero errors:
 *
 *   mcdonalds.com@evil.com   parses as host evil.com
 *   *.kfc.com                never matches; the rule builder silently drops it
 *   subway..com              never matches
 *   co.uk                    would interrupt every .co.uk site
 *   bücher.de + xn--bcher-kva.de   one host to the engine, two brands here
 *   an alias food.grab.com under another entry's apex grab.com
 *
 * The shipped data is clean; this closes the gap in the guard.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const load = require("../tools/lib/load.js");

const base = { type: "fast_food", category: "burger", countries: ["US"], regions: ["NA"], specialties: [], enabled: true };

function runWith(entries) {
  const original = load.loadDatasets;
  load.loadDatasets = () => [{ name: "fixture.json", data: { _version: "1", _lastUpdated: "2026-01-01", entries } }];
  try {
    return {
      datasets: require("../tools/validate-datasets.js")().errors,
      aliases: require("../tools/alias-audit.js")().errors
    };
  } finally {
    load.loadDatasets = original;
  }
}

test("a domain must parse to itself as a real DNS name", () => {
  ["mcdonalds.com@evil.com", "*.kfc.com", "subway..com", ".kfc.com", "kfc.com.", "-kfc.com", "kfc-.com", "kfc%2ecom", "kfc.com\\evil"].forEach(
    (domain) => assert.equal(load.isApexDomain(domain), false, domain)
  );
});

test("real brand domains, multi-level and international ones included, still pass", () => {
  ["mcdonalds.com", "kfc.co.uk", "ubereats.com", "bbq.co.kr", "58.com", "saemaeul식당.com", "bücher.de", "xn--bcher-kva.de", "my-pizza.it"].forEach(
    (domain) => assert.equal(load.isApexDomain(domain), true, domain)
  );
});

test("a bare public suffix is refused", () => {
  ["co.uk", "com.au", "co.jp", "com.br", "github.io", "myshopify.com", "vercel.app"].forEach((domain) =>
    assert.equal(load.isApexDomain(domain), false, domain)
  );
});

test("the validator reports each bad domain instead of passing it", () => {
  const bad = ["mcdonalds.com@evil.com", "*.kfc.com", "subway..com", "co.uk"];
  const { datasets } = runWith(bad.map((domain, i) => ({ ...base, domain, name: `Brand ${i}` })));

  bad.forEach((domain) =>
    assert.ok(datasets.some((error) => error.includes(domain) && error.includes("clean apex")), `${domain} passed`)
  );
});

test("an IDN and its punycode spelling are one host, so listing both is a duplicate", () => {
  const { datasets } = runWith([
    { ...base, domain: "bücher.de", name: "Bücher" },
    { ...base, domain: "xn--bcher-kva.de", name: "Buecher" }
  ]);
  assert.ok(datasets.some((error) => /duplicate domain/.test(error)), datasets.join("\n"));
});

test("an alias under another entry's apex is reported", () => {
  const { datasets } = runWith([
    { ...base, domain: "grab.com", name: "Grab", type: "delivery", category: "delivery" },
    { ...base, domain: "wendys.com", name: "Wendy's", aliases: ["food.grab.com"] }
  ]);
  assert.ok(datasets.some((error) => error.includes("food.grab.com") && error.includes("grab.com")), datasets.join("\n"));
});

test("an alias under its OWN entry's apex is not reported as another brand's", () => {
  const { datasets } = runWith([{ ...base, domain: "grab.com", name: "Grab", aliases: ["food.grab.com"] }]);
  assert.ok(!datasets.some((error) => error.includes("already blocked")), datasets.join("\n"));
});

test("an alias spelled in punycode collides with the IDN primary it equals", () => {
  const { aliases } = runWith([
    { ...base, domain: "bücher.de", name: "Bücher" },
    { ...base, domain: "other.de", name: "Other", aliases: ["xn--bcher-kva.de"] }
  ]);
  assert.ok(aliases.some((error) => /collides with a primary domain/.test(error)), aliases.join("\n"));
});

test("the shipped datasets still pass every check", () => {
  assert.deepEqual(require("../tools/validate-datasets.js")().errors, []);
  assert.deepEqual(require("../tools/alias-audit.js")().errors, []);
});
