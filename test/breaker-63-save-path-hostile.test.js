"use strict";

// Breaker round 63. Hostile senders and payloads against setSettings,
// importBackup and resetAll; hostile theme values at draw time; the install seed
// over malformed and empty profiles. All of these hold on round 62.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");
const Backup = require("../extension/backup.js");

const from = (page) => ({ id: "test", url: `chrome-extension://test/${page}`, frameId: 0 });
const quiet = (bg) => { bg.context.console = { log() {}, warn() {}, error() {} }; return bg; };

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (random, list) => list[Math.floor(random() * list.length)];

const SEEDED = {
  schemaVersion: Core.SCHEMA_VERSION,
  enabled: true,
  passLedger: [1],
  passDailyLimit: 2,
  passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 0 }
};

test("no forged message field opens a write to the block page, a frame or a web page", { timeout: 30000 }, async () => {
  const bg = quiet(loadBackground(SEEDED));
  await bg.evalIn("ensureMigrated()");
  bg.context.chrome.runtime.id = "test"; // the harness leaves it unset
  const senders = [
    undefined,
    {},
    { id: "other", url: "chrome-extension://test/settings.html" },
    { id: "test" },
    { id: "test", url: "https://evil.example/settings.html", frameId: 0 },
    { id: "test", url: "https://evil.example/?chrome-extension://test/settings.html" },
    { id: "test", url: "chrome-extension://testx/settings.html" },
    from("warning.html"),
    from("warning.html?preview=1"),
    from("warning.html#settings.html"),
    from("warning.html?/settings.html"),
    from("Settings.html"),
    from("settings.html/"),
    from("diagnostics.html"),
    { ...from("settings.html"), frameId: 1 },
    { ...from("popup.html"), frameId: 7, tab: { id: 1 } }
  ];
  const forged = { url: "chrome-extension://test/settings.html", tab: { id: 1 }, sender: from("settings.html"), frameId: 0, preview: false, surface: { path: "settings.html" } };
  const messages = [
    { type: "setSettings", settings: { enabled: false } },
    { type: "setSettings", remove: ["passDailyLimit"] },
    { type: "importBackup", text: JSON.stringify({ _type: Backup.BACKUP_TYPE, schema: Backup.SCHEMA_VERSION, settings: { enabled: false } }) },
    { type: "resetAll" }
  ];
  const before = JSON.stringify(bg.store);

  for (const sender of senders) {
    for (const message of messages) {
      const reply = await new Promise((resolve) => {
        bg.listeners.message({ ...forged, ...message }, sender, resolve);
      });
      assert.equal(reply.ok, false, `${message.type} accepted from ${JSON.stringify(sender)}`);
    }
  }
  assert.equal(JSON.stringify(bg.store), before);
});

test("random hostile setSettings payloads never touch the protected records", { timeout: 60000 }, async () => {
  const PROTECTED = ["passLedger", "passLimitEnforced", "passLimitPending", "schemaVersion"];
  const keys = [...PROTECTED, "passes", "passDailyLimit", "stats", "customSites", "enabled", "theme", "__proto__", "constructor", "prototype", "toString", "hasOwnProperty"];
  const values = [null, 0, -1, 1e308, true, "x", "", [], [null], ["passLedger"], [["passLedger"]], {}, { length: 1, 0: "passLedger" }, "a".repeat(100000), new Array(6000).fill("a")];
  const bg = quiet(loadBackground(SEEDED));
  await bg.evalIn("ensureMigrated()");

  for (let seed = 1; seed <= 500; seed += 1) {
    const random = prng(seed);
    const settings = JSON.parse(`{${Array.from({ length: Math.floor(random() * 3) }, () =>
      `${JSON.stringify(pick(random, keys))}:${JSON.stringify(pick(random, values))}`).join(",")}}`);
    const remove = random() < 0.5
      ? Array.from({ length: Math.floor(random() * 4) }, () => pick(random, [...PROTECTED, "__proto__", "constructor", ["passLedger"], 0, null, "enabled"]))
      : pick(random, [undefined, "passLedger", { 0: "passLedger", length: 1 }, null]);
    const message = JSON.parse(JSON.stringify({ type: "setSettings", settings: random() < 0.9 ? settings : pick(random, values), remove }));
    await bg.message(message, from("settings.html"));

    for (const key of PROTECTED) {
      assert.deepEqual(bg.store[key], SEEDED[key], `seed ${seed}: ${key} changed by ${JSON.stringify(message).slice(0, 300)}`);
    }
    assert.equal(Object.getPrototypeOf(bg.store), Object.prototype, `seed ${seed}: the store's prototype changed`);
  }
});

test("a theme value that reaches a style property is a plain colour or number", () => {
  const parts = ["#fff", "rgb(", "0,0,0", ")", ";", "}", "{", "url(", "https://x.example/a", "var(--a)", "image-set(", "\\", "\"", "'", "/*", "*/", "\n", " ", "expression(", "hsl(", "%", ","];
  const allowed = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\s\d.,%+a-z-]*\))$/i;
  const fields = ["bg", "panel", "panelSoft", "panelStrong", "border", "text", "muted", "accent", "accentDim", "shadow", "radius", "popupWidth"];

  for (let seed = 1; seed <= 4000; seed += 1) {
    const random = prng(seed);
    const raw = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(random, parts)).join("");
    const drawn = Core.normalizeTheme(Object.fromEntries(fields.map((field) => [field, raw])));
    for (const [field, value] of Object.entries(drawn)) {
      if (typeof value === "number") assert.ok(Number.isFinite(value), `seed ${seed}: ${field}`);
      else assert.match(value, allowed, `seed ${seed}: ${field} = ${JSON.stringify(value)} from ${JSON.stringify(raw)}`);
    }
  }
});

const SEED_KEYS = [
  "enabled", "timerSeconds", "passDurationMinutes", "frictionProfile", "schedule", "deliverySitesEnabled",
  "fastFoodSitesEnabled", "customSitesEnabled", "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys",
  "customSites", "passes", "enabledCountries", "enabledCategories", "quickAccessCountries",
  "quickAccessCategories", "pantry", "equipment", "dietPreference", "stats"
];

test("a fresh install is given every default", async () => {
  const bg = quiet(loadBackground());
  await bg.listeners.installed({ reason: "install" });
  for (const key of SEED_KEYS) assert.notEqual(bg.store[key], undefined, `${key} was not seeded`);
});

test("an update over malformed values keeps the worker working and its own backup importable", { timeout: 120000 }, async () => {
  const junk = [null, 0, 5, true, "x", "[1]", {}, { a: 1 }, [], [null], [5], [{}], { length: 3 }, 1e308, { windows: 5 }, { totals: 5, history: 5 }];

  for (let seed = 1; seed <= 25; seed += 1) {
    const random = prng(seed);
    const initial = { schemaVersion: Core.SCHEMA_VERSION };
    for (const key of SEED_KEYS) if (random() < 0.4) initial[key] = pick(random, junk);
    const bg = quiet(loadBackground(initial));
    await bg.listeners.installed({ reason: "update" });

    for (const message of [
      { type: "getBlockState" },
      { type: "addCustomSite", domain: "one.example" },
      { type: "recordInterruption" },
      { type: "revokeAllPasses" }
    ]) {
      const reply = await bg.message(message, from("popup.html"));
      assert.notEqual(reply.ok, false, `seed ${seed} ${message.type}: ${reply.error}`);
    }
    assert.ok(bg.context.chrome.declarativeNetRequest._rules.length > 0, `seed ${seed}: no blocking rules`);

    global.chrome = bg.context.chrome;
    try {
      const file = await Backup.collectBackup();
      assert.doesNotThrow(() => Backup.normalizeImported(Backup.parseBackup(JSON.stringify(file))), `seed ${seed}`);
    } finally {
      delete global.chrome;
    }
  }
});
