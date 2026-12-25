"use strict";
/**
 * Breaker round 19: Firefox paths and browser packaging.
 *
 * Everything is staged with build.js's own copyInto/zipDir into a temp folder under
 * the repo's ignored `.local/`; the validators (which can launch a browser) are never
 * run, and no browser is launched. Defects are `todo` tests asserting the CORRECT
 * behaviour; invariants that hold are plain tests.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const build = require("../build.js");
const { loadBackground } = require("./helpers/background-harness.js");

const SCRATCH = path.join(ROOT, ".local", `breaker19-${process.pid}`);
const base = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(path.relative(dir === SCRATCH ? dir : dir, full));
  }
  return out;
}
const listStage = (dir) => {
  const out = [];
  (function rec(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) rec(f);
      else out.push(path.relative(dir, f).split(path.sep).join("/"));
    }
  })(dir);
  return out.sort();
};

function stage(name, derive) {
  const dir = path.join(SCRATCH, name);
  fs.rmSync(dir, { recursive: true, force: true });
  build.copyInto(dir);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(derive(base), null, 2) + "\n");
  return dir;
}

let chromeDir;
let firefoxDir;
test.before(() => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  chromeDir = stage("chrome", build.chromeManifest);
  firefoxDir = stage("firefox", build.firefoxManifest);
});
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const manifestOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

// ---- manifests -------------------------------------------------------------------

test("both manifests carry exactly the three permissions and no optional ones", () => {
  for (const dir of [chromeDir, firefoxDir]) {
    const m = manifestOf(dir);
    assert.deepEqual([...m.permissions].sort(), ["alarms", "declarativeNetRequest", "storage"]);
    assert.equal(m.optional_permissions, undefined);
    assert.equal(m.optional_host_permissions, undefined);
    assert.equal(m.manifest_version, 3);
  }
});

test("the Chrome manifest has no Firefox-only keys; the Firefox one has a stable id and a min version that covers data_collection_permissions", () => {
  const c = manifestOf(chromeDir);
  const f = manifestOf(firefoxDir);
  assert.equal(c.browser_specific_settings, undefined);
  assert.equal(c.background.scripts, undefined);
  assert.equal(f.browser_specific_settings.gecko.id, "fitshield@usha.dev");
  // data_collection_permissions needs desktop 140 / Android 142.
  assert.ok(parseFloat(f.browser_specific_settings.gecko.strict_min_version) >= 140);
  assert.ok(parseFloat(f.browser_specific_settings.gecko_android.strict_min_version) >= 142);
  assert.deepEqual(f.browser_specific_settings.gecko.data_collection_permissions.required, ["none"]);
  // The two manifests differ only in the documented keys.
  const strip = (m) => { const x = JSON.parse(JSON.stringify(m)); delete x.browser_specific_settings; delete x.background.scripts; return x; };
  assert.deepEqual(strip(f), strip(c));
});

test("every file a manifest names is in the staged package, and default_locale ships", () => {
  for (const dir of [chromeDir, firefoxDir]) {
    const m = manifestOf(dir);
    const names = new Set(listStage(dir));
    const refs = [
      ...Object.values(m.icons), ...Object.values(m.action.default_icon),
      m.action.default_popup, m.options_ui.page, m.background.service_worker,
      ...(m.background.scripts || []),
      ...m.web_accessible_resources.flatMap((r) => r.resources)
    ];
    for (const ref of refs) assert.ok(names.has(ref), `${path.basename(dir)}: manifest names missing file ${ref}`);
    assert.ok(names.has(`_locales/${m.default_locale}/messages.json`));
    const en = JSON.parse(read(dir, `_locales/${m.default_locale}/messages.json`));
    for (const match of JSON.stringify(m).matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)) {
      assert.ok(en[match[1]] && en[match[1]].message, `manifest key ${match[1]} missing from packaged default locale`);
    }
  }
});

test("web-accessible resources are exactly the block page", () => {
  for (const dir of [chromeDir, firefoxDir]) {
    const war = manifestOf(dir).web_accessible_resources;
    assert.equal(war.length, 1);
    assert.deepEqual(war[0].resources, ["warning.html"]);
    assert.equal(war[0].use_dynamic_url, undefined);
  }
});

test("the extension-page CSP has no eval, no wasm, no remote source and no wildcard", () => {
  for (const dir of [chromeDir, firefoxDir]) {
    const csp = manifestOf(dir).content_security_policy.extension_pages;
    assert.doesNotMatch(csp, /unsafe-eval|wasm-unsafe-eval|https?:|\bwss?:|\*|unsafe-hashes/);
    const directives = Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]));
    assert.deepEqual(directives["script-src"], ["'self'"]);
    assert.deepEqual(directives["connect-src"], ["'self'"]);
    assert.ok(!("default-src" in directives) || !directives["default-src"].some((v) => /^https?:/.test(v)));
  }
});

test("the Firefox event-page script list loads the engine before background.js and each entry is packaged", () => {
  const f = manifestOf(firefoxDir);
  const names = new Set(listStage(firefoxDir));
  assert.equal(f.background.scripts.at(-1), "background.js");
  for (const s of f.background.scripts) assert.ok(names.has(s), s);
  assert.ok(f.background.scripts.indexOf("blocklist.js") < f.background.scripts.indexOf("fitshield-core.js"));
});

// ---- package contents ------------------------------------------------------------

test("no dev, test, doc, map, hidden or OS-junk file is shipped in either package", () => {
  const allowed = /\.(js|html|css|json|png)$/;
  for (const dir of [chromeDir, firefoxDir]) {
    for (const rel of listStage(dir)) {
      assert.match(rel, allowed, `unexpected file type shipped: ${rel}`);
      assert.doesNotMatch(rel, /(^|\/)\.|\.map$|\.test\.|(^|\/)(test|tests|docs|tools|node_modules|android|site)\//i, `dev file shipped: ${rel}`);
    }
    assert.ok(!listStage(dir).some((r) => r.startsWith("data/android/") || r.startsWith("data/generated/")));
  }
});

test("both packages stage the identical file set and differ only in manifest.json", () => {
  const a = listStage(chromeDir);
  const b = listStage(firefoxDir);
  assert.deepEqual(a, b);
  for (const rel of a.filter((r) => r !== "manifest.json")) {
    assert.ok(fs.readFileSync(path.join(chromeDir, rel)).equals(fs.readFileSync(path.join(firefoxDir, rel))), rel);
  }
});

test("every packaged script is loaded by a page, the event page or an importScripts call (no dead weight)", () => {
  const names = listStage(firefoxDir);
  const pages = names.filter((n) => n.endsWith(".html")).map((n) => read(firefoxDir, n)).join("\n");
  const worker = read(firefoxDir, "background.js");
  const f = manifestOf(firefoxDir);
  const referenced = (js) => pages.includes(`src="${js}"`) || f.background.scripts.includes(js) || worker.includes(`importScripts("${js}")`);
  for (const js of names.filter((n) => /^[^/]+\.js$/.test(n))) assert.ok(referenced(js), `${js} is shipped but never loaded`);
});

test("every i18n key a packaged page or script names resolves in the packaged default catalog", () => {
  const en = JSON.parse(read(firefoxDir, "_locales/en/messages.json"));
  const missing = [];
  for (const rel of listStage(firefoxDir).filter((n) => /^[^/]+\.(html|js)$/.test(n) && n !== "blocklist.js")) {
    const text = read(firefoxDir, rel).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    for (const m of text.matchAll(/data-i18n[a-z-]*="([A-Za-z0-9_]+)"/g)) if (!en[m[1]]) missing.push(`${rel}:${m[1]}`);
    for (const m of text.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) if (!en[m[1]]) missing.push(`${rel}:${m[1]}`);
    for (const m of text.matchAll(/\b(?:getMessage|tr)\(\s*["']([A-Za-z0-9_]+)["']/g)) if (!en[m[1]]) missing.push(`${rel}:${m[1]}`);
  }
  assert.deepEqual(missing, []);
});

test("every packaged locale parses, has only keys the default has, and every locale folder is a valid id", () => {
  const en = JSON.parse(read(firefoxDir, "_locales/en/messages.json"));
  const locales = fs.readdirSync(path.join(firefoxDir, "_locales"));
  assert.ok(locales.includes("en") && locales.length >= 80);
  for (const l of locales) {
    assert.match(l, /^[a-z]{2,3}(_[A-Za-z0-9]{2,4})?$/, l);
    const j = JSON.parse(read(firefoxDir, `_locales/${l}/messages.json`));
    for (const [k, v] of Object.entries(j)) {
      assert.ok(k in en, `${l}:${k}`);
      assert.equal(typeof v.message, "string", `${l}:${k}`);
    }
  }
});

test("source files that ship are LF only (a CRLF checkout would change the zip bytes)", () => {
  for (const rel of listStage(firefoxDir).filter((n) => /\.(js|html|css|json)$/.test(n))) {
    assert.ok(!read(firefoxDir, rel).includes("\r"), `${rel} contains CR`);
  }
});

// ---- zip + reproducibility -------------------------------------------------------

function readZip(file) {
  const buf = fs.readFileSync(file);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString("utf8");
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const body = buf.slice(off + 30 + lnlen + lxlen, off + 30 + lnlen + lxlen + csize);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    assert.equal(data.length, usize, name);
    entries.set(name, { data, crc });
    p += 46 + nlen;
  }
  return entries;
}

test("each zip round-trips the staged tree: forward slashes, manifest at the root, no duplicates, CRCs good", () => {
  for (const dir of [chromeDir, firefoxDir]) {
    const out = path.join(SCRATCH, `${path.basename(dir)}.zip`);
    build.zipDir(dir, out);
    const zip = readZip(out);
    assert.deepEqual([...zip.keys()].sort(), listStage(dir));
    assert.ok(zip.has("manifest.json"));
    for (const name of zip.keys()) assert.doesNotMatch(name, /\\|^\/|\.\.\//);
    for (const [name, e] of zip) {
      assert.ok(e.data.equals(fs.readFileSync(path.join(dir, name))), name);
      assert.equal(zlib.crc32 ? zlib.crc32(e.data) : e.crc, e.crc, name);
    }
  }
});

test("staging and zipping twice gives byte-identical zips, in any timezone, with a hostile SOURCE_DATE_EPOCH", () => {
  const script = `
    const build = require(${JSON.stringify(path.join(ROOT, "build.js"))});
    const fs = require("fs"), path = require("path");
    const [out, tag] = process.argv.slice(1);
    const base = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(ROOT, "extension", "manifest.json"))}, "utf8"));
    const dir = path.join(out, tag);
    build.copyInto(dir);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(build.firefoxManifest(base), null, 2) + "\\n");
    build.zipDir(dir, path.join(out, tag + ".zip"));
  `;
  const run = (tag, env) => {
    const r = spawnSync(process.execPath, ["-e", script, SCRATCH, tag], { env: { ...process.env, ...env }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(path.join(SCRATCH, `${tag}.zip`));
  };
  const a = run("r1", { TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "" });
  const b = run("r2", { TZ: "America/Los_Angeles", SOURCE_DATE_EPOCH: "not-a-number" });
  const c = run("r3", { TZ: "UTC", SOURCE_DATE_EPOCH: "-5" });
  assert.ok(a.equals(b), "zips differ between timezones / empty vs NaN epoch");
  assert.ok(a.equals(c), "zips differ with a negative epoch");
  // The in-process Firefox stage matches the child-process one.
  build.zipDir(firefoxDir, path.join(SCRATCH, "inproc.zip"));
  assert.ok(a.equals(fs.readFileSync(path.join(SCRATCH, "inproc.zip"))));
});

// ---- network and code-origin assumptions -----------------------------------------

test("no shipped script or page performs a network call: every fetch targets runtime.getURL, nothing else opens a channel", () => {
  const offenders = [];
  for (const rel of listStage(firefoxDir).filter((n) => /\.(js|html|css)$/.test(n))) {
    const lines = read(firefoxDir, rel).split("\n");
    lines.forEach((line, i) => {
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*/, "");
      if (/\bfetch\(/.test(code) && !/getURL\(/.test(code)) offenders.push(`${rel}:${i + 1} fetch without getURL`);
      if (/\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|sendBeacon|\bimport\(\s*["'`]https?|importScripts\(\s*["'`]https?|document\.write|\beval\(|new Function\(/.test(code)) offenders.push(`${rel}:${i + 1} ${code.trim().slice(0, 80)}`);
      if (/@import|url\(\s*["']?https?:|sourceMappingURL/.test(code)) offenders.push(`${rel}:${i + 1} remote css/map`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("pages load nothing remote: only user-click anchors may point at https", () => {
  for (const rel of listStage(firefoxDir).filter((n) => n.endsWith(".html"))) {
    const html = read(firefoxDir, rel);
    for (const tag of html.match(/<[a-z][^>]*>/gi) || []) {
      const name = /^<([a-z0-9]+)/i.exec(tag)[1].toLowerCase();
      if (name === "a") {
        // Opens in a new tab, never in the extension page, and never leaks the opener.
        if (/href="https?:/.test(tag)) assert.match(tag, /rel="noopener noreferrer"/, `${rel}: ${tag}`);
        continue;
      }
      assert.doesNotMatch(tag, /\b(src|href|action|poster|srcset|data)="\s*(https?:|\/\/)/i, `${rel}: remote reference in ${tag}`);
    }
    assert.doesNotMatch(html, /<meta[^>]+http-equiv="refresh"/i);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>\s*[^<\s]/i, `${rel} has an inline script (blocked by the CSP)`);
  }
});

test("worker code does not hard-code a chrome-extension: origin; the sender check derives it from runtime.getURL", () => {
  const code = read(firefoxDir, "background.js").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  assert.doesNotMatch(code, /chrome-extension:|moz-extension:/);
  for (const rel of listStage(firefoxDir).filter((n) => /^[^/]+\.js$/.test(n) && n !== "blocklist.js")) {
    const c = read(firefoxDir, rel).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(c, /["'`]chrome-extension:|["'`]moz-extension:/, rel);
  }
});

// ---- Firefox worker behaviour ----------------------------------------------------

const MOZ = "moz-extension://5b1c8a40-0000-4000-8000-0123456789ab/";

test("with a moz-extension origin the redirect carries the token and the block page is accepted; a forged page is refused", async () => {
  const bg = loadBackground({ customSites: [{ domain: "moz.fixture.test", enabled: true }] });
  bg.evalIn(`(() => { const real = chrome.runtime.getURL; chrome.runtime.getURL = (p) => (p === "" || p === "warning.html" ? ${JSON.stringify(MOZ)} + p : real(p)); })()`);
  await bg.context.queueRefreshBlockingState();
  const rule = bg.rules().find((r) => r.action.redirect.url.includes("custom-moz-fixture-test"));
  assert.ok(rule.action.redirect.url.startsWith(`${MOZ}warning.html?site=`), rule.action.redirect.url);
  const url = rule.action.redirect.url.replace(/&?$/, "");
  const ok = await bg.messageFrom({ type: "recordLeft", site: "custom-moz-fixture-test" }, { url, frameId: 0 });
  assert.notEqual(ok && ok.reason, "staleSurface");
  assert.doesNotMatch(String(ok && ok.error), /Refused/);
  const chromeForged = await bg.messageFrom({ type: "recordLeft", site: "custom-moz-fixture-test" }, { url: "chrome-extension://test/warning.html?site=x&k=" + (await bg.evalIn("ensureBlockPageToken()")), frameId: 0 });
  assert.match(String(chromeForged && chromeForged.error), /Refused/);
  const web = await bg.messageFrom({ type: "grantPass", site: "x" }, { url: "https://evil.example/", frameId: 0 });
  assert.match(String(web && web.error), /Refused/);
  const lookalike = await bg.messageFrom({ type: "getDiagnostics" }, { url: MOZ.replace("5b1c", "5b1d") + "diagnostics.html", frameId: 0 });
  assert.match(String(lookalike && lookalike.error), /Refused/);
});

test("without chrome.storage.session (older or restricted Firefox) blocking still installs and the block page still works", async () => {
  const bg = loadBackground({ customSites: [{ domain: "nosession.fixture.test", enabled: true }] });
  bg.evalIn("chrome.storage.session = undefined");
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 2000);
  const sample = bg.rules().find((r) => r.action.redirect.url.includes("nosession"));
  assert.match(sample.action.redirect.url, /[?&]k=[0-9a-f]{32}/);
  const reply = await bg.message({ type: "recordLeft", site: "custom-nosession-fixture-test" });
  assert.doesNotMatch(String(reply && reply.error), /Refused|out of date/);
});

test("every dynamic rule uses only condition and action keys Firefox's DNR schema accepts", async () => {
  const bg = loadBackground({ customSites: [{ domain: "keys.fixture.test", enabled: true }] });
  await bg.context.queueRefreshBlockingState();
  const condKeys = new Set(["urlFilter", "regexFilter", "isUrlFilterCaseSensitive", "initiatorDomains", "excludedInitiatorDomains", "requestDomains", "excludedRequestDomains", "resourceTypes", "excludedResourceTypes", "requestMethods", "excludedRequestMethods", "domainType", "tabIds", "excludedTabIds"]);
  const seen = new Set();
  for (const rule of bg.rules()) {
    Object.keys(rule.condition).forEach((k) => seen.add(k));
    assert.equal(Object.keys(rule.condition).filter((k) => !condKeys.has(k)).length, 0);
    assert.ok(Number.isInteger(rule.id) && rule.id >= 1);
    assert.equal(rule.action.type, "redirect");
    assert.equal(JSON.stringify(Object.keys(rule.action.redirect)), '["url"]');
    assert.ok(rule.condition.requestDomains.every((d) => d === d.toLowerCase() && /^[a-z0-9.-]+$/.test(d)), "ASCII lowercase domains only");
    assert.equal(JSON.stringify(rule.condition.resourceTypes), '["main_frame"]');
  }
  // tabIds is session-rule only in Firefox as in Chrome: never a dynamic-rule key.
  assert.ok(!seen.has("tabIds"));
});

test("a tab-bound pass keeps its tab scope when the browser rejects the trailing-dot twin in session rules", { todo: "breaker-19: extension/background.js:700-727 setTabPassRules has no undotted retry (updateDynamicRules does, :886-908); a rejection resolves false and the 'until I close this tab' pass becomes browser-wide" }, async () => {
  const pass = { id: "t1", preset: "tab", scope: "site", target: "kfc.com", createdAt: Date.now() - 1000, expiresAt: Date.now() + 3600000, maxDurationMs: 7200000, tabId: 1 };
  const bg = loadBackground({ passes: [pass] });
  // A browser (or version) that rejects dotted requestDomains, as the dynamic-rule path already tolerates.
  bg.evalIn(`globalThis.__sessionCalls = [];
    chrome.declarativeNetRequest.updateSessionRules = (c, cb) => {
      globalThis.__sessionCalls.push(c);
      const bad = c.addRules.some((r) => r.condition.requestDomains.some((d) => d.endsWith(".")));
      if (bad) chrome.runtime.lastError = { message: "Error processing condition.requestDomains: invalid domain" };
      try { cb(); } finally { chrome.runtime.lastError = null; }
    }`);
  await bg.context.queueRefreshBlockingState();
  const calls = await bg.evalIn("globalThis.__sessionCalls");
  const kept = calls.some((c) => c.addRules.length === 1 && c.addRules[0].condition.requestDomains.every((d) => !d.endsWith(".")));
  assert.ok(kept, "tab pass is not retried without trailing dots: it silently widens to a browser-wide pass");
});

// ---- the shim --------------------------------------------------------------------

function loadShim(chrome) {
  const sandbox = { chrome, console, fetch: async () => ({ json: async () => ({ recipes: [] }) }) };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "extension", "browser-shim.js"), "utf8"), sandbox);
  return sandbox.fitshield;
}

test("the shim is inert outside a WebExtension and passes Firefox's promise results through unchanged", async () => {
  assert.equal(loadShim(undefined), undefined);
  const calls = [];
  const fs_ = loadShim({
    storage: { local: { get: async (k) => (calls.push(["get", k]), { enabled: false }), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { sendMessage: async () => "pong", getURL: (p) => MOZ + p, getManifest: () => ({ version: "9.9" }), onMessage: { addListener() {} } },
    i18n: { getMessage: () => "x" }
  });
  assert.equal(await fs_.blocking.isEnabled(), false);
  assert.equal(await fs_.runtime.sendMessage({}), "pong");
  assert.equal(fs_.runtime.getURL("a.html"), MOZ + "a.html");
  assert.equal(fs_.i18n.getUILanguage(), "");
  assert.equal(await fs_.version.get(), "9.9");
});

test("storage.onChanged only forwards the local area (Firefox also fires for session and managed)", () => {
  let handler;
  const s = loadShim({ storage: { local: {}, onChanged: { addListener: (f) => { handler = f; } } }, runtime: { getManifest: () => ({}) }, i18n: {} });
  const seen = [];
  s.storage.onChanged((c) => seen.push(c));
  handler({ a: 1 }, "session");
  handler({ b: 2 }, "managed");
  handler({ c: 3 }, "local");
  assert.deepEqual(seen, [{ c: 3 }]);
});

test("tabs.create handles a rejected promise instead of leaving an unhandled rejection", { todo: "breaker-19: extension/browser-shim.js:84-88 tabs.create ignores the promise Firefox returns; a rejected create (bad URL, closed window) is an unhandled rejection in the page console" }, async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const s = loadShim({
      storage: { local: {}, onChanged: { addListener() {} } }, runtime: { getManifest: () => ({}) }, i18n: {},
      tabs: { create: () => Promise.reject(new Error("Illegal URL")) }
    });
    s.tabs.create("javascript:0");
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled.map(String), []);
});

test("recipes.load survives a non-OK or non-JSON response by resolving to an empty list", { todo: "breaker-19: extension/browser-shim.js:120 recipes.load does not check response.ok and rejects on a missing or corrupt data/recipes.json; callers see a throw instead of an empty catalog" }, async () => {
  const sandbox = { chrome: { storage: { local: {}, onChanged: { addListener() {} } }, runtime: { getURL: (p) => p, getManifest: () => ({}) }, i18n: {} }, console, fetch: async () => ({ ok: false, status: 404, json: async () => { throw new SyntaxError("Unexpected token <"); } }) };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "extension", "browser-shim.js"), "utf8"), sandbox);
  let result;
  try { result = await sandbox.fitshield.recipes.load(); } catch (e) { result = e; }
  assert.deepEqual(result, []);
});
