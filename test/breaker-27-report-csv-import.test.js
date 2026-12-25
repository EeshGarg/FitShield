"use strict";
/**
 * Breaker round 27: settings "copy report", CSV export, and the encrypted import form.
 * `todo` tests fail on current code and name the defect; the rest are guards.
 * Seeded PRNG only; no network, no browser.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Settings page harness (report + CSV)
// ---------------------------------------------------------------------------
async function page(store, { csv = false } = {}) {
  const doc = renderSettings(store, undefined);
  const g = doc.globals;
  g.TextEncoder = TextEncoder; g.TextDecoder = TextDecoder; g.Blob = Blob; g.console = quiet;
  const log = { downloads: [], created: [], revoked: [], order: [], clip: [] };
  g.navigator.clipboard = { writeText: async (t) => { log.clip.push(t); } };
  const realCreate = doc.document.createElement;
  doc.document.createElement = (tag) => {
    const el = realCreate(tag);
    if (tag === "a") {
      el.click = () => {
        log.order.push("click");
        if (log.clickThrows) throw new Error("click blocked");
        log.downloads.push({ name: el.download, blob: log.lastBlob });
      };
      el.remove = () => { el.parentNode = null; };
    }
    return el;
  };
  g.URL = class extends URL {
    static createObjectURL(blob) {
      if (log.createThrows) throw new Error("no blob urls");
      log.lastBlob = blob; log.created.push(blob); log.order.push("create"); return "blob:test/" + log.created.length;
    }
    static revokeObjectURL(u) { log.revoked.push(u); log.order.push("revoke"); }
  };
  await waitFor(() => doc.getById("reportCopy") && doc.getById("exportCsvHistory"));
  await tick(30);
  if (csv) vm.runInContext(read("backup-csv.js"), g, { filename: "backup-csv.js" });
  doc.log = log;
  doc.click = async (id) => {
    await Promise.all((doc.getById(id)._listeners.click || []).map((fn) => fn({ preventDefault() {} })));
  };
  doc.fill = (id, v) => {
    const el = doc.getById(id);
    el.value = v;
    (el._listeners.input || []).forEach((fn) => fn({}));
  };
  doc.report = () => doc.getById("reportPreview").textContent;
  return doc;
}

// ---------------------------------------------------------------------------
// 1. Copy report
// ---------------------------------------------------------------------------
test("report never carries custom sites, stats or settings, whatever the subject", async () => {
  const store = {
    customSites: [{ domain: "secret-diner.example", enabled: true }],
    stats: { history: [{ day: "2024-01-02", interruptions: 77 }] },
    timerSeconds: 4321,
    customAlternatives: [{ title: "my private recipe name" }]
  };
  const doc = await page(store);
  doc.fill("reportType", "missing-site");
  doc.fill("reportSubject", "https://user:pw@evil.example:8443/a/b?token=SECRET#frag");
  doc.fill("reportDetails", "it broke");
  const out = doc.report();
  for (const leak of ["secret-diner", "4321", "private recipe", "SECRET", "user:pw", "8443", "frag", "77"]) {
    assert.ok(!out.includes(leak), `report leaked ${leak}: ${out}`);
  }
  assert.match(out, /evil\.example/);
});

test("report: hostile type/subject/details never throw and stay bounded", async () => {
  const doc = await page({});
  let seed = 27; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const alphabet = ["\u0000", "\n", "\r", "\u2028", "<", "'", "\"", "\\", "?", "#", "/", ":", "@", "a", "é", "\uD800", " ", "."];
  for (let i = 0; i < 300; i++) {
    let s = ""; const n = Math.floor(rnd() * 400);
    for (let j = 0; j < n; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    doc.fill("reportSubject", s);
    doc.fill("reportDetails", s + s + s + s + s + s + s + s + s + s);
    const out = doc.report();
    assert.ok(out.length < 1500, `seed 27 iteration ${i}: report ${out.length} chars`);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f]/.test(out), `control char leaked, iteration ${i}`);
  }
  for (const k of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    doc.fill("reportSubject", k);
    assert.match(doc.report(), /Subject: /);
  }
  assert.equal(Object.prototype.polluted, undefined);
});

test("report: a 1 MB details field is capped", async () => {
  const doc = await page({});
  doc.fill("reportDetails", "x".repeat(1024 * 1024));
  assert.ok(doc.report().length < 1500);
});

test("clipboard missing, rejecting or throwing synchronously is announced as a failure", async () => {
  for (const mode of ["missing", "reject", "sync-throw"]) {
    const doc = await page({});
    const nav = doc.globals.navigator;
    if (mode === "missing") delete nav.clipboard;
    if (mode === "reject") nav.clipboard.writeText = () => Promise.reject(new Error("denied"));
    if (mode === "sync-throw") nav.clipboard.writeText = () => { throw new Error("denied"); };
    await doc.click("reportCopy");
    const notice = doc.getById("reportNotice").textContent;
    assert.ok(notice.length > 0, `${mode}: silent`);
    assert.ok(!/Copied/.test(notice), `${mode}: claimed success: ${notice}`);
  }
});

test("double click copies the same text twice and announces once-consistent state", async () => {
  const doc = await page({});
  doc.fill("reportSubject", "example.com");
  await Promise.all([doc.click("reportCopy"), doc.click("reportCopy")]);
  assert.equal(doc.log.clip.length, 2);
  assert.equal(doc.log.clip[0], doc.log.clip[1]);
});

test("a copy that never settles must not leave the previous 'Copied' notice standing", { todo: "breaker-27: preferences.js:1033 a hung clipboard write leaves the stale success notice from the earlier copy (no pending state)" }, async () => {
  const doc = await page({});
  await doc.click("reportCopy");
  const copied = doc.getById("reportNotice").textContent;
  assert.ok(copied);
  doc.globals.navigator.clipboard.writeText = () => new Promise(() => {});
  doc.click("reportCopy"); // never settles
  await tick(20);
  assert.notEqual(doc.getById("reportNotice").textContent, copied);
});

test("editing the report after a copy clears the 'Copied' notice for the old text", { todo: "breaker-27: preferences.js:1005 renderReport does not reset reportNotice, so 'Copied' stays beside text that was not copied" }, async () => {
  const doc = await page({});
  await doc.click("reportCopy");
  assert.ok(doc.getById("reportNotice").textContent);
  doc.fill("reportDetails", "changed afterwards");
  assert.equal(doc.getById("reportNotice").textContent, "");
});

test("report subject and details carry no bidi override or isolate controls", { todo: "breaker-27: fitshield-core.js:1726 cleanText strips C0 controls only; U+202E and friends reach the preview and the clipboard" }, async () => {
  const doc = await page({});
  doc.fill("reportSubject", "pizza \u202Emoc.live.evil");
  doc.fill("reportDetails", "ok \u202E\u2066 hidden \u200F");
  assert.ok(!/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/.test(doc.report()), JSON.stringify(doc.report()));
});

test("a 200 KB hostname subject is bounded like every other subject", { todo: "breaker-27: fitshield-core.js:2069 redactReportSubject returns any a-z0-9.- host uncapped; preferences.js:974 passes it through without cleanText" }, async () => {
  const doc = await page({});
  doc.fill("reportSubject", "a".repeat(200000) + ".com");
  assert.ok(doc.report().length < 1500, `report is ${doc.report().length} chars`);
});

// ---------------------------------------------------------------------------
// 2. CSV export
// ---------------------------------------------------------------------------
function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false, i = 0;
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
    else cell += c;
  }
  return rows;
}

test("csv: formula-leading domains are neutralised in every cell", async () => {
  const evil = ["=cmd|' /C calc'!A0", "+1", "-2+3", "@SUM(1)", "\r\n=1", "\t=1", "\r=1", "=HYPERLINK(\"http://x\")", "a,b\"c", "\u202E=1"];
  const doc = await page({ customSites: evil.map((d) => ({ domain: d })) }, { csv: true });
  await doc.click("exportCsvSites");
  const text = Buffer.from(await doc.log.downloads[0].blob.arrayBuffer()).toString("utf8");
  const rows = parseCsv(text).slice(1);
  assert.equal(rows.length, evil.length);
  rows.forEach((r) => assert.ok(!/^[=+\-@\t\r]/.test(r[0]), `unsafe cell ${JSON.stringify(r[0])}`));
});

test("csv: exactly one BOM, at byte 0, and the type is text/csv", async () => {
  const doc = await page({ customSites: ["\uFEFFexample.com"] }, { csv: true });
  await doc.click("exportCsvSites");
  const bytes = new Uint8Array(await doc.log.downloads[0].blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xEF, 0xBB, 0xBF]);
  assert.notDeepEqual([...bytes.slice(3, 6)], [0xEF, 0xBB, 0xBF]);
  assert.match(doc.log.downloads[0].blob.type, /^text\/csv/);
});

test("csv: prototype keys, non-string domains and a 200k-entry history never throw or hang", async () => {
  const hist = JSON.parse('[{"day":"2024-01-01","__proto__":{"interruptions":5},"constructor":{"left":1}}]');
  for (let i = 0; i < 200000; i++) hist.push({ day: "2024-02-" + String(1 + (i % 28)).padStart(2, "0"), left: 1 });
  const sites = [5, [], null, { domain: 7 }, { domain: ["a"] }, "__proto__", { domain: "constructor", enabled: false }];
  const doc = await page({ customSites: sites, stats: { history: hist } }, { csv: true });
  const t0 = Date.now();
  await doc.click("exportCsvHistory");
  await doc.click("exportCsvSites");
  assert.ok(Date.now() - t0 < 5000);
  const h = parseCsv(Buffer.from(await doc.log.downloads[0].blob.arrayBuffer()).toString("utf8"));
  assert.equal(h[1][1], "", "inherited __proto__ stat must not be counted");
  const s = parseCsv(Buffer.from(await doc.log.downloads[1].blob.arrayBuffer()).toString("utf8")).slice(1);
  assert.deepEqual(s, [["__proto__", "true"], ["constructor", "false"]]);
  assert.equal(Object.prototype.interruptions, undefined);
});

test("csv: storage read that rejects, or exportCsv that throws, is announced and downloads nothing", async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  doc.globals.chrome.storage.local.get = async () => { throw new Error("storage down"); };
  await doc.click("exportCsvSites");
  assert.equal(doc.log.downloads.length, 0);
  assert.ok(doc.getById("csvExportNotice").textContent.length > 0);
  assert.equal(doc.log.created.length, 0);
});

test("csv: Blob URL support missing or throwing is announced, leaves no anchor", async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  doc.log.createThrows = true;
  await doc.click("exportCsvSites");
  assert.equal(doc.log.downloads.length, 0);
  assert.ok(doc.getById("csvExportNotice").textContent.length > 0);
  assert.equal(doc.document.body.children.filter((c) => c.tagName === "A").length, 0);
  delete doc.globals.URL.createObjectURL;
  await doc.click("exportCsvSites");
  assert.ok(doc.getById("csvExportNotice").textContent.length > 0);
});

test("csv: when the download click throws, the anchor is removed and the Blob URL revoked", { todo: "breaker-27: backup-csv.js:27-32 (and backup-passphrase.js:160) have no try/finally: a throwing anchor.click() leaves the <a> in the DOM and leaks the blob URL" }, async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  doc.log.clickThrows = true;
  await doc.click("exportCsvSites");
  assert.equal(doc.document.body.children.filter((c) => c.tagName === "A").length, 0, "anchor left in DOM");
  assert.equal(doc.log.revoked.length, 1, "blob URL leaked");
});

test("csv: the Blob URL is not revoked in the same tick as the click", { todo: "breaker-27: backup-csv.js:33 revokeObjectURL runs synchronously after anchor.click(); Firefox can cancel the pending download. Defer revoke (setTimeout) in backup-csv.js and backup-passphrase.js downloadText" }, async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  await doc.click("exportCsvSites");
  assert.deepEqual(doc.log.order, ["create", "click"], "revoke ran before the browser could start the download: " + doc.log.order);
});

test("csv: a double click while the storage read is pending downloads once", { todo: "breaker-27: backup-csv.js:37 no in-flight guard or disabled state; two clicks during a slow storage read produce two downloads and two 'Saved' announcements" }, async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  const realGet = doc.globals.chrome.storage.local.get;
  doc.globals.chrome.storage.local.get = async (k) => { await tick(30); return realGet(k); };
  await Promise.all([doc.click("exportCsvSites"), doc.click("exportCsvSites")]);
  assert.equal(doc.log.downloads.length, 1);
});

test("csv: a storage read that never settles gives the user some feedback", { todo: "breaker-27: backup-csv.js:41 awaits collectBackup() with no pending message or timeout; button looks dead and the notice stays empty" }, async () => {
  const doc = await page({ customSites: ["a.com"] }, { csv: true });
  doc.globals.chrome.storage.local.get = () => new Promise(() => {});
  doc.click("exportCsvSites");
  await tick(50);
  assert.ok(doc.getById("csvExportNotice").textContent.length > 0 || doc.getById("exportCsvSites").disabled);
});

// ---------------------------------------------------------------------------
// 3. Encrypted import on welcome
// ---------------------------------------------------------------------------
function welcomePage(store) {
  const document = makeLazyDocument(read("welcome.html"), { strict: true });
  const sets = { n: 0 };
  const sandbox = {
    document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
    console: quiet,
    crypto: nodeCrypto.webcrypto, TextEncoder, TextDecoder, btoa, atob,
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
      storage: {
        local: {
          get: async (keys) => {
            if (keys == null) return { ...store };
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
            return out;
          },
          set: async (obj) => { sets.n++; Object.assign(store, obj); },
          remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
        },
        onChanged: { addListener() {} }
      }
    },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp,
    Uint8Array, ArrayBuffer, isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["fitshield-core.js", "backup.js", "backup-passphrase.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  return { $: (id) => document.getElementById(id), store, sets, B: sandbox.FitShieldBackup };
}
async function pick(w, text, size) {
  const input = w.$("importInput");
  const calls = { text: 0 };
  input.files = [{ size: size === undefined ? text.length : size, text: async () => { calls.text++; return text; } }];
  await input.fire("change");
  await settle();
  return calls;
}
const PASS = "correct horse battery";
async function encrypted(w, settings) {
  return w.B.exportEncrypted({ enabled: true, ...settings }, PASS, { iterations: 100000 });
}

test("welcome: 20 wrong passphrases keep the form open, usable and the store untouched", async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store); await settle();
  await pick(w, await encrypted(w, { timerSeconds: 20 }));
  for (let i = 0; i < 20; i++) {
    w.$("importPassphrase").value = "wrong-" + i;
    await w.$("importPassphraseForm").fire("submit");
    await settle();
    assert.equal(w.$("importPassphraseForm").hidden, false, `closed on attempt ${i}`);
    assert.equal(w.$("importPassphrase").value, "");
    assert.equal(w.$("importPassphrase").getAttribute("aria-invalid"), "true");
  }
  assert.equal(store.timerSeconds, 45);
  w.$("importPassphrase").value = PASS;
  await w.$("importPassphraseForm").fire("submit"); await settle();
  assert.equal(store.timerSeconds, 20);
});

test("welcome: oversized (10 MB) file is refused without being read; non-UTF-8 bytes fail cleanly", async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store); await settle();
  const calls = await pick(w, "{}", 10 * 1024 * 1024);
  assert.equal(calls.text, 0, "file was read despite exceeding the limit");
  assert.ok(w.$("importNotice").textContent.length > 0);
  const garbage = Buffer.from([0xFF, 0xFE, 0x80, 0x81, 0xC0, 0xAF, 0x7B]).toString("utf8");
  await pick(w, garbage);
  assert.ok(w.$("importNotice").textContent.length > 0);
  assert.equal(w.$("importPassphraseForm").hidden, true);
  assert.equal(store.timerSeconds, 45);
});

test("welcome: cancelling while decryption is running must not apply the import", { todo: "breaker-27: backup-passphrase.js:94-129 cancel/close() only clears `pending`; the in-flight submit() still writes the backup to storage after the user cancelled" }, async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store); await settle();
  await pick(w, await encrypted(w, { timerSeconds: 20 }));
  w.$("importPassphrase").value = PASS;
  const submitting = w.$("importPassphraseForm").fire("submit"); // decrypt starts
  await w.$("importPassphraseCancel").fire("click");
  await submitting; await settle(); await tick(50);
  assert.equal(store.timerSeconds, 45, "import applied after cancel");
});

test("welcome: a stale completion must not close a form reopened for a different file", { todo: "breaker-27: backup-passphrase.js:129 the old submit calls close() on success, hiding and clearing the form the user reopened after cancelling" }, async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store); await settle();
  const a = await encrypted(w, { timerSeconds: 20 });
  const b = await encrypted(w, { timerSeconds: 30 });
  await pick(w, a);
  w.$("importPassphrase").value = PASS;
  const submitting = w.$("importPassphraseForm").fire("submit");
  await w.$("importPassphraseCancel").fire("click");
  await pick(w, b);
  assert.equal(w.$("importPassphraseForm").hidden, false);
  await submitting; await settle(); await tick(50);
  assert.equal(w.$("importPassphraseForm").hidden, false, "form for file B was closed by file A's completion");
});

test("welcome: pressing Enter twice during decryption does not import twice", { todo: "breaker-27: backup-passphrase.js:107 submit handler has no in-flight guard (pending is cleared only after success), so a double submit runs two decrypt+import passes" }, async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store); await settle();
  await pick(w, await encrypted(w, { timerSeconds: 20 }));
  const before = w.sets.n;
  w.$("importPassphrase").value = PASS;
  const first = w.$("importPassphraseForm").fire("submit");
  w.$("importPassphrase").value = PASS;
  const second = w.$("importPassphraseForm").fire("submit");
  await Promise.all([first, second]); await settle(); await tick(50);
  const firstRunWrites = w.sets.n - before;
  // A single import is reference: rerun cleanly and compare write counts.
  const w2 = welcomePage({ timerSeconds: 45 }); await settle();
  await pick(w2, await encrypted(w2, { timerSeconds: 20 }));
  const b2 = w2.sets.n;
  w2.$("importPassphrase").value = PASS;
  await w2.$("importPassphraseForm").fire("submit"); await settle();
  assert.equal(firstRunWrites, w2.sets.n - b2, "double submit wrote storage more than a single submit");
});
