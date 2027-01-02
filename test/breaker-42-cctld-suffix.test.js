"use strict";

/**
 * A custom site that is a country-code registry suffix ("com.zm") would redirect
 * every site registered under it. It must be refused; a registrable domain under
 * a ccTLD that has no such second level ("co.de") must stay accepted.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");

test("country-code registry suffixes are refused as public-suffix", () => {
  const suffixes = [
    "com.zm", "co.zm", "org.zm", "co.uk", "com.au", "co.jp", "com.br", "net.nz", "gov.in",
    "ac.za", "edu.pk", "or.ke", "gob.ar", "ne.jp", "com.sb", "com.vc", "net.ae", "org.rs"
  ];
  for (const value of suffixes) {
    for (const input of [value, `https://www.${value.toUpperCase()}./menu`]) {
      assert.equal(core.parseCustomDomain(input).reason, "public-suffix", input);
    }
  }
  assert.deepEqual(core.normalizeCustomSites(suffixes), []);
});

test("registrable domains are still accepted", () => {
  // The ccTLD does not delegate that label, or there is a name in front of the suffix.
  for (const value of [
    "co.de", "co.fr", "co.se", "com.nl", "org.ch", "ac.de", "go.com", "gov.ch",
    "kfc.com.zm", "pizza.co.uk", "order.co.de", "constructor.com", "com.zm.example"
  ]) {
    assert.deepEqual(core.parseCustomDomain(value), { domain: value }, value);
  }
});
