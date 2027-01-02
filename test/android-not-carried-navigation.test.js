"use strict";
/**
 * Android: the not-carried line of an import that was shown live is still owed to
 * the page that the import reloads. Which load that is comes from the navigation
 * type: "reload" says it once, anything else settles the mark silently, and a
 * WebView without the Navigation Timing API says it once.
 *
 * Real index.html + theme.js + app.js in the shared vm harness.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const result = { action: "importSettings", ok: true, count: 3, notCarried: ["theme"], id: "5-1" };
const TEXT = H.MESSAGES.importNotCarriedTheme.message;

/** nav: a navigation type, "live" (nothing to read back), or null (no API). */
async function load(marks, nav) {
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: H.appBridge({ stored: { androidWelcomed: true } }).fitshield });
  const listeners = [];
  page.sb.addEventListener = (type, fn) => { if (type === "fitshield:native-result") listeners.push(fn); };
  page.sb.localStorage = {
    getItem: (k) => (marks.has(k) ? marks.get(k) : null),
    setItem: (k, v) => { marks.set(k, String(v)); },
    removeItem: (k) => { marks.delete(k); }
  };
  if (nav) page.sb.performance.getEntriesByType = () => [{ type: nav }];
  page.sb.Android = { lastResult: () => (nav === "live" ? "" : JSON.stringify(result)), resultListenerReady() {} };
  for (const f of ["languages.js", "theme.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(H.WEB, f), "utf8"), page.sb, { filename: f });
  }
  await page.settle(20);
  return {
    text: () => page.$("nativeToast").textContent || "",
    fire: async () => { listeners.forEach((fn) => fn({ detail: result })); await page.settle(); }
  };
}

async function shownLive() {
  const marks = new Map();
  const page = await load(marks, "live");
  await page.fire();
  assert.equal(page.text(), TEXT, "premise: shown live");
  return marks;
}

test("the reload says it once, then never", async () => {
  const marks = await shownLive();
  assert.equal((await load(marks, "reload")).text(), TEXT);
  assert.equal((await load(marks, "reload")).text(), "");
});

test("a non-reload load is silent and settles the mark", async () => {
  const marks = await shownLive();
  assert.equal((await load(marks, "navigate")).text(), "");
  assert.equal((await load(marks, "reload")).text(), "");
});

test("no Navigation Timing API: says it once", async () => {
  const marks = await shownLive();
  assert.equal((await load(marks, null)).text(), TEXT);
  assert.equal((await load(marks, null)).text(), "");
});
