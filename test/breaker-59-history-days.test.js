"use strict";
// A stats history row whose `day` is not a date sorts after every real day, is
// never pruned, and once 70 of them are stored every real day is "older than the
// whole window": the weekly recap stays at zero for good. A backup can carry
// them. Android (StatsHistoryRules.sanitize, app.js recapRows) and the CSV
// export already drop such rows; the extension engine must too.
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const NOW = new Date(2026, 5, 10, 12).getTime();
const junk = (prefix) => Array.from({ length: 70 }, (_, i) => ({ day: `${prefix}${String(i).padStart(2, "0")}`, interruptions: 1 }));
const restore = (history) =>
  backup.normalizeImported(backup.parseBackup(JSON.stringify({ stats: { totals: {}, history } })));

test("today is still recorded in the recap after importing history rows with non-date days", () => {
  const imported = restore(junk("day-"));
  const stats = core.applyStatEvent(imported.stats, "interruptions", NOW);
  assert.equal(core.weeklyRecap(stats, NOW).totals.interruptions, 1,
    `today's row was not stored; oldest kept row is ${stats.history[0].day}`);
});

test("an import does not keep a history row whose day is not YYYY-MM-DD", () => {
  const imported = restore([{ day: "2026-06-09", left: 1 }, { day: "yesterday", left: 1 }, { day: "", left: 1 }]);
  assert.deepEqual((imported.stats.history || []).map((row) => row.day), ["2026-06-09"]);
});
