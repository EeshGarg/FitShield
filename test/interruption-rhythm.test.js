"use strict";
/**
 * "When interruptions happen": the hour-of-day pattern of the last four weeks.
 *
 * Two halves, both behavioural:
 *
 *   - the core: how an interruption is bucketed into its local hour, what a
 *     stored day's buckets may and may not claim, and how the four-week summary
 *     (busiest stretch, busiest weekday, untimed remainder) is derived;
 *   - the Settings panel, by EXECUTING extension/preferences.js against a stub
 *     DOM, so an assertion about a sentence is an assertion about what the
 *     customer reads.
 *
 * The one invariant everything here protects: the chart may never show more
 * interruptions than the stats panels beside it count, and it never names a
 * "busiest" anything that the data does not single out.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const ROOT = path.join(__dirname, "..");
const PREFERENCES = fs.readFileSync(path.join(ROOT, "extension", "preferences.js"), "utf8");
const SETTINGS_HTML = fs.readFileSync(path.join(ROOT, "extension", "settings.html"), "utf8");
const EN = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "en", "messages.json"), "utf8"));

// A fixed local "now": Wednesday 23 December 2026, 12:00.
const NOW = new Date(2026, 11, 23, 12, 0, 0);
const at = (dayOffset, hour, minute = 5) => new Date(2026, 11, 23 + dayOffset, hour, minute, 0);
const keyOf = (date) => core.localDayKey(date);

const hoursWith = (map) => {
  const hours = new Array(24).fill(0);
  Object.entries(map).forEach(([hour, count]) => {
    hours[Number(hour)] = count;
  });
  return hours;
};

// One history day carrying exactly these hour buckets.
const dayWith = (date, map, extra = {}) => {
  const hours = hoursWith(map);
  const interruptions = hours.reduce((a, b) => a + b, 0) + (extra.untimed || 0);
  return { day: keyOf(date), ...core.emptyStatTotals(), interruptions, hours };
};

const statsOf = (...days) => ({ totals: core.emptyStatTotals(), history: days });

function record(stats, event, when, amount) {
  return core.applyStatEvent(stats, event, when, amount);
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

test("an interruption is counted in the local hour it happened in", () => {
  let stats = {};
  stats = record(stats, "interruptions", at(0, 21, 59));
  stats = record(stats, "interruptions", at(0, 21, 0));
  stats = record(stats, "interruptions", at(0, 7, 30));

  const today = stats.history.find((entry) => entry.day === keyOf(NOW));
  assert.equal(today.interruptions, 3);
  assert.deepEqual(today.hours, hoursWith({ 7: 1, 21: 2 }));
  assert.equal(stats.totals.interruptions, 3, "the totals the stats panels read are unchanged in meaning");
});

test("an interruption recorded with an amount fills its hour by that amount", () => {
  const stats = record({}, "interruptions", at(0, 22), 4);
  assert.deepEqual(stats.history[0].hours, hoursWith({ 22: 4 }));
});

test("no other event is given an hour", () => {
  let stats = {};
  core.STAT_EVENTS.filter((event) => event !== "interruptions").forEach((event) => {
    stats = record(stats, event, at(0, 20));
  });

  assert.equal(stats.history.length, 1);
  assert.ok(!("hours" in stats.history[0]), "only interruptions carry an hour; nothing else about a visit is timed");
});

test("a day counted before hours were recorded keeps its interruptions and gains buckets only for new ones", () => {
  const legacyDay = { day: keyOf(NOW), ...core.emptyStatTotals(), interruptions: 6 };
  const stats = record(statsOf(legacyDay), "interruptions", at(0, 19));
  const today = stats.history[0];

  assert.equal(today.interruptions, 7);
  assert.deepEqual(today.hours, hoursWith({ 19: 1 }), "the six earlier interruptions are not invented into an hour");

  const rhythm = core.interruptionRhythm(stats, NOW);
  assert.equal(rhythm.timed, 1);
  assert.equal(rhythm.untimed, 6);
  assert.equal(rhythm.interruptions, 7);
});

test("recording leaves the stored entry the normalizer would produce (a fixed point)", () => {
  let stats = {};
  for (let i = 0; i < 5; i += 1) {
    stats = record(stats, "interruptions", at(-i, 20 + (i % 3)));
    stats = record(stats, "left", at(-i, 20));
  }

  assert.deepEqual(core.normalizeStatHistory(stats.history), stats.history);
  assert.deepEqual(core.normalizeStatHistory(core.normalizeStatHistory(stats.history)), stats.history);
});

// ---------------------------------------------------------------------------
// What a stored day may claim
// ---------------------------------------------------------------------------

test("buckets that are not 24 counts are dropped and the day is kept", () => {
  [hoursWith({}).slice(0, 23), [...hoursWith({}), 1], "nope", { 3: 1 }, null].forEach((hours) => {
    const [day] = core.normalizeStatHistory([{ day: "2026-12-20", interruptions: 2, hours }]);
    assert.equal(day.interruptions, 2);
    assert.ok(!("hours" in day), `kept malformed buckets: ${JSON.stringify(hours)}`);
  });
});

test("junk counts inside the buckets read as zero, not as a number", () => {
  const hours = hoursWith({ 1: 2 });
  hours[2] = -5;
  hours[3] = "3";
  hours[4] = 1.9;
  hours[5] = Number.NaN;
  hours[6] = null;

  const [day] = core.normalizeStatHistory([{ day: "2026-12-20", interruptions: 10, hours }]);
  assert.deepEqual(day.hours.slice(0, 7), [0, 2, 0, 3, 1, 0, 0]);
});

test("buckets claiming more interruptions than the day records are dropped", () => {
  const [day] = core.normalizeStatHistory([{ day: "2026-12-20", interruptions: 2, hours: hoursWith({ 9: 3 }) }]);

  assert.equal(day.interruptions, 2);
  assert.ok(!("hours" in day), "a chart may never show more interruptions than the panel beside it");
});

test("all-zero buckets are not stored", () => {
  const [day] = core.normalizeStatHistory([{ day: "2026-12-20", interruptions: 2, hours: hoursWith({}) }]);
  assert.ok(!("hours" in day));
});

test("hour buckets survive readSettings and a backup round trip", () => {
  const stats = record(record({}, "interruptions", at(-1, 8)), "interruptions", at(0, 21));

  const read = core.readSettings({ stats });
  assert.deepEqual(read.stats.history, stats.history, "readSettings must not strip the hours");

  const file = JSON.stringify({
    _type: "fitshield-settings-backup",
    schema: backup.SCHEMA_VERSION,
    version: "1.0.0",
    exportedAt: "2026-12-23T00:00:00.000Z",
    keyCount: 1,
    settings: { stats }
  });
  const restored = backup.normalizeImported(backup.extractSettings(backup.parseBackup(file)));

  assert.deepEqual(restored.stats.history, stats.history, "a restored backup keeps the pattern it carried");
});

test("a hand-edited backup cannot make the chart outnumber the interruptions", () => {
  const forged = {
    totals: core.emptyStatTotals(),
    history: [{ day: keyOf(NOW), ...core.emptyStatTotals(), interruptions: 1, hours: hoursWith({ 3: 999 }) }]
  };
  const file = JSON.stringify({
    _type: "fitshield-settings-backup",
    schema: backup.SCHEMA_VERSION,
    settings: { stats: forged }
  });
  const restored = backup.normalizeImported(backup.extractSettings(backup.parseBackup(file)));
  const rhythm = core.interruptionRhythm(restored.stats, NOW);

  assert.equal(rhythm.timed, 0);
  assert.equal(rhythm.untimed, 1);
});

// ---------------------------------------------------------------------------
// The four-week summary
// ---------------------------------------------------------------------------

test("the window is the last 28 local days, today included", () => {
  const stats = statsOf(
    dayWith(at(-(core.RHYTHM_DAYS - 1), 10), { 10: 2 }),
    dayWith(at(-core.RHYTHM_DAYS, 11), { 11: 50 }),
    dayWith(at(0, 9), { 9: 3 })
  );
  const rhythm = core.interruptionRhythm(stats, NOW);

  assert.equal(core.RHYTHM_DAYS, 28);
  assert.equal(rhythm.days, 28);
  assert.equal(rhythm.from, keyOf(at(-27, 0)));
  assert.equal(rhythm.to, keyOf(NOW));
  assert.equal(rhythm.hours[11], 0, "a day 28 days back has aged out of the window");
  assert.equal(rhythm.hours[10], 2);
  assert.equal(rhythm.timed, 5);
});

test("the window counts calendar days across a daylight-saving change, not 24-hour blocks", () => {
  // 8 March 2026 is a spring-forward Sunday in much of North America. Whatever
  // the test machine's zone, 28 local days back from 1 April is 5 March.
  const april = new Date(2026, 3, 1, 12);
  const rhythm = core.interruptionRhythm(statsOf(), april);
  assert.equal(rhythm.from, "2026-03-05");
  assert.equal(rhythm.to, "2026-04-01");
});

test("there is no pattern until enough interruptions carry an hour", () => {
  const few = core.interruptionRhythm(statsOf(dayWith(at(0, 21), { 21: core.RHYTHM_MIN_TIMED - 1 })), NOW);
  assert.equal(few.hasPattern, false);
  assert.equal(few.peak, null, "no busiest stretch is named from a handful of events");
  assert.equal(few.busiestWeekday, null);

  const enough = core.interruptionRhythm(statsOf(dayWith(at(0, 21), { 21: core.RHYTHM_MIN_TIMED })), NOW);
  assert.equal(enough.hasPattern, true);
  assert.ok(enough.peak);
});

test("untimed interruptions do not count toward a pattern", () => {
  const rhythm = core.interruptionRhythm(statsOf(dayWith(at(0, 21), { 21: 2 }, { untimed: 40 })), NOW);
  assert.equal(rhythm.hasPattern, false);
  assert.equal(rhythm.untimed, 40);
});

test("a cluster narrower than the stretch is reported from where it starts", () => {
  const rhythm = core.interruptionRhythm(statsOf(dayWith(at(0, 21), { 21: 4, 22: 3 })), NOW);
  assert.deepEqual(rhythm.peak, { start: 21, end: 0, count: 7 }, "9 PM to midnight, not 8 to 11 PM");
});

test("the busiest stretch wraps past midnight", () => {
  const rhythm = core.interruptionRhythm(statsOf(dayWith(at(0, 23), { 23: 3, 0: 2, 1: 2, 14: 1 })), NOW);
  assert.deepEqual(rhythm.peak, { start: 23, end: 2, count: 7 });
});

test("the busiest stretch is the one with the most interruptions", () => {
  const rhythm = core.interruptionRhythm(
    statsOf(dayWith(at(0, 12), { 12: 2, 13: 1, 19: 2, 20: 2, 21: 1 }), dayWith(at(-3, 20), { 20: 1 })),
    NOW
  );
  assert.deepEqual(rhythm.peak, { start: 19, end: 22, count: 6 });
});

test("two separate stretches with the same count are a tie, and no stretch is named", () => {
  const rhythm = core.interruptionRhythm(statsOf(dayWith(at(0, 8), { 8: 3, 20: 3 })), NOW);
  assert.equal(rhythm.hasPattern, true);
  assert.equal(rhythm.peak, null);
});

test("an evenly spread day has no busiest stretch", () => {
  const all = {};
  for (let hour = 0; hour < 24; hour += 1) {
    all[hour] = 1;
  }
  assert.equal(core.interruptionRhythm(statsOf(dayWith(at(0, 1), all)), NOW).peak, null);
});

test("the busiest weekday counts every interruption, including untimed ones", () => {
  const monday = at(-2, 20); // 21 December 2026
  const tuesday = at(-1, 20);
  const rhythm = core.interruptionRhythm(
    statsOf(dayWith(monday, { 20: 3 }, { untimed: 4 }), dayWith(tuesday, { 20: 5 })),
    NOW
  );

  assert.equal(monday.getDay(), 1);
  assert.equal(rhythm.weekdays[1], 7);
  assert.equal(rhythm.weekdays[2], 5);
  assert.equal(rhythm.busiestWeekday, 1);
  assert.equal(rhythm.weekdays.reduce((a, b) => a + b, 0), rhythm.interruptions);
});

test("a tie between weekdays names no busiest day", () => {
  const rhythm = core.interruptionRhythm(statsOf(dayWith(at(-2, 20), { 20: 3 }), dayWith(at(-1, 20), { 20: 3 })), NOW);
  assert.equal(rhythm.busiestWeekday, null);
});

test("no history at all is an empty, well-formed summary", () => {
  [undefined, null, {}, { history: "x" }, statsOf()].forEach((stats) => {
    const rhythm = core.interruptionRhythm(stats, NOW);
    assert.equal(rhythm.hours.length, 24);
    assert.equal(rhythm.weekdays.length, 7);
    assert.equal(rhythm.interruptions, 0);
    assert.equal(rhythm.hasPattern, false);
    assert.equal(rhythm.peak, null);
  });
});

test("the hour chart never outnumbers the stats panels for the same days", () => {
  let stats = {};
  for (let i = 0; i < 40; i += 1) {
    stats = record(stats, "interruptions", at(-(i % 30), (i * 7) % 24));
  }
  const rhythm = core.interruptionRhythm(stats, NOW);
  const inWindow = stats.history
    .filter((entry) => entry.day >= rhythm.from && entry.day <= rhythm.to)
    .reduce((sum, entry) => sum + entry.interruptions, 0);

  assert.equal(rhythm.interruptions, inWindow);
  assert.ok(rhythm.timed <= rhythm.interruptions);
  assert.equal(rhythm.timed + rhythm.untimed, rhythm.interruptions);
});

// ---------------------------------------------------------------------------
// The Settings panel, executed
// ---------------------------------------------------------------------------

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    style: {},
    className: "",
    id: "",
    title: "",
    scope: "",
    checked: false,
    _text: "",
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    },
    set textContent(value) {
      this.children = [];
      this._text = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((node) => this.children.push(node));
    },
    replaceChildren(...nodes) {
      this.children = nodes.slice();
      this._text = "";
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    all(predicate, out = []) {
      this.children.forEach((child) => {
        if (predicate(child)) {
          out.push(child);
        }
        child.all(predicate, out);
      });
      return out;
    }
  };
}

async function settled() {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

async function bootPanel(store) {
  const body = makeElement("div");
  body.id = "rhythmBody";
  const data = { ...store };
  const listeners = [];

  const sandbox = {
    document: {
      getElementById: (id) => (id === "rhythmBody" ? body : null),
      createElement: (tag) => makeElement(tag),
      documentElement: { lang: "en-US" },
      querySelectorAll: () => [],
      addEventListener() {}
    },
    console: { error() {}, warn() {}, log() {} },
    chrome: {
      storage: {
        local: {
          get(keys) {
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((key) => {
              if (key in data) {
                out[key] = data[key];
              }
            });
            return Promise.resolve(out);
          },
          set(partial) {
            const changes = {};
            Object.entries(partial).forEach(([key, value]) => {
              changes[key] = { oldValue: data[key], newValue: value };
              data[key] = value;
            });
            listeners.forEach((fn) => fn(changes, "local"));
            return Promise.resolve();
          }
        },
        onChanged: { addListener: (fn) => listeners.push(fn) }
      },
      runtime: { getURL: (p) => p, sendMessage: () => Promise.resolve({ ok: true }) }
    },
    FitShieldCore: core,
    FitShieldI18n: {
      t(key, subs) {
        const entry = EN[key];
        return entry
          ? String(entry.message).replace(/\$(\d)/g, (_, n) => String((subs || [])[Number(n) - 1] ?? ""))
          : key;
      },
      displayLocale: () => "en-US",
      ready: Promise.resolve(),
      onChange() {}
    },
    // Date is the real one: the panel reads "now" itself, so the fixtures below
    // are built relative to the real clock.
    Date,
    Intl,
    Math,
    setTimeout,
    clearTimeout,
    Promise
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(PREFERENCES, sandbox, { filename: "preferences.js" });
  await settled();

  return { body, storage: sandbox.chrome.storage.local };
}

const realToday = (hour) => {
  const date = new Date();
  date.setHours(hour, 10, 0, 0);
  return date;
};

const statsAt = (hourCounts) => {
  let stats = {};
  Object.entries(hourCounts).forEach(([hour, count]) => {
    stats = record(stats, "interruptions", realToday(Number(hour)), count);
  });
  return stats;
};

const fmtHour = (hour) => new Intl.DateTimeFormat("en-US", { hour: "numeric" }).format(new Date(2001, 0, 1, hour));
const fill = (key, subs) => EN[key].message.replace(/\$(\d)/g, (_, n) => String(subs[Number(n) - 1]));

test("Settings has the panel, and every string it renders exists in English", () => {
  assert.match(SETTINGS_HTML, /<section id="interruption-rhythm" class="section">/);
  assert.match(SETTINGS_HTML, /<div id="rhythmBody"/);

  const asked = [...new Set([...PREFERENCES.matchAll(/"(rhythm[A-Z][A-Za-z]+)"/g)].map((m) => m[1]))].filter((key) => key !== "rhythmBody");
  assert.ok(asked.length >= 7, "the panel's strings were not found in preferences.js");
  asked.forEach((key) => assert.ok(EN[key], `preferences.js asks for ${key}, which English does not define`));
});

test("with too few interruptions the panel says when the pattern will appear", async () => {
  const { body } = await bootPanel({ stats: statsAt({ 21: 2 }) });

  assert.equal(body.textContent, fill("rhythmNotEnough", [core.RHYTHM_MIN_TIMED]));
  assert.equal(body.all((node) => node.className === "rhythm-chart").length, 0, "no chart is drawn from two events");
});

test("with a pattern the panel names the busiest stretch in the reader's hour format", async () => {
  const { body } = await bootPanel({ stats: statsAt({ 21: 4, 22: 2, 8: 1 }) });
  const text = body.textContent;

  assert.ok(text.includes(fill("rhythmPeak", [fmtHour(21), fmtHour(0), 6, 7])), text);
  assert.ok(text.includes(fmtHour(21)), "hours are formatted by Intl for the display locale");
});

test("the chart is decoration; the table carries every non-zero hour", async () => {
  const { body } = await bootPanel({ stats: statsAt({ 21: 4, 22: 2, 8: 1 }) });

  const [chart] = body.all((node) => node.className === "rhythm-chart");
  assert.ok(chart, "a chart is drawn once there is a pattern");
  assert.equal(chart.getAttribute("aria-hidden"), "true");
  assert.equal(chart.children.length, 24);

  const peakBars = chart.children.filter((bar) => bar.className.split(" ").includes("in-peak"));
  assert.equal(peakBars.length, core.RHYTHM_PEAK_HOURS);
  assert.equal(chart.children[21].style.height, "100%");
  assert.equal(chart.children[22].style.height, "50%");
  assert.equal(chart.children[3].style.height, "0%");
  assert.ok(!chart.children[3].className.includes("has-count"));

  const [table] = body.all((node) => node.tagName === "TABLE");
  assert.ok(table, "the counts must be reachable without the chart");
  const rows = table.all((node) => node.tagName === "TR").slice(1);
  assert.deepEqual(
    rows.map((row) => row.textContent),
    [
      `${fill("scheduleRange", [fmtHour(8), fmtHour(9)])}1`,
      `${fill("scheduleRange", [fmtHour(21), fmtHour(22)])}4`,
      `${fill("scheduleRange", [fmtHour(22), fmtHour(23)])}2`
    ]
  );
  table.all((node) => node.tagName === "TH").forEach((cell) => assert.ok(cell.scope === "col" || cell.scope === "row"));
});

test("a tie is said plainly rather than resolved by array order", async () => {
  const { body } = await bootPanel({ stats: statsAt({ 8: 3, 20: 3 }) });
  assert.ok(body.textContent.includes(EN.rhythmNoPeak.message));
  assert.ok(!body.textContent.includes("Busiest stretch"));
});

test("interruptions from before hours were kept are reported, not spread across the chart", async () => {
  const stats = statsAt({ 21: 5 });
  stats.history[0].interruptions += 3;
  const { body } = await bootPanel({ stats });

  assert.ok(body.textContent.includes(fill("rhythmUntimed", [3])));
  assert.ok(body.textContent.includes(fill("rhythmPeak", [fmtHour(21), fmtHour(0), 5, 5])));
});

test("the panel follows a new interruption recorded while Settings is open", async () => {
  const { body, storage } = await bootPanel({ stats: statsAt({ 21: 4 }) });
  assert.equal(body.textContent, fill("rhythmNotEnough", [core.RHYTHM_MIN_TIMED]));

  const { stats } = await storage.get(["stats"]);
  await storage.set({ stats: record(stats, "interruptions", realToday(21)) });

  assert.ok(body.textContent.includes(fill("rhythmPeak", [fmtHour(21), fmtHour(0), 5, 5])), body.textContent);
});
