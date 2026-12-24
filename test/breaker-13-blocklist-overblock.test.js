"use strict";
/**
 * Breaker round 13: curated blocklists that would block unrelated sites.
 *
 * Rules are `requestDomains` + `resourceTypes: ["main_frame"]`, so only
 * top-level navigations are redirected. A listed apex therefore never breaks
 * subresources (CDNs, fonts, analytics) on other pages; the damage is that the
 * user cannot NAVIGATE to the apex or any subdomain of it. That is why a
 * multi-purpose host (ride-hailing, payments, search) is an over-block, and why
 * a shared-hosting parent would be catastrophic (every tenant site).
 *
 * Plain tests are guards that hold today. Tests marked todo reproduce a defect;
 * they are expected to fail until curated-data-engineer fixes the data.
 * Nothing here asserts whether a brand "is really food": those go to a human.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const engine = require("../FS Engine");
const { loadBackground } = require("./helpers/background-harness.js");
const { bareDomains } = require("./helpers/dnr.js");

const ROOT = path.join(__dirname, "..");
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(ROOT, ...p), "utf8"));

const LISTS = { "fast-food.json": readJson("data", "blocklists", "fast-food.json"), "delivery.json": readJson("data", "blocklists", "delivery.json") };
const ALL = Object.values(LISTS).flatMap((l) => l.entries);
const ANDROID = ["delivery-apps.json", "fast-food-apps.json"].flatMap((f) =>
  readJson("data", "android", f).apps.map((a) => ({ file: f, ...a }))
);

const allHosts = () => ALL.flatMap((e) => [e.domain, ...(Array.isArray(e.aliases) ? e.aliases : [])]);
const isSameOrSub = (host, parent) => host === parent || host.endsWith(`.${parent}`);

// Hosts where a single listed apex would block thousands of unrelated tenants,
// or a platform whose main_frame is not a food surface.
const SHARED_HOSTING = [
  "myshopify.com", "shopify.com", "wixsite.com", "wix.com", "squarespace.com", "wordpress.com", "blogspot.com",
  "blogger.com", "github.io", "github.com", "gitlab.io", "netlify.app", "vercel.app", "herokuapp.com",
  "firebaseapp.com", "web.app", "azurewebsites.net", "cloudfront.net", "amazonaws.com", "akamaized.net",
  "googleusercontent.com", "appspot.com", "linktr.ee", "bit.ly", "weebly.com", "webflow.io", "carrd.co",
  "business.site", "page.link", "goo.gl", "pages.dev", "workers.dev", "onrender.com", "fly.dev", "glitch.me",
  "repl.co", "notion.site", "tumblr.com", "medium.com", "t.me", "wa.me", "ngrok.io", "cloudflare.com",
  "fastly.net", "gstatic.com", "googleapis.com", "azureedge.net", "s3.amazonaws.com", "storage.googleapis.com"
];

const BIG_PLATFORMS = [
  "google.com", "apple.com", "facebook.com", "instagram.com", "tiktok.com", "x.com", "twitter.com",
  "youtube.com", "amazon.com", "microsoft.com", "live.com", "paypal.com", "stripe.com", "linkedin.com",
  "pinterest.com", "reddit.com", "whatsapp.com", "telegram.org", "play.google.com", "maps.google.com",
  "apps.apple.com", "uber.com", "lyft.com", "yelp.com", "tripadvisor.com", "booking.com", "ebay.com",
  "walmart.com", "target.com", "alibaba.com", "taobao.com", "jd.com", "yandex.ru", "yandex.com", "naver.com",
  "kakao.com", "baidu.com", "line.me"
];

// Generic multi-label public suffixes (offline subset of the PSL) and TLD-like labels.
const PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "ne.jp", "or.jp", "co.kr",
  "or.kr", "com.br", "com.mx", "com.ar", "com.co", "com.tw", "com.hk", "com.sg", "com.my", "com.ph", "com.tr",
  "com.cn", "net.cn", "org.cn", "co.in", "co.id", "co.th", "in.th", "co.za", "co.il", "com.eg", "com.sa",
  "co.ke", "com.ng", "com.pk", "com.vn", "com.ua", "com.ru", "co.ve", "com.ve", "com.pe", "com.uy", "com.do",
  "com.gt", "com.sv", "com.hn", "com.ni", "com.pa", "com.ec", "com.bo", "com.py", "co.cr", "co.ao", "com.lb",
  "com.qa", "com.kw", "com.bd", "com.np", "com.lk", "com.kh", "com.la", "com.mm", "com.ge", "co.ug", "co.tz"
]);

// ---------------------------------------------------------------------------
// Guards that hold
// ---------------------------------------------------------------------------

test("guard: no listed domain or alias is, or sits under, a shared-hosting or CDN parent", () => {
  const hits = [];
  allHosts().forEach((host) =>
    SHARED_HOSTING.forEach((parent) => {
      if (isSameOrSub(host, parent)) hits.push(`${host} (under ${parent})`);
    })
  );
  assert.deepEqual(hits, [], `a tenant of a shared host would block every site on it:\n  ${hits.join("\n  ")}`);
});

test("guard: the generated declarativeNetRequest rules never target a shared host or big-platform apex", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const rules = bg.rules();
  assert.ok(rules.length > 0, "sanity: rules were built");

  const hosts = rules.flatMap((r) => bareDomains(r));
  const hits = [];
  hosts.forEach((host) => {
    [...SHARED_HOSTING, ...BIG_PLATFORMS].forEach((parent) => {
      // A rule host that equals or is a PARENT of a platform blocks that platform.
      if (isSameOrSub(parent, host)) hits.push(`${host} covers ${parent}`);
    });
  });
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("guard: every rule is main_frame only, so a listed host can never break a page's subresources", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const bad = bg.rules().filter((r) => JSON.stringify(r.condition.resourceTypes) !== JSON.stringify(["main_frame"]));
  assert.equal(bad.length, 0, `${bad.length} rules use resourceTypes other than main_frame`);
});

test("guard: no entry is a public suffix or a bare TLD (would block a whole registry)", () => {
  const hits = allHosts().filter((h) => !h.includes(".") || PUBLIC_SUFFIXES.has(h));
  assert.deepEqual(hits, []);
});

test("guard: every domain and alias is a lowercase bare hostname (no scheme, path, port, space, wildcard, trailing dot)", () => {
  const bad = allHosts().filter((h) => {
    if (typeof h !== "string") return true;
    if (/[A-Z\s/:@*?#\\%,;]|\.$|^\.|\.\.|^www\./.test(h)) return true;
    // Non-ASCII is accepted only if the URL parser punycodes it to a valid host
    // (the worker does the same in toUrlFilterHost).
    let ascii;
    try {
      ascii = new URL(`https://${h}`).hostname;
    } catch {
      return true;
    }
    return !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(ascii);
  });
  assert.deepEqual(bad, []);
});

test("guard: no domain key can collide with Object.prototype slots", () => {
  const bad = allHosts().filter((h) => ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"].includes(h.split(".")[0]));
  assert.deepEqual(bad, []);
});

test("guard: an alias is never also another entry's domain or alias, and never repeats its own domain", () => {
  const owner = new Map();
  const clashes = [];
  ALL.forEach((e) => {
    const own = [e.domain, ...(Array.isArray(e.aliases) ? e.aliases : [])];
    if (new Set(own).size !== own.length) clashes.push(`${e.domain} repeats a host within itself`);
    own.forEach((h) => {
      if (owner.has(h) && owner.get(h) !== e) clashes.push(`${h}: ${owner.get(h).name} vs ${e.name}`);
      owner.set(h, e);
    });
  });
  assert.deepEqual(clashes, []);
});

test("guard: every entry has a boolean enabled default (a string 'false' would be truthy)", () => {
  const bad = ALL.filter((e) => typeof e.enabled !== "boolean").map((e) => e.domain);
  assert.deepEqual(bad, []);
});

test("guard: the packaged extension/blocklists copy lists exactly the data/blocklists hosts", () => {
  Object.keys(LISTS).forEach((name) => {
    const packaged = readJson("extension", "blocklists", name).entries.map((e) => e.domain).sort();
    const source = LISTS[name].entries.map((e) => e.domain).sort();
    assert.deepEqual(packaged, source, `${name} drifted from data/`);
  });
});

test("guard: no Android package id is an OS component, Play Services, browser, launcher or Google/Meta/Microsoft app", () => {
  const forbidden = /^(android$|android\.|com\.android\.|com\.google\.android\.(gms|gsf|apps\.|youtube|googlequicksearchbox|inputmethod|setupwizard|packageinstaller|permissioncontroller)|com\.google\.(chrome|android\.apps)|com\.android\.chrome$|com\.android\.vending$|org\.mozilla\.|com\.microsoft\.|com\.facebook\.(katana|orca|lite)|com\.instagram\.android|com\.whatsapp|org\.telegram\.|com\.brave\.|com\.opera\.|com\.sec\.android\.|com\.samsung\.android\.(app|launcher|messaging|dialer)|com\.miui\.|com\.huawei\.(android|systemmanager)|com\.paypal\.|com\.stripe\.|com\.tencent\.mm$|com\.ss\.android\.ugc\.|com\.zhiliaoapp\.musically|com\.twitter\.android|com\.reddit\.|com\.linkedin\.|com\.ebay\.mobile|com\.amazon\.mShop|com\.amazon\.avod|com\.amazon\.kindle|com\.uc\.browser|com\.UCMobile)/;
  const hits = ANDROID.flatMap((a) => (a.packageIds || []).filter((p) => forbidden.test(p)).map((p) => `${a.brandId}: ${p}`));
  assert.deepEqual(hits, []);
});

test("guard: every Android package id belongs to exactly one brand and is well-formed", () => {
  const owner = new Map();
  const bad = [];
  ANDROID.forEach((a) =>
    (a.packageIds || []).forEach((p) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(p)) bad.push(`${a.brandId}: malformed ${p}`);
      if (owner.has(p) && owner.get(p) !== a.brandId) bad.push(`${p}: ${owner.get(p)} and ${a.brandId}`);
      owner.set(p, a.brandId);
    })
  );
  assert.deepEqual(bad, []);
});

// ---------------------------------------------------------------------------
// Defects (todo until the data lane fixes them)
// ---------------------------------------------------------------------------

// Ride-hailing / payments super-apps. The existing quality test already removed
// uber.com, grab.com, yandex.ru, taobao.com and jd.com apexes for this reason and
// kept only their food subdomains or sibling food domains; these four were missed.
const SUPER_APP_APEXES = [
  ["bolt.eu", "boltfood.com"],
  ["careem.com", null],
  ["gojek.com", null],
  ["meituan.com", null]
];

SUPER_APP_APEXES.forEach(([apex]) => {
  test(`over-block: ${apex} is a multi-purpose super-app apex, not a food-only host`, { todo: `breaker-13: ${apex} blocks ride-hailing/payments/travel` }, () => {
    assert.equal(
      engine.isBlockedHost(apex, { entries: ALL }),
      false,
      `${apex} serves ride-hailing, payments or travel; list only its food subdomain (e.g. food.${apex}) instead`
    );
  });
});

test("over-block: meituan.net is a static-asset CDN host, not a brand surface", { todo: "breaker-13: meituan.net is a CDN apex" }, () => {
  assert.equal(engine.isBlockedHost("meituan.net", { entries: ALL }), false);
});

test("over-block: no Android package is a ride-hailing rider app", { todo: "breaker-13: ee.mtakso.client (Bolt rides), com.careem.acma, com.gojek.app" }, () => {
  const rider = new Set(["ee.mtakso.client", "com.careem.acma", "com.gojek.app", "com.ubercab", "com.grabtaxi.passenger", "com.didiglobal.passenger", "com.lyft.android"]);
  const hits = ANDROID.flatMap((a) => (a.packageIds || []).filter((p) => rider.has(p)).map((p) => `${a.brandId}: ${p}`));
  assert.deepEqual(hits, [], "blocking a ride-hailing app takes away a user's transport, not their food habit; Bolt Food is com.bolt.deliveryclient");
});
