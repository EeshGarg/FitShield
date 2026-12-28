"use strict";
/**
 * breaker-42 (d): `npm run build` gates on the validators, not on the test suite.
 * These records pass every dataset validator. A public-suffix alias in the shipped
 * blocklist would interrupt every site under that suffix.
 * The record is injected in memory by wrapping load.loadDatasets; no data file is written.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const load = require("../tools/lib/load");
const audits = [
  require("../tools/validate-datasets"),
  require("../tools/alias-audit"),
  require("../tools/country-audit"),
  require("../tools/category-audit")
];

const real = load.loadDatasets;

function errorsWith(fields) {
  const extra = { domain: "zz-probe-brand.com", name: "Probe", type: "delivery", category: "delivery", ...fields };
  load.loadDatasets = () => real().map((d) => (d.name !== "delivery.json"
    ? d
    : { ...d, data: { ...d.data, entries: [...d.data.entries, extra] } }));
  try {
    return audits.flatMap((audit) => audit().errors);
  } finally {
    load.loadDatasets = real;
  }
}

test("guard: the probe record itself is accepted", () => {
  assert.deepEqual(errorsWith({}), []);
});

const BAD = [
  ["a public suffix as an alias (com.au)", { aliases: ["com.au"] }],
  ["a public suffix as the domain (com.zm)", { domain: "com.zm" }],
  ["userinfo in the domain (matches the host after @)", { domain: "zzprobe.com@zz-unrelated.org" }],
  ["a wildcard domain", { domain: "*.zzprobe.com" }]
];

for (const [label, fields] of BAD) {
  test(`breaker-42 (d): the validators reject ${label}`, () => {
    assert.notDeepEqual(errorsWith(fields), [], `no validator objected to ${JSON.stringify(fields)}`);
  });
}
