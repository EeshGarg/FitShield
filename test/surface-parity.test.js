"use strict";
// QA: cross-surface parity checks that compare artifacts to each
// other (not to a single source), so a green per-surface suite cannot hide drift.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const js = (...p) => JSON.parse(rd(...p));
const eol = (s) => s.replace(/\r\n/g, "\n");
const ASSETS = ["android", "app", "src", "main", "assets"];

function brandDomains() {
  const set = new Set();
  for (const n of ["fast-food", "delivery"]) for (const e of js("data", "blocklists", n + ".json").entries) set.add(e.domain);
  return set;
}

test("android package map: every package maps to an existing brand, with a valid id and category", () => {
  const map = js(...ASSETS, "android-packages.json").packages;
  const brands = brandDomains();
  const cats = new Set(["delivery", "fast_food", "restaurant", "grocery", "coffee", "dessert", "meal_kit"]);
  for (const [pkg, v] of Object.entries(map)) {
    assert.match(pkg, /^[a-z][a-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/, pkg);
    assert.ok(brands.has(v.brandId), `${pkg} -> unknown brand ${v.brandId}`);
    assert.ok(cats.has(v.category), `${pkg} has category ${v.category} that AppBlockPolicy.categoryEnabled does not toggle`);
  }
});

test("android package map: bundled map equals the union of data/android source files (no stale or missing)", () => {
  const map = js(...ASSETS, "android-packages.json").packages;
  const src = new Map();
  for (const f of ["fast-food-apps", "delivery-apps"]) {
    for (const a of js("data", "android", f + ".json").apps) {
      for (const p of a.packageIds || []) {
        const id = typeof p === "string" ? p : p.packageId;
        if (src.has(id)) assert.equal(src.get(id), a.brandId, `package ${id} claimed by two brands`);
        src.set(id, a.brandId);
      }
    }
  }
  assert.deepEqual([...src.keys()].sort(), Object.keys(map).sort());
  for (const [id, b] of src) assert.equal(map[id].brandId, b, id);
});

test("android package map: every blocklist brand is accounted for in the android source files", () => {
  const inSrc = new Set();
  for (const f of ["fast-food-apps", "delivery-apps"]) for (const a of js("data", "android", f + ".json").apps) inSrc.add(a.brandId);
  for (const b of brandDomains()) assert.ok(inSrc.has(b), `brand ${b} has no android app record (not even a no-app verdict)`);
});

test("android web assets copied from extension are byte-identical (EOL-insensitive), incl. all locales", () => {
  const web = path.join(ROOT, ...ASSETS, "web");
  for (const f of ["i18n.js", "languages.js", "ambient.js", "recipes.js"]) {
    assert.equal(eol(fs.readFileSync(path.join(web, f), "utf8")), eol(rd("extension", f)), f);
  }
  assert.equal(eol(fs.readFileSync(path.join(web, "data", "recipes.json"), "utf8")), eol(rd("data", "recipes.json")));
  const locales = fs.readdirSync(path.join(ROOT, "extension", "_locales"));
  assert.deepEqual(fs.readdirSync(path.join(web, "_locales")).sort(), locales.sort());
  for (const l of locales) {
    assert.equal(eol(fs.readFileSync(path.join(web, "_locales", l, "messages.json"), "utf8")), eol(rd("extension", "_locales", l, "messages.json")), l);
  }
});

test("extension blocklists/recipes copies equal canonical data/", () => {
  for (const n of ["fast-food", "delivery"]) assert.equal(eol(rd("extension", "blocklists", n + ".json")), eol(rd("data", "blocklists", n + ".json")));
  assert.equal(eol(rd("extension", "data", "recipes.json")), eol(rd("data", "recipes.json")));
});

test("permissions: extension is exactly storage/declarativeNetRequest/alarms; android has no network/vpn/boot/package-query permission", () => {
  const m = js("extension", "manifest.json");
  assert.deepEqual([...m.permissions].sort(), ["alarms", "declarativeNetRequest", "storage"]);
  assert.equal(m.optional_permissions, undefined);
  const xml = rd(...ASSETS.slice(0, 4), "AndroidManifest.xml").replace(/<!--[\s\S]*?-->/g, "");
  const perms = [...xml.matchAll(/uses-permission[^>]*android:name="([^"]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual(perms, [
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.SYSTEM_ALERT_WINDOW"
  ]);
  assert.doesNotMatch(xml, /VpnService|BIND_VPN|RECEIVE_BOOT_COMPLETED|BOOT_COMPLETED|QUERY_ALL_PACKAGES|INTERNET/);
});

test("offline: shipped extension and android code never make remote requests", () => {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== "_locales") walk(p); } else if (/\.(js|html|kt)$/.test(e.name)) files.push(p); } };
  walk(path.join(ROOT, "extension"));
  walk(path.join(ROOT, "android", "app", "src", "main", "java"));
  walk(path.join(ROOT, ...ASSETS, "web"));
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(src, /XMLHttpRequest|new\s+WebSocket|sendBeacon|EventSource\(|HttpURLConnection|OkHttp|URL\([^)]*\)\.openConnection/, f);
    // every fetch() must be against a packaged resource
    if (!f.endsWith(".kt")) for (const m of src.matchAll(/\bfetch\(([^)]*)\)/g)) assert.match(m[1], /getURL/, `${path.relative(ROOT, f)}: fetch(${m[1]})`);
    // no remote <script src> / <link href> / <img src> loaded automatically
    assert.doesNotMatch(src, /<(script|img|iframe|link)\b[^>]*\b(src|href)="https?:\/\//i, f);
  }
});

test("no VPN-era claims in shipped UI strings or Android web UI", () => {
  const targets = [rd(...ASSETS, "web", "index.html"), rd(...ASSETS, "web", "app.js"), rd(...ASSETS, "web", "block.html"), rd(...ASSETS, "web", "block.js")];
  for (const t of targets) assert.doesNotMatch(t, /\bVPN\b|VpnService/i);
  for (const l of fs.readdirSync(path.join(ROOT, "extension", "_locales"))) {
    assert.doesNotMatch(rd("extension", "_locales", l, "messages.json"), /\bVPN\b/i, l);
  }
});

test("docs locale count claims match extension/_locales", () => {
  const n = fs.readdirSync(path.join(ROOT, "extension", "_locales")).length;
  for (const f of ["ARCHITECTURE.md", "android/README.md", "docs/ANDROID.md", "docs/LOCALIZATION.md"]) {
    const t = rd(...f.split("/"));
    for (const m of t.matchAll(/\b(\d{2,3}) (?:UI )?locales\b/g)) {
      if (f === "docs/LOCALIZATION.md" && [33, 82].includes(Number(m[1]))) continue; // historical subset / non-English count
      assert.equal(Number(m[1]), n, `${f}: "${m[0]}"`);
    }
  }
});
