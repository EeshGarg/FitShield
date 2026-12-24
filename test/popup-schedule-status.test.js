"use strict";
/**
 * The popup's status line for a schedule that is NOT one window every day.
 *
 * readSettings projects the canonical schedule onto a flat start/end pair for
 * the popup's two time inputs. For "Workday lunch", "Evenings and weekends" or
 * any per-day editor schedule that pair cannot hold the schedule, so it carries
 * placeholder times (18:00-23:00) and `scheduleSimple: false`. The popup's
 * summary already refused to print them; the status line did not, and told a
 * user whose schedule was weekdays 11:00-14:00: "It will block from 6:00 PM to
 * 11:00 PM." The summary also read "1 time windows set." for one window.
 *
 * popup.js and fitshield-core.js run together in one VM realm with a pinned
 * clock, as they share one page in the browser.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const EN = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));

const t = (key, subs) =>
  String((EN[key] && EN[key].message) || key).replace(/\$(\d)/g, (_, n) => String((subs || [])[Number(n) - 1] ?? ""));

function element() {
  const node = {
    style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {} },
    dataset: {},
    hidden: false,
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    append() {},
    replaceChildren() {},
    appendChild() {},
    insertBefore() {}
  };
  node.parentNode = { insertBefore() {} };
  return node;
}

// Load popup.js at a fixed local moment and hand back its status helpers.
function popupAt(fixed) {
  const RealDate = Date;
  class PinnedDate extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [fixed.getTime()]));
    }
    static now() {
      return fixed.getTime();
    }
  }

  const sandbox = {
    document: {
      getElementById: () => element(),
      querySelector: () => element(),
      documentElement: element(),
      createElement: () => element(),
      createTextNode: () => ({})
    },
    window: { matchMedia: () => ({ matches: false }), open() {} },
    FitShieldI18n: { t, ready: new Promise(() => {}), onChange() {} },
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      runtime: { sendMessage: async () => ({}), getURL: (p) => p }
    },
    setInterval() {},
    console: { error() {}, warn() {}, log() {} },
    Date: PinnedDate,
    Intl,
    URL,
    Promise,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    Object,
    JSON
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "fitshield-core.js"), "utf8"), sandbox, { filename: "fitshield-core.js" });
  vm.runInContext(
    `${fs.readFileSync(path.join(EXT, "popup.js"), "utf8")}
    ;globalThis.__status = getStatusMessage;
    globalThis.__summary = describeSimpleSchedule;
    globalThis.__setSimple = (value) => { scheduleIsSimple = value; };`,
    sandbox,
    { filename: "popup.js" }
  );

  const core = sandbox.FitShieldCore;
  const stateFor = (schedule) => {
    const settings = core.readSettings({ schedule });
    return {
      ...settings,
      scheduleActive: core.evaluateSchedule(settings.schedule, new PinnedDate()).active,
      deliverySites: [{ enabled: true }],
      fastFoodSites: [],
      customSites: []
    };
  };

  return { core, sandbox, stateFor };
}

const timeOf = (date) => date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

test("Workday lunch, outside its hours, says when blocking resumes instead of the placeholder 6 PM to 11 PM", () => {
  // Wednesday 23 December 2026, 9:00 PM: the next lunch window is Thursday.
  const now = new Date(2026, 11, 23, 21, 0);
  const { core, sandbox, stateFor } = popupAt(now);
  const state = stateFor(core.schedulePresetValues("workdayLunch"));

  assert.equal(state.scheduleSimple, false, "precondition: the flat pair cannot hold this schedule");
  assert.equal(state.scheduleActive, false);

  const status = sandbox.__status(state);
  const thursday = new Date(2026, 11, 24, Number(state.schedule.windows[0].start.slice(0, 2)), 0);
  const expected = thursday.toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" });

  assert.equal(status, t("statusOutsideScheduleResumes", [expected]));
  assert.ok(!status.includes(timeOf(new Date(2026, 0, 1, 18, 0))), `the placeholder 6 PM leaked: ${status}`);
});

test("a resume later the same day is given as a time alone", () => {
  const now = new Date(2026, 11, 23, 8, 0);
  const { core, sandbox, stateFor } = popupAt(now);
  const state = stateFor(core.schedulePresetValues("workdayLunch"));
  const [hours, minutes] = state.schedule.windows[0].start.split(":").map(Number);

  assert.equal(
    sandbox.__status(state),
    t("statusOutsideScheduleResumes", [timeOf(new Date(2026, 11, 23, hours, minutes))])
  );
});

test("a weekday-only schedule seen on Friday evening resumes on Monday, and says so", () => {
  const now = new Date(2026, 11, 25, 19, 0); // Friday
  const { sandbox, stateFor } = popupAt(now);
  const state = stateFor({
    mode: "windows",
    windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }],
    until: null
  });

  assert.equal(state.scheduleSimple, false);
  const monday = new Date(2026, 11, 28, 9, 0).toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" });
  assert.equal(sandbox.__status(state), t("statusOutsideScheduleResumes", [monday]));
});

test("a one-window, every-day schedule keeps its exact start-to-end sentence", () => {
  const now = new Date(2026, 11, 23, 12, 0);
  const { sandbox, stateFor } = popupAt(now);
  const state = stateFor({ mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "18:00", end: "23:00" }], until: null });

  assert.notEqual(state.scheduleSimple, false, "precondition: the flat pair holds this schedule");
  const status = sandbox.__status(state);
  assert.ok(status.startsWith("FitShield is on, but this is outside your scheduled hours. It will block from "), status);
  assert.ok(status.includes(timeOf(new Date(2026, 0, 1, 18, 0))));
});

test("a non-simple schedule with no boundary to show still says it is outside its hours, with no invented time", () => {
  const now = new Date(2026, 11, 23, 21, 0);
  const { core, sandbox, stateFor } = popupAt(now);
  const state = { ...stateFor(core.schedulePresetValues("workdayLunch")), schedule: undefined };

  assert.equal(sandbox.__status(state), t("statusOutsideScheduleNoTime"));
});

test("one stored window is summarized in the singular", () => {
  const { core, sandbox, stateFor } = popupAt(new Date(2026, 11, 23, 21, 0));
  const state = stateFor(core.schedulePresetValues("workdayLunch"));
  sandbox.__setSimple(false);

  const windows = state.schedule.windows.length;
  const summary = sandbox.__summary(state.schedule, true, state.scheduleStart, state.scheduleEnd);
  assert.equal(summary, windows === 1 ? t("scheduleWindowsSummaryOne") : t("scheduleWindowsSummary", [String(windows)]));

  const two = { mode: "windows", windows: [{ days: [1], start: "09:00", end: "10:00" }, { days: [2], start: "09:00", end: "10:00" }], until: null };
  assert.equal(sandbox.__summary(two, true, "18:00", "23:00"), t("scheduleWindowsSummary", ["2"]));
  assert.equal(
    sandbox.__summary({ ...two, windows: two.windows.slice(0, 1) }, true, "18:00", "23:00"),
    t("scheduleWindowsSummaryOne")
  );
});

// ---------------------------------------------------------------------------
// The core helper the sentence is built on
// ---------------------------------------------------------------------------

const core = require("../extension/fitshield-core.js");

test("nextScheduleStart skips edges where nothing starts", () => {
  const weekdays = { mode: "windows", windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }], until: null };
  const friday = new Date(2026, 11, 25, 19, 0);

  assert.equal(
    new Date(core.nextScheduleBoundary(weekdays, friday)).getDay(),
    6,
    "precondition: the alarm boundary is a Saturday edge where nothing changes"
  );
  assert.equal(core.nextScheduleStart(weekdays, friday), new Date(2026, 11, 28, 9, 0).getTime());
});

test("nextScheduleStart while a window is running is the start of the next one", () => {
  const lunch = core.schedulePresetValues("workdayLunch");
  const [hours] = lunch.windows[0].start.split(":").map(Number);
  const insideWednesday = new Date(2026, 11, 23, hours, 30);

  assert.equal(core.evaluateSchedule(lunch, insideWednesday).active, true);
  const next = new Date(core.nextScheduleStart(lunch, insideWednesday));
  assert.equal(next.getDate(), 24);
  assert.equal(next.getHours(), hours);
});

test("nextScheduleStart has no answer for always-on or empty schedules", () => {
  const now = new Date(2026, 11, 23, 12, 0);
  assert.equal(core.nextScheduleStart({ mode: "always", windows: [], until: null }, now), null);
  assert.equal(core.nextScheduleStart({ mode: "windows", windows: [], until: null }, now), null);
});
