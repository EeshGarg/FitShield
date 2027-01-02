#!/usr/bin/env node
/**
 * FitShield packager — builds the store-ready zips from the split source tree:
 *   FS Engine/  the blocking engine, code only (see its README for the API)
 *   data/       canonical datasets (blocklists/, recipes.json, android/, generated/)
 *   extension/  browser-extension source (manifest, UI, shims, page scripts)
 *   changelog.json (repo root)
 * The staged package is FLAT — identical to the historical zip layout
 * (manifest.json, all js/html, blocklists/, data/, _locales/, icons/ at the zip
 * root) — because runtime code fetches those relative paths and the store
 * listings expect them. The engine modules are bundled into the packaged
 * blocklist.js (see bundleEngine below). Only the repo layout changed over the
 * releases; the artifact did not.
 *
 * Why a build step at all: Manifest V3 background handling differs by engine.
 *   - Chrome / Brave / Edge (Chromium) only support `background.service_worker`
 *     and emit "'background.scripts' requires manifest version of 2 or lower."
 *     if `scripts` is present.
 *   - Firefox only supports `background.scripts` (an event page); it has no
 *     background service worker in release.
 * So the committed extension/manifest.json is the clean Chromium form
 * (service_worker only). This script derives the Firefox manifest by adding
 * `background.scripts` — letting the same code run on both with no console
 * warning on either.
 *
 *   node build.js            -> dist/ staging + the packaged zips in dist/, for
 *                               BOTH browser targets on each run:
 *                               dist/chrome/  + dist/FitShield-<version>-chrome.zip  (Chrome Web Store)
 *                               dist/firefox/ + dist/FitShield-<version>-firefox.zip (Firefox/AMO)
 *                               Android is a separate native pipeline: npm run build:android
 *                               (or `npm run build:all` to do browsers + Android in one go).
 *
 * No dependencies. Zipping is done with a tiny built-in writer (Node's zlib) so
 * archive paths always use forward slashes — Windows' Compress-Archive stores
 * backslashes, which breaks extension resource loading and AMO validation.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { packagedFiles } = require("./tools/lib/packaged-files");

const ROOT = __dirname;
const EXTENSION_DIR = path.join(ROOT, "extension");
const ENGINE_DIR = path.join(ROOT, "FS Engine");
const DATA_DIR = path.join(ROOT, "data");
const DIST = path.join(ROOT, "dist");

// Extension runtime files only — dev/build/docs assets are deliberately
// excluded. Each entry is [absolute source, stage-relative destination];
// the destinations preserve the flat packaged layout the runtime expects.
const FILES = [
  [path.join(EXTENSION_DIR, "ambient.js"), "ambient.js"],
  [path.join(EXTENSION_DIR, "background.js"), "background.js"],
  [path.join(EXTENSION_DIR, "backup.js"), "backup.js"],
  [path.join(EXTENSION_DIR, "backup-passphrase.js"), "backup-passphrase.js"],
  [path.join(EXTENSION_DIR, "backup-csv.js"), "backup-csv.js"],
  [path.join(EXTENSION_DIR, "blocklist-records.js"), "blocklist-records.js"],
  [path.join(EXTENSION_DIR, "browser-shim.js"), "browser-shim.js"],
  [path.join(EXTENSION_DIR, "currency.js"), "currency.js"],
  [path.join(EXTENSION_DIR, "diagnostics.js"), "diagnostics.js"],
  [path.join(EXTENSION_DIR, "fitshield-core.js"), "fitshield-core.js"],
  // The minimum layout contract, linked by every page. It ships to BOTH browser
  // packages from this one entry, which is what stops per-browser packaging from
  // dropping the floor on one of them.
  [path.join(EXTENSION_DIR, "fitshield-layout.css"), "fitshield-layout.css"],
  [path.join(EXTENSION_DIR, "i18n.js"), "i18n.js"],
  [path.join(EXTENSION_DIR, "languages.js"), "languages.js"],
  [path.join(EXTENSION_DIR, "popup.js"), "popup.js"],
  [path.join(EXTENSION_DIR, "preferences.js"), "preferences.js"],
  [path.join(EXTENSION_DIR, "recipes.js"), "recipes.js"],
  [path.join(EXTENSION_DIR, "settings.js"), "settings.js"],
  [path.join(EXTENSION_DIR, "warning.js"), "warning.js"],
  [path.join(EXTENSION_DIR, "welcome.js"), "welcome.js"],
  [path.join(EXTENSION_DIR, "whats-new.js"), "whats-new.js"],
  [path.join(EXTENSION_DIR, "popup.html"), "popup.html"],
  [path.join(EXTENSION_DIR, "diagnostics.html"), "diagnostics.html"],
  [path.join(EXTENSION_DIR, "settings.html"), "settings.html"],
  [path.join(EXTENSION_DIR, "warning.html"), "warning.html"],
  [path.join(EXTENSION_DIR, "welcome.html"), "welcome.html"],
  [path.join(EXTENSION_DIR, "whats-new.html"), "whats-new.html"],
  [path.join(ROOT, "changelog.json"), "changelog.json"],
  [path.join(DATA_DIR, "recipes.json"), path.join("data", "recipes.json")]
];

// [absolute source dir, stage-relative destination]. data/blocklists is
// remapped to the package root's blocklists/ (the runtime fetch path); the
// rest of data/ keeps its data/ prefix.
//
// data/android/ and data/generated/ are deliberately ABSENT. They are the
// Android AccessibilityService's app-package datasets — ~1.5 MB of
// `com.dd.doordash`-style Android package names, which no browser can act on
// and which no file under extension/ reads: the only data/ path the browser
// runtime ever fetches is data/recipes.json. Both zips carried them to every
// Chrome and Firefox user, and to both store reviews, as pure dead weight.
// The Android pipeline is unaffected — tools/build-android.js and
// tools/generate-android-packages.js read them from the canonical data/ tree in
// the repo, never from a browser stage. `assertNoAndroidPayload` below keeps
// them out.
const DIRS = [
  [path.join(EXTENSION_DIR, "_locales"), "_locales"],
  [path.join(DATA_DIR, "blocklists"), "blocklists"],
  [path.join(EXTENSION_DIR, "icons"), "icons"]
];

// The one file type each packaged directory holds, by destination. A directory is
// copied wholesale, and `npm run build` does not run the test suite, so without
// this an editor or OS leftover present at build time ships in both store zips.
const DIR_TYPES = { _locales: ".json", blocklists: ".json", icons: ".png" };

// Android-only payload, as package-relative path prefixes. Named here so the
// exclusion is a checked contract rather than an absence nobody would notice
// being undone — re-adding either directory to DIRS now fails the build.
const ANDROID_ONLY_PREFIXES = ["data/android/", "data/generated/"];

// ---- FS Engine bundler --------------------------------------------------------
// The engine is authored as CommonJS modules in "FS Engine/" (see its README),
// but the extension loads ONE classic script: importScripts("blocklist.js") in
// the Chromium service worker, background.scripts in Firefox. This wraps each
// module in a registry entry and emits a deterministic single file. index.js
// sets the FitShieldBlocklist global itself, so the footer only requires it.
const ENGINE_MODULES = ["hostnames.js", "entries.js", "metadata.js", "loader.js", "index.js"];

function bundleEngine() {
  const parts = [
    '/* GENERATED single-file browser bundle of "FS Engine/" — built by build.js.',
    " * Do not edit: change the engine sources and rebuild (node build.js).",
    ' * API reference: "FS Engine/README.md". */',
    "(function () {",
    '"use strict";',
    "var __modules = Object.create(null), __cache = Object.create(null);",
    "function __require(id) {",
    "  if (__cache[id]) return __cache[id].exports;",
    '  if (!__modules[id]) throw new Error("FS Engine bundle: module not bundled: " + id);',
    "  var m = { exports: {} };",
    "  __cache[id] = m;",
    "  __modules[id].call(m.exports, m, m.exports, __require);",
    "  return m.exports;",
    "}"
  ];

  for (const name of ENGINE_MODULES) {
    const src = fs.readFileSync(path.join(ENGINE_DIR, name), "utf8");
    parts.push(`__modules["./${name}"] = function (module, exports, require) {`);
    parts.push(src.replace(/\r\n/g, "\n").replace(/\n+$/, ""));
    parts.push("};");
  }

  parts.push('__require("./index.js");');
  parts.push("})();");
  return parts.join("\n") + "\n";
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

/**
 * Copy a file into the stage, compacting it if it is JSON.
 *
 * The canonical datasets are indented for review — a 2,505-brand blocklist is
 * unreadable in a diff otherwise — but the indentation is 775 KB of the shipped
 * package (26.8% of all its JSON: 326 KB across the 83 locale files, 274 KB in
 * fast-food.json, 93 KB in recipes.json, 82 KB in delivery.json). Nothing reads
 * it: every consumer is JSON.parse, the browser's i18n loader, or the engine.
 *
 * Compacting at STAGE time keeps the sources reviewable and the package lean,
 * which is the right side of that trade. It is byte-deterministic — JSON.parse
 * preserves key order and JSON.stringify re-emits it — and it fails loudly rather
 * than shipping a half-written file if a dataset is ever not valid JSON.
 */
/**
 * Keys that only the Android WebView UI references, derived mechanically.
 *
 * A message key is Android-only when its name appears in a hand-written file
 * under android/app/src/main/assets/web (outside _locales) and nowhere in the
 * browser extension's own pages, scripts or manifest. Those keys (the
 * android* strings) are dead weight in the Chrome and Firefox packages. The
 * Android build copies extension/_locales itself (tools/lib/android-web.js),
 * so the source catalogs keep them. A key that Android builds dynamically never
 * appears literally and is therefore kept: the derivation errs toward shipping.
 */
let androidOnlyKeysCache = null;
function androidOnlyKeys() {
  if (androidOnlyKeysCache) return androidOnlyKeysCache;
  const read = (dir, filter) => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && filter.test(e.name))
      .map((e) => fs.readFileSync(path.join(dir, e.name), "utf8")).join("\n")
    : "";
  const extensionText = read(EXTENSION_DIR, /\.(js|html|json)$/);
  const androidText = read(path.join(ROOT, "android", "app", "src", "main", "assets", "web"), /\.(js|html)$/);
  const en = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "_locales", "en", "messages.json"), "utf8"));
  const word = (text, key) => new RegExp("(^|[^A-Za-z0-9]|__MSG_)" + key + "($|[^A-Za-z0-9]|__)").test(text);
  // Keys the extension composes at runtime (`catLabel${name}`, "reason" + x)
  // never appear whole; their literal prefix does. Treat the prefix as a use.
  const prefixes = new Set();
  for (const m of extensionText.matchAll(/`([A-Za-z][A-Za-z0-9]*)\$\{/g)) prefixes.add(m[1]);
  for (const m of extensionText.matchAll(/["']([A-Za-z][A-Za-z0-9]*)["']\s*\+/g)) prefixes.add(m[1]);
  const composed = (key) => [...prefixes].some((p) => key.startsWith(p) && key.length > p.length);
  androidOnlyKeysCache = new Set(Object.keys(en).filter((key) => word(androidText, key) && !word(extensionText, key) && !composed(key)));
  return androidOnlyKeysCache;
}

/** Drop `description` (translator notes, never shown) and Android-only keys from a packaged catalog. */
function packageCatalog(parsed) {
  const androidOnly = androidOnlyKeys();
  const out = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (androidOnly.has(key)) continue;
    if (entry && typeof entry === "object" && "description" in entry) {
      const { description, ...rest } = entry;
      out[key] = rest;
    } else {
      out[key] = entry;
    }
  }
  return out;
}

// Committed blobs are LF (.gitattributes), but a Windows checkout made before
// that rule still has CRLF working files, which would make its zips differ from
// CI's for the same commit. JSON is re-serialised below; other text is converted
// here. Images are never touched: a PNG signature contains CRLF. latin1 maps
// every byte to itself, so nothing but the CR of a CRLF pair changes.
const TEXT_FILE = /\.(js|html|css|md|txt|svg)$/;
const hasCrlf = (file) => fs.readFileSync(file).includes("\r\n");

/** Returns true if the file's line endings were converted. */
function stageFile(src, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });

  if (TEXT_FILE.test(src) && hasCrlf(src)) {
    fs.writeFileSync(target, fs.readFileSync(src, "latin1").replace(/\r\n/g, "\n"), "latin1");
    return true;
  }

  if (!src.endsWith(".json")) {
    fs.copyFileSync(src, target);
    return false;
  }

  const text = fs.readFileSync(src, "utf8");

  try {
    let parsed = JSON.parse(text);
    if (/[\\/]_locales[\\/][^\\/]+[\\/]messages\.json$/.test(src)) parsed = packageCatalog(parsed);
    fs.writeFileSync(target, JSON.stringify(parsed));
    return false;
  } catch (error) {
    throw new Error(`${path.relative(ROOT, src)} is not valid JSON: ${error.message}`);
  }
}

/** Returns how many source files had CRLF line endings converted to LF. */
function copyInto(stageDir) {
  // bundleEngine converts the engine modules itself; count them here.
  let converted = ENGINE_MODULES.filter((name) => hasCrlf(path.join(ENGINE_DIR, name))).length;
  fs.mkdirSync(stageDir, { recursive: true });

  for (const [src, dest] of FILES) {
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required file: ${path.relative(ROOT, src)}`);
    }
    if (stageFile(src, path.join(stageDir, dest))) converted++;
  }

  for (const [src, dest] of DIRS) {
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required directory: ${path.relative(ROOT, src)}`);
    }

    for (const from of packagedFiles(src, DIR_TYPES[dest], dest)) {
      if (stageFile(from, path.join(stageDir, dest, path.relative(src, from)))) converted++;
    }
  }

  // The engine ships as one generated classic script (see bundleEngine above).
  fs.writeFileSync(path.join(stageDir, "blocklist.js"), bundleEngine());

  verifyStage(stageDir);
  return converted;
}

// Fail the build LOUDLY if the packaged output is missing anything a packaged
// page needs to render. copyInto already throws when a *source* FILE/DIR is
// absent; this instead re-reads the STAGED package and proves each page's own
// dependency graph is closed inside it — the exact failure mode ("the page broke
// after the engine moved") this guards against:
//   1. EVERY staged .html page, plus every local asset it <script>/<link>/<img>s,
//   2. the generated engine runtime bundle (blocklist.js) and the datasets it
//      fetches at runtime (blocklists/*.json), and the recipe catalog the
//      block page's alternative columns load (data/recipes.json).
// Each page's asset list is derived FROM that page, so adding a <script> to any
// of them without staging it fails here rather than in production.
//
// This used to read warning.html and nothing else, while the comment claimed it
// covered "the block page's own dependency graph" — accurate for warning.html
// and wrong for the other five. settings.html alone loads six scripts warning.html
// never touches (blocklist.js, blocklist-records.js, languages.js, currency.js,
// backup.js, preferences.js); dropping any of them from FILES shipped a dead
// options page with a green build. test/block-page.test.js exercises the same
// graph plus a full render.
function verifyStage(stageDir) {
  const has = (rel) => fs.existsSync(path.join(stageDir, rel));
  const missing = [];

  // (1) Every staged page and each same-origin asset it loads.
  //
  // warning.html is named explicitly because it is the declarativeNetRequest
  // redirect target: if it is absent, blocking sends users to a dead URL, and
  // that deserves its own message rather than "no pages found".
  if (!has("warning.html")) {
    throw new Error("Block page dependency check failed: warning.html was not staged.");
  }

  const pages = fs.readdirSync(stageDir).filter((name) => name.endsWith(".html")).sort();
  if (pages.length === 0) {
    throw new Error("Package dependency check failed: no HTML pages were staged.");
  }

  for (const page of pages) {
    const html = fs.readFileSync(path.join(stageDir, page), "utf8");
    for (const tag of html.match(/<(?:script|link|img)\b[^>]*>/g) || []) {
      const ref = /\s(?:src|href)="([^"]+)"/.exec(tag);
      if (ref && !/^(https?:|data:|#|mailto:)/.test(ref[1]) && !has(ref[1].replace(/^\.\//, ""))) {
        missing.push(`${page} references "${ref[1]}"`);
      }
    }
  }

  // (2) The engine runtime bundle, its datasets, and the recipe catalog.
  const engineDatasets = require("./FS Engine").BLOCKLIST_FILES;
  for (const rel of ["blocklist.js", "data/recipes.json", ...engineDatasets]) {
    if (!has(rel)) {
      missing.push(rel);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      "Block page dependency check failed — the staged package is missing:\n  " +
        missing.join("\n  ") +
        "\nThe block page would render blank. Fix build.js FILES/DIRS or the FS Engine bundle."
    );
  }

  // (3) …and nothing the browser cannot use.
  assertNoAndroidPayload(stageDir);
}

// The other half of the dependency check: a browser package must not carry the
// Android AccessibilityService's app-package datasets. Checked against the
// STAGED BYTES rather than against the DIRS list, so re-adding them by any
// route — a new DIRS entry, a stray FILES entry, a copy in a helper — fails the
// build here instead of quietly adding ~1.5 MB of unusable data to both store
// uploads. See ANDROID_ONLY_PREFIXES.
function assertNoAndroidPayload(stageDir) {
  const strays = walkFiles(stageDir, stageDir, [])
    .map((file) => file.name)
    .filter((name) => ANDROID_ONLY_PREFIXES.some((prefix) => name.startsWith(prefix)));

  if (strays.length > 0) {
    throw new Error(
      "Android-only data was staged into a browser package:\n  " +
        strays.join("\n  ") +
        "\nNo browser code reads these; they belong to the Android pipeline " +
        "(npm run build:android), which reads them from data/ directly."
    );
  }
}

// Firefox needs an event page (background.scripts). Order matters: background.js
// references FitShieldBlocklist (the engine bundle), FitShieldCore (the shared
// decision layer) and FitShieldBlocklistRecords (the shared site-record helpers),
// and FitShieldBackup (import and reset), so all four must be evaluated first. On
// Chromium the same files are pulled in by background.js's own importScripts calls.
const BACKGROUND_SCRIPTS = ["blocklist.js", "fitshield-core.js", "blocklist-records.js", "backup.js", "background.js"];

function firefoxManifest(base) {
  const manifest = JSON.parse(JSON.stringify(base));
  manifest.background = {
    service_worker: "background.js",
    scripts: BACKGROUND_SCRIPTS.slice()
  };
  return manifest;
}

// Chromium (Chrome/Brave/Edge) ignores Firefox-only keys but emits an
// "Unrecognized manifest key 'browser_specific_settings'" warning on load. The
// committed manifest keeps those keys as the shared base for the Firefox build;
// strip them here so the Chrome package loads cleanly with no warnings.
function chromeManifest(base) {
  const manifest = JSON.parse(JSON.stringify(base));
  delete manifest.browser_specific_settings;
  return manifest;
}

// ---- Minimal ZIP writer (deflate) --------------------------------------------
// Browser extensions require forward-slash paths and manifest.json at the root.

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Recursively collect files as { name (forward-slash, relative), fullPath }.
function walkFiles(baseDir, dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(baseDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join("/");
      out.push({ name: rel, fullPath: full });
    }
  }
  return out;
}

// ---- Deterministic archive metadata ------------------------------------------
// Two runs of `node build.js` over unchanged sources must produce BYTE-IDENTICAL
// zips, so that anyone can rebuild a published artifact and prove it came from
// the published source. That is the whole value of shipping a zero-dependency
// extension people are asked to trust with their browsing.
//
// Two things used to break it, both metadata rather than content:
//   1. `dosDateTime(new Date())` stamped wall-clock time into every entry. Two
//      builds a few seconds apart differed in 232 bytes across identical files —
//      one per local header and one per central-directory header.
//   2. `localeCompare` ordered the entries, which is locale-dependent, so two
//      machines with different locales could lay the same files out differently.
//
// The timestamp honours SOURCE_DATE_EPOCH (the reproducible-builds standard,
// whole seconds since the Unix epoch) and otherwise pins the DOS epoch,
// 1980-01-01T00:00:00Z — the conventional "no meaningful timestamp" value.
// Neither store reads these fields; they are archive bookkeeping.
const DOS_EPOCH_MS = Date.UTC(1980, 0, 1);

function archiveDate() {
  const raw = process.env.SOURCE_DATE_EPOCH;
  const seconds = raw === undefined || raw === "" ? NaN : Number(raw);

  if (!Number.isFinite(seconds)) {
    return new Date(DOS_EPOCH_MS);
  }

  // MS-DOS cannot represent anything before 1980, and the year field is only 7
  // bits, so an out-of-range epoch falls back rather than wrapping into a
  // nonsense date that would still differ run to run.
  const requested = new Date(seconds * 1000);
  const withinDos = requested.getTime() >= DOS_EPOCH_MS && requested.getUTCFullYear() <= 2107;
  return withinDos ? requested : new Date(DOS_EPOCH_MS);
}

// UTC getters, not local ones: the same SOURCE_DATE_EPOCH must encode to the
// same bytes in every timezone, and a local-time reading of the DOS epoch lands
// in 1979 west of Greenwich, which underflows the year field.
function dosDateTime(date) {
  const time =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() / 2) & 0x1f);
  const day =
    (((date.getUTCFullYear() - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0xf) << 5) |
    (date.getUTCDate() & 0x1f);
  return { time: time & 0xffff, day: day & 0xffff };
}

function zipDir(stageDir, outputZip) {
  rmrf(outputZip);

  // Codepoint order — stable everywhere, unlike localeCompare.
  const files = walkFiles(stageDir, stageDir, []).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const { time, day } = dosDateTime(archiveDate());
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const data = fs.readFileSync(file.fullPath);
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data);
    // Fall back to STORE if deflate didn't help (e.g. tiny/already-compressed).
    const useStore = deflated.length >= data.length;
    const method = useStore ? 0 : 8;
    const body = useStore ? data : deflated;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  fs.writeFileSync(outputZip, Buffer.concat([...localParts, centralBuf, end]));
}

// Every previous version's zips used to survive in dist/ forever, because the
// build only ever deleted the stage directories and the file it was about to
// write. After a few releases "upload the zip in dist/" had six answers, several
// of them a version already published — the kind of mistake that is only
// discovered by a user on the wrong build. Sweeps browser artifacts only:
// dist/android belongs to the separate `npm run build:android` pipeline and is
// deliberately left alone.
const BROWSER_ZIP = /^FitShield-.+-(?:chrome|firefox)\.zip$/;

function removeStaleBrowserZips(version) {
  const current = new Set([
    `FitShield-${version}-chrome.zip`,
    `FitShield-${version}-firefox.zip`
  ]);

  return fs
    .readdirSync(DIST)
    .filter((name) => BROWSER_ZIP.test(name) && !current.has(name))
    .map((name) => {
      rmrf(path.join(DIST, name));
      return name;
    });
}

// Release 0.57 dropped Safari: FitShield targets Chromium, Firefox and Android.
// Deleting the builder is not enough, because a tree that last built at 0.56 or
// earlier still has the Apple output on disk — a complete staged payload in
// dist/apple/ and a FitShield-<older>-nightly-safari.zip beside the current zips
// — and with nothing left to overwrite either, they would sit there
// indefinitely: stale, read by no tool, and one more wrong answer to "upload the
// build in dist/". That is precisely what removeStaleBrowserZips exists to
// prevent for superseded versions, so the retired target gets the same
// treatment. BROWSER_ZIP deliberately does NOT match the Safari name any more —
// it describes what this build PRODUCES — so the retired name is matched here
// instead, by its own pattern, where the reason is written down.
//
// THIS HAS A SHELF LIFE. It exists to clean up trees that crossed the 0.56 -> 0.57
// boundary, and it is the only reason the word "safari" still appears in the
// build. Delete it (and its test) at 1.0: by then a `dist/` that has not been
// rebuilt since 0.56 is not a case worth carrying code for.
const RETIRED_SAFARI_ZIP = /^FitShield-.+-nightly-safari\.zip$/;

function removeRetiredAppleArtifacts() {
  const removed = [];
  const apple = path.join(DIST, "apple");

  if (fs.existsSync(apple)) {
    rmrf(apple);
    removed.push("apple/");
  }

  for (const name of fs.readdirSync(DIST)) {
    if (RETIRED_SAFARI_ZIP.test(name)) {
      rmrf(path.join(DIST, name));
      removed.push(name);
    }
  }

  return removed;
}

/**
 * Stage both browser payloads from the CURRENT working tree.
 *
 * No archive is written here. Staging and publishing are separate steps on
 * purpose, because the validation gate runs between them.
 */
function stageEngines(version) {
  // Clean only the browser stages/zips — leave any dist/android (built by the
  // separate Android step) untouched.
  fs.mkdirSync(DIST, { recursive: true });
  rmrf(path.join(DIST, "chrome"));
  rmrf(path.join(DIST, "firefox"));
  removeRetiredAppleArtifacts();
  removeStaleBrowserZips(version);

  const base = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "manifest.json"), "utf8"));

  // Both targets stage the IDENTICAL file set (copyInto) and differ in exactly
  // one file: manifest.json. That one difference is the entire reason this build
  // step exists, so the shared half is written once here and each target below
  // is one line naming the derivation that makes it itself — nothing is hidden,
  // and the two manifests can still be diffed straight out of dist/.
  let converted = 0;
  const stage = (name, deriveManifest) => {
    const dir = path.join(DIST, name);
    converted = copyInto(dir); // the same sources for both targets
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify(deriveManifest(base), null, 2) + "\n"
    );
    return dir;
  };

  // --- Chrome / Chromium: Firefox-only manifest keys removed. -----------------
  const chromeStage = stage("chrome", chromeManifest);

  // --- Firefox / AMO: manifest gains background.scripts (the event page). -----
  const firefoxStage = stage("firefox", firefoxManifest);

  if (converted > 0) {
    console.warn(`Warning: ${converted} source file(s) have CRLF line endings; packaged as LF, as committed.`);
  }

  return { chromeStage, firefoxStage };
}

async function main() {
  const base = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "manifest.json"), "utf8"));
  const version = base.version;

  // STAGE, then VALIDATE, then PUBLISH — in that order, and the order is the
  // whole point.
  //
  // This used to validate and then package. Three of the eighteen audits —
  // browser-a11y, announcement and firefox — load the BUILT PACKAGE out of
  // dist/, so validating first meant those three graded the previous build. A
  // tree could be packaged and reported PASS while the audits had never seen a
  // byte of it, and the regression would surface on the NEXT build, reading the
  // artifact this one wrote. From the outside that is indistinguishable from an
  // intermittent gate, and it is how one was diagnosed here: a build validated a
  // good dist, packaged an extension whose background page installed no blocking
  // rules at all, and printed a clean summary.
  //
  // Worse on a clean checkout. With no dist/ at all those three audits report
  // "not built — run node build.js first" as a WARNING, and warnings do not
  // abort — so the first build of any tree skipped all three browser gates.
  //
  // Staging first costs one file copy and makes the gate mean what it says: the
  // audits read the bytes that are about to be zipped.
  console.log("Staging dist/chrome and dist/firefox from the working tree…");
  const { chromeStage, firefoxStage } = stageEngines(version);

  // Gate the build on the validators: never package broken datasets, locales,
  // documentation, missing assets, or an Android ruleset that has drifted from
  // the canonical engine. Warnings are allowed; errors abort.
  const { validateAll } = require("./tools/validate-all");
  console.log("Validating the staged package…");
  const validation = await validateAll();
  if (!validation.ok) {
    // The stage stays — so the next run's audits still read this tree — but no
    // archive is written, and removeStaleBrowserZips already deleted any older
    // one. A failed build leaves nothing anyone could ship by mistake.
    throw Object.assign(
      new Error(`Build aborted: ${validation.errors} validation error(s). Fix them and re-run.`),
      { code: "VALIDATION_FAILED", errors: validation.errors }
    );
  }

  // --- Publish: archives are written only once the gate has passed. -----------
  const chromeZip = path.join(DIST, `FitShield-${version}-chrome.zip`);
  zipDir(chromeStage, chromeZip);

  const firefoxZip = path.join(DIST, `FitShield-${version}-firefox.zip`);
  zipDir(firefoxStage, firefoxZip);

  console.log(`\nBuilt FitShield ${version} — both browser targets in dist/:`);
  console.log(`  Chrome / CWS  : ${path.relative(ROOT, chromeZip).split(path.sep).join("/")}`);
  console.log(`  Firefox / AMO : ${path.relative(ROOT, firefoxZip).split(path.sep).join("/")}`);
  console.log(`  Android APK   : run \`npm run build:android\` (requires the Android SDK/Gradle)`);
}

// Exported for the test suite and tools/extension-audit.js: bundleEngine so
// test/engine-bundle.test.js can prove the bundled browser artifact exposes the
// exact same API as require("./FS Engine"); FILES/DIRS so the audit can verify
// package-graph closure without building; the manifest derivations so the
// per-browser forms stay a checked contract. Assigned BEFORE main() may run —
// the audit is reached from main() via validate-all, and a later assignment
// would hand that circular require an empty exports object.
module.exports = { main, stageEngines, bundleEngine, ENGINE_MODULES, FILES, DIRS, BACKGROUND_SCRIPTS, ANDROID_ONLY_PREFIXES, copyInto, androidOnlyKeys, packageCatalog, verifyStage, assertNoAndroidPayload, zipDir, chromeManifest, firefoxManifest,
  archiveDate, dosDateTime, removeStaleBrowserZips, BROWSER_ZIP,
  removeRetiredAppleArtifacts, RETIRED_SAFARI_ZIP, DOS_EPOCH_MS };

if (require.main === module) {
  main().catch((error) => {
    // A validation abort is a verdict, not a crash: print the sentence, not a
    // stack trace that buries it under twenty frames of Node internals.
    // Anything else is a genuine failure and keeps its stack.
    console.error(error && error.code === "VALIDATION_FAILED" ? `\n${error.message}` : error);
    process.exit(1);
  });
}
