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
      { day: "2026-03-02", interruptions: 99 },
      { day: "bad" }, null, { day: 5 },
      { day: "2026-03-03", interruptions: -3, left: "7", continued: NaN }
    ] }
  });
  const rows = parseCsv(files["stats-history.csv"]);
  assert.deepEqual(rows[0], HIST_HEADER);
  assert.deepEqual(rows[1], ["2026-03-01", "1", "0", "1", "1", "2", "1", "1"]);
  assert.deepEqual(rows[2], ["2026-03-02", "4", "0", "", "", "", "", ""]);
  assert.deepEqual(rows[3], ["2026-03-03", "", "", "", "", "", "", ""]);
  assert.equal(rows.length, 4);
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
  repeatWindowMinutes: "retired default; now a named engine constant, never read from storage"
};

function persistedKeys() {
  const keys = new Set(Object.keys(core.defaultState ? core.defaultState() : {}));
  const bg = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");
  for (const m of bg.matchAll(/storage\.local\.set\(\s*\{\s*(\w+)\s*[:,}]/g)) keys.add(m[1]);
  for (const m of bg.matchAll(/const (\w+_KEY) = "(\w+)"/g)) keys.add(m[2]);
  return [...keys];
}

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
