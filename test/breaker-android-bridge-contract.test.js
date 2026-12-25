"use strict";
/**
 * Breaker lane: the Android WebView page <-> Kotlin bridge contract.
 *
 * SOURCE-LEVEL ANALYSIS TEST. Nothing here runs Kotlin or a WebView: it parses
 * the @JavascriptInterface surface out of WebAppBridge.kt / BlockPageBridge.kt
 * and the call sites out of android-shim.js / app.js / block.js, and checks that
 * the two sides still agree. (Behaviour of the page against a stubbed bridge is
 * covered by android-bridge-results.test.js and android-ui-behaviour.test.js;
 * behaviour of the Kotlin logic by android.test.js through the Kotlin harness.)
 * It exists because a renamed or re-arity'd native method fails only on a device.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const read = (p) => fs.readFileSync(p, "utf8");

/** Remove // and /* *\/ comments so a method named in prose does not count. */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
}

function kotlinExports(file) {
  const src = read(path.join(JAVA, file));
  const out = new Map();
  for (const m of src.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\(([^)]*)\)\s*(?::\s*([\w?<>]+))?/g)) {
    const params = m[2].trim() ? m[2].split(",").map((p) => p.trim().split(":").map((s) => s.trim())) : [];
    out.set(m[1], { arity: params.length, types: params.map((p) => p[1]), returns: m[3] || "Unit" });
  }
  return out;
}

/** Arguments of every `<recv>.<name>(...)` call, with balanced-paren splitting. */
function callSites(src, receiverRe) {
  const calls = [];
  const re = new RegExp(`${receiverRe}\\.(\\w+)\\(`, "g");
  let m;
  while ((m = re.exec(src))) {
    let depth = 1, i = re.lastIndex, args = 0, any = false, quote = null;
    for (; i < src.length && depth > 0; i += 1) {
      const c = src[i];
      if (quote) { if (c === "\\") i += 1; else if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'" || c === "`") { quote = c; any = true; continue; }
      if (c === "(" || c === "[" || c === "{") depth += 1;
      else if (c === ")" || c === "]" || c === "}") depth -= 1;
      else if (c === "," && depth === 1) args += 1;
      else if (!/\s/.test(c)) any = true;
    }
    calls.push({ name: m[1], arity: any ? args + 1 : 0, at: src.slice(0, m.index).split("\n").length });
  }
  return calls;
}

const main = kotlinExports("WebAppBridge.kt");
const block = kotlinExports("BlockPageBridge.kt");
const shim = stripComments(read(path.join(WEB, "android-shim.js")));
const app = stripComments(read(path.join(WEB, "app.js")));

test("the parser sees the bridge (guards against a vacuous pass)", () => {
  assert.ok(main.size >= 25, `WebAppBridge exports ${main.size}`);
  assert.ok(main.has("storageGet") && main.has("exportSettings") && main.has("resultListenerReady"));
  assert.ok(block.has("storageGet") && block.has("openUrl"));
});

test("every native method the shim and app call exists on WebAppBridge with the same arity", () => {
  const calls = [...callSites(shim, "\\bA"), ...callSites(app, "\\bAndroid")];
  assert.ok(calls.length >= 30);
  const bad = [];
  for (const c of calls) {
    const native = main.get(c.name);
    if (!native) bad.push(`${c.name}() is called but WebAppBridge has no @JavascriptInterface ${c.name}`);
    else if (native.arity !== c.arity) bad.push(`${c.name}: JS passes ${c.arity}, Kotlin takes ${native.arity}`);
  }
  assert.deepEqual(bad, []);
});

test("every bridge method the shim names (even guarded ones) exists natively: no dead capability probe", () => {
  const named = new Set([...shim.matchAll(/\bA\.(\w+)/g)].map((m) => m[1]));
  const missing = [...named].filter((n) => !main.has(n));
  assert.deepEqual(missing, []);
});

/** First-argument source text of every `<recv>.<name>(...)` call (balanced), or null when it has none. */
function firstArgs(src, receiverRe, name) {
  const out = [];
  const re = new RegExp(`${receiverRe}\\.${name}\\(`, "g");
  let m;
  while ((m = re.exec(src))) {
    let depth = 1, i = re.lastIndex, quote = null;
    const start = i;
    for (; i < src.length && depth > 0; i += 1) {
      const c = src[i];
      if (quote) { if (c === "\\") i += 1; else if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(" || c === "[" || c === "{") depth += 1;
      else if (c === ")" || c === "]" || c === "}") depth -= 1;
      else if (c === "," && depth === 1) break;
    }
    out.push({ arg: src.slice(start, depth === 0 ? i - 1 : i).trim(), before: src.slice(0, m.index) });
  }
  return out;
}

/** True when `arg` is certainly a boolean: a literal, !!x, Boolean(x), or an identifier declared as one earlier in the same source. */
function isRealBoolean(arg, before) {
  if (/^(true|false)$/.test(arg)) return true;
  if (/^!!\S/.test(arg) || /^Boolean\(.+\)$/.test(arg)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(arg)) {
    return new RegExp(`(?:var|let|const)\\s+(?:[^;]*,\\s*)?${arg.replace(/\$/g, "\\$")}\\s*=\\s*(?:!!|Boolean\\(|true\\b|false\\b)`).test(before);
  }
  return false;
}

const BOOLEAN_BRIDGE_METHODS = ["setKeepAlive", "setWorkoutActive"];

test("the boolean-parameter bridge methods (setKeepAlive, setWorkoutActive) are only ever handed a real boolean", () => {
  const boolFns = [...main].filter(([, v]) => v.types.includes("Boolean")).map(([k]) => k).sort();
  assert.deepEqual(boolFns, [...BOOLEAN_BRIDGE_METHODS].sort(), "a new Boolean bridge method needs coverage here");
  const files = [path.join(WEB, "android-shim.js"), path.join(WEB, "app.js")];
  for (const dir of [path.join(WEB, "workout"), path.join(ROOT, "workout")]) {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.js$/.test(e.name) ? [path.join(d, e.name)] : []));
    if (fs.existsSync(dir)) files.push(...walk(dir));
  }
  assert.ok(files.some((f) => f.endsWith("fossfit.js")), "workout/fossfit.js must be scanned");
  let seen = 0;
  const bad = [];
  for (const f of files) {
    const src = stripComments(read(f));
    for (const name of BOOLEAN_BRIDGE_METHODS) {
      // Raw native receivers only (A / Android). Page code calling the shim wrapper is covered by the shim's own !!on.
      for (const c of firstArgs(src, "\\b(?:A|Android)", name)) {
        seen += 1;
        if (!isRealBoolean(c.arg, c.before)) bad.push(`${path.relative(ROOT, f)}: ${name}(${c.arg}) is not a real boolean`);
      }
    }
  }
  assert.ok(seen >= 2, "expected the shim's setKeepAlive and fossfit's setWorkoutActive call sites");
  assert.deepEqual(bad, []);
  assert.match(shim, /A\.setKeepAlive\(!!on\)/, "setKeepAlive must be passed !!on, not a string");
});

test("boolean-argument guard rejects strings and unproven identifiers (self-check)", () => {
  const bad = (code) => firstArgs(code, "\\bA", "setWorkoutActive").some((c) => !isRealBoolean(c.arg, c.before));
  assert.equal(bad("A.setWorkoutActive(\"true\")"), true);
  assert.equal(bad("A.setWorkoutActive(x)"), true);
  assert.equal(bad("A.setWorkoutActive(String(on))"), true);
  assert.equal(bad("var on = !!a; A.setWorkoutActive(on)"), false);
  assert.equal(bad("A.setWorkoutActive(!!a)"), false);
  assert.equal(bad("A.setWorkoutActive(false)"), false);
});

test("String parameters on the bridge are an allowlist, each with a reason", () => {
  // A String crosses the WebView bridge as-is (no coercion surprises), but every one is page-controlled input.
  const allowed = {
    storageGet: "key name", storageGetMany: "JSON array of key names", storageSet: "key, value", storageSetChecked: "key, value",
    storageRemove: "key name", openUrl: "https URL, re-validated natively (blocked_url)",
    exportSettings: "backup passphrase: empty means plaintext; else validated (passphraseEmpty/passphraseInvalid) then used once, never stored or logged",
    importWithPassphrase: "passphrase for the held encrypted backup: used once off the main thread, never stored or logged"
  };
  const withString = [...main].filter(([, v]) => v.types.includes("String")).map(([k]) => k);
  assert.deepEqual(withString.sort(), Object.keys(allowed).sort(), "a new String-taking bridge method needs an entry with a reason");
  for (const n of ["exportSettings", "importWithPassphrase"]) assert.ok(main.get(n) && main.get(n).types[0] === "String", n);
  // The passphrase must never be logged by any Kotlin source.
  for (const f of fs.readdirSync(JAVA).filter((x) => x.endsWith(".kt"))) {
    const src = stripComments(read(path.join(JAVA, f)));
    assert.doesNotMatch(src, /Log\.\w\([^\n]*passphrase/i, f + " must not log a passphrase");
  }
});

test("the encrypted-backup bridge methods exist with the contracted shapes", () => {
  assert.equal(main.get("importSettings").arity, 0);
  assert.equal(main.get("cancelImport").arity, 0);
  assert.equal(main.get("importWithPassphrase").arity, 1);
  assert.equal(main.get("exportSettings").arity, 1);
});

test("the block screen only reaches natives its reduced bridge exports (or guards the call)", () => {
  // The block page loads android-shim.js too, so any UNGUARDED A.x the shim makes at load or in a
  // function the block page uses must exist on BlockPageBridge. The block page's own scripts:
  const blockPageCalls = new Set();
  for (const f of ["block.js", "theme.js", "i18n.js", "recipes.js"]) {
    callSites(stripComments(read(path.join(WEB, f))), "\\bAndroid").forEach((c) => blockPageCalls.add(c.name));
  }
  assert.deepEqual([...blockPageCalls].filter((n) => !block.has(n)), []);
  // The storage trio the shim uses for every read/write must exist on the reduced bridge.
  ["storageGet", "storageGetMany", "storageKeys", "storageSet", "getVersion", "getUiLanguage", "openUrl"]
    .forEach((n) => assert.ok(block.has(n), `BlockPageBridge lacks ${n}`));
  // And the shim's preference for storageSetChecked must be a feature test, since the block bridge may not have it.
  if (!block.has("storageSetChecked")) {
    assert.match(shim, /A\.storageSetChecked\s*\?\s*A\.storageSetChecked\(/, "shim must fall back to storageSet when storageSetChecked is absent");
  }
});

test("AndroidBlock: every method block.js calls exists on the BlockBridge in BlockActivity", () => {
  const src = read(path.join(JAVA, "BlockActivity.kt"));
  const exported = new Map();
  for (const m of src.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\(([^)]*)\)/g)) {
    exported.set(m[1], m[2].trim() ? m[2].split(",").length : 0);
  }
  const js = stripComments(read(path.join(WEB, "block.js")));
  const used = callSites(js, "\\bAB");
  assert.ok(used.length >= 2, "block.js should call AB.getInfo / AB.unlock");
  const bad = used.filter((c) => exported.get(c.name) !== c.arity).map((c) => `${c.name}(${c.arity}) vs Kotlin ${exported.get(c.name)}`);
  assert.deepEqual(bad, []);
});

test("every failure reason Kotlin can report has page text, and the page handles a malformed or missing result", () => {
  const sources = fs.readdirSync(JAVA).filter((f) => f.endsWith(".kt")).map((f) => stripComments(read(path.join(JAVA, f))));
  const reasons = new Set();
  for (const s of sources) {
    for (const m of s.matchAll(/"reason\\?":\\?"([a-z_]+)/g)) reasons.add(m[1]);
    for (const m of s.matchAll(/reportResult\(\s*"\w+"\s*,\s*(?:true|false)\s*,\s*"([a-z_]+)"/g)) reasons.add(m[1]);
  }
  reasons.delete("cancelled"); // the page deliberately shows nothing for a user backing out
  assert.ok(reasons.size >= 4, [...reasons].join(","));
  const failureTable = app.slice(app.indexOf("const NATIVE_FAILURES"), app.indexOf("let toastTimer"));
  const unhandled = [...reasons].filter((r) => !new RegExp(`\\b${r}\\s*:`).test(failureTable));
  assert.deepEqual(unhandled, [], "a Kotlin failure reason has no entry in app.js NATIVE_FAILURES");
  // The text table keys must all resolve to an en message (key position 0 of each entry).
  const en = JSON.parse(read(path.join(ROOT, "extension", "_locales", "en", "messages.json")));
  for (const m of failureTable.matchAll(/(\w+):\s*\["(\w+)"/g)) {
    // Some of these keys are English-fallback only by design (tr(key, fallback)); require at least a non-empty fallback.
    const fallback = new RegExp(`${m[2]}"\\s*,\\s*"[^"]+`);
    assert.ok(en[m[2]] || fallback.test(failureTable), `${m[1]} -> ${m[2]} has neither a catalog message nor a fallback`);
  }
});

test("shim: the result of a native call that returns JSON is parsed defensively", () => {
  // storageSetChecked/exportSettings/importSettings return JSON strings; a non-JSON or throwing return must reject, not crash.
  const checked = main.get("storageSetChecked");
  assert.equal(checked.returns, "String");
  assert.match(shim, /try\s*\{[\s\S]{0,400}JSON\.parse/, "shim parses native JSON inside try/catch");
});
