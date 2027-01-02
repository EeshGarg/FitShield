"use strict";
/**
 * Which files of a wholesale-copied directory may be packaged. Shared by build.js
 * (store zips), android-web.js (APK assets) and android-audit.js (drift), so the
 * three cannot diverge.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const OS_JUNK = new Set(["thumbs.db", "ehthumbs.db", "desktop.ini", "__macosx"]);

// A dot-name or known OS junk anywhere in a path relative to the copied directory.
function isLeftover(relative) {
  return relative.split(path.sep).some((s) => s.startsWith(".") || OS_JUNK.has(s.toLowerCase()));
}

/**
 * The files of `src` to package, as absolute paths; all must end in `type`.
 * Leftovers are skipped with a log line. Anything else of the wrong type fails by
 * name, so a misplaced real asset is never dropped silently.
 */
function packagedFiles(src, type, label = path.basename(src)) {
  const files = [];
  const strays = [];

  for (const entry of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const from = path.join(entry.parentPath || entry.path, entry.name);
    if (isLeftover(path.relative(src, from))) {
      console.log(`Not packaged (OS or editor leftover): ${path.relative(ROOT, from)}`);
    } else if (path.extname(entry.name) !== type) {
      strays.push(path.relative(ROOT, from));
    } else {
      files.push(from);
    }
  }

  if (strays.length > 0) {
    throw new Error(
      `Unexpected file in a packaged directory (${label}/ takes only ${type}):\n  ` +
        strays.sort().join("\n  ") +
        "\nDelete the leftover, or move the file out of the packaged directory."
    );
  }

  return files;
}

// Committed blobs are LF (.gitattributes), but a Windows checkout made before
// that rule still has CRLF working files, which must not reach a package.
// Images are never touched: a PNG signature contains CRLF.
const TEXT_FILE = /\.(js|json|html|css|md|txt|svg|xml)$/;

/**
 * The bytes to package for `file`, and whether CRLF was converted to LF to get
 * them. latin1 maps every byte to itself, so only the CR of a CRLF pair goes.
 */
function lfBytes(file) {
  const bytes = fs.readFileSync(file);
  if (!TEXT_FILE.test(file) || !bytes.includes("\r\n")) return { bytes, converted: false };
  return { bytes: Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1"), converted: true };
}

module.exports = { packagedFiles, isLeftover, lfBytes };
