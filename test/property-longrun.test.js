"use strict";
/**
 * Long-run reliability: weeks of simulated operation against the real worker.
 *
 * background.js and fitshield-core.js run in the vm harness with a FAKE CLOCK
 * (the sandbox's Date is replaced, so Date.now(), `new Date()` and every local
 * wall-clock getter follow the simulation). A seeded generator then plays tens
 * of days of events: alarm firings, alarms delivered late as after sleep,
 * worker deaths that lose all module state, browser restarts that drop alarms,
 * forward clock jumps, timezone changes (process.env.TZ, real DST transitions
 * included), schedule and settings edits, pass grants, "end all passes",
 * block-page countdown reads and statistics events.
 *
 * Properties, checked after every event once the worker has settled:
 *   1. a pass never outlives its granted duration;
 *   2. blocking at time t equals an independent schedule/pass oracle at t, no
 *      matter what history led there (no drift);
 *   3. storage stays bounded and no user setting is reset by a restart;
 *   4. the installed DNR rule set is the one a freshly started worker computes
 *      from the same settings and time.
 *
 * FS_PROP_SEED=<n> picks another corner of the space; FS_PROP_RUNS=<n> sets the
 * number of simulated runs (default 6, each 14-30 simulated days). A failure
 * message carries the seed and run index, so
 *   FS_PROP_SEED=<seed> node --test test/property-longrun.test.js
 * reproduces it exactly. There is no wall-clock dependence anywhere: time is a
 * variable the generator owns.
 *
 * Nothing here launches a browser.
 */

const test = require("node:test");
const { after } = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { blockedInTab, ruleMatchesHost, signature } = require("./helpers/dnr.js");

const BASE_SEED = Number.isFinite(Number(process.env.FS_PROP_SEED)) && process.env.FS_PROP_SEED !== ""
  ? Number(process.env.FS_PROP_SEED) >>> 0
  : 20261223;
const RUNS = Math.max(1, Number.parseInt(process.env.FS_PROP_RUNS, 10) || 6);

if (!process.env.FS_PROP_VERBOSE) {
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const quiet = () => {};
  console.log = quiet;
  console.error = quiet;
  console.warn = quiet;
  console.info = quiet;
  after(() => Object.assign(console, saved));
}

const ORIGINAL_TZ = process.env.TZ;
after(() => {
  if (ORIGINAL_TZ === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = ORIGINAL_TZ;
  }
});

// ---------------------------------------------------------------------------
// Seeded PRNG
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const chance = (rng, p) => rng() < p;
const int = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = (rng, list) => list[Math.floor(rng() * list.length)];

async function forAll(name, cases, fn) {
  for (let i = 0; i < cases; i += 1) {
    const seed = (BASE_SEED + Math.imul(i + 1, 0x9e3779b1)) >>> 0;
    try {
      await fn(mulberry32(seed), i, seed);
    } catch (error) {
      error.message = `[${name}] FS_PROP_SEED=${BASE_SEED} run=${i} (run seed ${seed})\n${error.message}`;
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Fake clock
// ---------------------------------------------------------------------------

const RealDate = Date;
let clockMs = 0;

function FakeDate(...args) {
  if (!new.target) {
    return new RealDate(clockMs).toString();
  }
  return args.length === 0 ? new RealDate(clockMs) : new RealDate(...args);
}
// Same prototype: `x instanceof Date` holds for every date, wherever it was made.
FakeDate.prototype = RealDate.prototype;
FakeDate.now = () => clockMs;
FakeDate.UTC = RealDate.UTC;
FakeDate.parse = RealDate.parse;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Independent oracles (written from the documented semantics, not from core)
// ---------------------------------------------------------------------------

const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Is blocking enforced by `schedule` at `ms`, in the CURRENT local timezone? */
function oracleScheduleActive(schedule, ms) {
  if (schedule.mode === "always") {
    return true;
  }
  if (schedule.until !== null && schedule.until > ms) {
    return true;
  }
  const at = new RealDate(ms);
  const day = at.getDay();
  const yesterday = (day + 6) % 7;
  const minutes = at.getHours() * 60 + at.getMinutes();

  return schedule.windows.some((w) => {
    const start = toMinutes(w.start);
    const end = toMinutes(w.end);
    if (start === end) {
      return w.days.includes(day);
    }
    if (start < end) {
      return w.days.includes(day) && minutes >= start && minutes < end;
    }
    return (w.days.includes(day) && minutes >= start) || (w.days.includes(yesterday) && minutes < end);
  });
}

/** Local midnight following `ms`, built from calendar components. */
function oracleNextMidnight(ms) {
  const at = new RealDate(ms);
  return new RealDate(at.getFullYear(), at.getMonth(), at.getDate() + 1, 0, 0, 0, 0).getTime();
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

// Zones with real transitions inside 2026, including a 30-minute DST shift.
const ZONES = [
  { tz: "America/Detroit", transitions: [[2026, 2, 8], [2026, 10, 1]] },
  { tz: "Europe/London", transitions: [[2026, 2, 29], [2026, 9, 25]] },
  { tz: "Pacific/Auckland", transitions: [[2026, 3, 5], [2026, 8, 27]] },
  { tz: "Australia/Lord_Howe", transitions: [[2026, 3, 5], [2026, 9, 4]] },
  { tz: "Asia/Kolkata", transitions: [[2026, 5, 1]] },
  { tz: "UTC", transitions: [[2026, 5, 1]] }
];

function genTime(rng) {
  const tricky = ["00:00", "02:30", "01:59", "03:00", "23:59", "12:00", "00:30", "02:00"];
  return chance(rng, 0.4)
    ? pick(rng, tricky)
    : `${String(int(rng, 0, 23)).padStart(2, "0")}:${String(pick(rng, [0, 15, 30, 45, int(rng, 0, 59)])).padStart(2, "0")}`;
}

function genSchedule(rng, now) {
  let schedule;
  if (chance(rng, 0.25)) {
    schedule = { mode: "always", windows: [], until: null };
  } else {
    const windows = Array.from({ length: int(rng, 1, 3) }, () => ({
      days: Array.from(new Set(Array.from({ length: int(rng, 1, 7) }, () => int(rng, 0, 6)))).sort(),
      start: genTime(rng),
      end: genTime(rng)
    }));
    schedule = { mode: "windows", windows, until: null };
  }
  if (chance(rng, 0.12)) {
    schedule.until = now + int(rng, 1, 26) * HOUR;
  }
  return schedule;
}

let domainCounter = 0;
const freshDomain = () => `fslong-${(domainCounter += 1)}.test`;
const customKey = (domain) => `custom-${domain.replace(/[^a-z0-9]+/g, "-")}`;

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

const SETTING_KEYS = [
  "enabled",
  "deliverySitesEnabled",
  "fastFoodSitesEnabled",
  "customSitesEnabled",
  "customSites",
  "schedule",
  "passDurationMinutes",
  "timerSeconds",
  "repeatFrictionEnabled"
];

const ALLOWED_STORAGE_KEYS = new Set([
  ...core.SETTINGS_KEYS,
  core.SCHEMA_KEY,
  "stats",
  "passes",
  "clockHighWater", // one number: the last clock reading, bounded by construction
  "repeatHistory",
  "scheduleEnabled",
  "scheduleStart",
  "scheduleEnd"
]);

const REFRESH_KEYS = ["enabled", "schedule", "deliverySitesEnabled", "fastFoodSitesEnabled", "customSitesEnabled", "customSites", "repeatFrictionEnabled"];

const settle = async (bg) => {
  for (let i = 0; i < 3; i += 1) {
    await Promise.all(["refreshChain", "passChain", "statsChain"].map((name) => bg.evalIn(name).catch(() => {})));
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function boot(store, carry, openTabs) {
  const bg = loadBackground(store, { openTabs });
  bg.context.Date = FakeDate;
  if (carry) {
    bg.context.chrome.declarativeNetRequest._rules = carry.rules;
    // Session rules (per-tab pass allows) survive a service-worker restart and
    // end with the browser session, like the browser's own.
    bg.context.chrome.declarativeNetRequest._sessionRules = carry.sessionRules || [];
    bg.context.chrome.alarms._set = carry.alarms;
  }
  return bg;
}

/**
 * Play one run. `options.backwardJumps` adds clock steps backwards (NTP
 * correction, manual change), which are a separate property because they have
 * their own failure modes.
 */
async function simulate(rng, options) {
  const opts = options || {};
  const zone = pick(rng, ZONES);
  process.env.TZ = zone.tz;

  const [ty, tm, td] = pick(rng, zone.transitions);
  // Start between 2 and 12 days before a real transition (or a random date).
  clockMs = chance(rng, 0.8)
    ? new RealDate(ty, tm, td - int(rng, 2, 12), int(rng, 0, 23), int(rng, 0, 59), int(rng, 0, 59)).getTime()
    : new RealDate(2026, int(rng, 0, 11), int(rng, 1, 28), int(rng, 0, 23), int(rng, 0, 59)).getTime();

  const endAt = clockMs + int(rng, 14, 30) * DAY;
  const builtins = chance(rng, 0.2);

  const model = {
    enabled: true,
    deliverySitesEnabled: builtins,
    fastFoodSitesEnabled: builtins,
    customSitesEnabled: true,
    customSites: Array.from({ length: int(rng, 1, 4) }, () => ({ domain: freshDomain(), enabled: chance(rng, 0.85) })),
    schedule: genSchedule(rng, clockMs),
    passDurationMinutes: int(rng, 1, core.MAX_PASS_DURATION_MINUTES),
    timerSeconds: int(rng, core.MIN_TIMER_SECONDS || 10, core.MAX_TIMER_SECONDS),
    repeatFrictionEnabled: chance(rng, 0.6)
  };

  const openTabs = new Set([1, 2, 3]);
  const tabsArray = () => Array.from(openTabs).map((id) => ({ id }));
  let passes = []; // oracle: { target, scope, created, exp, maxMs, tabId, backJumped }
  let dirty = false; // a clock/zone change nobody has been told about yet
  let dirtySince = 0;
  const markDirty = () => {
    if (!dirty) {
      dirtySince = clockMs;
    }
    dirty = true;
  };
  let bg = boot({ ...model }, null, tabsArray());
  await bg.context.queueRefreshBlockingState();
  await settle(bg);

  const counters = { events: 0, alarms: 0, restarts: 0, grants: 0, checks: 0, scans: 0 };
  let sizeSamples = [];
  const where = () => `t=${new RealDate(clockMs).toISOString()} tz=${process.env.TZ} events=${counters.events}`;

  const rulesNow = () => Array.from(bg.rules());

  // ---- pass oracle ----------------------------------------------------------
  const deadSure = (pass, t) => t >= pass.exp || t - pass.created > pass.maxMs || (pass.tabId !== null && !openTabs.has(pass.tabId));
  const liveSure = (pass, t) => !deadSure(pass, t) && !pass.backJumped && t >= pass.created - MIN;

  function coverage(domain, t) {
    let global = "none";
    let site = "none";
    // Site passes split by reach: an untabbed one opens the site in every tab;
    // a tab-bound one ("Until I close this tab") opens it in its own tab only.
    let anyTab = "none";
    const sureTabs = [];
    for (const pass of passes) {
      if (deadSure(pass, t)) {
        continue;
      }
      const strength = liveSure(pass, t) ? "sure" : "maybe";
      if (pass.scope === "all") {
        global = global === "sure" || strength === "sure" ? "sure" : "maybe";
      } else if (pass.target === domain) {
        site = site === "sure" || strength === "sure" ? "sure" : "maybe";
        if (pass.tabId === null) {
          anyTab = anyTab === "sure" || strength === "sure" ? "sure" : "maybe";
        } else if (strength === "sure") {
          sureTabs.push(pass.tabId);
        }
      }
    }
    return { global, site, anyTab, sureTabs };
  }

  // ---- delivery of due alarms ----------------------------------------------
  // A periodic alarm is armed with periodInMinutes only; the browser first fires
  // it one period after creation and then every period, coalescing missed ones.
  const armPeriodic = () => {
    Object.values(bg.alarms()).forEach((cfg) => {
      if (cfg.periodInMinutes && cfg.when === undefined) {
        cfg.when = clockMs + cfg.periodInMinutes * MIN;
      }
    });
  };

  async function deliverDueAlarms() {
    for (let round = 0; round < 6; round += 1) {
      armPeriodic();
      const due = Object.entries(bg.alarms()).filter(([, cfg]) => cfg.when <= clockMs);
      if (due.length === 0) {
        return;
      }
      for (const [name] of due.sort((a, b) => a[1].when - b[1].when)) {
        const cfg = bg.alarms()[name];
        if (!cfg) {
          continue; // re-armed or cleared by an earlier handler's refresh
        }
        if (cfg.periodInMinutes) {
          delete cfg.when; // re-armed one period from now by armPeriodic()
        } else {
          delete bg.alarms()[name];
        }
        counters.alarms += 1;
        bg.listeners.alarm({ name });
        await settle(bg);
        dirty = false;
        armPeriodic();
      }
    }
    assert.fail(`alarm storm: alarms keep re-arming in the past at ${where()} ${JSON.stringify(bg.alarms())}`);
  }

  // ---- the properties --------------------------------------------------------
  function verify(label) {
    counters.checks += 1;
    armPeriodic();
    const rules = rulesNow();
    const ctx = `${label} @ ${where()}`;
    const stored = Array.from(bg.store.passes || []);

    // 3. storage bounded, and only keys the product defines.
    Object.keys(bg.store).forEach((key) => {
      assert.ok(ALLOWED_STORAGE_KEYS.has(key), `unexpected storage key "${key}" (${ctx})`);
    });
    const size = JSON.stringify(bg.store).length;
    assert.ok(size < 150000, `storage grew to ${size} bytes (${ctx})`);
    assert.ok(stored.length <= 200, `passes list holds ${stored.length} (${ctx})`);
    const history = (bg.store.stats && bg.store.stats.history) || [];
    assert.ok(history.length <= core.MAX_HISTORY_DAYS || history.length <= 70, `stats history ${history.length} days (${ctx})`);
    const repeat = bg.store.repeatHistory || {};
    assert.ok(Object.keys(repeat).length <= core.MAX_REPEAT_DOMAINS, `repeatHistory domains (${ctx})`);
    Object.values(repeat).forEach((list) => {
      assert.ok(list.length <= core.MAX_REPEAT_HISTORY_PER_DOMAIN, `repeatHistory entries (${ctx})`);
    });

    if (dirty) {
      // The safety alarm is the refresh trigger for a change nothing announces:
      // state may be stale, but only for one safety period.
      const periodMs = (bg.evalIn("SAFETY_PERIOD_MINUTES") + 1) * MIN;
      assert.ok(clockMs - dirtySince <= periodMs, `state still stale ${(clockMs - dirtySince) / MIN} min after a clock/zone change; safety alarm did not refresh (${ctx})`);
      return;
    }

    // 3b. settings the user chose are exactly what is stored (schedule compared
    // through the engine's own normalizer, as the worker does on read).
    SETTING_KEYS.forEach((key) => {
      if (key === "schedule") {
        assert.deepEqual(
          JSON.parse(JSON.stringify(core.normalizeSchedule(bg.store.schedule))),
          JSON.parse(JSON.stringify(core.normalizeSchedule(model.schedule))),
          `schedule changed without the user touching it (${ctx})`
        );
      } else {
        assert.deepEqual(
          JSON.parse(JSON.stringify(bg.store[key])),
          JSON.parse(JSON.stringify(model[key])),
          `setting "${key}" changed without the user touching it (${ctx})`
        );
      }
    });
    if (!model.repeatFrictionEnabled) {
      assert.deepEqual(Object.keys(bg.store.repeatHistory || {}), [], `repeatHistory kept with the feature off (${ctx})`);
    }

    // 1. + 2. blocking equals the oracle.
    const sched = oracleScheduleActive(model.schedule, clockMs);
    const base = model.enabled && sched;
    const allPass = passes.some((p) => p.scope === "all" && !deadSure(p, clockMs));
    const allPassSure = passes.some((p) => p.scope === "all" && liveSure(p, clockMs));

    if (!base) {
      assert.equal(rules.length, 0, `rules installed while blocking should be off (enabled=${model.enabled} sched=${sched}) (${ctx})`);
    }
    if (allPassSure) {
      assert.equal(rules.length, 0, `rules installed during a global pause (${ctx})`);
    }

    const sessionRules = Array.from(bg.sessionRules ? bg.sessionRules() : []);
    model.customSites.forEach((site) => {
      // Blocked in a tab no tab-bound pass names (-1 is never a real tab id).
      const blocked = blockedInTab(rules, sessionRules, site.domain, -1);
      const eligible = model.customSitesEnabled && site.enabled;
      if (!eligible) {
        assert.equal(blocked, false, `${site.domain} blocked though disabled (${ctx})`);
        return;
      }
      const cover = coverage(site.domain, clockMs);

      if (!base) {
        assert.equal(blocked, false, `${site.domain} blocked outside the schedule (${ctx})`);
      } else if (cover.site === "none" && !allPass) {
        assert.equal(blocked, true, `${site.domain} NOT blocked: no live pass, enabled, schedule active (a pass outlived its duration, or blocking stayed off) (${ctx})`);
      } else if (cover.anyTab === "sure" || allPassSure) {
        assert.equal(blocked, false, `${site.domain} blocked despite a live pass (${ctx})`);
      } else {
        cover.sureTabs.forEach((tabId) => {
          assert.equal(blockedInTab(rules, sessionRules, site.domain, tabId), false,
            `${site.domain} blocked in tab ${tabId} despite its live tab pass (${ctx})`);
        });
        if (cover.anyTab === "none" && cover.global === "none" && cover.sureTabs.length > 0 && cover.site === "sure") {
          assert.equal(blocked, true, `${site.domain} unblocked in every tab by a pass bound to one tab (${ctx})`);
        }
      }
    });

    // Passes persisted are never already expired once the worker has settled.
    stored.forEach((pass) => {
      assert.ok(pass.expiresAt > clockMs || clockMs < pass.createdAt, `expired pass left in storage: ${JSON.stringify(pass)} (${ctx})`);
    });

    // Alarms: always in the future, and the pass alarm is never later than the
    // soonest certain expiry.
    Object.entries(bg.alarms()).forEach(([name, cfg]) => {
      assert.ok(cfg.when > clockMs, `alarm ${name} armed in the past (${ctx})`);
    });
    const passAlarm = bg.alarms()[bg.evalIn("PASS_ALARM")];
    const sure = passes.filter((p) => liveSure(p, clockMs));
    if (sure.length > 0) {
      assert.ok(passAlarm, `live pass but no expiry alarm (${ctx})`);
      assert.ok(passAlarm.when <= Math.min(...sure.map((p) => p.exp)), `pass alarm ${passAlarm.when} later than a pass expiry; oracle ${JSON.stringify(sure)} stored ${JSON.stringify(stored)} (${ctx})`);
    }

    // The schedule alarm covers every change in the next 8 days: scanning
    // minute by minute, nothing flips before it fires. Sampled, it is the
    // expensive check.
    if (counters.checks % 9 === 0) {
      counters.scans += 1;
      const alarm = bg.alarms()[bg.evalIn("SCHEDULE_ALARM")];
      const horizon = Math.min(alarm ? alarm.when : Infinity, clockMs + 8 * DAY);
      const now = oracleScheduleActive(model.schedule, clockMs);
      for (let t = clockMs + MIN; t < horizon; t += MIN) {
        if (oracleScheduleActive(model.schedule, t) !== now) {
          assert.fail(`schedule changes at ${new RealDate(t).toISOString()} but the next alarm is ${alarm ? new RealDate(alarm.when).toISOString() : "absent"} (${ctx})`);
        }
      }
    }

    sizeSamples.push(size);
  }

  // ---- events ----------------------------------------------------------------
  async function writeSetting(patch) {
    Object.assign(model, patch);
    await bg.changeStorage(patch);
    await settle(bg);
    // Only keys the worker rebuilds rules for count as a refresh.
    if (Object.keys(patch).some((key) => REFRESH_KEYS.includes(key))) {
      dirty = false;
    }
  }

  async function event(kind) {
    counters.events += 1;
    if (process.env.FS_PROP_TRACE) {
      process.stderr.write(`#${counters.events} ${kind} ${new RealDate(clockMs).toISOString()} passes=${JSON.stringify(bg.store.passes || [])}\n`);
    }
    switch (kind) {
      case "step": {
        clockMs += int(rng, 1, 90) * MIN;
        break;
      }
      case "sleep": {
        // Laptop lid closed: the clock simply is later when the worker wakes.
        clockMs += int(rng, 6, 30) * HOUR;
        break;
      }
      case "forwardJump": {
        clockMs += int(rng, 1, 3) * DAY + int(rng, 0, 23) * HOUR;
        break;
      }
      case "backJump": {
        const back = int(rng, 5, 120) * MIN;
        clockMs -= back;
        // Any pass may have been pruned already (it expired in the timeline that
        // just got rewound) or be treated as not-yet-created: whether it is
        // honoured is no longer certain, but it still may not outlive its
        // duration, which is what deadSure() keeps asserting.
        passes.forEach((pass) => {
          pass.backJumped = true;
        });
        markDirty();
        // Model assumption: a browser's periodic timer is a delay, not an
        // absolute wall-clock deadline, so a backward step cannot push it out
        // by more than one period.
        Object.values(bg.alarms()).forEach((cfg) => {
          if (cfg.periodInMinutes && cfg.when !== undefined) {
            cfg.when = Math.min(cfg.when, clockMs + cfg.periodInMinutes * MIN);
          }
        });
        break;
      }
      case "zoneChange": {
        process.env.TZ = pick(rng, ZONES).tz;
        markDirty();
        break;
      }
      case "workerDeath": {
        await settle(bg);
        counters.restarts += 1;
        const before = signature(rulesNow());
        const carry = { rules: rulesNow(), sessionRules: Array.from(bg.sessionRules()), alarms: { ...bg.alarms() } };
        bg = boot({ ...bg.store }, carry, tabsArray());
        // Nothing runs on a bare revival; the next event does the work.
        assert.deepEqual(signature(rulesNow()), before);
        break;
      }
      case "browserRestart": {
        await settle(bg);
        counters.restarts += 1;
        const rules = rulesNow();
        bg = boot({ ...bg.store }, { rules, alarms: {} }, tabsArray());
        bg.listeners.startup();
        await settle(bg);
        dirty = false;
        break;
      }
      case "setEnabled":
        await writeSetting({ enabled: chance(rng, 0.7) });
        break;
      case "setSchedule":
        await writeSetting({ schedule: genSchedule(rng, clockMs) });
        break;
      case "setCustomSites": {
        const sites = model.customSites.map((s) => ({ ...s }));
        const roll = rng();
        if (roll < 0.35 && sites.length < 6) {
          sites.push({ domain: freshDomain(), enabled: true });
        } else if (roll < 0.55 && sites.length > 1) {
          sites.splice(int(rng, 0, sites.length - 1), 1);
        } else {
          const site = pick(rng, sites);
          site.enabled = !site.enabled;
        }
        await writeSetting({ customSites: sites });
        // Removed sites cannot be granted again; their passes stay in storage by
        // target and still exclude nothing, which the oracle handles by domain.
        break;
      }
      case "setDuration":
        await writeSetting({ passDurationMinutes: int(rng, 1, core.MAX_PASS_DURATION_MINUTES) });
        break;
      case "setTimer":
        await writeSetting({ timerSeconds: int(rng, 10, core.MAX_TIMER_SECONDS) });
        break;
      case "setRepeat":
        await writeSetting({ repeatFrictionEnabled: !model.repeatFrictionEnabled });
        break;
      case "closeTab": {
        const id = pick(rng, Array.from(openTabs));
        openTabs.delete(id);
        if (openTabs.size === 0) {
          openTabs.add(100 + counters.events);
        }
        bg.setOpenTabs(tabsArray());
        const oldPasses = JSON.parse(JSON.stringify(bg.store.passes || []));
        bg.listeners.tabRemoved(id);
        await settle(bg);
        await new Promise((resolve) => setImmediate(resolve));
        // The harness's storage.set does not fire onChanged; the browser does.
        if (JSON.stringify(oldPasses) !== JSON.stringify(bg.store.passes || [])) {
          await bg.listeners.changed({ passes: { oldValue: oldPasses, newValue: bg.store.passes } }, "local");
          await settle(bg);
          dirty = false;
        }
        break;
      }
      case "grant": {
        const sites = model.customSites;
        const preset = pick(rng, ["siteDefault", "site10", "site30", "all30", "allTomorrow", "tab"]);
        const site = pick(rng, sites);
        const tabId = pick(rng, Array.from(openTabs));
        const res = await bg.message({ type: "grantPass", site: customKey(site.domain), presetId: preset, tabId });
        await settle(bg);
        dirty = false;
        if (res && res.granted) {
          counters.grants += 1;
          const pass = res.pass;
          // Duration contract, from the preset table.
          const expectedMs = {
            siteDefault: model.passDurationMinutes * MIN,
            site10: 10 * MIN,
            site30: 30 * MIN,
            all30: 30 * MIN,
            tab: 720 * MIN
          }[preset];
          if (preset === "allTomorrow") {
            assert.equal(pass.expiresAt, oracleNextMidnight(clockMs), `"until tomorrow" is not the next local midnight (${where()})`);
          } else {
            assert.equal(pass.expiresAt - clockMs, expectedMs, `${preset} granted ${(pass.expiresAt - clockMs) / MIN} min, expected ${expectedMs / MIN} (${where()})`);
          }
          assert.ok(pass.expiresAt - clockMs <= Math.max(core.MAX_PASS_DURATION_MINUTES * MIN, 720 * MIN, DAY + HOUR), `pass longer than any preset allows (${where()})`);
          passes.push({
            target: pass.target,
            scope: pass.scope,
            created: clockMs,
            exp: pass.expiresAt,
            maxMs: pass.maxDurationMs,
            tabId: pass.tabId,
            backJumped: false
          });
        }
        break;
      }
      case "revoke": {
        await bg.message({ type: "revokeAllPasses" });
        await settle(bg);
        dirty = false;
        passes = [];
        break;
      }
      case "countdown": {
        const site = pick(rng, model.customSites);
        const ctx = await bg.message({ type: "getBlockContext", site: customKey(site.domain) });
        assert.ok(ctx.timerSeconds <= core.MAX_TIMER_SECONDS, `countdown ${ctx.timerSeconds}s above the maximum (${where()})`);
        assert.ok(ctx.timerSeconds >= model.timerSeconds, `countdown ${ctx.timerSeconds}s below the configured ${model.timerSeconds}s (${where()})`);
        assert.ok(Number.isInteger(ctx.timerSeconds), `non-integer countdown (${where()})`);
        await bg.message({ type: "recordInterruption" });
        if (chance(rng, 0.5)) {
          await bg.message({ type: "recordLeft" });
        }
        await settle(bg);
        break;
      }
      default:
        throw new Error(`unknown event ${kind}`);
    }

    // A tick of real time always passes between two events.
    clockMs += int(rng, 1, 30) * 1000;
    await deliverDueAlarms();
    verify(kind);
  }

  const weights = [
    ["step", 30],
    ["sleep", 2],
    ["forwardJump", 1],
    ["zoneChange", 2],
    ["workerDeath", 8],
    ["browserRestart", 3],
    ["setEnabled", 3],
    ["setSchedule", 5],
    ["setCustomSites", 4],
    ["setDuration", 2],
    ["setTimer", 2],
    ["setRepeat", 1],
    ["closeTab", 2],
    ["grant", 14],
    ["revoke", opts.backwardJumps ? 0 : 2],
    ["countdown", 6]
  ];
  if (opts.backwardJumps) {
    weights.push(["backJump", 4]);
  }
  const total = weights.reduce((sum, [, w]) => sum + w, 0);
  const drawKind = () => {
    let roll = rng() * total;
    for (const [kind, w] of weights) {
      roll -= w;
      if (roll < 0) {
        return kind;
      }
    }
    return "step";
  };

  verify("start");
  while (clockMs < endAt) {
    await event(drawKind());
  }

  // Storage does not keep growing: the last quarter of the run is no larger than
  // the largest size seen earlier plus a small allowance for live passes.
  if (sizeSamples.length > 40) {
    const cut = Math.floor(sizeSamples.length * 0.75);
    const earlyMax = Math.max(...sizeSamples.slice(0, cut));
    const lateMax = Math.max(...sizeSamples.slice(cut));
    assert.ok(lateMax <= earlyMax + 20000, `storage still growing: ${earlyMax} -> ${lateMax} bytes`);
  }

  return counters;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

test("weeks of simulated operation: passes expire, schedule and rules never drift, storage stays bounded", async () => {
  const totals = { events: 0, alarms: 0, restarts: 0, grants: 0, checks: 0, scans: 0 };
  await forAll("longrun", RUNS, async (rng) => {
    const counters = await simulate(rng, { backwardJumps: false });
    Object.keys(totals).forEach((k) => { totals[k] += counters[k]; });
  });
  assert.ok(totals.events >= RUNS * 100, `simulation too short: ${JSON.stringify(totals)}`);
  assert.ok(totals.grants > 0 && totals.alarms > 0 && totals.restarts > 0, `simulation did not exercise the features: ${JSON.stringify(totals)}`);
  if (process.env.FS_PROP_VERBOSE) {
    process.stderr.write(`longrun totals ${JSON.stringify(totals)}\n`);
  }
});

test("a restarted worker recomputes exactly the rules that were installed", async () => {
  await forAll("restart-idempotence", Math.max(2, Math.ceil(RUNS / 2)), async (rng) => {
    const zone = pick(rng, ZONES);
    process.env.TZ = zone.tz;
    clockMs = new RealDate(2026, int(rng, 0, 11), int(rng, 1, 28), int(rng, 0, 23), int(rng, 0, 59)).getTime();
    const domains = Array.from({ length: int(rng, 1, 4) }, () => ({ domain: freshDomain(), enabled: true }));
    const seed = {
      enabled: true,
      deliverySitesEnabled: chance(rng, 0.3),
      fastFoodSitesEnabled: chance(rng, 0.3),
      customSitesEnabled: true,
      customSites: domains,
      schedule: genSchedule(rng, clockMs)
    };
    let bg = boot(seed, null, [{ id: 1 }]);
    await bg.context.queueRefreshBlockingState();
    await settle(bg);

    for (let i = 0; i < 40; i += 1) {
      clockMs += int(rng, 1, 600) * MIN;
      Object.entries(bg.alarms()).forEach(([name, cfg]) => {
        if (cfg.when <= clockMs) {
          delete bg.alarms()[name];
          bg.listeners.alarm({ name });
        }
      });
      await settle(bg);
      const installed = signature(bg.rules());
      const carry = { rules: Array.from(bg.rules()), alarms: { ...bg.alarms() } };
      bg = boot({ ...bg.store }, carry, [{ id: 1 }]);
      await bg.context.queueRefreshBlockingState();
      await settle(bg);
      assert.deepEqual(signature(bg.rules()), installed, `restart changed the rule set at ${new RealDate(clockMs).toISOString()} tz=${process.env.TZ}`);
      assert.deepEqual(
        Object.keys(bg.alarms()).sort(),
        Object.keys(carry.alarms).sort(),
        `restart changed which alarms are armed at ${new RealDate(clockMs).toISOString()}`
      );
    }
  });
});

test("passes: a missed expiry alarm never leaves blocking off (late delivery after sleep)", async () => {
  await forAll("late-alarm", Math.max(3, RUNS), async (rng) => {
    process.env.TZ = pick(rng, ZONES).tz;
    clockMs = new RealDate(2026, int(rng, 0, 11), int(rng, 1, 28), int(rng, 6, 20), 0).getTime();
    const domain = freshDomain();
    let bg = boot({ enabled: true, deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSites: [{ domain, enabled: true }] }, null, [{ id: 1 }]);
    await bg.context.queueRefreshBlockingState();
    await settle(bg);
    const preset = pick(rng, ["site10", "site30", "all30", "allTomorrow"]);
    const res = await bg.message({ type: "grantPass", site: customKey(domain), presetId: preset });
    assert.equal(res.granted, true);
    await settle(bg);
    assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), false, "pass should unblock");

    // The expiry alarm is lost entirely (browser restart), or arrives hours late.
    const lost = chance(rng, 0.5);
    clockMs = res.pass.expiresAt + int(rng, 0, 14) * HOUR + (chance(rng, 0.3) ? 0 : int(rng, 1, 59) * 1000);
    if (lost) {
      const rules = Array.from(bg.rules());
      bg = boot({ ...bg.store }, { rules, alarms: {} }, [{ id: 1 }]);
      bg.listeners.startup();
    } else {
      const due = Object.entries(bg.alarms()).filter(([, c]) => c.when <= clockMs);
      assert.ok(due.length > 0, "a pass alarm must exist");
      due.forEach(([name]) => { delete bg.alarms()[name]; bg.listeners.alarm({ name }); });
    }
    await settle(bg);
    assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), true, `blocking did not resume after ${preset} (lost=${lost})`);
    assert.deepEqual(Array.from(bg.store.passes || []), [], "expired pass left in storage");
  });
});

test("backward clock jumps never extend a pass or strand blocking off", async () => {
  await forAll("backward-clock", Math.max(2, Math.ceil(RUNS / 2)), async (rng) => {
    await simulate(rng, { backwardJumps: true });
  });
});

test("ending all passes then granting again always keeps the new grant, even after the clock stepped back", async () => {
  // grantPass drops a grant when lastRevokeAt >= startedAt, both read from
  // Date.now(). After the clock steps back, lastRevokeAt is in the future, so
  // every grant is dropped silently while the worker answers granted:true.
  process.env.TZ = "UTC";
  clockMs = new RealDate(2026, 5, 10, 12, 0, 0).getTime();
  const domain = freshDomain();
  const bg = boot({ enabled: true, deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSites: [{ domain, enabled: true }] }, null, [{ id: 1 }]);
  await bg.context.queueRefreshBlockingState();
  await settle(bg);

  await bg.message({ type: "revokeAllPasses" });
  clockMs -= 10 * MIN; // NTP correction / manual change
  clockMs += 1000;
  const res = await bg.message({ type: "grantPass", site: customKey(domain), presetId: "site10" });
  await settle(bg);
  assert.equal(res.granted, true);
  assert.equal(Array.from(bg.store.passes || []).length, 1, "grant reported granted:true but no pass was stored");
  assert.equal(bg.rules().some((r) => ruleMatchesHost(r, domain)), false, "the granted pass does not unblock the site");
});
