"use strict";
/**
 * The message-based native bridge (WebViewCompat.addWebMessageListener).
 *
 * Two halves in two languages, so both are pinned here:
 *  - the shim, run against a fake `fitshieldNative` that speaks the real wire
 *    protocol ({id, method, args} -> {id, ok, result | reason});
 *  - the Kotlin method tables, checked against the @JavascriptInterface surface
 *    they replace, and the origin pinning in NativeBridge.kt.
 * The origin/frame gatekeeping itself is executed in
 * android/app/src/androidTest/.../NativeBridgeRouterTest.kt.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (p) => fs.readFileSync(p, "utf8");
const SHIM = read(path.join(ROOT, "android", "web-src", "android-shim.js"));
const plain = (v) => JSON.parse(JSON.stringify(v));

/** A fake native side that answers asynchronously like the real one. */
function makeNative(handlers, boot) {
  const log = [];
  const native = {
    log,
    onmessage: null,
    postMessage(text) {
      const req = JSON.parse(text);
      log.push(req);
      setImmediate(() => {
        const h = handlers[req.method];
        const reply = !h ? { id: req.id, ok: false, reason: "unknown_method" }
          : (() => { try { return { id: req.id, ok: true, result: h(...req.args) }; } catch (e) { return { id: req.id, ok: false, reason: "bridge_error" }; } })();
        native.onmessage({ data: JSON.stringify(reply) });
      });
    }
  };
  const ctx = { console, setTimeout, clearTimeout, JSON, Promise, Map, fitshieldNative: native, __fitshieldBoot: boot };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(SHIM, ctx);
  return { ctx, native, fs: ctx.fitshield };
}

test("messaging transport: the shim installs without any @JavascriptInterface object", () => {
  const { ctx } = makeNative({}, {});
  assert.equal(ctx.Android, undefined);
  assert.equal(ctx.fitshield.platform, "android");
});

test("messaging transport: synchronous values come from the boot object", () => {
  const { fs: f } = makeNative({}, { uiLanguage: "pt_BR", version: "1.2.3", sdkInt: 34, installedFromPlayStore: true });
  assert.equal(f.i18n.getUILanguage(), "pt_BR");
  assert.equal(f.runtime.getManifest().version, "1.2.3");
});

test("messaging transport: boot facts answer without a native round trip", async () => {
  const { fs: f, native } = makeNative({}, { version: "9", sdkInt: 30, installedFromPlayStore: false });
  assert.equal(await f.appBlocking.sdkInt(), 30);
  assert.equal(await f.appBlocking.installedFromPlayStore(), false);
  assert.equal(await f.version.get(), "9");
  assert.equal(native.log.length, 0);
});

test("messaging transport: storage round-trips, batched reads use one message, missing keys are absent", async () => {
  const store = { a: "1", b: "\"x\"", bad: "{oops" };
  const { fs: f, native } = makeNative({
    storageGetMany: (json) => JSON.stringify(Object.fromEntries(JSON.parse(json).filter((k) => k in store).map((k) => [k, store[k]]))),
    storageGet: (k) => (k in store ? store[k] : null),
    storageKeys: () => JSON.stringify(Object.keys(store)),
    storageSetChecked: (k, v) => { store[k] = v; return { action: "storageSetChecked", ok: true }; },
    storageRemove: (k) => { delete store[k]; return { action: "storageRemove", ok: true }; }
  }, {});
  assert.deepEqual(plain(await f.storage.get(["a", "b", "bad", "nope"])), { a: 1, b: "x" });
  assert.equal(native.log.filter((m) => m.method === "storageGetMany").length, 1);
  assert.deepEqual(plain(await f.storage.get({ nope: 5 })), { nope: 5 });
  await f.storage.set({ c: [1, 2] });
  assert.equal(store.c, "[1,2]");
  assert.deepEqual(plain(await f.storage.get(null)), { a: 1, b: "x", c: [1, 2] });
  await f.storage.remove("a");
  assert.ok(!("a" in store));
});

test("messaging transport: a refused write rejects with the native reason (contract preserved inside result)", async () => {
  const { fs: f } = makeNative({
    storageSetChecked: () => ({ action: "storageSetChecked", ok: false, reason: "protected_key" })
  }, {});
  await assert.rejects(f.storage.set({ appUnlocks: {} }), (e) => e.reason === "protected_key" && e.action === "storageSetChecked");
});

test("messaging transport: a native error or unknown method is bridge_error for actions and a fallback for reads", async () => {
  const { fs: f } = makeNative({ storageSetChecked: () => { throw new Error("x"); } }, {});
  await assert.rejects(f.storage.set({ k: 1 }), (e) => e.reason === "bridge_error");
  assert.equal(await f.appBlocking.accessibilityEnabled(), false);   // unknown_method -> fallback
  assert.equal(await f.appBlocking.packageCount(), 0);
});

test("messaging transport: export/import start results and the {ok:false} start failure are returned", async () => {
  const { fs: f } = makeNative({
    exportSettings: () => ({ action: "exportSettings", ok: true }),
    importSettings: () => ({ action: "importSettings", ok: false, reason: "no_activity" })
  }, {});
  assert.deepEqual(plain(await f.importExport.export()), { action: "exportSettings", ok: true });
  assert.deepEqual(plain(await f.importExport.import()), { supported: true, action: "importSettings", ok: false, reason: "no_activity" });
});

test("messaging transport: consent and settings calls are forwarded by name", async () => {
  const { fs: f, native } = makeNative({
    recordAccessibilityConsent: () => ({ ok: true }),
    accessibilityConsentGiven: () => true,
    openAccessibilitySettings: () => ({ ok: true }),
    resultListenerReady: () => null
  }, {});
  await f.appBlocking.recordConsent();
  assert.equal(await f.appBlocking.consentGiven(), true);
  await f.appBlocking.openSettings();
  await f.native.resultListenerReady();
  assert.deepEqual(native.log.map((m) => m.method),
    ["recordAccessibilityConsent", "accessibilityConsentGiven", "openAccessibilitySettings", "resultListenerReady"]);
});

test("messaging transport: AndroidBlock is provided over the same channel and never rejects", async () => {
  const { ctx, native } = makeNative({
    "block.getInfo": () => ({ brandId: "b", unlockMinutes: 5 }),
    "block.leave": () => null
  }, {});
  assert.deepEqual(plain(await ctx.AndroidBlock.getInfo()), { brandId: "b", unlockMinutes: 5 });
  await ctx.AndroidBlock.leave();
  await ctx.AndroidBlock.unlock(5);   // unknown on this fake -> swallowed
  assert.deepEqual(native.log.map((m) => m.method), ["block.getInfo", "block.leave", "block.unlock"]);
});

test("legacy fallback: with an Android object present the shim never uses messages", async () => {
  let used = false;
  const ctx = { console, JSON, Promise, Android: { storageGet: () => "5", getVersion: () => "1", getUiLanguage: () => "en" },
    fitshieldNative: { postMessage() { used = true; } } };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(SHIM, ctx);
  assert.equal(await ctx.fitshield.blocking.rulesVersion(), "1");
  assert.equal(ctx.fitshield.i18n.getUILanguage(), "en");
  assert.equal(used, false);
});

// ---- Kotlin surface ------------------------------------------------------------

function annotatedMethods(src) {
  return [...src.matchAll(/@JavascriptInterface\s+fun\s+(\w+)/g)].map((m) => m[1]);
}
function tableKeys(src) {
  return [...src.matchAll(/"([\w.]+)"\s+to\s+\{/g)].map((m) => m[1]);
}

test("kotlin: the dashboard table has a row for every legacy bridge method, and no others", () => {
  const src = read(path.join(JAVA, "WebAppBridge.kt"));
  assert.deepEqual(tableKeys(src).sort(), annotatedMethods(src).sort());
});

test("kotlin: the block screen table is exactly its reduced legacy surface plus the block actions", () => {
  const page = read(path.join(JAVA, "BlockPageBridge.kt"));
  assert.deepEqual(tableKeys(page).sort(), annotatedMethods(page).sort());
  const act = read(path.join(JAVA, "BlockActivity.kt"));
  const legacyBlock = annotatedMethods(act).map((n) => "block." + n);
  assert.deepEqual(tableKeys(act).sort(), legacyBlock.sort());
  for (const forbidden of ["storageClear", "storageRemove", "importSettings", "exportSettings", "setKeepAlive",
    "recordAccessibilityConsent", "openAccessibilitySettings"]) {
    assert.ok(!tableKeys(page).includes(forbidden), forbidden);
  }
});

test("kotlin: the listener is pinned to the single bundled origin, main frame only, and gated by feature", () => {
  const nb = read(path.join(JAVA, "NativeBridge.kt"));
  assert.match(nb, /ALLOWED_ORIGIN = "https:\/\/\$\{WebViewSecurity\.ASSET_HOST\}"/);
  assert.match(nb, /addWebMessageListener\(webView, NativeBridgeRouter\.JS_OBJECT, rules\)/);
  assert.match(nb, /sourceOrigin != ALLOWED_ORIGIN \|\| !isMainFrame/);
  assert.match(nb, /WebViewFeature\.WEB_MESSAGE_LISTENER/);
  assert.match(nb, /WebViewFeature\.DOCUMENT_START_SCRIPT/);
  assert.ok(!/"\*"/.test(nb), "no wildcard origin rule");
});

test("kotlin: both activities fall back to the legacy bridge only when the listener could not be installed", () => {
  for (const f of ["MainActivity.kt", "BlockActivity.kt"]) {
    const src = read(path.join(JAVA, f));
    assert.match(src, /NativeBridge\.install\(/, f);
    assert.match(src, /if \(nativeBridge == null\)/, f);
    const calls = [...src.matchAll(/addJavascriptInterface\(/g)].length;
    assert.ok(calls >= 1);
    // every addJavascriptInterface sits inside the fallback branch
    const idx = src.indexOf("if (nativeBridge == null)");
    assert.ok(src.indexOf("addJavascriptInterface(") > idx, f);
  }
});
