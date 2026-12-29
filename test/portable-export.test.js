"use strict";
/**
 * Portable CSV export + storage-key coverage.
 * Behaviour tests parse the CSV with a tiny RFC 4180 parser defined here.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
    else cell += c;
  }
  assert.equal(quoted, false, "unterminated quote");
  assert.equal(cell, "", "file must end with CRLF");
  assert.equal(row.length, 0);
  return rows;
}

const HIST_HEADER = ["day", ...backup.CSV_STAT_COLUMNS];

test("stat columns match the engine's history events", () => {
  const src = fs.readFileSync(path.join(__dirname, "../extension/fitshield-core.js"), "utf8");
  const block = /const STAT_EVENTS = \[([\s\S]*?)\];/.exec(src)[1];
  const events = [...block.matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(backup.CSV_STAT_COLUMNS, events);
});

test("empty and malformed state yield header-only files and never throw", () => {
  for (const bad of [undefined, null, 5, "x", [], {}, { stats: 5 }, { stats: { history: "no" } }, { customSites: {} }, { settings: null }]) {
    const { files } = backup.exportCsv(bad);
    assert.deepEqual(parseCsv(files["stats-history.csv"]), [HIST_HEADER]);
    assert.deepEqual(parseCsv(files["custom-sites.csv"]), [["domain", "enabled"]]);
  }
  const hostile = { get stats() { throw new Error("boom"); }, get customSites() { throw new Error("boom"); } };
  assert.doesNotThrow(() => backup.exportCsv(hostile));
});

test("unrecorded figures are empty cells, recorded zero stays 0, rows sort by day", () => {
  const { files } = backup.exportCsv({
    stats: { history: [
      { day: "2026-03-02", interruptions: 4, left: 0 },
      { day: "2026-03-01", interruptions: 1, continued: 1, passesUsed: 1, alternativesViewed: 2, alternativesSelected: 1, alternativesMade: 1, left: 0 },
      { day: "bad" }, null, { day: 5 },
      { day: "2026-03-03", interruptions: -3, left: "7", continued: NaN, passesUsed: "x" }
    ] }
  }, new Date(2026, 5, 1));
  const rows = parseCsv(files["stats-history.csv"]);
  assert.deepEqual(rows[0], HIST_HEADER);
  assert.deepEqual(rows[1], ["2026-03-01", "1", "0", "1", "1", "2", "1", "1"]);
  assert.deepEqual(rows[2], ["2026-03-02", "4", "0", "", "", "", "", ""]);
  assert.deepEqual(rows[3], ["2026-03-03", "", "7", "", "", "", "", ""], "a numeric string counts like the engine; negative, NaN and non-numeric stay empty");
  assert.equal(rows.length, 4);
});

test("duplicate days sum per key like the engine; unrecorded keys stay empty", () => {
  const history = [
    { day: "2026-03-02", interruptions: 4, left: 0 },
    { day: "2026-03-02", interruptions: 5, continued: 2, left: "x" },
    { day: "2026-03-02", interruptions: 1e9 }
  ];
  const now = new Date(2026, 5, 1);
  const rows = parseCsv(backup.exportCsv({ stats: { history } }, now).files["stats-history.csv"]);
  assert.deepEqual(rows[1], ["2026-03-02", "1000000000", "0", "2", "", "", "", ""]);
  const engine = core.normalizeStatHistory(history, now)[0];
  assert.equal(String(engine.interruptions), rows[1][1]);
  assert.equal(String(engine.continued), rows[1][3]);
});

test("window matches the engine: days after tomorrow dropped, newest 70 kept", () => {
  const now = new Date(2026, 5, 15);
  const day = (offset) => {
    const d = new Date(2026, 5, 15 + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const history = [];
  for (let i = -99; i <= 3; i++) history.push({ day: day(i), interruptions: 1 });
  const rows = parseCsv(backup.exportCsv({ stats: { history } }, now).files["stats-history.csv"]).slice(1);
  assert.equal(rows.length, 70);
  assert.equal(rows[rows.length - 1][0], day(1));
  assert.deepEqual(rows.map((r) => r[0]), core.normalizeStatHistory(history, now).map((e) => e.day));
});

test("hostile custom-site values round-trip safely", () => {
  const hostile = [
    'say "hi", ok', "line1\nline2", "a,b", "=HYPERLINK(\"http://x\")", "+1+1", "-2", "@SUM(A1)", "\tTAB", "\rCR",
    "lone\uD800high", "lone\uDC00low", "😀 ok", "x".repeat(100000)
  ];
  const { files } = backup.exportCsv({ customSites: hostile.map((domain, i) => ({ domain, enabled: i % 2 === 0 })) });
  const rows = parseCsv(files["custom-sites.csv"]);
  assert.equal(rows.length, hostile.length + 1);
  rows.slice(1).forEach(([domain, enabled], i) => {
    assert.ok(domain.length <= 4097);
    assert.doesNotMatch(domain, /^[=+\-@\t\r]/);
    assert.doesNotMatch(domain, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    assert.equal(enabled, i % 2 === 0 ? "true" : "false");
  });
  assert.equal(rows[1][0], 'say "hi", ok');
  assert.equal(rows[2][0], "line1\nline2");
  assert.equal(rows[4][0], "'=HYPERLINK(\"http://x\")");
  assert.equal(rows[10][0], "lone\uFFFDhigh");
  assert.equal(rows[12][0], "😀 ok");
});

test("string entries and blank domains in customSites", () => {
  const { files } = backup.exportCsv({ customSites: ["a.com", { domain: "b.com", enabled: false }, "", { domain: 5 }, null] });
  assert.deepEqual(parseCsv(files["custom-sites.csv"]), [["domain", "enabled"], ["a.com", "true"], ["b.com", "false"]]);
});

test("export is deterministic and carries a BOM", () => {
  const state = { stats: { history: [{ day: "2026-01-01", left: 1 }] }, customSites: ["a.com"] };
  const a = backup.exportCsv(state);
  assert.deepEqual(a, backup.exportCsv(JSON.parse(JSON.stringify(state))));
  assert.equal(a.files["custom-sites.csv"].charCodeAt(0), 0xfeff);
});

test("engine-produced history exports", () => {
  let stats = { totals: {}, history: [] };
  stats = core.recordStatEvent ? core.recordStatEvent(stats, "interruptions", 1, new Date(2026, 4, 5)) : stats;
  const rows = parseCsv(backup.exportCsv({ stats }).files["stats-history.csv"]);
  assert.ok(rows.length >= 1);
});

// --- key coverage -----------------------------------------------------------

// Keys the extension persists that are deliberately not user data. Each needs a
// reason; a new key must be added here or to the backup lists.
const NOT_USER_DATA = {
  clockHighWater: "internal clock-rollback guard, device-local",
  passLedger: "today's pass grants; restoring would bypass the daily limit",
  passLimitEnforced: "derived enforcement flag",
  passLimitPending: "derived pending limit change",
  blockPageToken: "per-install anti-spoof token for the block page URL",
  hiddenPasses: "storage.session only: ids of ended or refused passes",
  repeatWindowMinutes: "retired default; now a named engine constant, never read from storage"
};

function persistedKeys() {
  const keys = new Set(Object.keys(core.defaultState ? core.defaultState() : {}));
  const bg = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");
  for (const m of bg.matchAll(/(?:storage\.local\.set|(?<!function\s)(?:storageSet|writeSettings|saveSettings))\(\s*\{\s*(\w+)\s*[:,}]/g)) keys.add(m[1]);
  for (const m of bg.matchAll(/const (\w+_KEY) = "(\w+)"/g)) keys.add(m[2]);
  return [...keys];
}

// background.js writes through its storageSet wrapper (which deep-merges onto a newer
// profile and then calls storage.local.set(changes)), so both spellings are discovered.
// Calls that write storage through an identifier argument, so their keys cannot
// be read off the call site. Each must be reasoned here; anything else fails the
// test so discovery cannot pass vacuously.
const DYNAMIC_WRITE_ALLOWLIST = {
  "background.js:changes": "settings-change batch built from classified keys in the same function",
  "background.js:payload": "stats/alternatives payload built from literal keys",
  "background.js:set": "assembled from literal key writes in the same function",
  "backup.js:toWrite": "built only from DURABLE_KEYS (the backup allowlist)",
  "browser-shim.js:obj": "generic pass-through shim",
  "popup.js:settings": "direct write when no worker answers; keys come from the writeSettings callers",
  "preferences.js:partial": "UI preference partial, keys classified via DURABLE_KEYS",
  "settings.js:settings": "direct write when no worker answers; keys come from the writeSettings callers",
  "welcome.js:settings": "direct write when no worker answers; keys come from the writeSettings callers"
};

function dynamicWriteSites() {
  const dir = path.join(__dirname, "../extension");
  const sites = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    for (const m of src.matchAll(/(?:storage\.local\.set|storageSetChecked|(?<!function\s)storageSet)\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g)) {
      sites.push(`${file}:${m[1]}`);
    }
  }
  return sites;
}

test("every dynamic storage write is allowlisted with a reason, and the allowlist has no stale entries", () => {
  const sites = dynamicWriteSites();
  const unknown = [...new Set(sites)].filter((s) => !(s in DYNAMIC_WRITE_ALLOWLIST));
  assert.deepEqual(unknown, [], "storage writes whose keys cannot be determined statically; classify or allowlist with a reason: " + unknown.join(", "));
  const stale = Object.keys(DYNAMIC_WRITE_ALLOWLIST).filter((k) => !sites.includes(k));
  assert.deepEqual(stale, [], "stale allowlist entries: " + stale.join(", "));
});

test("every persisted key is in the JSON backup, excluded, or listed as not user data", () => {
  const keys = persistedKeys();
  assert.ok(keys.length > 30, "key discovery found too little: " + keys.length);
  const known = new Set([...backup.DURABLE_KEYS, ...backup.EXCLUDED_KEYS, ...Object.keys(NOT_USER_DATA)]);
  const unclassified = keys.filter((k) => !known.has(k));
  assert.deepEqual(unclassified, [], "classify these keys for export: " + unclassified.join(", "));
});

test("NOT_USER_DATA has no stale entries and no overlap with the backup", () => {
  const keys = new Set(persistedKeys());
  for (const k of Object.keys(NOT_USER_DATA)) {
    assert.ok(keys.has(k), k + " is no longer persisted; remove it");
    assert.ok(!backup.DURABLE_KEYS.includes(k) && !backup.EXCLUDED_KEYS.includes(k), k + " is double-classified");
  }
});
