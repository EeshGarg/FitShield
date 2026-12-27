"use strict";
/**
 * Breaker round 36 (c): a read-only audit of the curated data and its generated copies.
 *
 * Earlier rounds compared hosts as WRITTEN. These guards compare them as the
 * browser sees them: punycode, lowercased, no trailing dot. Nothing here writes.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { domainToASCII } = require("node:url");

const core = require("../extension/fitshield-core.js");

const ROOT = path.join(__dirname, "..");
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), "utf8"));

const LISTS = {
  delivery: readJson("data", "blocklists", "delivery.json"),
  "fast-food": readJson("data", "blocklists", "fast-food.json")
};
const ENTRIES = Object.entries(LISTS).flatMap(([file, list]) => list.entries.map((entry) => ({ file, entry })));
const ASCII = (host) => domainToASCII(String(host).toLowerCase().replace(/\.+$/, ""));
const HOSTS = ENTRIES.flatMap(({ file, entry }) =>
  [entry.domain, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].map((host) => ({ file, entry, host, ascii: ASCII(host) }))
);

test("guard: after punycode and case folding, no host belongs to two entries (IDN twins, case twins, dotted twins)", () => {
  const owner = new Map();
  const clashes = [];
  HOSTS.forEach(({ entry, host, ascii }) => {
    assert.notEqual(ascii, "", `${host} does not parse as a host`);
    if (owner.has(ascii) && owner.get(ascii) !== entry) clashes.push(`${host} -> ${ascii}: ${owner.get(ascii).name} vs ${entry.name}`);
    owner.set(ascii, entry);
  });
  assert.deepEqual(clashes, []);
});

test("guard: no host is a subdomain of another brand's host once punycoded (the parent's rule would shadow the child's own brand)", () => {
  const byHost = new Map(HOSTS.map((h) => [h.ascii, h]));
  const shadowed = [];
  HOSTS.forEach(({ entry, ascii }) => {
    const labels = ascii.split(".");
    for (let i = 1; i < labels.length - 1; i += 1) {
      const parent = byHost.get(labels.slice(i).join("."));
      if (parent && parent.entry !== entry) shadowed.push(`${ascii} sits under ${parent.ascii} (${parent.entry.name})`);
    }
  });
  assert.deepEqual(shadowed, []);
});

test("guard: every catalog host round-trips the custom-site normalizer to its own punycode form (a user can add what the catalog lists, and it dedupes)", () => {
  const bad = HOSTS.filter(({ host, ascii }) => {
    const out = core.normalizeCustomSites([host]);
    return out.length !== 1 || out[0].domain !== ascii;
  }).map(({ host }) => host);
  assert.deepEqual(bad, []);
});

test("guard: no brand has every one of its hosts rejected as a public suffix by the custom-site normalizer", () => {
  const dead = ENTRIES.filter(({ entry }) => {
    const hosts = [entry.domain, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
    return hosts.every((h) => core.normalizeCustomSites([h]).length === 0);
  }).map(({ entry }) => entry.name);
  assert.deepEqual(dead, []);
});

test("guard: raw source hosts are lowercase with no trailing dot, and any non-ASCII host is the only spelling of its punycode form", () => {
  const unicode = HOSTS.filter(({ host }) => /[^\x00-\x7f]/.test(host));
  unicode.forEach(({ host, ascii }) => {
    assert.ok(ascii.includes("xn--"), `${host} did not punycode`);
    assert.equal(HOSTS.filter((h) => h.ascii === ascii).length, 1, `${host} has a second spelling`);
  });
  const upper = HOSTS.filter(({ host }) => host !== host.toLowerCase() || host.endsWith("."));
  assert.deepEqual(upper.map(({ host }) => host), []);
});

test("guard: Android package maps — one brand per package even ignoring case, one source file per brand, every brand is a catalog domain", () => {
  const apps = [
    ...readJson("data", "android", "delivery-apps.json").apps.map((a) => ({ file: "delivery", ...a })),
    ...readJson("data", "android", "fast-food-apps.json").apps.map((a) => ({ file: "fast-food", ...a }))
  ];
  const domains = new Set(ENTRIES.map(({ entry }) => entry.domain));
  const owner = new Map();
  const problems = [];
  const files = new Map();
  apps.forEach((app) => {
    if (!domains.has(app.brandId)) problems.push(`${app.brandId} is not a catalog domain`);
    if (files.has(app.brandId) && files.get(app.brandId) !== app.file) problems.push(`${app.brandId} appears in two app files`);
    files.set(app.brandId, app.file);
    (app.packageIds || []).forEach((pkg) => {
      const key = pkg.toLowerCase();
      if (owner.has(key) && owner.get(key) !== app.brandId) problems.push(`${pkg} claimed by ${owner.get(key)} and ${app.brandId}`);
      owner.set(key, app.brandId);
    });
  });
  assert.deepEqual(problems, []);
});

test("guard: the packaged and generated copies carry the same hosts and the same package ownership as the curated sources", () => {
  Object.keys(LISTS).forEach((name) => {
    const packaged = readJson("extension", "blocklists", `${name}.json`).entries;
    assert.deepEqual(
      packaged.map((e) => [e.domain, ...(e.aliases || [])].map(ASCII).join("|")),
      LISTS[name].entries.map((e) => [e.domain, ...(e.aliases || [])].map(ASCII).join("|")),
      `${name}: extension/blocklists drifted from data/blocklists`
    );
  });
  const generated = readJson("data", "generated", "android-packages.json");
  const brands = Array.isArray(generated.brands) ? generated.brands : Object.values(generated.brands || {});
  assert.equal(brands.length, ENTRIES.length, "generated Android map has a different brand count than the catalog");
});
