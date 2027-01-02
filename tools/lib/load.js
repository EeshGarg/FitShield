"use strict";
/**
 * Shared paths, loaders, and reference data for the tools/ validators.
 * Node built-ins only; developer-only, never bundled into the extension.
 */

const fs = require("fs");
const path = require("path");
const { domainToASCII } = require("url");
const core = require("../../extension/fitshield-core.js");

// Repo layout: the blocking engine (code only) lives in "FS Engine/", every
// canonical dataset in data/ (blocklists/, recipes.json, android/, generated/),
// and the browser-extension source (manifest, UI, _locales, icons) in
// extension/. build.js flattens all of it back into the packaged zip root and
// bundles the engine modules into the shipped blocklist.js.
const ROOT = path.join(__dirname, "..", "..");
const ENGINE_DIR = path.join(ROOT, "FS Engine");
const EXTENSION_DIR = path.join(ROOT, "extension");
const DATA_DIR = path.join(ROOT, "data");
const BLOCKLISTS_DIR = path.join(DATA_DIR, "blocklists");
const LOCALES_DIR = path.join(EXTENSION_DIR, "_locales");
const CHANGELOG_DIR = path.join(ROOT, "changelog");
const ICONS_DIR = path.join(EXTENSION_DIR, "icons");
const BRANDING_DIR = path.join(ROOT, "brand");

const DATASET_FILES = ["fast-food.json", "delivery.json"];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Returns { name, path, raw (string), data, error } — never throws, so a tool
// can report a malformed file instead of crashing.
function loadDataset(name) {
  const file = path.join(BLOCKLISTS_DIR, name);
  const result = { name, path: file, raw: null, data: null, error: null };
  try {
    result.raw = fs.readFileSync(file, "utf8");
    result.data = JSON.parse(result.raw);
  } catch (error) {
    result.error = error.message;
  }
  return result;
}

function loadDatasets() {
  return DATASET_FILES.map(loadDataset);
}

function localeDirs() {
  if (!fs.existsSync(LOCALES_DIR)) {
    return [];
  }
  return fs
    .readdirSync(LOCALES_DIR)
    .filter((d) => fs.existsSync(path.join(LOCALES_DIR, d, "messages.json")))
    .sort();
}

function loadLocale(code) {
  const file = path.join(LOCALES_DIR, code, "messages.json");
  const result = { code, path: file, raw: null, data: null, error: null };
  try {
    result.raw = fs.readFileSync(file, "utf8");
    result.data = JSON.parse(result.raw);
  } catch (error) {
    result.error = error.message;
  }
  return result;
}

function manifest() {
  return readJson(path.join(EXTENSION_DIR, "manifest.json"));
}

function pkg() {
  return readJson(path.join(ROOT, "package.json"));
}

function exists(relPath) {
  return fs.existsSync(path.join(ROOT, relPath));
}

// ISO 3166-1 alpha-2 codes used to validate the `countries` metadata. Kept here
// (not in the extension) so adding a code is a one-line tooling change.
const ISO_COUNTRIES = new Set([
  "AD","AE","AF","AG","AL","AM","AO","AR","AT","AU","AZ","BA","BB","BD","BE","BF","BG","BH","BI","BJ",
  "BN","BO","BR","BS","BT","BW","BY","BZ","CA","CD","CF","CG","CH","CI","CL","CM","CN","CO","CR","CU",
  "CV","CY","CZ","DE","DJ","DK","DM","DO","DZ","EC","EE","EG","ER","ES","ET","FI","FJ","FM","FR","GA",
  "GB","GD","GE","GH","GM","GN","GQ","GR","GT","GW","GY","HK","HN","HR","HT","HU","ID","IE","IL","IN",
  "IQ","IR","IS","IT","JM","JO","JP","KE","KG","KH","KI","KM","KN","KP","KR","KW","KZ","LA","LB","LC",
  "LI","LK","LR","LS","LT","LU","LV","LY","MA","MC","MD","ME","MG","MH","MK","ML","MM","MN","MO","MR",
  "MT","MU","MV","MW","MX","MY","MZ","NA","NE","NG","NI","NL","NO","NP","NZ","OM","PA","PE","PG","PH",
  "PK","PL","PT","PW","PY","QA","RO","RS","RU","RW","SA","SB","SC","SD","SE","SG","SI","SK","SL","SM",
  "SN","SO","SR","SS","ST","SV","SY","SZ","TD","TG","TH","TJ","TL","TM","TN","TO","TR","TT","TV","TW",
  "TZ","UA","UG","US","UY","UZ","VA","VC","VE","VN","VU","WS","XK","YE","ZA","ZM","ZW"
]);

const KNOWN_REGIONS = new Set(["NA", "SA", "EU", "AS", "AF", "OC", "AN"]);

// A generic second level directly under a country code ("com.zm", "co.ls") is a
// registry suffix, never a brand. The engine's suffix list names only the common
// ones, so curated data is held to the shape as well: stricter than the engine,
// never looser. It can over-refuse a legitimate brand such as "co.de"; the fix
// then is an explicit allowlist entry for that domain, not a looser rule.
const REGISTRY_SUFFIX = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/;

// Shared hosting platforms: every customer site sits under one of these, so an
// entry equal to one would block unrelated sites. The engine lets a user add
// them as custom sites; curated data may not list them.
const HOSTING_SUFFIXES = new Set([
  "github.io", "herokuapp.com", "blogspot.com", "wixsite.com", "myshopify.com",
  "cloudfront.net", "amazonaws.com", "azurewebsites.net", "web.app",
  "firebaseapp.com", "vercel.app", "netlify.app", "pages.dev", "workers.dev"
]);

// True for a clean apex domain: lowercase, no scheme/path/port/userinfo/wildcard/
// whitespace, and accepted unchanged (in punycode form) by the engine's own
// custom-domain parser, so a public suffix or a malformed host is refused by the
// same rules the extension applies. Accepts internationalized (IDN) domains such
// as "saemaeul식당.com" — the extension punycodes them at rule-build time, so
// they are valid blocklist entries.
function isApexDomain(value) {
  const domain = String(value || "");
  if (!domain || domain !== domain.toLowerCase()) {
    return false;
  }
  if (/[\s/\\:?#@*]/.test(domain) || domain.startsWith("www.") || REGISTRY_SUFFIX.test(domain)) {
    return false;
  }
  const ascii = domainToASCII(domain);
  return ascii !== "" && !HOSTING_SUFFIXES.has(ascii) && core.parseCustomDomain(domain).domain === ascii;
}

// Country -> continent/region tag, used to flag entries whose `regions` are
// inconsistent with their `countries`. Covers every code currently in the
// datasets; codes not listed are simply skipped by the consistency check.
const COUNTRY_REGION = {
  // North America
  US: "NA", CA: "NA", MX: "NA", CR: "NA", GT: "NA", PA: "NA", SV: "NA", DO: "NA", NI: "NA", HN: "NA",
  CU: "NA", JM: "NA", HT: "NA", BS: "NA", BB: "NA", TT: "NA", BZ: "NA",
  // South America
  BR: "SA", AR: "SA", CL: "SA", CO: "SA", PE: "SA", EC: "SA", UY: "SA", PY: "SA", BO: "SA", VE: "SA",
  GY: "SA", SR: "SA",
  // Europe
  GB: "EU", IE: "EU", FR: "EU", DE: "EU", ES: "EU", IT: "EU", PT: "EU", NL: "EU", BE: "EU", AT: "EU",
  CH: "EU", SE: "EU", NO: "EU", DK: "EU", FI: "EU", PL: "EU", CZ: "EU", HU: "EU", RO: "EU", GR: "EU",
  RU: "EU", UA: "EU", BG: "EU", HR: "EU", RS: "EU", SK: "EU", SI: "EU", LT: "EU", LV: "EU", EE: "EU",
  IS: "EU", CY: "EU", LU: "EU", MT: "EU", AL: "EU", MK: "EU", BA: "EU", ME: "EU", MD: "EU", XK: "EU",
  AD: "EU", MC: "EU", SM: "EU", LI: "EU", BY: "EU",
  // Asia (incl. Middle East, Caucasus, Central Asia)
  TR: "AS", AE: "AS", SA: "AS", QA: "AS", KW: "AS", BH: "AS", OM: "AS", JO: "AS", LB: "AS", IL: "AS",
  IQ: "AS", IR: "AS", YE: "AS", SY: "AS", IN: "AS", PK: "AS", BD: "AS", LK: "AS", NP: "AS", BT: "AS",
  MV: "AS", CN: "AS", HK: "AS", MO: "AS", TW: "AS", JP: "AS", KR: "AS", KP: "AS", SG: "AS", MY: "AS",
  TH: "AS", PH: "AS", ID: "AS", VN: "AS", BN: "AS", KH: "AS", LA: "AS", MM: "AS", MN: "AS", KZ: "AS",
  KG: "AS", TJ: "AS", TM: "AS", UZ: "AS", AZ: "AS", AM: "AS", GE: "AS", TL: "AS",
  // Africa
  EG: "AF", MA: "AF", ZA: "AF", NG: "AF", KE: "AF", GH: "AF", TN: "AF", DZ: "AF", ET: "AF", UG: "AF",
  CI: "AF", SN: "AF", CM: "AF", TZ: "AF", AO: "AF", MZ: "AF", ZM: "AF", ZW: "AF", BW: "AF", NA: "AF",
  RW: "AF", LY: "AF", SD: "AF", MU: "AF", TG: "AF", GA: "AF", BJ: "AF", CD: "AF", CG: "AF", ML: "AF",
  BF: "AF", NE: "AF", MG: "AF", MW: "AF", SS: "AF",
  // Oceania
  AU: "OC", NZ: "OC", FJ: "OC", PG: "OC"
};

// The hostname the engine sees for `value` (IDNs in punycode), or "" when it is
// not a hostname, so "bücher.de" and "xn--bcher-kva.de" compare as one host in
// the duplicate and alias checks.
function canonicalHost(value) {
  const domain = String(value || "").trim().toLowerCase();
  if (!domain || /[\s/:?#@\\%*]/.test(domain)) {
    return "";
  }
  return domainToASCII(domain);
}

module.exports = {
  ROOT, ENGINE_DIR, EXTENSION_DIR, BLOCKLISTS_DIR, DATA_DIR,
  LOCALES_DIR, CHANGELOG_DIR, ICONS_DIR, BRANDING_DIR,
  DATASET_FILES,
  readJson, loadDataset, loadDatasets, localeDirs, loadLocale, manifest, pkg, exists,
  isApexDomain, canonicalHost, ISO_COUNTRIES, KNOWN_REGIONS, COUNTRY_REGION
};
