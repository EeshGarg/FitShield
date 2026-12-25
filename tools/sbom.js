#!/usr/bin/env node
"use strict";
/**
 * Deterministic CycloneDX 1.5 SBOM for FitShield, written by hand (no deps).
 *
 *   node tools/sbom.js [--out <file>]     default dist/sbom/fitshield.cdx.json
 *
 * Components: the extension (first-party; package.json must declare no npm
 * dependencies), every Gradle plugin and library declared in the Android build
 * files, the Gradle wrapper, the bundled data and the brand assets. Licences
 * come only from the repo's own licence files and package.json. Third-party
 * Android libraries have no licence stated in the repo, so none is recorded
 * and the component says so. No timestamp-of-now, no random ids: the serial
 * number is a UUID-shaped value derived from the content hash, and
 * metadata.timestamp is the last commit date when git can tell, else omitted.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const NOT_RECORDED = "licence: not recorded in repo";

function sha256(s) { return crypto.createHash("sha256").update(s).digest("hex"); }

/** Gradle declarations, parsed from source text. */
function parseGradle(rel) {
  const text = read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const out = { libs: [], plugins: [] };
  let m;
  const lib = /^\s*(\w+)\s+['"]([\w.\-]+):([\w.\-]+):([\w.\-]+)['"]/gm;
  while ((m = lib.exec(text))) {
    out.libs.push({ file: rel, configuration: m[1], group: m[2], name: m[3], version: m[4] });
  }
  const plug = /^\s*id\s+['"]([\w.\-]+)['"](?:\s+version\s+['"]([\w.\-]+)['"])?/gm;
  while ((m = plug.exec(text))) out.plugins.push({ file: rel, id: m[1], version: m[2] || null });
  return out;
}

function packageJson() { return JSON.parse(read("package.json")); }

function gitDate() {
  try {
    const s = execFileSync("git", ["log", "-1", "--format=%cI"], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] })
      .toString().trim();
    return /^\d{4}-\d\d-\d\dT/.test(s) ? new Date(s).toISOString() : null;
  } catch (_) { return null; }
}

function build() {
  const pkg = packageJson();
  for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (pkg[k] && Object.keys(pkg[k]).length) {
      throw new Error("package.json declares " + k + "; FitShield ships zero npm dependencies");
    }
  }
  const gradleFiles = ["android/app/build.gradle", "android/build.gradle", "android/logic/build.gradle", "android/settings.gradle"];
  const parsed = gradleFiles.map(parseGradle);
  const rootVersions = {};
  for (const p of parsed) for (const pl of p.plugins) if (pl.version) rootVersions[pl.id] = pl.version;

  const components = [];
  const seen = new Map();
  const add = (c, where) => {
    const key = c["bom-ref"];
    if (seen.has(key)) { seen.get(key).properties.push({ name: "fitshield:declared-in", value: where }); return; }
    c.properties = c.properties || [];
    c.properties.push({ name: "fitshield:declared-in", value: where });
    seen.set(key, c);
    components.push(c);
  };

  const fsLicence = [{ license: { id: pkg.license } }];
  add({
    type: "application", "bom-ref": "fitshield-extension", name: "fitshield-extension", version: pkg.version,
    description: "FitShield browser extension (MV3), first-party; zero npm runtime or dev dependencies",
    licenses: fsLicence, properties: [{ name: "fitshield:licence-source", value: "package.json license; LICENSE" }],
  }, "package.json");
  add({
    type: "application", "bom-ref": "fitshield-android", name: "fitshield-android", version: pkg.version,
    description: "FitShield Android app, first-party",
    licenses: fsLicence, properties: [{ name: "fitshield:licence-source", value: "package.json license; LICENSE" }],
  }, "android/app/build.gradle");

  const thirdParty = (group, name, version, kind, where) => ({
    type: "library", "bom-ref": "pkg:maven/" + group + "/" + name + "@" + version,
    group, name, version, purl: "pkg:maven/" + group + "/" + name + "@" + version,
    description: kind + "; " + NOT_RECORDED,
    properties: [{ name: "fitshield:kind", value: kind }, { name: "fitshield:licence", value: NOT_RECORDED }],
  });

  for (const p of parsed) {
    for (const l of p.libs) add(thirdParty(l.group, l.name, l.version, "gradle-library:" + l.configuration), l.file);
    for (const pl of p.plugins) {
      const version = pl.version || rootVersions[pl.id];
      if (!version) throw new Error(pl.file + ": plugin " + pl.id + " has no version in any build file");
      add(thirdParty(pl.id, pl.id + ".gradle.plugin", version, "gradle-plugin"), pl.file);
    }
  }

  const wrapper = read("android/gradle/wrapper/gradle-wrapper.properties");
  const url = (wrapper.match(/^distributionUrl=(.*)$/m) || [])[1];
  const gv = url && url.match(/gradle-([\d.]+(?:-[\w.]+)?)-(?:bin|all)\.zip/);
  if (!gv) throw new Error("cannot read the Gradle version from gradle-wrapper.properties");
  const sum = (wrapper.match(/^distributionSha256Sum=([0-9a-fA-F]{64})\s*$/m) || [])[1];
  add({
    type: "application", "bom-ref": "gradle-wrapper", name: "gradle", version: gv[1],
    description: "Gradle distribution pinned by the wrapper; " + NOT_RECORDED,
    ...(sum ? { hashes: [{ alg: "SHA-256", content: sum.toLowerCase() }] } : {}),
    properties: [{ name: "fitshield:licence", value: NOT_RECORDED }],
  }, "android/gradle/wrapper/gradle-wrapper.properties");

  const refLic = (id) => [{ license: { name: id } }];
  add({
    type: "data", "bom-ref": "fitshield-data", name: "fitshield-data", version: pkg.version,
    description: "Curated blocklists, recipes and Android package maps (data/**)",
    licenses: refLic("LicenseRef-FitShield-Data-License"),
    properties: [{ name: "fitshield:licence-file", value: "DATA_LICENSE.md" }],
  }, "DATA_LICENSE.md");
  add({
    type: "data", "bom-ref": "fitshield-brand", name: "fitshield-brand", version: pkg.version,
    description: "FitShield branding and visual identity assets (brand/**, icons)",
    licenses: refLic("LicenseRef-FitShield-Branding-License"),
    properties: [{ name: "fitshield:licence-file", value: "BRANDING_LICENSE.md" }],
  }, "BRANDING_LICENSE.md");

  components.sort((a, b) => (a["bom-ref"] < b["bom-ref"] ? -1 : a["bom-ref"] > b["bom-ref"] ? 1 : 0));
  for (const c of components) c.properties.sort((a, b) => (a.name + a.value < b.name + b.value ? -1 : 1));

  const dependencies = [{
    ref: "fitshield-android",
    dependsOn: components.filter((c) => c.type === "library").map((c) => c["bom-ref"]),
  }, { ref: "fitshield-extension", dependsOn: [] }];

  const inputs = components.map((c) => JSON.stringify(c)).join("\n") + sha256(read("LICENSE"));
  const h = sha256(inputs);
  const serial = "urn:uuid:" + [h.slice(0, 8), h.slice(8, 12), "4" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
  const timestamp = gitDate();
  const bom = {
    bomFormat: "CycloneDX", specVersion: "1.5", serialNumber: serial, version: 1,
    metadata: {
      ...(timestamp ? { timestamp } : {}),
      tools: { components: [{ type: "application", name: "fitshield-sbom", version: "1" }] },
      component: { type: "application", "bom-ref": "fitshield", name: "fitshield", version: pkg.version, licenses: fsLicence },
      licenses: fsLicence,
    },
    components, dependencies,
  };
  return JSON.stringify(bom, null, 2) + "\n";
}

function main() {
  const i = process.argv.indexOf("--out");
  const out = path.resolve(ROOT, i > 0 ? process.argv[i + 1] : "dist/sbom/fitshield.cdx.json");
  const text = build();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  const bom = JSON.parse(text);
  const lib = bom.components.filter((c) => c.type === "library").length;
  console.log("sbom: " + bom.components.length + " components (" + lib + " Gradle, " + (bom.components.length - lib) + " other) -> " + path.relative(ROOT, out));
}

module.exports = { build, parseGradle, NOT_RECORDED };
if (require.main === module) main();
