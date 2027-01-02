"use strict";
/**
 * Breaker 43: a file just over the import limit must never be reported with a
 * size at or below that limit. Both pages that pick a backup file are run for
 * real; the file is refused on its size alone, so it is never read.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { MAX_BYTES } = require("../extension/backup.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const LIMIT_KB = MAX_BYTES / 1024;

// Both would round to the limit itself with Math.round.
const SIZES = [MAX_BYTES + 1, MAX_BYTES + 511];

function oversized(size, reads) {
  return { size, text: async () => { reads.push(size); return "{}"; } };
}

function assertHonest(notice) {
  const match = notice.match(/\((\d+) KB; the limit is (\d+) KB\)/);
  assert.ok(match, `no size in the notice: ${JSON.stringify(notice)}`);
  assert.equal(Number(match[2]), LIMIT_KB);
  assert.ok(Number(match[1]) > LIMIT_KB, `over the limit but shown as ${match[1]} KB`);
}

async function choose(input, file) {
  input.files = [file];
  // The two harness DOMs name their listener tables differently.
  if (input.fire) return input.fire("change");
  for (const fn of input._listeners.change || []) await fn({ target: input });
}

function welcomePage() {
  const document = makeLazyDocument(read("welcome.html"));
  document.querySelectorAll = () => [];
  document.querySelector = () => null;
  const dots = document.getElementById("dots");
  Object.defineProperty(dots, "children", { get() { return this._c || (this._c = []); }, set(v) { this._c = v; } });
  const chrome = {
    runtime: { getURL: (p) => "chrome-extension://t/" + p, getManifest: () => ({ version: "1.0" }), sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
  };
  const sandbox = {
    document, chrome, console: { log() {}, warn() {}, error() {}, info() {} },
    window: { location: { href: "" }, matchMedia: () => ({ matches: false }), addEventListener() {}, open() {}, setTimeout, clearTimeout },
    URL, URLSearchParams, Intl, TextEncoder, TextDecoder, setTimeout, clearTimeout, structuredClone
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["languages.js", "fitshield-core.js", "backup.js", "welcome.js"]) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  return document;
}

for (const size of SIZES) {
  test(`breaker-43 welcome: a ${size}-byte file is shown as larger than the limit`, async () => {
    const document = welcomePage();
    await settle();
    const reads = [];
    await choose(document.getElementById("importInput"), oversized(size, reads));
    assertHonest(document.getElementById("importNotice").textContent);
    assert.deepEqual(reads, [], "the oversized file was read");
  });

  test(`breaker-43 settings: a ${size}-byte file is shown as larger than the limit`, async () => {
    const page = renderSettings({ uiLanguage: "en" }, {});
    const input = page.document.getElementById("importSettingsInput");
    assert.ok(await waitFor(() => (input._listeners.change || []).length > 0), "premise: import wired");
    const reads = [];
    await choose(input, oversized(size, reads));
    const notice = () => page.document.getElementById("backupNotice").textContent;
    await waitFor(() => notice() !== "");
    assertHonest(notice());
    assert.deepEqual(reads, [], "the oversized file was read");
  });
}
