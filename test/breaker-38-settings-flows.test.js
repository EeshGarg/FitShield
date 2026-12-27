"use strict";
/**
 * breaker-38: Settings reset/export, pass limits, the schedule editor.
 *
 * Tabs are the real settings.html + scripts, one vm each, over one shared
 * storage object that notifies every tab's storage.onChanged (as a browser does).
 * `{todo}` tests reproduce a defect on current code; the rest are guards.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const build = require("../build.js");
const { srcPath, buildDocument } = require("./helpers/settings-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60 * 1000;

function openTab(profile, onMessage) {
  const doc = buildDocument(srcPath("settings.html"));
  const listeners = [];
  const errors = [];
  const reloads = { n: 0 };
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.54" }),
      sendMessage: async (m) => (onMessage ? onMessage(m) : undefined)
    },
    storage: {
      local: {
        get: async (keys) => {
          const pick = (k) => JSON.parse(JSON.stringify(profile.store[k]));
          const snap = keys == null ? JSON.parse(JSON.stringify(profile.store))
            : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in profile.store).map((k) => [k, pick(k)]));
          if (profile.latency) await sleep(profile.latency);
          return snap;
        },
        set: async (obj) => {
          if (profile.latency) await sleep(profile.latency);
          const ch = {};
          Object.keys(obj).forEach((k) => { ch[k] = { oldValue: profile.store[k], newValue: obj[k] }; });
          Object.assign(profile.store, JSON.parse(JSON.stringify(obj)));
          profile.tabs.forEach((t) => t.listeners.forEach((f) => f(ch, "local")));
        },
        remove: async (keys) => { if (profile.failRemove) { throw new Error("quota"); } (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete profile.store[k]); },
        clear: async () => {}
      },
      onChanged: { addListener: (fn) => listeners.push(fn) }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const win = {
    location: { search: "", href: "", reload() { reloads.n += 1; } },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    setInterval: () => 0, clearInterval() {}, history: { back() {} },
    requestAnimationFrame: () => 0, addEventListener() {}, removeEventListener() {}
  };
  const sandbox = {
    chrome, document: doc.document, window: win,
    console: { log() {}, error: (...a) => errors.push(a), warn() {}, info() {} },
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(srcPath(url.replace("chrome-extension://test/", "")), "utf8")) }),
    URL, URLSearchParams, Math, Date, Number, String, Array, Object, JSON, Promise, Intl,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    navigator: { language: "en-US" }, location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(build.bundleEngine(), ctx, { filename: "blocklist.js" });
  for (const f of ["blocklist-records.js", "languages.js", "currency.js", "fitshield-core.js", "backup.js", "browser-shim.js", "i18n.js", "settings.js", "preferences.js"]) {
    vm.runInContext(fs.readFileSync(srcPath(f), "utf8"), ctx, { filename: f });
  }
  const tab = { doc, errors, reloads, getById: doc.getById };
  profile.tabs.push(tab);
  tab.listeners = listeners;
  return tab;
}
const newProfile = (store, latency = 0) => ({ store: { uiLanguage: "en", ...store }, tabs: [], latency });
const fire = (el, type, extra) => Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, preventDefault() {}, key: "", ...extra })));
const windowRows = (tab) => tab.getById("scheduleWindows").children;
const dayButtons = (tab, row = 0) => windowRows(tab)[row].children[0].children;
const SCHED = (windows) => ({ mode: "windows", windows, until: null });
const W = (days, start, end) => ({ days, start, end });
const settle = (ms = 120) => sleep(ms);

// -------------------------------------------------------------------------
// (c) schedule editor
// -------------------------------------------------------------------------

test("a day toggled in a stale tab must not delete a window another tab added",
  { todo: "preferences.js updateWindow() builds from the in-memory settings.schedule (no load(), unlike removeWindow) and saveSchedule writes the whole list, so a stale tab silently drops other tabs' windows. Severity medium (silent loss of a blocking window = looser blocking). Owner: privacy-security-engineer (extension/preferences.js:268-285)." },
  async () => {
    const profile = newProfile({ schedule: SCHED([W([1, 2], "09:00", "10:00")]) });
    const A = openTab(profile); const B = openTab(profile);
    await settle(300);
    await fire(A.getById("addScheduleWindow"), "click");
    await settle();
    assert.equal(profile.store.schedule.windows.length, 2, "tab A's window is stored");
    await fire(dayButtons(B)[3], "click"); // tab B still shows one window
    await settle();
    assert.equal(profile.store.schedule.windows.length, 2, "tab A's added window survived tab B's edit: " + JSON.stringify(profile.store.schedule.windows));
    assert.deepEqual(profile.store.schedule.windows[0].days, [1, 2, 3]);
  });

test("a time typed in a stale tab must not delete a window another tab added",
  { todo: "Same root cause as the day-toggle case (updateWindow on a time input). Severity medium. Owner: privacy-security-engineer (extension/preferences.js:268-285)." },
  async () => {
    const profile = newProfile({ schedule: SCHED([W([1], "09:00", "10:00")]) });
    const A = openTab(profile); const B = openTab(profile);
    await settle(300);
    await fire(A.getById("addScheduleWindow"), "click");
    await settle();
    const start = windowRows(B)[0].children[1].children[1];
    start.value = "08:30";
    await fire(start, "change");
    await settle();
    assert.equal(profile.store.schedule.windows.length, 2, JSON.stringify(profile.store.schedule.windows));
  });

test("after a factory reset in one tab, a schedule edit in another tab must not bring the old schedule back",
  { todo: "Factory reset removes `schedule`, but tab B keeps the old windows in memory and updateWindow() writes them back with the edit (preferences.js:268-285). Severity medium: the user reset FitShield and a stale tab re-arms the old schedule. Owner: privacy-security-engineer." },
  async () => {
    const profile = newProfile({ schedule: SCHED([W([1, 2], "09:00", "10:00")]), scheduleEnabled: true, scheduleStart: "09:00", scheduleEnd: "10:00" });
    const A = openTab(profile); const B = openTab(profile);
    await settle(300);
    fire(A.getById("factoryReset"), "click"); await settle(30);
    await fire(A.getById("confirmOk"), "click");
    await settle();
    assert.equal(profile.store.schedule, undefined, "reset removed the schedule");
    await fire(dayButtons(B)[3], "click");
    await settle();
    const s = profile.store.schedule;
    assert.ok(!s || !s.windows || s.windows.length === 0, "old schedule came back: " + JSON.stringify(s));
  });

test("guard: removing a window in a stale tab removes only that window and keeps other tabs' additions", async () => {
  const profile = newProfile({ schedule: SCHED([W([1], "09:00", "10:00"), W([2], "11:00", "12:00")]) });
  const A = openTab(profile); const B = openTab(profile);
  await settle(300);
  await fire(A.getById("addScheduleWindow"), "click");
  await settle();
  await fire(windowRows(B)[0].children[3].children[1], "click");
  await settle();
  assert.deepEqual(profile.store.schedule.windows.map((w) => w.start), ["11:00", "18:00"]);
});

test("guard: seven rapid day toggles in one tab all apply, and the last ticked day cannot be unticked", async () => {
  const profile = newProfile({ schedule: SCHED([W([0, 1, 2, 3, 4, 5, 6], "09:00", "10:00")]) }, 5);
  const A = openTab(profile);
  await settle(300);
  const btns = dayButtons(A);
  for (let d = 0; d < 7; d++) { fire(btns[d], "click"); } // no await: rapid-fire, stale buttons
  await settle(800);
  assert.equal(profile.store.schedule.windows[0].days.length, 1, "the last day stays: " + JSON.stringify(profile.store.schedule.windows[0].days));
  assert.equal(profile.store.schedule.mode, "windows");
});

test("guard: a cleared time input keeps the stored time and the control shows it again", async () => {
  const profile = newProfile({ schedule: SCHED([W([1], "09:00", "10:00")]) });
  const A = openTab(profile);
  await settle(300);
  const end = windowRows(A)[0].children[2].children[1];
  end.value = "";
  await fire(end, "change");
  await settle();
  assert.equal(profile.store.schedule.windows[0].end, "10:00");
  assert.equal(windowRows(A)[0].children[2].children[1].value, "10:00");
});

test("guard: start equal to end is stored as typed and means the whole listed day, not an empty window", async () => {
  const profile = newProfile({ schedule: SCHED([W([1], "09:00", "10:00")]) });
  const A = openTab(profile);
  await settle(300);
  const end = windowRows(A)[0].children[2].children[1];
  end.value = "09:00";
  await fire(end, "change");
  await settle();
  const w = profile.store.schedule.windows[0];
  assert.equal(w.start, w.end);
  const mon = new Date(2026, 2, 2, 3, 0); // Monday 03:00
  assert.equal(core.evaluateSchedule(core.normalizeSchedule(profile.store.schedule), mon).active, true);
});

test("guard: overlapping windows are all kept and blocking is the union", () => {
  const s = core.normalizeSchedule(SCHED([W([1], "09:00", "12:00"), W([1], "11:00", "14:00")]));
  assert.equal(s.windows.length, 2);
  const at = (h, m) => new Date(2026, 2, 2, h, m);
  assert.equal(core.evaluateSchedule(s, at(11, 30)).active, true);
  assert.equal(core.evaluateSchedule(s, at(13, 59)).active, true);
  assert.equal(core.evaluateSchedule(s, at(14, 0)).active, false);
  assert.equal(core.evaluateSchedule(s, at(8, 59)).active, false);
});

test("guard: a 23:59 to 00:00 window covers exactly that minute on its start day and nothing after midnight", () => {
  const s = core.normalizeSchedule(SCHED([W([1], "23:59", "00:00")]));
  assert.equal(core.evaluateSchedule(s, new Date(2026, 2, 2, 23, 59)).active, true);
  assert.equal(core.evaluateSchedule(s, new Date(2026, 2, 2, 23, 58)).active, false);
  assert.equal(core.evaluateSchedule(s, new Date(2026, 2, 3, 0, 0)).active, false);
  assert.equal(core.evaluateSchedule(s, new Date(2026, 2, 9, 23, 59)).active, true);
});

test("guard: a stored window with an empty days list fails closed (every day), never never-blocks", () => {
  const s = core.normalizeSchedule(SCHED([{ days: [], start: "09:00", end: "10:00" }]));
  assert.deepEqual(s.windows[0].days, [0, 1, 2, 3, 4, 5, 6]);
});

test("each window's controls are distinguishable to a screen reader (day group and time labels carry the window number)",
  { todo: "preferences.js renderScheduleWindows(): every window's day group has the identical aria-label (scheduleDaysLabel) and every start/end label is the same text, so with two or more windows a screen-reader user cannot tell which window a control edits (only Remove carries the number). Severity low (accessibility). Owner: privacy-security-engineer for preferences.js with ui-ux-engineer/localization-engineer for the message." },
  async () => {
    const profile = newProfile({ schedule: SCHED([W([1], "09:00", "10:00"), W([2], "11:00", "12:00")]) });
    const A = openTab(profile);
    await settle(300);
    const g0 = windowRows(A)[0].children[0].getAttribute("aria-label");
    const g1 = windowRows(A)[1].children[0].getAttribute("aria-label");
    assert.notEqual(g0, g1, "both day groups are named " + JSON.stringify(g0));
  });

test("guard: day chips are real buttons that expose their state with aria-pressed and the window row is keyboard reachable", async () => {
  const profile = newProfile({ schedule: SCHED([W([1, 3], "09:00", "10:00")]) });
  const A = openTab(profile);
  await settle(300);
  const btns = dayButtons(A);
  assert.equal(btns.length, 7);
  btns.forEach((b, d) => {
    assert.equal(b.tagName, "BUTTON");
    assert.equal(b.type, "button");
    assert.equal(b.getAttribute("aria-pressed"), String([1, 3].includes(d)));
    assert.equal(b.attributes.tabindex, undefined, "no tabindex trap");
  });
  const times = [windowRows(A)[0].children[1].children[1], windowRows(A)[0].children[2].children[1]];
  times.forEach((i) => assert.equal(i.type, "time"));
});

// -------------------------------------------------------------------------
// (a) country / category lists across tabs
// -------------------------------------------------------------------------

async function pickCountryRows(tab) {
  const input = tab.getById("countrySearchInput");
  input.value = "a";
  await fire(input, "input");
  const rows = tab.getById("countrySearchResults").children;
  return rows.map((r) => r.children[1]);
}

test("a country blocked in tab B (stale) must not undo a country blocked in tab A",
  { todo: "settings.js setCountryEnabled()/setCategoryEnabled() write the whole in-memory enabledCountries/enabledCategories array (settings.js:1420-1432, ~1510-1520), and the storage.onChanged listener (settings.js:1264) never refreshes metadataBlocking. A stale tab drops another tab's block, and after a reset in another tab resurrects the old list. Severity medium (silent loosening). Owner: ui-ux-engineer (extension/settings.js)." },
  async () => {
    const profile = newProfile({});
    const A = openTab(profile); const B = openTab(profile);
    await settle(400);
    const a = await pickCountryRows(A); const b = await pickCountryRows(B);
    assert.ok(a.length >= 2 && b.length >= 2, "search found countries");
    await fire(a[0], "click"); await settle();
    await fire(b[1], "click"); await settle();
    assert.equal((profile.store.enabledCountries || []).length, 2, JSON.stringify(profile.store.enabledCountries));
  });

// -------------------------------------------------------------------------
// (a) factory reset
// -------------------------------------------------------------------------

test("guard: a factory reset keeps the pass ledger and the limits in force, and the page reloads once", async () => {
  const now = Date.now();
  const profile = newProfile({ passDailyLimit: 3, passCooldownMinutes: 20, passLedger: [now - 1000, now - 2000], customSites: [{ domain: "x.com", enabled: true }], stats: { totals: { interruptions: 5 } } });
  const A = openTab(profile);
  await settle(300);
  fire(A.getById("factoryReset"), "click"); await settle(30);
  await fire(A.getById("confirmOk"), "click");
  await settle(200);
  assert.deepEqual(profile.store.passLedger, [now - 1000, now - 2000]);
  assert.equal(profile.store.customSites, undefined);
  assert.equal(profile.store.stats, undefined);
  assert.deepEqual(profile.store.passLimitEnforced, { passDailyLimit: 3, passCooldownMinutes: 20 });
  const settled = core.resolvePassLimits({ stored: profile.store, enforced: profile.store.passLimitEnforced, pending: profile.store.passLimitPending, now });
  assert.deepEqual(settled.effective, { passDailyLimit: 3, passCooldownMinutes: 20 }, "the limit is still enforced after the reset");
  const ev = core.evaluatePassLimit(profile.store.passLedger, settled.effective, now);
  assert.equal(ev.passesUsedToday, 2);
});

test("guard: a factory reset whose storage.remove rejects says so, keeps the data and does not reload", async () => {
  const profile = newProfile({ customSites: [{ domain: "x.com", enabled: true }] });
  const A = openTab(profile);
  await settle(300);
  profile.failRemove = true;
  fire(A.getById("factoryReset"), "click"); await settle(30);
  await fire(A.getById("confirmOk"), "click");
  await settle(900);
  assert.equal(A.reloads.n, 0);
  assert.ok(profile.store.customSites, "nothing was deleted");
  assert.ok(A.getById("resetNotice").textContent.length > 0, "the user is told");
});

test("guard: a double click on the factory reset OK button runs one reset", async () => {
  const profile = newProfile({ customSites: [{ domain: "x.com", enabled: true }] });
  const A = openTab(profile);
  await settle(300);
  fire(A.getById("factoryReset"), "click"); await settle(30);
  await Promise.all([fire(A.getById("confirmOk"), "click"), fire(A.getById("confirmOk"), "click")]);
  await settle(900);
  assert.equal(A.reloads.n, 1);
});
