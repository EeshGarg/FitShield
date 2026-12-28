"use strict";
/**
 * breaker-41: hostname parsing must stay linear on hostile input.
 *
 * `/[\s.]+$/` (FS Engine/hostnames.js) and `/\.+$/` (fitshield-core.js
 * parseCustomDomain) are quadratic on a long run of dots that is not at the end
 * of the string. The 253-character host limit is checked only AFTER those
 * regexes, so a backup file (up to 2 MiB) with one such custom-site value
 * freezes the settings page during import, and a paste into "add site" does the
 * same. Deterministic: fixed input, and a budget about 100 times what a linear
 * parse needs.
 */
const test = require("node:test");
const { startCpuClock } = require("./helpers/cpu-time.js");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const engine = require("../FS Engine");
const bundle = require("../extension/blocklist.js");
const backup = require("../extension/backup.js");

const BUDGET_MS = 1000;
const HOSTILE = `a.${".".repeat(60000)}a.com`;

function timed(fn) {
  const cpu = startCpuClock();
  const value = fn();
  return { value, ms: cpu() };
}

test("parseCustomDomain refuses a long dot run quickly", () => {
  const { value, ms } = timed(() => core.parseCustomDomain(HOSTILE));
  assert.equal(value.reason, "invalid");
  assert.ok(ms < BUDGET_MS, `parseCustomDomain used ${Math.round(ms)} ms of CPU`);
});

test("importing a backup with one hostile custom site stays quick", () => {
  const file = JSON.stringify({
    _type: "fitshield-settings-backup",
    schema: 2,
    settings: { customSites: [{ domain: HOSTILE, enabled: true }] }
  });
  const { value, ms } = timed(() => backup.normalizeImported(backup.parseBackup(file)));
  assert.deepEqual(value.customSites || [], []);
  assert.ok(ms < BUDGET_MS, `import used ${Math.round(ms)} ms of CPU for a ${Math.round(file.length / 1024)} KB file`);
});

for (const [name, api] of [["FS Engine", engine], ["extension/blocklist.js", bundle]]) {
  test(`${name}: normalizeHostname stays quick on a long dot run`, () => {
    const normalize = (api && api.normalizeHostname) || globalThis.FitShieldBlocklist.normalizeHostname;
    const { ms } = timed(() => normalize(HOSTILE));
    assert.ok(ms < BUDGET_MS, `normalizeHostname used ${Math.round(ms)} ms of CPU`);
  });
}
