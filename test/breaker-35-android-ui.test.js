"use strict";
/**
 * Breaker round 35 (a): Android WebView app.js with the bridge stubbed.
 * `todo` tests name a reproduced defect; the rest are guards.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, makeStorage } = require("./helpers/android-page.js");
process.on("unhandledRejection", () => {});

function bridge(o = {}) {
  const storage = o.storage || makeStorage({ androidWelcomed: true, ...(o.stored || {}) });
  const state = { enabled: o.enabled !== false, enableCalls: 0, disableCalls: 0 };
  const fitshield = {
    storage,
    blocking: {
      flags: async (spec) => ({ ...spec }),
      isEnabled: o.isEnabled || (async () => state.enabled),
      enable: async () => { state.enableCalls++; state.enabled = true; },
      disable: async () => { state.disableCalls++; state.enabled = false; },
      rulesVersion: async () => "1.0.0"
    },
    stats: { get: o.statsGet || (async () => ({ blockedVisits: 0, blockedByApp: {} })) },
    theme: { getMode: async () => "dark", setMode: async () => {} },
    recipes: { loadEntries: async () => [] },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: { available: true, accessibilityEnabled: async () => false, overlayEnabled: async () => true, packageCount: async () => 10, list: async () => [], openSettings() {}, openOverlaySettings() {}, consentGiven: async () => true, recordConsent: async () => {} }
  };
  return { fitshield, storage, state };
}
async function load(o = {}) {
  const b = bridge(o);
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield: b.fitshield });
  await page.settle();
  return Object.assign(page, b);
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test("todo: double-tapping the main switch while the bridge answers slowly applies one toggle, not two reads of the same state", { todo: "toggle handler has no in-flight guard: two taps both read isEnabled()==true, so both call disable() and the second tap is lost (severity low; owner ui-ux-engineer, android/app/src/main/assets/web/app.js:1410)" }, async () => {
  const p = await load({ enabled: true });
  const real = p.fitshield.blocking.isEnabled;
  p.fitshield.blocking.isEnabled = async () => { const v = await real(); await delay(20); return v; };
  p.$("toggle").click(); p.$("toggle").click();
  await delay(120); await p.settle();
  // two taps = off then on, or one tap ignored; never two disables in a row
  assert.ok(p.state.disableCalls + p.state.enableCalls === 1 || p.state.enabled === true, `disable x${p.state.disableCalls}, enable x${p.state.enableCalls}`);
});

test("todo: a rejecting isEnabled() during a toggle tap tells the user", { todo: "toggle click handler awaits fs.blocking.isEnabled() outside saved(), so a bridge error is an unhandled rejection and no toast (severity low; owner ui-ux-engineer, app.js:1410)" }, async () => {
  const p = await load({});
  let n = 0;
  const real = p.fitshield.blocking.isEnabled;
  p.fitshield.blocking.isEnabled = async () => { if (++n > 0 && p.__armed) throw new Error("boom"); return real(); };
  p.__armed = true;
  let unhandled = 0; const h = () => { unhandled++; }; process.once("unhandledRejection", h);
  p.$("toggle").click(); await p.settle(); await delay(10);
  process.removeListener("unhandledRejection", h);
  assert.equal(unhandled, 0, "bridge error escaped as an unhandled rejection");
});

test("guard: recap tolerates hostile history rows (proto keys, strings, huge, future, NaN) and clamps", async () => {
  const p = await load({});
  const api = p.sb.FitShieldAndroidRecap;
  const now = new Date(2026, 5, 15, 12);
  const hist = [
    { day: "2026-06-15", interruptions: 1e300, left: "0x10", continued: "1e3", passesUsed: " 5 " },
    { day: "2026-06-15", interruptions: 1e300 },
    { day: "2026-06-30", interruptions: 99 },
    { day: "__proto__", interruptions: 5 },
    { day: "2026-06-14", interruptions: -3, left: NaN, continued: Infinity },
    null, 7, "x", { day: 20260615 },
    JSON.parse('{"day":"2026-06-13","__proto__":{"interruptions":9},"constructor":1}')
  ];
  const r = api.weeklyRecap({ history: hist }, now);
  assert.equal(r.totals.interruptions, 1e9);
  assert.equal(r.totals.left, 0);
  assert.equal(r.totals.continued, 1000);
  assert.equal(r.totals.passesUsed, 5);
  assert.equal({}.interruptions, undefined);
  assert.ok(api.text(r).includes("1000000000"));
});

test("guard: a rejecting stats read does not stop the rest of the page rendering", async () => {
  const p = await load({ statsGet: async () => { throw new Error("x"); } });
  assert.ok(p.$("statusText").textContent.length > 0);
});

// ---- (b) RTL direction attribute ------------------------------------------
test("guard: isRtl is true for exactly the shipped right-to-left locales, with region tags and case", () => {
  const fsx = require("node:fs"), pth = require("node:path"), vm = require("node:vm");
  const ext = pth.join(__dirname, "..", "extension");
  const sb = { console, document: undefined, setTimeout, clearTimeout, Promise, JSON };
  sb.self = sb; sb.globalThis = sb; vm.createContext(sb);
  vm.runInContext(fsx.readFileSync(pth.join(ext, "i18n.js"), "utf8"), sb);
  const api = sb.FitShieldI18n;
  assert.equal(typeof api.isRtl, "function");
  const shipped = fsx.readdirSync(pth.join(ext, "_locales"));
  const rtl = shipped.filter((l) => api.isRtl(l)).sort();
  assert.deepEqual(rtl, ["ar", "fa", "he", "ps", "ug", "ur"]);
  for (const t of ["ar-EG", "he_IL", "AR", "iw"]) assert.equal(api.isRtl(t), true, t);
  for (const t of ["", null, undefined, "en", "es_419", "pt_BR", "yue", "zh_TW"]) assert.equal(api.isRtl(t), false, String(t));
});

test("todo: a Latin-script tag of a nominally RTL language is laid out left to right", { todo: "i18n.js:467 treats the whole language as RTL and ignores the script subtag: ku-Latn (Kurmanji) and sd-Deva render dir=rtl. Not reachable with the 83 shipped locales today (severity low, latent; owner ui-ux-engineer)" }, () => {
  const fsx = require("node:fs"), pth = require("node:path"), vm = require("node:vm");
  const sb = { console, document: undefined, setTimeout, clearTimeout, Promise, JSON };
  sb.self = sb; sb.globalThis = sb; vm.createContext(sb);
  vm.runInContext(fsx.readFileSync(pth.join(__dirname, "..", "extension", "i18n.js"), "utf8"), sb);
  assert.equal(sb.FitShieldI18n.isRtl("ku-Latn"), false);
});

// ---- (d) popup countdown text ---------------------------------------------
function popupFormatter() {
  const fsx = require("node:fs"), pth = require("node:path"), vm = require("node:vm");
  const src = fsx.readFileSync(pth.join(__dirname, "..", "extension", "popup.js"), "utf8");
  const m = /function formatTimeRemaining\(ms\) \{[\s\S]*?\n\}\n/.exec(src);
  assert.ok(m, "formatTimeRemaining not found");
  const sb = { Math }; vm.createContext(sb); vm.runInContext(m[0], sb);
  return sb.formatTimeRemaining;
}

test("guard: formatTimeRemaining is pure duration arithmetic, identical across a DST change and midnight", () => {
  const f = popupFormatter();
  const ORIGINAL_TZ = process.env.TZ;
  try {
    for (const tz of ["America/New_York", "Europe/London", "Pacific/Auckland", "Australia/Lord_Howe"]) {
      process.env.TZ = tz;
      for (const start of ["2026-03-08T01:30:00", "2026-11-01T01:30:00", "2026-03-29T00:59:30", "2026-12-31T23:59:30"]) {
        const a = new Date(start).getTime();
        assert.equal(f(a + 3600000 * 5 + 61000 - a), "5h 1m 1s", tz + " " + start);
      }
    }
  } finally { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; }
  assert.equal(f(0), "0s"); assert.equal(f(-5), "0s"); assert.equal(f(1), "1s"); assert.equal(f(86399001), "24h 0m 0s");
});

test("todo: an absurd stored pass expiry never prints scientific notation or NaN in the status line", { todo: "popup.js:222 formatTimeRemaining has no upper clamp or finite check: formatTimeRemaining(Infinity) is 'Infinityh NaNm NaNs' and 1e300 gives '2.7e+293h ...'. Reachability from real storage not established (needs a corrupted or hand-edited expiresAt) (severity low; owner ui-ux-engineer)" }, () => {
  const f = popupFormatter();
  for (const ms of [Infinity, 1e300, 8.64e15 * 1000]) assert.match(f(ms), /^\d+h \d+m \d+s$/, String(ms) + " -> " + f(ms));
});
