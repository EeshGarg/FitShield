"use strict";
/**
 * Portable CSV export UI on the settings page: each button downloads one CSV with the
 * right name, content type and content; a failure is announced, never silent.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const quiet = { log() {}, warn() {}, error() {}, info() {} };

async function page(store) {
  const doc = renderSettings(store, undefined);
  const g = doc.globals;
  g.TextEncoder = TextEncoder; g.TextDecoder = TextDecoder; g.Blob = Blob;
  g.console = quiet;
  const downloads = [];
  let lastBlob = null;
  const realCreate = doc.document.createElement;
  doc.document.createElement = (tag) => {
    const el = realCreate(tag);
    if (tag === "a") {
      el.click = () => downloads.push({ name: el.download, blob: lastBlob });
      el.remove = () => {};
    }
    return el;
  };
  g.URL = class extends URL {
    static createObjectURL(blob) { lastBlob = blob; return "blob:test"; }
    static revokeObjectURL() {}
  };
  await waitFor(() => doc.getById("exportCsvHistory"));
  vm.runInContext(fs.readFileSync(path.join(EXT, "backup-passphrase.js"), "utf8"), g, { filename: "backup-passphrase.js" });
  vm.runInContext(fs.readFileSync(path.join(EXT, "backup-csv.js"), "utf8"), g, { filename: "backup-csv.js" });
  doc.downloads = downloads;
  doc.click = async (id) => {
    await Promise.all((doc.getById(id)._listeners.click || []).map((fn) => fn({ preventDefault() {} })));
  };
  return doc;
}

const STORE = () => ({
  customSites: ["example.com", { domain: "b.test", enabled: false }],
  stats: { history: [{ day: "2024-01-02", blocked: 3 }] }
});

test("stats history button downloads stats-history.csv as text/csv", async () => {
  const doc = await page(STORE());
  await doc.click("exportCsvHistory");
  assert.equal(doc.downloads.length, 1);
  assert.equal(doc.downloads[0].name, "stats-history.csv");
  assert.match(doc.downloads[0].blob.type, /^text\/csv/);
  const text = await doc.downloads[0].blob.text();
  assert.match(text, /2024-01-02/);
  assert.match(doc.getById("csvExportNotice").textContent, /stats-history\.csv/);
});

test("custom sites button downloads custom-sites.csv with its rows", async () => {
  const doc = await page(STORE());
  await doc.click("exportCsvSites");
  assert.equal(doc.downloads.length, 1);
  assert.equal(doc.downloads[0].name, "custom-sites.csv");
  const text = await doc.downloads[0].blob.text();
  assert.match(text, /example\.com,true/);
  assert.match(text, /b\.test,false/);
});

test("a failed export is announced and nothing is downloaded", async () => {
  const doc = await page(STORE());
  doc.globals.FitShieldBackup.exportCsv = () => { throw new Error("boom"); };
  await doc.click("exportCsvHistory");
  assert.equal(doc.downloads.length, 0);
  const notice = doc.getById("csvExportNotice").textContent;
  assert.ok(notice.length > 0 && !/Saved/.test(notice), notice);
});

test("controls are named and the note is attached to the group", () => {
  const html = fs.readFileSync(path.join(EXT, "settings.html"), "utf8");
  assert.match(html, /id="csvExportNotice"[^>]*role="status"/);
  assert.match(html, /aria-describedby="csvExportNote"/);
  assert.match(html, /<script src="backup-csv\.js">/);
});
