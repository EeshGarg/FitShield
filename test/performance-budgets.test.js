"use strict";
/**
 * Deterministic performance-regression budgets.
 *
 * Nothing here reads a clock. Wall-clock assertions flake on a loaded machine
 * (see docs/history/LESSONS.md on fixed delays), so every budget is a quantity
 * that is identical on every run: bytes, file counts, rule counts, and how many
 * times the worker touches storage or asks the browser to replace its rules.
 *
 * Each budget is the value measured when this file was written plus headroom
 * (stated per budget). Normal maintenance — a few added brands, a new locale
 * string — fits inside the headroom; a real regression (a duplicated dataset,
 * an unbundled asset, a refresh that fires twice) does not. When a budget is
 * legitimately outgrown, raise it here in the same change and say why.
 *
 * Existing checks are not repeated: package contents are test/package-integrity,
 * rule shape is test/dnr-rules, dataset quality is test/blocklist-quality.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const build = require("../build.js");
const { loadBackground } = require("./helpers/background-harness.js");

const ROOT = path.join(__dirname, "..");
const manifestBase = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
// Live brand count, read from the data so a curated removal or addition does not
// silently turn a floor into a stale constant.
const CATALOG_BRANDS = ["delivery", "fast-food"].reduce(
  (n, f) => n + JSON.parse(fs.readFileSync(path.join(ROOT, "data", "blocklists", `${f}.json`), "utf8")).entries.length,
  0
);
const REPORT = process.env.FS_PERF_REPORT === "1";
const report = (label, value) => { if (REPORT) console.log(`PERF ${label} = ${value}`); };

function stageFiles(engine, tmpRoot) {
  const stage = path.join(tmpRoot, engine);
  build.copyInto(stage);
  const manifest = engine === "firefox" ? build.firefoxManifest(manifestBase) : build.chromeManifest(manifestBase);
  fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const files = [];
  (function recurse(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) recurse(full);
      else files.push({ rel: path.relative(stage, full).split(path.sep).join("/"), size: fs.statSync(full).size });
    }
  })(stage);
  return files;
}

let tmpRoot;
let packages;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fitshield-perf-"));
  packages = { chrome: stageFiles("chrome", tmpRoot), firefox: stageFiles("firefox", tmpRoot) };
});
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Package size. Uncompressed staged bytes: deterministic, unlike a zip whose
// size depends on the zlib build.
// ---------------------------------------------------------------------------
const PACKAGE_BUDGET = {
  // Measured 2,830,673 bytes (Firefox, the larger) -> +12%. Raised 2026-12-24: the settings and
  // diagnostics page-script strings were translated in all 82 locales (+~160 KB of message text,
  // previously English-only); measured 3,248,176 (Chrome) -> +10%.
  // Raised 2026-12-25: encrypted-backup, weekly-recap and CSV-export strings translated in
  // all 83 locales (packaged locales 1,825,701 -> 2,102,197) plus backup-passphrase.js and
  // backup-csv.js; measured 3,604,351 (Firefox) -> +10%.
  // Raised 2026-12-28: the round-49 site-access and refused-merge strings in all 83 locales, plus
  // the popup, diagnostics and backup code for them; measured 4,037,376 (Chrome) and
  // 4,037,793 (Firefox) -> +2%.
  // 2026-12-29: Chrome 4,123,905 / Firefox 4,124,322 after the import notices
  // (importNotCarriedEntries ships in 83 catalogs now that the extension reads it, ~9.8 KB; JS +455 B).
  // Raised 2027-01-02: the six display and focus fixes of #52 (pantry whole-word
  // matching in recipes.js, the popup pause countdown and made-prompt focus, the
  // onboarding and block-page focus), measured 4,162,478 (Firefox) -> 4,165,000.
  totalBytes: 4165000,
  // Measured 117 files -> +11%.
  fileCount: 130,
  // Measured 349,989 (blocklists/fast-food.json) -> +15%.
  largestFileBytes: 402000
};

for (const engine of ["chrome", "firefox"]) {
  test(`${engine} package stays inside its byte and file-count budget`, () => {
    const files = packages[engine];
    const total = files.reduce((n, f) => n + f.size, 0);
    const largest = files.reduce((a, b) => (b.size > a.size ? b : a));
    report(`${engine}.totalBytes`, total);
    report(`${engine}.fileCount`, files.length);
    report(`${engine}.largest`, `${largest.rel} ${largest.size}`);
    assert.ok(total <= PACKAGE_BUDGET.totalBytes, `package is ${total} bytes, budget ${PACKAGE_BUDGET.totalBytes}`);
    assert.ok(files.length <= PACKAGE_BUDGET.fileCount, `package has ${files.length} files, budget ${PACKAGE_BUDGET.fileCount}`);
    assert.ok(largest.size <= PACKAGE_BUDGET.largestFileBytes, `${largest.rel} is ${largest.size} bytes, budget ${PACKAGE_BUDGET.largestFileBytes}`);
  });
}

test("the two browser packages differ by at most a few bytes of manifest", () => {
  const sum = (files) => files.reduce((n, f) => n + f.size, 0);
  const delta = Math.abs(sum(packages.chrome) - sum(packages.firefox));
  report("chromeFirefoxDelta", delta);
  assert.equal(packages.chrome.length, packages.firefox.length, "both targets stage the same file set");
  assert.ok(delta <= 2048, `chrome/firefox differ by ${delta} bytes; only manifest.json should differ`);
});

// Per-file budgets for the files whose growth is the most likely regression.
// Measured 349,989 / 108,797 / 85,206 / 80,542 / 96,342 bytes -> +15% each.
// Raised 2026-12-24: fitshield-core.js 99,010 and background.js 93,677 after the
// breaker rounds 6-10 resilience fixes (DNR retries, host parsing, migration
// failure guards) -> +10%. Raised 2026-12-26: fitshield-core.js 108,970 -> 110,579 for the
// public-suffix list that keeps "co.uk" out of custom sites (budget 109,000 -> 111,500, +2.3%);
// background.js 102,031 -> 108,193 for the shared explainHost decision behind diagnostics and the
// atomic custom-site worker messages (budget 103,000 -> 109,000, +5.8%). Raised 2026-12-26: settings.js 109,994 -> 111,320 for the atomic custom-site toggle/remove, the public-suffix notice, the cross-tab refresh of pass limits and group switches, and the drag guard (budget 110,000 -> 112,000, +1.8%). Raised 2026-12-26: background.js 108,914 -> 109,758 for the per-page "left" dedupe and the same-target pass replacement (budget 109,000 -> 110,000, +6.8% over the original 103,000). Raised 2026-12-26: background.js 109,997 -> 110,335 for the downgrade-safe storageSet and the bounded DNR reads/updates (budget 110,000 -> 110,500, +7.3% over the original 103,000). Raised 2026-12-26: background.js 110,335 -> 110,869 for the shared serialised write chain behind pendingAlternatives and the count-once markAlternativeMade (budget 110,500 -> 111,000, +7.8% over the original 103,000). Raised 2026-12-26: background.js 110,869 -> 111,287 for the dismissAlternative worker message and the shared takePending step (budget 111,000 -> 111,500, +8.3% over the original 103,000). Raised 2026-12-28: settings.js 111,923 -> 113,215 (measured at c2804c4 with the breaker round 40 fixes: stale meal-cost seeding after a storage re-read, the meal-cost onChanged handler, save-failure handling, and theme merge-on-write with a serialised write queue and reload on blur) (budget 112,000 -> 114,000, +1.8%). Raised 2026-12-28: fitshield-core.js 111,496 -> 112,512, of which +818 is the curated public-suffix list (886 entries) that refuses registry suffixes as custom sites and +198 is keeping too-broad saved entries instead of erasing them (budget 111,500 -> 113,000, +1.3%). Raised 2026-12-28: background.js 111,492 -> 112,009 for keeping those too-broad entries (no rule built, still removable and switchable, explained by diagnostics) (budget 111,500 -> 112,500, +0.9%). Grow these for real fixes, never by minifying source.
// Raised 2026-12-28: settings.js 113,215 -> 114,528 (+152 saying a saved public-suffix custom
// site is not blocked; +616 reporting a failed made-prompt save and checking a backup's size
// before reading it; +545 the import note saying what was left out of a damaged file and not
// claiming a restore for an unusable one) (budget 114,000 -> 115,000, +0.9%).
// Raised 2026-12-28: background.js 112,009 -> 113,543 for the round-46 refresh-boundary redo and
// startup tab-pass removal (budget 112,500 -> 114,000, +1.3%).
// Raised 2026-12-28: background.js 113,543 -> 114,121 for the round-49 per-host site access check,
// so a partial grant ("on specific sites") is answered for the tested host (budget 114,000 ->
// 114,500, +0.4%).
// Raised 2026-12-28: background.js 114,495 -> 115,429 for breaker round 54: refused storage
// writes no longer stop rule updates, and a clock-step revoke holds in memory (budget 114,500 ->
// 115,500, +0.9%).
// Raised 2026-12-29: background.js 115,354 -> 127,610 (round 58: ordered storage chains, bounded
// caller wait, session-mirrored hidden passes) (budget 115,500 -> 128,000, +10.8%).
const FILE_BUDGET = {
  "blocklists/fast-food.json": 402000,
  "blocklists/delivery.json": 125000,
  "fitshield-core.js": 113000,
  "background.js": 128000,
  "settings.js": 115000
};

test("hot shipped files stay inside their per-file byte budgets", () => {
  const files = new Map(packages.chrome.map((f) => [f.rel, f.size]));
  for (const [rel, budget] of Object.entries(FILE_BUDGET)) {
    assert.ok(files.has(rel), `${rel} is no longer shipped; update FILE_BUDGET`);
    report(`file.${rel}`, files.get(rel));
    assert.ok(files.get(rel) <= budget, `${rel} is ${files.get(rel)} bytes, budget ${budget}`);
  }
});

// Measured 46,187 bytes largest (en), 1,474,730 total, 83 locales -> +15%, +12%, +7 locales.
// Raised 2026-12-24 for the same translation work: measured 1,825,701 total -> +10%.
// Raised 2026-12-25: the 12 encrypted-backup strings (passphrase prompts and error
// codes) translated in all 83 locales; measured 2,017,030 total -> +10%.
// Raised 2026-12-26 (batch 60): 10 new keys (diagReason*, diagError*, diagReasonPassNoTime,
// customSitePublicSuffix) translated in all 83 locales (830 entries) plus 28 restored
// translations; shipped catalogs grew about 145,000 bytes (+6.8%) over main and no
// description or android* key is stored in non-en locales. Measured 2,264,165 total -> +9.5%.
// 2026-12-29: 2,293,320 (1.0.1) -> 2,497,737 (+8.9%): 14 new keys translated in all 83 locales
// (backupErrorTooLargeAfterMerge, diagReason*, import/host-access notices, saveNotConfirmed,
// importNotCarriedSites/Limit); no duplicate messages found; descriptions already stripped from
// the package.
const LOCALE_BUDGET = { perFileBytes: 53000, totalBytes: 2740000, count: 90 };

test("locale files stay inside their size budget", () => {
  const locales = packages.chrome.filter((f) => /^_locales\/[^/]+\/messages\.json$/.test(f.rel));
  const total = locales.reduce((n, f) => n + f.size, 0);
  const largest = locales.reduce((a, b) => (b.size > a.size ? b : a));
  report("locales.count", locales.length);
  report("locales.totalBytes", total);
  report("locales.largest", `${largest.rel} ${largest.size}`);
  assert.ok(locales.length <= LOCALE_BUDGET.count, `${locales.length} locales shipped, budget ${LOCALE_BUDGET.count}`);
  assert.ok(total <= LOCALE_BUDGET.totalBytes, `locales total ${total} bytes, budget ${LOCALE_BUDGET.totalBytes}`);
  assert.ok(largest.size <= LOCALE_BUDGET.perFileBytes, `${largest.rel} is ${largest.size} bytes, budget ${LOCALE_BUDGET.perFileBytes}`);
});

// The budget above applies to what SHIPS (the staged, compacted package).
// The source catalog is larger on purpose: it carries translator `description`
// notes and the android* keys that only the Android WebView reads (the Android
// build copies extension/_locales as-is). Measured 83,881 bytes (en, indented)
// -> +12%. The packaged copy drops both, so the browser user never downloads them.
// Raised 2026-12-25 for the same encrypted-backup, recap and CSV-export strings:
// measured 94,973 bytes -> +10%.
// 2026-12-29: 104,494 after 1.0.2's import, save and host-access notices; ~5% headroom.
const SOURCE_EN_BUDGET = 110000;

test("source en catalog stays inside its own ceiling", () => {
  const size = fs.statSync(path.join(ROOT, "extension", "_locales", "en", "messages.json")).size;
  report("locales.sourceEn", size);
  assert.ok(size <= SOURCE_EN_BUDGET, `source en/messages.json is ${size} bytes, ceiling ${SOURCE_EN_BUDGET}`);
});

test("packaged catalogs drop descriptions and Android-only keys, derived not listed", () => {
  const source = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "en", "messages.json"), "utf8"));
  const androidOnly = build.androidOnlyKeys();
  assert.ok(androidOnly.size >= 100, "the android* keys must be detected as Android-only");
  assert.ok([...androidOnly].every((k) => k in source));
  const stage = path.join(tmpRoot, "chrome", "_locales", "en", "messages.json");
  const shipped = JSON.parse(fs.readFileSync(stage, "utf8"));
  for (const key of androidOnly) assert.ok(!(key in shipped), `${key} is Android-only and must not ship in the extension`);
  for (const [key, entry] of Object.entries(shipped)) {
    assert.ok(!("description" in entry), `${key} ships a description`);
    assert.equal(entry.message, source[key].message, `${key} message changed in packaging`);
  }
  assert.equal(Object.keys(shipped).length, Object.keys(source).length - androidOnly.size);
  // The manifest's own keys must survive packaging.
  for (const m of JSON.stringify(manifestBase).matchAll(/__MSG_(\w+)__/g)) assert.ok(m[1] in shipped, `manifest needs ${m[1]}`);
});

// ---------------------------------------------------------------------------
// Rule count against the browser's cap (Chrome's unsafe dynamic rule cap is 5000).
// ---------------------------------------------------------------------------
const BROWSER_RULE_CAP = 5000;
// Measured 2,505 rules / 5,024 requestDomains entries (bare + dotted) -> +15%.
// 2,880 rules also keeps the margin below: it is 57.6% of the 5,000 cap.
const RULE_BUDGET = { defaultRules: 2880, defaultDomains: 5780 };

// Instrument the worker's storage and rule-replacement traffic. The sandbox
// object is the worker's global, so wrapping chrome.storage.local here wraps
// what background.js calls.
function instrument(bg) {
  const local = bg.context.chrome.storage.local;
  const counts = { sets: 0, removes: 0, gets: 0 };
  const { get, set, remove } = local;
  local.get = (...a) => { counts.gets += 1; return get.apply(local, a); };
  local.set = (...a) => { counts.sets += 1; return set.apply(local, a); };
  local.remove = (...a) => { counts.removes += 1; return remove.apply(local, a); };
  return counts;
}

const domainsIn = (rules) => rules.reduce((n, r) => n + r.condition.requestDomains.length, 0);

test("default settings install fewer rules than the browser cap, with margin", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const rules = Array.from(bg.rules());
  report("default.rules", rules.length);
  report("default.domains", domainsIn(rules));
  assert.ok(rules.length <= RULE_BUDGET.defaultRules, `${rules.length} rules, budget ${RULE_BUDGET.defaultRules}`);
  assert.ok(domainsIn(rules) <= RULE_BUDGET.defaultDomains, `${domainsIn(rules)} domains, budget ${RULE_BUDGET.defaultDomains}`);
  // Safety margin: at least 40% of the browser cap stays free for custom sites.
  assert.ok(rules.length <= BROWSER_RULE_CAP * 0.6, `${rules.length} rules leaves under 40% of the ${BROWSER_RULE_CAP} cap free`);
});

test("everything enabled still fits under the browser cap with margin", async () => {
  // Defaults already enable both datasets; add 200 custom sites on top.
  const customSites = Array.from({ length: 200 }, (_, i) => ({ domain: `custom-${i}.example`, name: `Custom ${i}` }));
  const bg = loadBackground({
    deliverySitesEnabled: true,
    fastFoodSitesEnabled: true,
    customSitesEnabled: true,
    customSites
  }, { ruleCap: BROWSER_RULE_CAP });
  await bg.context.queueRefreshBlockingState();
  const rules = Array.from(bg.rules());
  report("everything.rules", rules.length);
  assert.ok(rules.length >= CATALOG_BRANDS + 200, "datasets and custom sites must all be installed");
  assert.equal(bg.updateCalls().length, 1, "a single rule replacement installs everything");
  assert.ok(rules.length <= BROWSER_RULE_CAP * 0.6, `${rules.length} rules leaves under 40% of the ${BROWSER_RULE_CAP} cap free`);
});

// ---------------------------------------------------------------------------
// Work counts: cold start and one settings change must not grow.
// ---------------------------------------------------------------------------
// Measured on a cold start: 1 storage write, 6 reads, 1 rule replacement; on one
// settings change: 0 writes, 1 rule replacement. Small integers that are exactly
// reproducible, so there is no headroom: one more is a real regression
// (a double refresh, a write on a read-only path).
const WORK_BUDGET = { coldSets: 1, coldGets: 6, coldUpdates: 1, changeSets: 0, changeUpdates: 1 };

test("cold start: bounded storage traffic and exactly bounded rule replacements", async () => {
  const bg = loadBackground();
  const counts = instrument(bg);
  await bg.context.queueRefreshBlockingState();
  report("cold.sets", counts.sets);
  report("cold.gets", counts.gets);
  report("cold.updates", bg.updateCalls().length);
  assert.ok(counts.sets <= WORK_BUDGET.coldSets, `cold start made ${counts.sets} storage writes, budget ${WORK_BUDGET.coldSets}`);
  assert.ok(counts.gets <= WORK_BUDGET.coldGets, `cold start made ${counts.gets} storage reads, budget ${WORK_BUDGET.coldGets}`);
  assert.ok(bg.updateCalls().length <= WORK_BUDGET.coldUpdates, `cold start replaced rules ${bg.updateCalls().length} times, budget ${WORK_BUDGET.coldUpdates}`);
});

test("one settings change costs one rule replacement and few storage writes", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const counts = instrument(bg);
  const updatesBefore = bg.updateCalls().length;
  await bg.changeStorage({ deliverySitesEnabled: false });
  const updates = bg.updateCalls().length - updatesBefore;
  report("change.sets", counts.sets);
  report("change.updates", updates);
  assert.ok(updates >= 1, "turning a category off must reach the browser");
  assert.ok(updates <= WORK_BUDGET.changeUpdates, `one change replaced rules ${updates} times, budget ${WORK_BUDGET.changeUpdates}`);
  assert.ok(counts.sets <= WORK_BUDGET.changeSets, `one change made ${counts.sets} storage writes, budget ${WORK_BUDGET.changeSets}`);
});

test("a no-op storage event does not replace rules", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const before = bg.updateCalls().length;
  await bg.changeStorage({ someUnrelatedKey: 1 });
  assert.equal(bg.updateCalls().length, before, "an unrelated key must not rebuild the rule set");
});

// ---------------------------------------------------------------------------
// Synchronous startup work, as a count rather than a duration: how many domains
// the shipped datasets hold (each is normalised once per rebuild).
// ---------------------------------------------------------------------------
// Measured 2,505 sites / 2,505 apex domains -> +15%.
const DATASET_BUDGET = { sites: 2880, domains: 2880 };

test("shipped blocklists stay inside the site and domain budgets", () => {
  let sites = 0;
  let domains = 0;
  for (const file of ["delivery.json", "fast-food.json"]) {
    const json = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "blocklists", file), "utf8"));
    sites += json.entries.length;
    domains += json.entries.filter((e) => typeof e.domain === "string" && e.domain).length;
  }
  report("dataset.sites", sites);
  report("dataset.domains", domains);
  assert.ok(sites > 0 && domains > 0, "blocklists must parse to records");
  assert.ok(sites <= DATASET_BUDGET.sites, `${sites} sites, budget ${DATASET_BUDGET.sites}`);
  assert.ok(domains <= DATASET_BUDGET.domains, `${domains} domains, budget ${DATASET_BUDGET.domains}`);
});
