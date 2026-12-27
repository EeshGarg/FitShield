"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { build, NOT_RECORDED } = require("../tools/sbom");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const GRADLE = ["android/app/build.gradle", "android/build.gradle", "android/logic/build.gradle", "android/settings.gradle"];

test("sbom: two runs are byte-identical and LF-only", () => {
  const a = build(), b = build();
  assert.strictEqual(a, b);
  assert.ok(!a.includes("\r"));
  assert.ok(a.endsWith("}\n"));
});

const bom = JSON.parse(build());

test("sbom: CycloneDX 1.5 structure", () => {
  assert.strictEqual(bom.bomFormat, "CycloneDX");
  assert.strictEqual(bom.specVersion, "1.5");
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(bom.components.length > 0);
  const refs = new Set();
  for (const c of bom.components) {
    assert.ok(c.type && c.name && c.version, "component needs type, name, version: " + JSON.stringify(c));
    assert.ok(!refs.has(c["bom-ref"]), "duplicate bom-ref " + c["bom-ref"]);
    refs.add(c["bom-ref"]);
  }
  for (const d of bom.dependencies) {
    assert.ok(refs.has(d.ref));
    for (const r of d.dependsOn) assert.ok(refs.has(r), "dangling dependency " + r);
  }
});

test("sbom: the extension has zero npm dependencies", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepStrictEqual(Object.keys(pkg[k] || {}), [], k);
  }
  assert.ok(bom.components.some((c) => c["bom-ref"] === "fitshield-extension"));
  assert.ok(!bom.components.some((c) => /^pkg:npm\//.test(c.purl || "")));
});

test("sbom: every Gradle dependency and plugin in the build files is a component", () => {
  const names = new Set(bom.components.map((c) => (c.group ? c.group + ":" : "") + c.name + ":" + c.version));
  let libs = 0, plugins = 0;
  for (const f of GRADLE) {
    const text = read(f);
    for (const m of text.matchAll(/['"]([\w.-]+):([\w.-]+):([\w.-]+)['"]/g)) {
      libs++;
      assert.ok(names.has(m[1] + ":" + m[2] + ":" + m[3]), f + " missing " + m[0]);
    }
    for (const m of text.matchAll(/id\s+['"]([\w.-]+)['"]\s+version\s+['"]([\w.-]+)['"]/g)) {
      plugins++;
      assert.ok(names.has(m[1] + ":" + m[1] + ".gradle.plugin:" + m[2]), f + " missing plugin " + m[1]);
    }
    // Plugins without a version in this file must still be present (version from the root file).
    for (const m of text.matchAll(/id\s+['"]([\w.-]+)['"](?!\s+version)/g)) {
      plugins++;
      assert.ok(bom.components.some((c) => c.group === m[1]), f + " missing plugin " + m[1]);
    }
  }
  assert.ok(libs >= 3 && plugins >= 3, "parsed too little: " + libs + " libs, " + plugins + " plugins");
});

test("sbom: the Gradle wrapper version and checksum (if any) are recorded", () => {
  const w = read("android/gradle/wrapper/gradle-wrapper.properties");
  const v = w.match(/gradle-([\d.]+)-(?:bin|all)\.zip/)[1];
  const c = bom.components.find((x) => x["bom-ref"] === "gradle-wrapper");
  assert.strictEqual(c.version, v);
  const sum = w.match(/^distributionSha256Sum=([0-9a-f]{64})/mi);
  if (sum) assert.strictEqual(c.hashes[0].content, sum[1].toLowerCase());
  else assert.strictEqual(c.hashes, undefined);
});

test("sbom: no component claims a licence the repo does not state", () => {
  const dataLic = fs.existsSync(path.join(ROOT, "DATA_LICENSE.md"));
  const brandLic = fs.existsSync(path.join(ROOT, "BRANDING_LICENSE.md"));
  const pkg = JSON.parse(read("package.json"));
  assert.ok(/GNU GENERAL PUBLIC LICENSE\s+Version 3/.test(read("LICENSE")));
  for (const c of bom.components) {
    const lic = (c.licenses || []).map((l) => l.license.id || l.license.name);
    if (c.group) {
      assert.deepStrictEqual(lic, [], c["bom-ref"] + " is third party and must not claim a licence");
      assert.ok(c.description.includes(NOT_RECORDED), c["bom-ref"]);
    }
    for (const id of lic) {
      if (id === pkg.license) continue;
      if (id === "LicenseRef-FitShield-Data-License") { assert.ok(dataLic); continue; }
      if (id === "LicenseRef-FitShield-Branding-License") { assert.ok(brandLic); continue; }
      assert.fail(c["bom-ref"] + " claims unknown licence " + id);
    }
  }
  assert.deepStrictEqual(bom.components.find((c) => c["bom-ref"] === "fitshield-data").licenses[0].license.name, "LicenseRef-FitShield-Data-License");
  assert.deepStrictEqual(bom.components.find((c) => c["bom-ref"] === "fitshield-brand").licenses[0].license.name, "LicenseRef-FitShield-Branding-License");
});
