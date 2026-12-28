"use strict";
/** Breaker round 44: hostile message shapes at the real worker's onMessage. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness");

const ownPageNoToken = { id: "test", url: "chrome-extension://test/warning.html?site=x", frameId: 0 };

async function boot() {
  const bg = loadBackground({});
  await bg.evalIn("ensureBlockPageToken()");
  return bg;
}

test("a block page without the token cannot record by wrapping the type in an array", async () => {
  const bg = await boot();
  const control = await bg.messageFrom({ type: "recordInterruption" }, ownPageNoToken);
  assert.equal(control.ok, false, "control: the string type is refused");
  const res = await bg.messageFrom({ type: ["recordInterruption"] }, ownPageNoToken);
  assert.notEqual(res && res.recorded, true, `HANDLERS[["recordInterruption"]] ran unchecked: ${JSON.stringify(res)}`);
});

test("Object.prototype names are not message handlers", async () => {
  const bg = await boot();
  for (const type of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"]) {
    const res = await bg.message({ type, marker: 1 });
    assert.equal(res, null, `${type} was dispatched and answered ${JSON.stringify(res)}`);
  }
});

test("recordBlockedBrand does not persist a giant category, domain or country as a stats key", async () => {
  const bg = await boot();
  const huge = "a".repeat(200000);
  await bg.message({ type: "recordBlockedBrand", meta: { domain: `${huge}.com`, category: huge, countries: [huge] } });
  for (const map of ["blockedByDomain", "blockedByCategory", "blockedByCountry"]) {
    const longest = Math.max(0, ...Object.keys(bg.store[map] || {}).map((k) => k.length));
    assert.ok(longest <= 253, `${map} holds a key of ${longest} characters`);
  }
});
