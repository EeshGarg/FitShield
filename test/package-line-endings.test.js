"use strict";
/**
 * The packages must not depend on how the checkout wrote its line endings.
 * A Windows checkout made before .gitattributes pinned eol=lf still has CRLF
 * working files whose committed blobs are LF; packaging them as-is gives zips
 * that differ from CI's for the same commit.
 *
 * The build inputs are copied to a temp directory and built from there twice,
 * once as LF and once as CRLF, so the repository is never touched.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const INPUTS = [
  "build.js",
  "changelog.json",
  path.join("tools", "lib"),
  "FS Engine",
  "extension",
  path.join("data", "blocklists"),
  path.join("data", "recipes.json"),
  path.join("android", "app", "src", "main", "assets", "web")
];
const TEXT = /\.(js|json|html|css|md|txt|svg)$/;

function walk(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath || e.path, e.name))
    .sort();
}

function setLineEndings(dir, eol) {
  for (const file of walk(dir).filter((f) => TEXT.test(f))) {
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, text.replace(/\r\n/g, "\n").replace(/\n/g, eol));
  }
}

test("a CRLF checkout packages the same bytes as an LF checkout, and says so", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fitshield-eol-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const input of INPUTS) {
    fs.cpSync(path.join(ROOT, input), path.join(tmp, input), { recursive: true });
  }

  const build = require(path.join(tmp, "build.js"));
  const lines = [];
  t.mock.method(console, "log", (...args) => lines.push(args.join(" ")));
  t.mock.method(console, "warn", (...args) => lines.push(args.join(" ")));

  const buildAs = (eol) => {
    setLineEndings(tmp, eol);
    lines.length = 0;
    const { chromeStage, firefoxStage } = build.stageEngines("0.0.0");
    const packages = {};
    for (const [engine, stage] of Object.entries({ chrome: chromeStage, firefox: firefoxStage })) {
      const zip = path.join(tmp, `${engine}.zip`);
      build.zipDir(stage, zip);
      const files = new Map(
        walk(stage).map((f) => [path.relative(stage, f).split(path.sep).join("/"), fs.readFileSync(f)])
      );
      packages[engine] = { files, zip: fs.readFileSync(zip) };
    }
    return { packages, warnings: lines.filter((line) => /CRLF/.test(line)) };
  };

  const lf = buildAs("\n");
  const crlf = buildAs("\r\n");

  for (const engine of ["chrome", "firefox"]) {
    const expected = lf.packages[engine];
    const actual = crlf.packages[engine];
    assert.deepEqual([...actual.files.keys()], [...expected.files.keys()]);
    const differing = [...expected.files.keys()].filter((name) => !actual.files.get(name).equals(expected.files.get(name)));
    assert.deepEqual(differing, [], `${engine}: packaged files differ between LF and CRLF sources`);
    assert.ok(actual.zip.equals(expected.zip), `${engine}: zips differ between LF and CRLF sources`);
    assert.ok(!actual.files.get("ambient.js").includes("\r\n"), "ambient.js is packaged with LF");
    // A PNG signature contains CRLF, so images must be copied untouched.
    assert.ok(
      actual.files.get("icons/icon-128.png").equals(fs.readFileSync(path.join(ROOT, "extension", "icons", "icon-128.png"))),
      "images are not rewritten"
    );
  }

  assert.deepEqual(lf.warnings, [], "no warning for an LF checkout");
  assert.equal(crlf.warnings.length, 1, "one warning line for a CRLF checkout");
  const converted = [...lf.packages.chrome.files.keys()].filter((name) => /\.(js|html|css)$/.test(name) && name !== "blocklist.js");
  const engineModules = build.ENGINE_MODULES.length;
  assert.match(crlf.warnings[0], new RegExp(`\\b${converted.length + engineModules} `));
});
