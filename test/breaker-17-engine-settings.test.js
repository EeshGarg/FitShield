"use strict";
/**
 * Breaker round 17: blocklist loading and records, the rule installer, the
 * schedule editor (preferences.js), the country/category and export controls on
 * the settings page, currency.js and recipes.js.
 *
 * Plain tests are held invariants. Tests marked { todo: "breaker-17: ..." } assert
 * the CORRECT behaviour and fail today; each names file:line and what goes wrong.
 * Deterministic: seeded PRNG (seed printed in every property failure message), no
 * browser, no network.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const engine = require("../FS Engine");
const records = require("../extension/blocklist-records.js");
const core = require("../extension/fitshield-core.js");
const currency = require("../extension/currency.js");
const recipes = require("../extension/recipes.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { renderSettings } = require("./helpers/settings-dom.js");
const { requestDomains } = require("./helpers/dnr.js");

const EXT = path.join(__dirname, "..", "extension");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fire = (el, type) => Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, preventDefault() {} })));

function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const ENABLED = { deliverySitesEnabled: true, fastFoodSitesEnabled: true };

// Serve `fastFood` / `delivery` (raw file text) in place of the real files.
const serve = (fastFood, delivery) => (rel) => {
  if (rel.includes("fast-food") && fastFood !== undefined) return fastFood;
  if (rel.includes("delivery") && delivery !== undefined) return delivery;
  return undefined;
};
const file = (entries) => JSON.stringify({ entries });

async function refresh(bg) {
  try {
    await bg.evalIn("refreshBlockingState()");
    return null;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------------------
// 0. Element ids this file drives exist in the real html (round 16 wrong-id bug)
// ---------------------------------------------------------------------------

test("every element id this file drives exists in settings.html", () => {
  const html = fs.readFileSync(path.join(EXT, "settings.html"), "utf8");
  for (const id of [
    "scheduleWindows", "addScheduleWindow", "scheduleStatus", "countrySearchInput", "countrySearchResults",
    "blocklistNotice", "exportSettings", "backupNotice", "customSiteInput", "addCustomSite"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `settings.html has no #${id}`);
  }
});

// ---------------------------------------------------------------------------
// 1. Blocklist loading and records
// ---------------------------------------------------------------------------

test("hostile entry shapes (null, numbers, strings, arrays, non-array entries) never crash the load and every rule host is a string", async () => {
  const hostile = [null, 5, "s", [], { domain: 123, type: "fast_food" }, { domain: ["a.com"], type: "fast_food" },
    { domain: { toString() { return "x.example"; } }, type: "fast_food" }, { domain: "__proto__", type: "delivery" },
    { domain: "constructor", type: "delivery" }, { domain: "ok.example", type: "fast_food", aliases: "b.example" },
    { domain: "ok2.example", type: "fast_food", aliases: [1, null, {}, "OK2.EXAMPLE", "münchen.example", "b.example."] }];
  for (const [label, text] of [["entries array", file(hostile)], ["entries object", JSON.stringify({ entries: { a: 1 } })], ["null file", "null"], ["array file", "[1,2]"]]) {
    const bg = loadBackground({ ...ENABLED }, { onFetch: serve(text, file([{ name: "D", domain: "d.example", type: "delivery" }])) });
    assert.equal(await refresh(bg), null, `${label}: refresh threw`);
    assert.ok(bg.rules().some((r) => requestDomains(r).includes("d.example")), `${label}: the healthy delivery file stopped blocking`);
    bg.rules().forEach((rule) => requestDomains(rule).forEach((d) => assert.match(d, /^[a-z0-9.-]+$/, `${label}: ${String(d)}`)));
    const ids = bg.rules().map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, `${label}: duplicate rule ids`);
  }
});

test("duplicate and overlapping records: one rule per domain, ids unique and contiguous, overlapping alias still blocked", async () => {
  const bg = loadBackground({ ...ENABLED }, {
    onFetch: serve(
      file([
        { name: "A", domain: "dup.example", type: "fast_food", aliases: ["shared.example"] },
        { name: "A again", domain: "DUP.example.", type: "fast_food" },
        { name: "B", domain: "shared.example", type: "fast_food" }
      ]),
      file([{ name: "A as delivery", domain: "dup.example", type: "delivery" }])
    )
  });
  assert.equal(await refresh(bg), null);
  const rules = bg.rules();
  assert.deepEqual(rules.map((r) => r.id), rules.map((_, i) => i + 1), "ids are 1..n");
  const owners = rules.filter((r) => requestDomains(r).includes("dup.example"));
  assert.equal(owners.length, 1, "a domain listed in three records is installed once");
  assert.ok(rules.some((r) => requestDomains(r).includes("shared.example")));
});

test("rule ids are unique and 1..n for the full shipped catalog", async () => {
  const bg = loadBackground({ ...ENABLED });
  assert.equal(await refresh(bg), null);
  const ids = bg.rules().map((r) => r.id);
  assert.ok(ids.length > 1000);
  assert.deepEqual(ids, ids.map((_, i) => i + 1));
});

test("fresh install over the rule cap installs exactly the cap, custom sites first, no duplicate ids", async () => {
  const bg = loadBackground({ ...ENABLED, customSites: ["mine.example"] }, { ruleCap: 100 });
  assert.equal(await refresh(bg), null);
  const rules = bg.rules();
  assert.equal(rules.length, 100);
  assert.equal(new Set(rules.map((r) => r.id)).size, 100);
  assert.ok(rules.some((r) => requestDomains(r).includes("mine.example")), "the user's own site survives truncation");
});

test("over the cap with rules already installed: the previous rules are kept untouched and the decision says so", async () => {
  const bg = loadBackground({ ...ENABLED }, { ruleCap: 5000 });
  assert.equal(await refresh(bg), null);
  const before = JSON.stringify(bg.rules());
  bg.setRuleCap(2000);
  await bg.changeStorage({ customSites: ["new.example"] });
  assert.equal(JSON.stringify(bg.rules()), before);
  assert.match(bg.diag().lastDecision, /NOT updated/);
});

test("a rejected updateDynamicRules keeps the old rules, never leaks a rejection from the storage listener, and the next change recovers", async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    let calls = 0;
    const bg = loadBackground({ ...ENABLED }, { rejectUpdate: () => (++calls === 1 ? "quota" : undefined) });
    await bg.changeStorage({ customSites: ["a.example"] });
    assert.equal(bg.rules().length, 0, "nothing was installed by the rejected batch");
    assert.match(bg.diag().lastDecision, /NOT updated/);
    await bg.changeStorage({ customSites: ["a.example", "b.example"] });
    assert.ok(bg.rules().length > 2000, "the next change installs the full set");
    await sleep(20);
    assert.deepEqual(unhandled.map(String), []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a failed install is retried on the next worker start (installed-signature cache is not trusted after a failure)", async () => {
  let calls = 0;
  const bg = loadBackground({ ...ENABLED }, { rejectUpdate: () => (++calls === 1 ? "busy" : undefined) });
  assert.ok(await refresh(bg), "first refresh surfaces the failure");
  assert.equal(bg.rules().length, 0);
  await bg.listeners.startup();
  await sleep(50);
  assert.ok(bg.rules().length > 2000, "onStartup performs the real write");
});

test("a failed blocklist fetch is not remembered: the next refresh loads and blocks", async () => {
  // Schema already current, so the one-time migration (which loads the catalog itself) is not what is under test.
  let failures = 2; // both data files of the first load attempt
  const bg = loadBackground({ ...ENABLED, [core.SCHEMA_KEY]: core.SCHEMA_VERSION }, { onFetch: () => { if (failures-- > 0) throw new Error("offline"); return undefined; } });
  assert.ok(await refresh(bg));
  assert.equal(bg.rules().length, 0);
  assert.equal(await refresh(bg), null);
  assert.ok(bg.rules().length > 2000);
});

test("trailing-dot rejection falls back to dotless rules and says so", async () => {
  const bg = loadBackground({ ...ENABLED }, {
    rejectUpdate: (cfg) => (cfg.addRules.some((r) => r.condition.requestDomains.some((d) => d.endsWith("."))) ? "requestDomains must not end with a dot" : undefined)
  });
  assert.equal(await refresh(bg), null);
  assert.ok(bg.rules().length > 2000);
  assert.ok(bg.rules().every((r) => r.condition.requestDomains.every((d) => !d.endsWith("."))));
  assert.match(bg.diag().lastDecision, /trailing-dot coverage unavailable/);
});

test("a corrupt data file is reported, not swallowed: the healthy file still blocks and the decision and diagnostics say the catalog is incomplete", async () => {
  // The old assertion (one corrupt file => refresh errors and 0 rules) encoded the
  // behaviour the engine fix removed and contradicted the next test: a partial
  // catalog is installed and the gap is reported instead.
  const bg = loadBackground({ ...ENABLED }, { onFetch: serve("{not json", undefined) });
  assert.equal(await refresh(bg), null, "a partial catalog is not a refresh failure");
  assert.ok(bg.rules().some((r) => requestDomains(r).length > 0), "the healthy delivery file is installed");
  assert.match(bg.diag().lastDecision, /catalog incomplete/);
  assert.ok(bg.diag().blocklistFailures.length > 0, "FS_DIAG.blocklistFailures records the unreadable file");
});

test("with BOTH data files corrupt the refresh reports an error and leaves previously installed rules alone", async () => {
  const bg = loadBackground({ ...ENABLED, [core.SCHEMA_KEY]: core.SCHEMA_VERSION }, { onFetch: () => "{not json" });
  // Rules a previous worker installed (the browser keeps dynamic rules across restarts).
  const seeded = { id: 1, priority: 1, action: { type: "redirect", redirect: { extensionPath: "/warning.html" } }, condition: { requestDomains: ["seeded.example"], resourceTypes: ["main_frame"] } };
  bg.rules().push(seeded);
  const before = JSON.stringify(bg.rules());
  assert.ok(await refresh(bg), "the refresh reports the failure");
  assert.equal(JSON.stringify(bg.rules()), before, "installed rules are untouched");
});

test("one corrupt data file must not switch off blocking for the healthy one", async () => {
  const bg = loadBackground({ ...ENABLED }, { onFetch: serve("{not json", undefined) });
  await refresh(bg);
  assert.ok(bg.rules().length > 0, "delivery brands should still be blocked");
});

test("an entry whose domain is a single label (a whole TLD) is never turned into a rule", async () => {
  const bg = loadBackground({ ...ENABLED }, { onFetch: serve(file([{ name: "x", domain: "com", type: "fast_food" }, { name: "ok", domain: "ok.example", type: "fast_food" }]), file([])) });
  assert.equal(await refresh(bg), null);
  assert.ok(bg.rules().some((r) => requestDomains(r).includes("ok.example")));
  const single = bg.rules().flatMap(requestDomains).filter((d) => !d.replace(/\.$/, "").includes("."));
  assert.equal(single.length, 0, `single-label hosts: ${[...single].join(", ")}`);
});

test("malformed hostnames from data (empty label, leading dot or hyphen, label over 63, host over 253) never reach the rule list", async () => {
  const bad = ["a..com", ".lead.com", "-x.com", `${"x".repeat(70)}.example`, `very.${"d.".repeat(130)}example`];
  const bg = loadBackground({ ...ENABLED }, { onFetch: serve(file([...bad.map((d) => ({ name: d, domain: d, type: "fast_food" })), { name: "ok", domain: "ok.example", type: "fast_food" }]), file([])) });
  assert.equal(await refresh(bg), null);
  const wellFormed = (host) => {
    const h = host.replace(/\.$/, "");
    return h.length <= 253 && h.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
  };
  const offenders = bg.rules().flatMap(requestDomains).filter((d) => !wellFormed(d));
  assert.equal(offenders.length, 0, `malformed hosts: ${[...offenders].join(", ")}`);
});

test("two different domains never share a site key (a shared key makes one toggle switch both)", () => {
  const out = records.buildSiteRecords([
    { name: "A", domain: "x.y-z.com", type: "fast_food" },
    { name: "B", domain: "x-y.z.com", type: "fast_food" }
  ], engine);
  assert.equal(out.length, 2);
  assert.notEqual(out[0].key, out[1].key);
  const merged = records.mergeEnabledState(out, [out[0].key]);
  assert.deepEqual(merged.map((s) => s.enabled), [false, true]);
});

test("the shipped catalog has no key collisions and no key collides with a legacy key", () => {
  const entries = ["fast-food.json", "delivery.json"].flatMap((f) =>
    JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "blocklists", f), "utf8")).entries);
  const recs = records.buildSiteRecords(entries, engine);
  const keys = new Set(recs.map((r) => r.key));
  assert.equal(keys.size, recs.length);
  recs.forEach((r) => assert.ok(!keys.has(r.legacyKey), `${r.legacyKey} is both a key and a legacy key`));
});

// ---------------------------------------------------------------------------
// 2. Schedule editor and core schedule evaluation
// ---------------------------------------------------------------------------

test("property: overlapping, reversed, midnight-spanning and all-day windows never make nextScheduleBoundary later than the first real flip", () => {
  const SEED = 1717;
  const rand = prng(SEED);
  const time = () => `${String(Math.floor(rand() * 24)).padStart(2, "0")}:${["00", "15", "30", "45"][Math.floor(rand() * 4)]}`;
  for (let i = 0; i < 60; i += 1) {
    const windows = [];
    for (let k = 0, n = 1 + Math.floor(rand() * 5); k < n; k += 1) {
      const days = [0, 1, 2, 3, 4, 5, 6].filter(() => rand() < 0.4);
      windows.push({ days: days.length ? days : [1], start: time(), end: time() });
    }
    const schedule = { mode: "windows", windows, until: null };
    const from = new Date(2026, 5, 1 + Math.floor(rand() * 20), Math.floor(rand() * 24), Math.floor(rand() * 60), 0, 0);
    const boundary = core.nextScheduleBoundary(schedule, from);
    let previous = core.evaluateSchedule(schedule, from).active;
    let flip = null;
    for (let m = 1; m <= 60 * 24 * 3 && flip === null; m += 1) {
      const at = new Date(from.getTime() + m * 60000);
      const active = core.evaluateSchedule(schedule, at).active;
      if (active !== previous) flip = at.getTime();
    }
    if (flip !== null) {
      assert.ok(boundary !== null && boundary <= flip, `seed ${SEED} case ${i}: boundary ${boundary && new Date(boundary)} after flip ${new Date(flip)} for ${JSON.stringify(schedule)}`);
    }
  }
});

test("property: normalizeSchedule is idempotent, capped at MAX_WINDOWS, and 100 windows keep the first 24 in order", () => {
  const SEED = 99;
  const rand = prng(SEED);
  const windows = Array.from({ length: 100 }, (_, i) => ({ days: [i % 7], start: `${String(i % 24).padStart(2, "0")}:00`, end: `${String((i + 1) % 24).padStart(2, "0")}:30` }));
  const once = core.normalizeSchedule({ mode: "windows", windows, until: null });
  assert.equal(once.windows.length, core.MAX_WINDOWS);
  assert.deepEqual(once.windows, windows.slice(0, core.MAX_WINDOWS).map((w) => ({ ...w, days: [...w.days] })));
  assert.deepEqual(core.normalizeSchedule(once), once);
  for (let i = 0; i < 200; i += 1) {
    const junk = { mode: rand() < 0.5 ? "windows" : rand(), windows: rand() < 0.8 ? Array.from({ length: Math.floor(rand() * 40) }, () => (rand() < 0.3 ? null : { days: rand() < 0.5 ? [] : [Math.floor(rand() * 12) - 2, "1", 3.5], start: rand() < 0.2 ? "24:00" : "09:00", end: rand() < 0.2 ? "9:5" : "17:00" })) : "nope", until: rand() < 0.3 ? "x" : 5 };
    const n = core.normalizeSchedule(junk);
    assert.deepEqual(core.normalizeSchedule(n), n, `seed ${SEED} iteration ${i}`);
    assert.ok(n.windows.length <= core.MAX_WINDOWS);
    n.windows.forEach((w) => assert.ok(w.days.length > 0 && w.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)));
  }
});

test("times outside 00:00-23:59 (24:00, 23:60, seconds, non-ASCII digits) are refused, never rounded into a different window", () => {
  for (const v of ["24:00", "24:01", "23:60", "7:5", "09:30:15", "\u0660\u0667:\u0663\u0660", "\u0967\u096e:\u0966\u0966", "18:00 PM", ""]) {
    assert.equal(core.normalizeTime(v, "FB"), "FB", JSON.stringify(v));
  }
  assert.equal(core.normalizeTime("7:05", "FB"), "07:05");
});

async function schedulePage(schedule, extra) {
  const store = { uiLanguage: "en", schedule, ...(extra || {}) };
  const doc = renderSettings(store, undefined);
  for (let i = 0; i < 100 && !(doc.getById("scheduleWindows") || {}).children?.length; i += 1) await sleep(20);
  return { store, doc, rows: () => doc.getById("scheduleWindows").children };
}

const TWO = { mode: "windows", windows: [{ days: [1, 2, 3], start: "18:00", end: "22:00" }], until: null };

test("schedule editor: a day chip removes that day and keeps the rest (no-latency baseline)", async () => {
  const { store, rows } = await schedulePage(TWO);
  const chips = rows()[0].children[0].children;
  assert.equal(chips.length, 7);
  await fire(chips[1], "click");
  await sleep(60);
  assert.equal(JSON.stringify(store.schedule.windows[0].days), "[2,3]");
});

test("schedule editor: the last day of a window cannot be removed (it would never fire)", async () => {
  const { store, rows } = await schedulePage({ mode: "windows", windows: [{ days: [2], start: "18:00", end: "22:00" }], until: null });
  await fire(rows()[0].children[0].children[2], "click");
  await sleep(60);
  assert.deepEqual(store.schedule.windows[0].days, [2]);
});

test("schedule editor: with 24 windows Add is disabled and a stale click stores nothing more", async () => {
  const windows = Array.from({ length: 24 }, (_, i) => ({ days: [i % 7], start: "08:00", end: "09:00" }));
  const { store, doc, rows } = await schedulePage({ mode: "windows", windows, until: null });
  await sleep(50);
  assert.equal(rows().length, 24);
  const add = doc.getById("addScheduleWindow");
  assert.equal(add.disabled, true);
  await fire(add, "click");
  await sleep(60);
  assert.equal(store.schedule.windows.length, 24);
});

test("schedule editor: a rejected save re-renders from storage and says it failed", async () => {
  const { store, doc, rows } = await schedulePage(TWO);
  doc.globals.chrome.storage.local.set = async () => { throw new Error("QUOTA_BYTES exceeded"); };
  await fire(rows()[0].children[0].children[1], "click");
  await sleep(60);
  assert.deepEqual(store.schedule.windows[0].days, [1, 2, 3]);
  assert.equal(rows()[0].children[0].children[1].attributes["aria-pressed"], "true", "chip shows what storage holds");
  assert.match(doc.getById("blocklistNotice").textContent, /Could not save/);
});

test("schedule editor: two day-chip clicks while the first save is in flight keep BOTH removals", async () => {
  const { store, doc, rows } = await schedulePage(TWO);
  const realSet = doc.globals.chrome.storage.local.set;
  doc.globals.chrome.storage.local.set = async (o) => { await sleep(30); return realSet(o); };
  const chips = rows()[0].children[0].children;
  await Promise.all([fire(chips[1], "click"), fire(chips[2], "click")]);
  await sleep(200);
  assert.equal(JSON.stringify(store.schedule.windows[0].days), "[3]");
});

test("schedule editor: editing start then end inside one save round trip keeps BOTH times", async () => {
  const { store, doc } = await schedulePage(TWO);
  const realSet = doc.globals.chrome.storage.local.set;
  doc.globals.chrome.storage.local.set = async (o) => { await sleep(30); return realSet(o); };
  const start = doc.getById("window-0-start");
  const end = doc.getById("window-0-end");
  start.value = "17:00";
  end.value = "21:00";
  await Promise.all([fire(start, "change"), fire(end, "change")]);
  await sleep(200);
  assert.equal(store.schedule.windows[0].start, "17:00");
  assert.equal(store.schedule.windows[0].end, "21:00");
});

// ---------------------------------------------------------------------------
// 3. Settings page: custom sites, market toggles, export
// ---------------------------------------------------------------------------

async function settingsPage(store) {
  const doc = renderSettings(store, undefined);
  for (let i = 0; i < 200 && !(doc.getById("customSiteList") && doc.getById("customSiteEmpty")); i += 1) await sleep(10);
  await sleep(60);
  return doc;
}

test("custom sites: a pasted multi-host blob (newlines, commas, spaces, 10,000 lines) is refused whole with a notice and stores nothing", async () => {
  const store = { uiLanguage: "en" };
  const doc = await settingsPage(store);
  const big = Array.from({ length: 10000 }, (_, i) => `s${i}.example.com`).join("\n");
  for (const text of ["a.example\nb.example\nc.example", "d.example, e.example", "f.example g.example", big, `${"x".repeat(5000)}.com`]) {
    doc.getById("customSiteInput").value = text;
    const started = Date.now();
    await fire(doc.getById("addCustomSite"), "click");
    await sleep(30);
    assert.ok(Date.now() - started < 2000, "paste is handled quickly");
    assert.deepEqual(store.customSites || [], [], JSON.stringify(text.slice(0, 30)));
    assert.notEqual(doc.getById("blocklistNotice").textContent, "");
  }
});

test("country toggle: a rejected save reverts the pill to storage and says so", async () => {
  const store = { uiLanguage: "en" };
  const doc = await settingsPage(store);
  const input = doc.getById("countrySearchInput");
  input.value = "united";
  await fire(input, "input");
  await sleep(50);
  const pill = () => doc.getById("countrySearchResults").children[0].query(".mb-pill")[0];
  assert.equal(pill().attributes["aria-pressed"], "false");
  doc.globals.chrome.storage.local.set = async () => { throw new Error("QUOTA_BYTES exceeded"); };
  await fire(pill(), "click");
  await sleep(50);
  assert.equal(pill().attributes["aria-pressed"], "false");
  assert.equal(store.enabledCountries, undefined);
  assert.match(doc.getById("blocklistNotice").textContent, /Could not save/);
});

test("export while storage is failing: the page says the file could not be saved, throws nothing, downloads nothing", async () => {
  const store = { uiLanguage: "en", timerSeconds: 30 };
  const doc = await settingsPage(store);
  doc.globals.chrome.storage.local.get = async () => { throw new Error("storage down"); };
  let anchors = 0;
  const realCreate = doc.document.createElement;
  doc.document.createElement = (tag) => { if (tag === "a") anchors += 1; return realCreate(tag); };
  await fire(doc.getById("exportSettings"), "click");
  await sleep(50);
  assert.match(doc.getById("backupNotice").textContent, /could not save the backup file/i);
  assert.equal(anchors, 0, "no download anchor was created from a failed read");
});

// ---------------------------------------------------------------------------
// 4. currency.js
// ---------------------------------------------------------------------------

test("formatMoney: NaN, junk and non-numbers read as 0, negatives and -0 are sane, locales with other digits format", () => {
  for (const v of [NaN, "12abc", null, undefined, {}]) assert.equal(currency.formatMoney(v, "USD", "en"), "$0", String(v));
  assert.equal(currency.formatMoney(-5, "USD", "en"), "-$5");
  assert.equal(currency.formatMoney(-0, "USD", "en"), "$0");
  assert.equal(currency.formatMoney(0.1 + 0.2, "USD", "en"), "$0.30");
  assert.equal(currency.formatMoney(1000, "XXX", "en").includes("1,000"), true);
  assert.match(currency.formatMoney(1234, "IRR", "fa"), /\u06f1\u066c\u06f2\u06f3\u06f4/, "fa uses Persian digits");
  assert.match(currency.formatMoney(1234, "EUR", "ar-u-nu-arab"), /\u0661\u066c\u0662\u0663\u0664/, "Arabic-Indic digits");
  assert.equal(currency.formatMoney(1234, "INR", "hi"), "\u20b91,234");
});

test("formatMoney: Infinity is not shown as an amount", { todo: "breaker-17: extension/currency.js:214 `Number(amount) || 0` only catches NaN; Infinity formats as '$∞' / '-$∞' on the stats card" }, () => {
  assert.doesNotMatch(currency.formatMoney(Infinity, "USD", "en"), /\u221e/);
  assert.doesNotMatch(currency.formatMoney(-Infinity, "USD", "en"), /\u221e/);
});

test("formatMoney and displayName treat the extension's own underscore locale ids (pt_BR, zh_TW, es_419) like their BCP-47 form", { todo: "breaker-17: extension/currency.js:219 (and :298 displayName) pass the raw locale to Intl; settings.js:1920 statsLocale() hands over FitShieldI18n.getLanguage() which is 'pt_BR' form, Intl throws RangeError, and the catch falls back to English grouping with no minimum decimals: a pt_BR user sees 'R$1,234.5' instead of 'R$ 1.234,50'" }, () => {
  for (const [amount, code, underscore] of [[1234.5, "BRL", "pt_BR"], [1234.5, "TWD", "zh_TW"], [1234.5, "MXN", "es_419"], [1234.5, "EUR", "pt_PT"]]) {
    const dashed = underscore.replace("_", "-");
    assert.equal(currency.formatMoney(amount, code, underscore), currency.formatMoney(amount, code, dashed), underscore);
    assert.equal(currency.displayName(code, underscore), currency.displayName(code, dashed), `${underscore} name`);
  }
});

test("localeDefaults and resolveCurrency never return an undefined currency for ordinary and Object.prototype-named locales", { todo: "breaker-17: extension/currency.js:158 and :166 LOCALE_DEFAULTS[norm] finds inherited keys, so 'constructor' / '__proto__' / 'toString'-style ids (e.g. a hostile stored uiLanguage) spread to {} and resolveCurrency/defaultCalories return undefined" }, () => {
  for (const locale of ["constructor", "__proto__", "hasOwnProperty", "valueOf", "zh-Hant-TW", "zh-Hans-CN"]) {
    const d = currency.localeDefaults(locale);
    assert.equal(typeof d.currency, "string", `${locale}: currency`);
    assert.equal(typeof d.calories, "number", `${locale}: calories`);
    assert.equal(typeof currency.resolveCurrency("", locale), "string", `${locale}: resolveCurrency`);
  }
  assert.equal(currency.localeDefaults("zh-Hant-TW").currency, "TWD");
  assert.equal(currency.localeDefaults("zh-Hans-CN").currency, "CNY");
});

test("currency code lookups ignore inherited keys (constructor, __proto__, toString)", () => {
  for (const code of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.equal(currency.defaultCost(code), currency.defaultCost("USD"));
    assert.equal(currency.resolveCurrency(code, "en"), "USD");
  }
  assert.equal(currency.localeDefaults("en_GB").currency, "GBP");
  assert.equal(currency.localeDefaults("de-CH").currency, "CHF");
});

// ---------------------------------------------------------------------------
// 5. recipes.js
// ---------------------------------------------------------------------------

const INFO = { domain: "mcdonalds.com", category: "burger", type: "fast_food", specialties: ["burgers"] };

test("recipes: the diet filter is absolute for every real diet and unknown diets fall back to omnivore", async () => {
  await recipes.loadRecipes();
  for (const diet of ["vegan", "vegetarian", "pescatarian"]) {
    const out = recipes.rankAlternatives(INFO, { dietPreference: diet }, {});
    out.matches.forEach((m) => assert.ok(recipes.DIET_ALLOWS[diet].includes(m.entry.diet), `${diet} was offered ${m.entry.diet}`));
  }
  assert.equal(recipes.rankAlternatives(INFO, { dietPreference: "keto-ish" }, {}).total, recipes.rankAlternatives(INFO, { dietPreference: "omnivore" }, {}).total);
});

test("recipes: a peanut allergy removes every catalog entry that lists peanut, in any case or spacing", async () => {
  const all = await recipes.loadRecipes();
  const out = recipes.rankAlternatives(INFO, { avoidAllergens: ["  PEANUT "] }, {});
  out.matches.forEach((m) => assert.ok(!(m.entry.allergens || []).some((a) => String(a).trim().toLowerCase() === "peanut"), m.entry.id));
  assert.ok(all.some((e) => (e.allergens || []).includes("peanut")));
});

test("recipes: a diet or taxonomy key named like an Object.prototype slot does not throw", { todo: "breaker-17: extension/recipes.js:255 DIET_ALLOWS[normalize(userDiet)] finds 'constructor'/'__proto__' on the prototype and `.includes` is not a function; recipes.js:162/172/177 taxonomy.specialtyCravings[..] / categoryCravings[..] do the same for a specialty or category 'constructor'/'__proto__' (a blocklist row with that category crashes the block page's alternative picker)" }, async () => {
  await recipes.loadRecipes();
  for (const key of ["constructor", "__proto__"]) {
    assert.doesNotThrow(() => recipes.rankAlternatives(INFO, { dietPreference: key }, {}), `diet ${key}`);
    assert.doesNotThrow(() => recipes.rankAlternatives({ domain: "x.example", category: key, type: key, specialties: [key] }, {}, {}), `category ${key}`);
  }
});

test("recipes: an alternative whose allergens field is malformed is not offered to someone avoiding allergens", { todo: "breaker-17: extension/recipes.js:301 allergenSafe treats a non-array `allergens` (a string 'peanut', objects) as an empty list, so a corrupt or imported entry passes the 'never offer something the user does not eat' filter for a peanut-allergic user" }, async () => {
  await recipes.loadRecipes();
  const custom = [
    { id: "c-str", name: "pb toast", diet: "omnivore", allergens: "peanut", totalMinutes: 5 },
    { id: "c-obj", name: "pb bowl", diet: "omnivore", allergens: [{ name: "peanut" }], totalMinutes: 5 }
  ];
  const out = recipes.rankAlternatives(INFO, { avoidAllergens: ["peanut"], customAlternatives: custom }, {});
  const offered = out.matches.map((m) => m.entry.id).filter((id) => id.startsWith("c-"));
  assert.deepEqual(offered, []);
});

test("recipes: NaN/Infinity/undefined minutes never satisfy a time filter, and a corrupt catalog primes without throwing", async () => {
  await recipes.loadRecipes();
  for (const bad of [NaN, Infinity, undefined]) {
    const out = recipes.rankAlternatives(INFO, { customAlternatives: [{ id: "t", name: "t", diet: "omnivore", totalMinutes: bad }] }, { filter: "five-minutes" });
    assert.ok(!out.matches.some((m) => m.entry.id === "t"), String(bad));
  }
  for (const junk of [null, 5, "x", [], { recipes: "no", quickAlternatives: 7, taxonomy: [] }, { recipes: [null, 3, { id: "ok", name: "ok", diet: "vegan", totalMinutes: 3 }] }]) {
    assert.doesNotThrow(() => recipes.primeCatalog(junk));
    assert.doesNotThrow(() => recipes.rankAlternatives(INFO, {}, {}));
  }
  await recipes.loadRecipes();
});

test("the datasets validator reports two catalog domains that share a base site key, and the shipped catalog has none", () => {
  const validateDatasets = require("../tools/validate-datasets.js");
  const collisions = validateDatasets.findKeyCollisions([
    { name: "A", domain: "x.y-z.com", type: "fast_food" },
    { name: "B", domain: "x-y.z.com", type: "fast_food" },
    { name: "C", domain: "x-y.z.com", type: "delivery" },
    { name: "D", domain: "other.example", type: "fast_food" }
  ]);
  assert.equal(collisions.length, 1);
  assert.deepEqual([...collisions[0].domains].sort(), ["x-y.z.com", "x.y-z.com"]);
  const reporter = validateDatasets();
  assert.ok(!JSON.stringify(reporter).includes("is shared by"), "the shipped catalog has no key collision");
});
