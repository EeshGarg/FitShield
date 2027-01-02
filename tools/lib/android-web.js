"use strict";
/**
 * The Android WebView's copied web bundle: what is copied from where, and the
 * copier. Shared by tools/build-android.js (which copies) and
 * tools/android-audit.js (which fails on drift), so there is one list and no
 * require cycle between the builder and its audit.
 */

const fs = require("fs");
const path = require("path");
const load = require("./load");
const { packagedFiles, lfBytes } = require("./packaged-files");

const WEB_DIR = path.join(load.ROOT, "android", "app", "src", "main", "assets", "web");

// Canonical web files reused verbatim in the Android WebView, copied (not
// hand-maintained) so they can never fork. tools/android-audit.js fails on drift.
// Sources: extension/ (shared web UI modules), data/ (canonical data), and
// android/web-src/ (the Android-authored shim). Destinations keep the historic
// flat bundle layout inside assets/web/. index.html / app.js are
// Android-authored entry files and stay in WEB_DIR.
const WEB_COPIES = [
  [path.join("android", "web-src", "android-shim.js"), "android-shim.js"],
  [path.join("extension", "i18n.js"), "i18n.js"],
  [path.join("extension", "languages.js"), "languages.js"],
  [path.join("extension", "ambient.js"), "ambient.js"],
  [path.join("extension", "recipes.js"), "recipes.js"],
  [path.join("extension", "icons", "icon-128.png"), "icon-128.png"],
  [path.join("data", "recipes.json"), path.join("data", "recipes.json")]
];
// Whole directories copied recursively (all 83 locales for real localization),
// with the one file type each holds.
const WEB_DIR_COPIES = [[path.join("extension", "_locales"), "_locales", ".json"]];

// Text is written with LF, whatever the checkout has; returns true if converted.
function copyAsLf(from, to) {
  const { bytes, converted } = lfBytes(from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes);
  return converted;
}

// `root` and `webDir` exist so tests can run this on a fixture tree.
function bundleWeb({ root = load.ROOT, webDir = WEB_DIR } = {}) {
  let converted = 0;
  WEB_COPIES.forEach(([src, dest]) => {
    if (copyAsLf(path.join(root, src), path.join(webDir, dest))) converted++;
  });
  WEB_DIR_COPIES.forEach(([src, dest, type]) => {
    const from = path.join(root, src);
    const to = path.join(webDir, dest);
    // Listed before the old copy is removed, so a refusal leaves it intact.
    const files = packagedFiles(from, type, dest);
    fs.rmSync(to, { recursive: true, force: true });
    for (const file of files) {
      if (copyAsLf(file, path.join(to, path.relative(from, file)))) converted++;
    }
  });
  console.log(`Bundled ${WEB_COPIES.length} files + ${WEB_DIR_COPIES.length} dir(s) of canonical web assets.`);
  if (converted > 0) {
    console.warn(`Warning: ${converted} source file(s) have CRLF line endings; bundled as LF, as committed.`);
  }
}

module.exports = { bundleWeb, WEB_COPIES, WEB_DIR_COPIES, WEB_DIR };
