"use strict";
/**
 * "Reset blocking options" (settings.js resetKeys) removes passDailyLimit and
 * passCooldownMinutes straight from storage. The worker must treat that as a
 * loosening: keep the enforced limits and hold the change until local midnight.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadBackground } = require("./helpers/background-harness.js");

const local = (y, mo, d, h = 0) => new Date(y, mo - 1, d, h).getTime();
const ORIGINAL_TZ = process.env.TZ;
test.after(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

function installClock(bg, startMs) {
  let wall = startMs;
  const Real = Date;
  class FakeDate extends Real {
    constructor(...args) { if (args.length === 0) super(wall); else super(...args); }
    static now() { return wall; }
  }
  bg.context.Date = FakeDate;
  return { set: (ms) => { wall = ms; } };
}

test("the settings reset list contains the limit keys (what the reset removes)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "extension", "settings.js"), "utf8");
  const list = src.slice(src.indexOf("const BLOCKING_KEYS"), src.indexOf("];", src.indexOf("const BLOCKING_KEYS")));
  assert.match(list, /"passDailyLimit"/);
  assert.match(list, /"passCooldownMinutes"/);
  assert.doesNotMatch(list, /passLimitEnforced|passLimitPending/, "the reset must not wipe the hold records");
});

test("removing the limit keys from storage (the reset) does not loosen the limits at once", async () => {
  process.env.TZ = "UTC";
  const bg = loadBackground({ passDailyLimit: 2, passCooldownMinutes: 60 });
  const clock = installClock(bg, local(2026, 3, 4, 12));
  await bg.message({ type: "getBlockState" });
  assert.deepEqual(JSON.parse(JSON.stringify(bg.store.passLimitEnforced)), { passDailyLimit: 2, passCooldownMinutes: 60 });

  // Exactly what resetKeys(BLOCKING_KEYS) does to these two keys.
  delete bg.store.passDailyLimit;
  delete bg.store.passCooldownMinutes;

  const s = await bg.message({ type: "getBlockState" });
  assert.equal(s.passDailyLimit, 2, "still enforced");
  assert.equal(s.passCooldownMinutes, 60, "still enforced");
  assert.equal(s.passLimitPending.passDailyLimit, 0);
  assert.equal(s.passLimitPending.effectiveAt, local(2026, 3, 5));
  assert.equal(bg.store.passDailyLimit, 2, "storage is restored to the value in force");
  assert.equal(bg.store.passCooldownMinutes, 60);

  clock.set(local(2026, 3, 5, 0) + 60000);
  const after = await bg.message({ type: "getBlockState" });
  assert.equal(after.passDailyLimit, 0, "the default takes effect at the next local midnight");
  assert.equal(after.passCooldownMinutes, 0);
});

test("Android: removing a limit key is a held loosening, not a direct remove", () => {
  const kt = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "WebAppBridge.kt"), "utf8");
  const body = kt.slice(kt.indexOf("fun storageRemove"), kt.indexOf("fun storageClear"));
  assert.match(body, /key in PassLimitChange\.LIMIT_KEYS[\s\S]*PassLimitChange\.apply\([\s\S]*"0"/);
  assert.doesNotMatch(body, /remove\(PassLimitChange\.KEY_PENDING\)/, "a reset must not drop the held change");
});
