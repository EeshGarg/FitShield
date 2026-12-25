#!/usr/bin/env node
"use strict";
/*
 * Cross-engine parity fixture: the JS engine's answers, for the Kotlin side to match.
 *
 * Two engines implement the same rules (extension/fitshield-core.js and the Android
 * adapter's pure Kotlin under android/app/src/main/java). Each has its own green
 * tests, and two suites can certify a disagreement indefinitely if neither ever
 * compares itself to the other. This generator runs the JS engine over seeded and
 * hostile inputs and writes the answers to
 *   android/logic/src/main/resources/parity-cases.txt
 * which LogicTests.kt (the :logic:logicTest task) replays against the Kotlin
 * functions. `--check` (used by test/logic-parity-fixture.test.js) fails when the
 * committed file no longer matches what the engine says today.
 *
 * Zero dependencies, no Math.random: a fixed-seed PRNG, so output is byte-stable.
 * Cases that depend on the local time zone run in a child process started with TZ
 * set, once per zone; the Kotlin side sets the same default zone around each case.
 *
 * File format: UTF-8, LF. '#' lines are comments (the header carries per-kind
 * counts the Kotlin side checks, so a case that is silently skipped fails).
 * Every other line is one case: KIND then fields, tab-separated. Strings are
 * escaped: backslash, tab, LF, CR and every char outside printable ASCII become
 * \\, \t, \n, \r, \uXXXX (UTF-16 code units). Numbers are JS String(n) text
 * ("NaN", "Infinity", "-Infinity", "1e+21"), which Java's Double parser reads.
 * Ledger entries are numbers or the markers !str !null !bool !obj (a non-number
 * JSON value, which the engine must drop); an empty ledger is "-".
 *
 * INPUT-DOMAIN MAPPINGS (where the engines legitimately differ in what they take):
 *
 *  SCHED_PARSE   Schedule.parseMinutes(s) <-> minutesOf(core, s). Result is
 *                minutes or "null". core trims (String.trim) before matching
 *                TIME_PATTERN, so Kotlin must trim the same JS whitespace set.
 *  SCHED_WINDOW  Schedule.withinWindow(enabled, start, end, nowMin) <->
 *                core.evaluateSchedule({mode: enabled ? "windows" : "always",
 *                windows: [{days: all seven, start, end}]}, Date at nowMin on a
 *                fixed Wednesday).active. All seven days, because Kotlin has no
 *                per-day windows. An unparseable window is DROPPED by core
 *                (-> "always" -> active), which is why Kotlin returns true.
 *  SETTINGS_TIME SettingsRules.isTime(s) <-> the import contract "core keeps the
 *                value unchanged": core.normalizeTime(s, null) === s. Import is
 *                canonical-only (HH:MM, no padding, no one-digit hour), stricter
 *                than the trimming display parser, by design.
 *  CLAMP_INT     SettingsRules.clampInt(v, min, max) (Long?, null for non-finite)
 *                <-> core.normalizeTheme({radius|popupWidth: v}) which rounds then
 *                clamps. v is a JSON number; strings are rejected by Kotlin's type
 *                check before this function and have no case.
 *  PASS_EVAL     PassLimit.evaluate(PassLimit.parseValues(ledger),
 *                PassLimitChange.storedInt(limitText, 20),
 *                PassLimitChange.storedInt(cooldownText, 240), now)
 *                <-> core.evaluatePassLimit(ledger, {passDailyLimit,
 *                passCooldownMinutes}, now). The limit and cooldown reach Kotlin
 *                as the preference text of a number, so the bridge's own
 *                text-to-int conversion is the one under test. Kotlin's null
 *                `left` is -1, and an absent resetsAt/availableAt is 0.
 *                Limit and cooldown values include NaN and +-Infinity (both read as
 *                0 = off), and numbers whose text has an
 *                exponent (see EXPONENT TEXT below).
 *  PASS_APPEND   PassLimit.append <-> core.appendPassLedger.
 *  PASS_REQUEST  PassLimitChange.applyRaw(State(limit, cooldown,
 *                pendingFrom(l, c, at, now)), text(reqLimit), text(reqCooldown),
 *                now) <-> core.resolvePassLimits, composed as background.js setPassLimits does
 *                (settle what is due, then the explicit request). About a third of the
 *                cases request ONE field: "-" = Kotlin's null = not requested, JS
 *                explicit {limit, cooldown} per field. Requested values are finite (Kotlin
 *                rejects NaN/Infinity requests outright; JS reads them as 0).
 *
 *  SCHED_WINDOW_AT  Schedule.withinWindowAt(true, start, end, epochMs, ZoneId.of(tz)) <->
 *                core.evaluateSchedule({mode: "windows", windows: [{days: all seven,
 *                start, end}], until: null}, new Date(epochMs)).active, computed in a
 *                child with TZ=tz. Instants sit at the edges of each 2026 skipped or
 *                repeated interval and +-1 minute around window starts and ends, for
 *                same-day, overnight, in-gap/in-overlap, start == end and unparseable
 *                windows; a seeded shuffle bounds the rows per zone.
 *  TZ_RULES     zone, generator tzdata version, scan from/to (epoch ms), transitions
 *                "ms:offsetBeforeMin:offsetAfterMin,..." (east-positive) or "-". One row per
 *                SCHED_WINDOW_AT zone. The AT rows are only comparable while the JVM's tzdb
 *                has the same transitions as the generator's ICU, so the Kotlin replay
 *                compares them first and skips (loudly) a zone whose rules differ.
 *  NEXT_BOUNDARY (deliberately absent) JS nextScheduleBoundary returns the next flip
 *                of EITHER kind (start or end, plus until and all-day midnight);
 *                Kotlin Schedule.nextStartAfter returns only the next START. The
 *                contracts differ, so a comparison would assert nothing true.
 *
 * EXPONENT TEXT (formerly a known divergence, now pinned): core used to read an integer
 * setting with parseInt(String(v)), so 1e21 read as 1 and 1e-7 as 1. clampInt now
 * reads a number as a number (Math.trunc), so 1e21 clamps to the maximum and 1e-7
 * to 0 like Kotlin; the exponent cases are in PASS_EVAL and PASS_REQUEST.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const OUT = path.join(__dirname, "..", "android", "logic", "src", "main", "resources", "parity-cases.txt");
const SEED = 0x46535031; // "FSP1"
// SCHED_WINDOW_AT carries its zone in the row (Kotlin passes a ZoneId), so these are
// not default-zone replays; Havana changes at midnight, Kolkata never changes.
const AT_ZONES = ["America/New_York", "Europe/London", "Australia/Lord_Howe", "America/Havana", "Asia/Kolkata"];
const AT_MAX_PER_ZONE = 300;
// The UTC-offset scan window shared by atLines and the TZ_RULES fingerprint; the Kotlin
// replay reads both bounds from the row, so this is the only place they are defined.
const SCAN_FROM = Date.UTC(2025, 11, 31, 0, 0);
const SCAN_TO = Date.UTC(2027, 0, 2, 0, 0);
const ZONES = ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Auckland", "Australia/Lord_Howe"];

function prng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function esc(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (c === "\\") out += "\\\\";
    else if (c === "\t") out += "\\t";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (code < 0x20 || code > 0x7e) out += "\\u" + code.toString(16).padStart(4, "0");
    else out += c;
  }
  return out;
}

const numText = (n) => String(n);

function loadCore() {
  return require(path.join(__dirname, "..", "extension", "fitshield-core.js"));
}

// ---------------------------------------------------------------------------
// Zone-independent cases (run in the UTC child so Date construction is fixed)
// ---------------------------------------------------------------------------

const HOSTILE_TIMES = [
  "", " ", ":", "7:", ":05", "7:5", "+7:+5", "-0:-0", "7:+5", "+7:05", "-7:05", "07:005", "007:05",
  "24:00", "7:60", "2:60", "25:00", "23:59", "00:00", "0:00", "7:05", "07:05", "9:09", "19:59", "20:00",
  "12:30:00", "1e1:00", "0x7:00", "7.5:00", "07:05am", "7 :05", "7: 05", "07:05\n", "7:05\r\n", " 7:05",
  "7:05 ", "\t07:05\t", "\u00a007:05", "07:05\u00a0", "\u20287:05", "\u2029", "\ufeff07:05", "\u180e07:05",
  "\u00857:05", "\u200b07:05", "\u3000" + "07:05", "07:05\u0000", "\u0000", "٠٧:٠٥", "０７:０５", "١٢:٣٠",
  "7\u066b05", "07:05:", "07::05", "7:5\n", "\n7:05", "1:00", "1:0", "01:0", "-1:00", "00:60", "0:5"
];

function randomTimeString(rand) {
  const alphabet = "0123456789:+- \t\n";
  const len = 1 + Math.floor(rand() * 7);
  let s = "";
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
  return s;
}

function randomValidTime(rand) {
  const h = Math.floor(rand() * 24);
  const m = Math.floor(rand() * 60);
  const pad = rand() < 0.5;
  return (pad ? String(h).padStart(2, "0") : String(h)) + ":" + String(m).padStart(2, "0");
}

function timeInputs(rand) {
  const seen = new Set(HOSTILE_TIMES);
  const list = HOSTILE_TIMES.slice();
  for (let i = 0; i < 150; i++) {
    const s = rand() < 0.5 ? randomValidTime(rand) : randomTimeString(rand);
    if (!seen.has(s)) { seen.add(s); list.push(s); }
  }
  return list;
}

// core does not export timeToMinutes; it is normalizeTime then h*60+m, restated here.
function minutesOf(core, s) {
  const n = core.normalizeTime(s, null);
  return n === null ? null : Number(n.slice(0, 2)) * 60 + Number(n.slice(3));
}

function zoneFreeLines(core) {
  const rand = prng(SEED);
  const lines = [];

  const times = timeInputs(rand);
  times.forEach((s) => {
    const r = minutesOf(core, s);
    lines.push(["SCHED_PARSE", esc(s), r === null ? "null" : String(r)]);
  });

  const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
  const edges = ["07:05", "18:00", "23:00", "22:00", "02:00", "00:00", "23:59", "10:00", "7:5", "+7:+5", "24:00", " 7:05"];
  const windowCase = (enabled, start, end, nowMin) => {
    const schedule = { mode: enabled ? "windows" : "always", windows: [{ days: ALL_DAYS, start, end }], until: null };
    const at = new Date(2026, 5, 10, Math.floor(nowMin / 60), nowMin % 60, 0, 0); // Wednesday
    const active = core.evaluateSchedule(schedule, at).active;
    lines.push(["SCHED_WINDOW", enabled ? "1" : "0", esc(start), esc(end), String(nowMin), active ? "1" : "0"]);
  };
  // Boundary minutes around every edge pair.
  edges.forEach((a) => edges.forEach((b) => {
    [minutesOf(core, a), minutesOf(core, b)].forEach((m) => {
      if (m === null) { [0, 600, 1439].forEach((n) => windowCase(true, a, b, n)); return; }
      [m - 1, m, m + 1].forEach((n) => { if (n >= 0 && n < 1440) windowCase(true, a, b, n); });
    });
  }));
  windowCase(false, "18:00", "23:00", 600);
  windowCase(false, "garbage", "", 0);
  for (let i = 0; i < 300; i++) {
    const start = rand() < 0.85 ? randomValidTime(rand) : times[Math.floor(rand() * times.length)];
    const end = rand() < 0.85 ? randomValidTime(rand) : times[Math.floor(rand() * times.length)];
    windowCase(rand() < 0.9, start, end, Math.floor(rand() * 1440));
  }

  times.forEach((s) => {
    lines.push(["SETTINGS_TIME", esc(s), core.normalizeTime(s, null) === s ? "1" : "0"]);
  });

  const numbers = [
    0, -0, 1, -1, 0.5, -0.5, 1.5, 2.5, -2.5, 0.49999999999999994, 1000.5, 999.5, 1001, 48, 49, 419, 419.5, 420,
    620, 620.5, 621, 2147483647, 2147483648, 4294967295, 4294967296, -2147483649, 1e12 + 1, -1e12, 1e15, 1e300,
    -1e300, 5e-324, NaN, Infinity, -Infinity, 9007199254740993
  ];
  for (let i = 0; i < 80; i++) numbers.push(Math.round((rand() * 2400 - 600) * 100) / 100);
  [["radius", 0, 1000], ["popupWidth", 420, 620]].forEach(([key, min, max]) => {
    numbers.forEach((v) => {
      const out = core.normalizeTheme({ [key]: v })[key];
      lines.push(["CLAMP_INT", String(min), String(max), numText(v), out === undefined ? "null" : String(out)]);
    });
  });

  return lines;
}

// ---------------------------------------------------------------------------
// Zone-dependent cases (run in a child with TZ set; see runZone)
// ---------------------------------------------------------------------------

const HOUR = 3600000;
const MIN = 60000;

function ledgerMarker(rand) {
  const kinds = ["!str", "!null", "!bool", "!obj"];
  return kinds[Math.floor(rand() * kinds.length)];
}

function ledgerToJs(tokens) {
  return tokens.map((t) => {
    if (t === "!str") return "123";
    if (t === "!null") return null;
    if (t === "!bool") return true;
    if (t === "!obj") return {};
    return Number(t);
  });
}

function ledgerText(tokens) {
  return tokens.length ? tokens.join(",") : "-";
}

function zoneLines(core, zone) {
  const rand = prng(SEED ^ [...zone].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261));
  const lines = [];
  const mid = (at, off) => new Date(new Date(at).getFullYear(), new Date(at).getMonth(), new Date(at).getDate() + off).getTime();

  const bases = [
    0, 1, 4102444800000, Date.UTC(2026, 2, 8, 7, 30), Date.UTC(2026, 2, 8, 12, 0), Date.UTC(2026, 2, 29, 1, 30),
    Date.UTC(2026, 3, 5, 15, 30), Date.UTC(2026, 9, 3, 15, 30), Date.UTC(2026, 10, 1, 5, 30), Date.UTC(2026, 10, 1, 6, 30),
    Date.UTC(2026, 11, 31, 23, 59), Date.UTC(2026, 5, 10, 12, 0)
  ];
  const limitNumbers = [1e21, -1e21, 1e-7, -1e-7, 1e300, 5e-324, 1.5e21, 2.5e-7, 0, -0, 1, 2, 3, 5, 19, 20, 21, 100, 240, 241, 300, -1, -5, 0.5, 2.9, -0.5, 19.99, 2147483647, 2147483648, 4294967296, 1e12 + 1, -1e12, NaN, Infinity, -Infinity];

  const ledgerAround = (now) => {
    const n = Math.floor(rand() * 8);
    const out = [];
    for (let i = 0; i < n; i++) {
      const pick = rand();
      let t;
      if (pick < 0.12) t = ledgerMarker(rand);
      else if (pick < 0.2) t = numText([0, -1, NaN, Infinity, -Infinity, 8.64e15, 1e16, 1.5][Math.floor(rand() * 8)]);
      else if (pick < 0.3) t = numText([mid(now, 0) - 1, mid(now, 0), mid(now, -1), mid(now, -1) - 1, now + 72 * HOUR, now + 72 * HOUR + 1, now + 71 * HOUR][Math.floor(rand() * 7)]);
      else t = numText(Math.max(1, Math.floor(now + (rand() * 110 - 30) * HOUR)));
      out.push(t);
    }
    if (rand() < 0.04) for (let i = 0; i < 70; i++) out.push(numText(Math.max(1, now - (70 - i) * 5 * MIN)));
    return out;
  };

  const caseNow = () => {
    const base = bases[Math.floor(rand() * bases.length)];
    const jitter = rand() < 0.3 ? 0 : Math.floor((rand() * 60 - 30) * HOUR);
    return Math.max(0, base + jitter);
  };

  for (let i = 0; i < 160; i++) {
    const now = caseNow();
    const tokens = ledgerAround(now);
    const lim = limitNumbers[Math.floor(rand() * limitNumbers.length)];
    const cool = rand() < 0.5 ? limitNumbers[Math.floor(rand() * limitNumbers.length)] : Math.floor(rand() * 300);
    const v = core.evaluatePassLimit(ledgerToJs(tokens), { passDailyLimit: lim, passCooldownMinutes: cool }, now);
    lines.push([
      "PASS_EVAL", zone, numText(lim), numText(cool), String(now), ledgerText(tokens),
      v.ok ? "1" : "0", v.reason || "-", String(v.resetsAt || 0), String(v.availableAt || 0),
      String(v.passesUsedToday), String(v.passesLeftToday === null ? -1 : v.passesLeftToday), String(v.nextPassAt)
    ]);
  }

  for (let i = 0; i < 50; i++) {
    const now = caseNow();
    const tokens = ledgerAround(now);
    const out = core.appendPassLedger(ledgerToJs(tokens), now);
    lines.push(["PASS_APPEND", zone, String(now), ledgerText(tokens), out.length ? out.join(",") : "-"]);
  }

  const pendNum = [0, 1, 3, 20, 25, 50, 100, 240, 300, -1, 2.5, 4294967296, 1e12 + 1];
  const reqNum = [1e21, -1e21, 1e-7, 1e300, 0, 1, 2, 3, 5, 10, 20, 21, 30, 60, 120, 240, 241, 1000, -1, -0.5, 0.5, 2.9, 2147483648, 4294967296, 1e12 + 1, -1e12, 1e15];
  for (let i = 0; i < 220; i++) {
    const now = caseNow();
    const curL = Math.floor(rand() * 22);
    const curC = rand() < 0.5 ? 0 : Math.floor(rand() * 241);
    let pend = ["-", "-", "-"];
    const kind = rand();
    if (kind > 0.35) {
      const pl = rand() < 0.1 ? "!str" : numText(pendNum[Math.floor(rand() * pendNum.length)]);
      const pc = rand() < 0.1 ? "!str" : numText(pendNum[Math.floor(rand() * pendNum.length)]);
      const ats = ["-", numText(now - HOUR), numText(now + HOUR), numText(now + 48 * HOUR), numText(now + 50 * HOUR), "0", "-1",
        numText(mid(now, 1)), numText(now), numText(now + 0.5), "!str", "Infinity", "NaN", "1e19"];
      pend = [pl, pc, ats[Math.floor(rand() * ats.length)]];
    }
    let reqL = reqNum[Math.floor(rand() * reqNum.length)];
    let reqC = reqNum[Math.floor(rand() * reqNum.length)];
    // One case in three requests a single field (the other stays undefined here and
    // "-" in the fixture, Kotlin's null = not requested).
    const only = rand();
    if (only < 0.17) reqC = undefined;
    else if (only < 0.33) reqL = undefined;
    const field = (t) => (t === "-" ? undefined : t === "!str" ? "x" : Number(t));
    const pendingObj = pend[0] === "-" && pend[1] === "-"
      ? undefined
      : { passDailyLimit: field(pend[0]), passCooldownMinutes: field(pend[1]), effectiveAt: field(pend[2]) };
    // A pending object missing either limit field is not a pending change in either engine;
    // Kotlin gets "-" for a missing field, which pendingFrom reads as a non-number (null).
    // The composition background.js setPassLimits uses: settle what is due first (a read),
    // then apply the explicit request to what that left in force.
    const inForce = { passDailyLimit: curL, passCooldownMinutes: curC };
    const settled = core.resolvePassLimits({ stored: inForce, enforced: inForce, pending: pendingObj, now });
    const r = core.resolvePassLimits({
      stored: {
        passDailyLimit: reqL === undefined ? settled.effective.passDailyLimit : reqL,
        passCooldownMinutes: reqC === undefined ? settled.effective.passCooldownMinutes : reqC
      },
      enforced: settled.effective,
      pending: settled.pending,
      explicit: { limit: reqL !== undefined, cooldown: reqC !== undefined },
      now
    });
    const p = r.pending;
    lines.push([
      "PASS_REQUEST", zone, String(now), String(curL), String(curC), pend[0], pend[1], pend[2],
      reqL === undefined ? "-" : numText(reqL), reqC === undefined ? "-" : numText(reqC), String(r.effective.passDailyLimit), String(r.effective.passCooldownMinutes),
      p ? [p.passDailyLimit, p.passCooldownMinutes, p.effectiveAt].join(",") : "-"
    ]);
  }
  return lines;
}

const fmtMin = (m) => { const x = ((m % 1440) + 1440) % 1440; return String(Math.floor(x / 60)).padStart(2, "0") + ":" + String(x % 60).padStart(2, "0"); };

// Minute scan of the process zone (TZ) for changes of its UTC offset over the scan
// window. t is the first minute carrying the new offset; delta>0 means clocks went forward.
function offsetTransitions() {
  const transitions = [];
  let prev = new Date(SCAN_FROM).getTimezoneOffset();
  for (let t = SCAN_FROM + MIN; t < SCAN_TO; t += MIN) {
    const off = new Date(t).getTimezoneOffset();
    if (off !== prev) { transitions.push({ t, delta: prev - off, before: 0 - prev, after: 0 - off }); prev = off; }
  }
  return transitions;
}

// TZ_RULES fingerprint of the zone: this machine's tzdata version and the zone's offset
// transitions as "instantMs:offsetBeforeMin:offsetAfterMin" (offsets east of UTC, the
// java.time sign), "-" when there are none.
function tzRulesLine(zone) {
  const tr = offsetTransitions().map((x) => `${x.t}:${x.before}:${x.after}`);
  return ["TZ_RULES", zone, process.versions.tz || "unknown", String(SCAN_FROM), String(SCAN_TO), tr.length ? tr.join(",") : "-"];
}

function atLines(core, zone) {
  const rand = prng(SEED ^ 0x41540000 ^ [...zone].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261));
  const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
  // Transitions of 2026: minute scan for a change of the zone's UTC offset.
  const transitions = offsetTransitions();
  const wallMin = (t) => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes(); };
  const shapes = [["09:00", "17:00"], ["22:00", "06:00"], ["00:00", "00:00"], ["bogus", "25:00"]];
  const days = []; // local calendar days to probe
  const addDay = (t, off) => { const d = new Date(t); days.push([d.getFullYear(), d.getMonth(), d.getDate() + off]); };
  const instants = [];
  const atLocal = (day, minute) => new Date(day[0], day[1], day[2], 0, minute).getTime();
  transitions.forEach(({ t, delta }) => {
    const len = Math.abs(delta) * MIN;
    [-MIN, 0, MIN, len - MIN, len, len + MIN, -len, -len - MIN, 2 * len].forEach((o) => instants.push(t + o));
    const before = wallMin(t - MIN), after = wallMin(t);
    const lo = Math.min(before, after), hi = Math.max(before, after) + 1;
    shapes.push([fmtMin(lo - 60), fmtMin(hi + 60)], [fmtMin(lo + 30), fmtMin(hi + 120)], [fmtMin(lo - 120), fmtMin(lo + 30)],
      [fmtMin(hi + 60), fmtMin(lo + 30)], [fmtMin(lo), fmtMin(lo)], [fmtMin(before), fmtMin(after)], [fmtMin(after), fmtMin(before)],
      [fmtMin(lo), fmtMin(hi)], [fmtMin(hi), fmtMin(lo)]);
    addDay(t, -1); addDay(t, 0); addDay(t, 1);
  });
  addDay(Date.UTC(2026, 5, 10, 12), 0); addDay(Date.UTC(2026, 0, 15, 12), 0);
  const uniqShapes = [...new Map(shapes.map((x) => [x.join("|"), x])).values()];
  const rows = new Map();
  const push = (start, end, ms) => {
    if (!Number.isFinite(ms)) return;
    const key = start + "|" + end + "|" + ms;
    if (rows.has(key)) return;
    const active = core.evaluateSchedule({ mode: "windows", windows: [{ days: ALL_DAYS, start, end }], until: null }, new Date(ms)).active;
    rows.set(key, ["SCHED_WINDOW_AT", zone, esc(start), esc(end), String(ms), active ? "1" : "0"]);
  };
  uniqShapes.forEach(([start, end]) => {
    const sm = minutesOf(core, start), em = minutesOf(core, end);
    const edgeMins = [sm, em].filter((m) => m !== null);
    days.forEach((day) => {
      edgeMins.forEach((m) => [-1, 0, 1].forEach((d) => push(start, end, atLocal(day, m + d))));
      push(start, end, atLocal(day, 720));
    });
    instants.forEach((ms) => push(start, end, ms));
  });
  const all = [...rows.values()];
  // Seeded Fisher-Yates, then keep a bounded sample; sorted for stable output.
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  return [tzRulesLine(zone)].concat(all.slice(0, AT_MAX_PER_ZONE).sort((a, b) => (a[2] + a[3] + a[1]).localeCompare(b[2] + b[3] + b[1]) || Number(a[4]) - Number(b[4])));
}

function runZone(zone, mode) {
  const res = spawnSync(process.execPath, [__filename, mode || "--worker", zone], {
    env: { ...process.env, TZ: zone },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.status !== 0) {
    throw new Error(`worker for ${zone} failed: ${res.stderr || res.error}`);
  }
  return res.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
}

function build() {
  const all = [];
  ZONES.forEach((zone) => {
    runZone(zone).forEach((f) => all.push(f));
  });
  AT_ZONES.forEach((zone) => {
    runZone(zone, "--worker-at").forEach((f) => all.push(f));
  });
  const counts = {};
  all.forEach((f) => { counts[f[0]] = (counts[f[0]] || 0) + 1; });
  const header = [
    "# FitShield cross-engine parity fixture. GENERATED by tools/gen-logic-parity.js; do not edit.",
    "# Expected values are the JS engine's (extension/fitshield-core.js). Replayed by android/logic LogicTests.kt.",
    "# seed " + SEED + " zones " + ZONES.join(" ") + " at-zones " + AT_ZONES.join(" "),
    ...Object.keys(counts).sort().map((k) => `# count ${k} ${counts[k]}`)
  ];
  return header.concat(all.map((f) => f.join("\t"))).join("\n") + "\n";
}

// --check compares the committed fixture with what this machine generates. The
// SCHED_WINDOW_AT rows of a zone are this machine's tzdata made visible, so when Node's
// tzdata differs from the generating machine's for a zone (different TZ_RULES
// transitions), that zone's AT rows cannot be regenerated here and are left out of the
// comparison, loudly; every other row and every other zone is still compared exactly.
// The tzdata version label alone never makes the fixture stale.
function comparable(current, fresh) {
  const rulesOf = (text) => new Map(text.split("\n").filter((l) => l.startsWith("TZ_RULES\t")).map((l) => { const f = l.split("\t"); return [f[1], f[5]]; }));
  const have = rulesOf(current), want = rulesOf(fresh);
  const drift = [...want].filter(([z, tr]) => have.has(z) && have.get(z) !== tr).map(([z]) => z);
  const norm = (text) => text.split("\n").filter((l) => {
    if (!drift.length) return true;
    if (l.startsWith("# count SCHED_WINDOW_AT ")) return false;
    if (l.startsWith("SCHED_WINDOW_AT\t") || l.startsWith("TZ_RULES\t")) return !drift.includes(l.split("\t")[1]);
    return true;
  }).map((l) => (l.startsWith("TZ_RULES\t") ? l.split("\t").map((x, k) => (k === 2 ? "" : x)).join("\t") : l)).join("\n");
  const note = drift.length ? `logic parity fixture: Node tzdata ${process.versions.tz} differs from the fixture's for ${drift.join(", ")}; those zones' SCHED_WINDOW_AT rows are not compared on this machine` : "";
  return [norm(current), norm(fresh), note];
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--worker-at") {
    if (process.env.TZ !== args[1]) throw new Error("worker TZ not set");
    process.stdout.write(atLines(loadCore(), args[1]).map((l) => l.join("\t")).join("\n") + "\n");
    return;
  }
  if (args[0] === "--worker") {
    const zone = args[1];
    if (process.env.TZ !== zone) throw new Error("worker TZ not set");
    const core = loadCore();
    const lines = (zone === "UTC" ? zoneFreeLines(core) : []).concat(zoneLines(core, zone));
    process.stdout.write(lines.map((l) => l.join("\t")).join("\n") + "\n");
    return;
  }
  const text = build();
  if (args.includes("--check")) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
    const [a, b, note] = comparable(current, text);
    if (note) console.log(note);
    if (a !== b) {
      console.error("logic parity fixture is stale; run `npm run gen:parity`");
      process.exit(1);
    }
    console.log("logic parity fixture: current (" + text.split("\n").filter((l) => l && l[0] !== "#").length + " cases)");
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log("wrote " + path.relative(process.cwd(), OUT));
}

main();
