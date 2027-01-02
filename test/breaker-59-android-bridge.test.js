"use strict";
// The real android-shim.js over a native bridge that answers junk or throws,
// driving the real app page. The page must load without an unhandled rejection.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const path = require("node:path");
const { loadPage, read, WEB } = require("./helpers/android-ui-harness");

const JUNK = ["", "null", "0", "[]", "{}", "{", "\"x\"", "true", "1e999", "[null,1,{\"displayName\":5}]", "{\"ok\":false}", "undefined"];
const METHODS = ["storageGet", "storageGetMany", "storageSet", "storageSetChecked", "storageRemove", "storageKeys", "lastResult",
  "blockableApps", "exportSettings", "importSettings", "getVersion", "getUiLanguage", "sdkInt"];

test("seeded junk native replies never break the app page", async () => {
  const rejected = [];
  const onRejection = (reason) => rejected.push(String((reason && reason.stack) || reason));
  process.on("unhandledRejection", onRejection);
  try {
    for (let seed = 1; seed <= 120; seed += 1) {
      let s = seed * 7919;
      const rand = () => (s = (s * 48271) % 2147483647) / 2147483647;
      const reply = () => JUNK[Math.floor(rand() * JUNK.length)];
      const Android = {};
      METHODS.forEach((name) => { Android[name] = () => reply(); });
      ["accessibilityEnabled", "overlayEnabled", "accessibilityConsentGiven", "installedFromPlayStore"].forEach((name) => {
        Android[name] = () => rand() < 0.5;
      });
      Android.appPackageCount = () => Math.floor(rand() * 3);
      const sandbox = { Android, Promise, fetch: async () => ({ json: async () => ({ recipes: [], quickAlternatives: [] }) }) };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(read(path.join(WEB, "android-shim.js")), sandbox);
      const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield: sandbox.fitshield });
      await page.settle();
      await page.advance(4100);
      assert.ok(page.$("statusText").textContent, `seed ${seed}: no status line`);
      assert.deepEqual(rejected, [], `seed ${seed}`);
    }
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
