"use strict";
/**
 * Property, concurrency and crash-recovery tests for the service worker's rule
 * generation and refresh (background.js: createRules, refreshBlockingState,
 * queueRefreshBlockingState, syncAlarms, pass pruning).
 *
 * Every property draws its inputs from a seeded PRNG. The default seed is fixed
 * so CI is deterministic; FS_PROP_SEED=<n> explores another corner of the space.
 * A failure message always carries the seed and case index, so
 *   FS_PROP_SEED=<seed> node --test test/property-worker.test.js
 * reproduces it exactly.
 *
 * The oracles here are deliberately independent of background.js: expected
 * blocking is derived from the raw site lists and the user's settings, and rule
 * matching goes through the requestDomains model in helpers/dnr.js.
 *
 * Everything runs against the real worker in the vm harness. Nothing here
 * launches a browser.
 */

const test = require("node:test");
const { after } = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const { ruleMatchesHost, requestDomains, signature } = require("./helpers/dnr.js");

const BASE_SEED = Number.isFinite(Number(process.env.FS_PROP_SEED)) && process.env.FS_PROP_SEED !== ""
  ? Number(process.env.FS_PROP_SEED) >>> 0
  : 20261223;

// The worker logs every refresh and every simulated failure through the shared
// console. With thousands of refreshes that buries the result; FS_PROP_VERBOSE=1
// keeps it.
if (!process.env.FS_PROP_VERBOSE) {
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const quiet = () => {};
  console.log = quiet;
  console.error = quiet;
  console.warn = quiet;
  console.info = quiet;
  after(() => Object.assign(console, saved));
}

// ---------------------------------------------------------------------------
// Seeded PRNG and property runner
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
function sample(rng, list, count) {
  const copy = list.slice();
  const out = [];
  for (let i = 0; i < count && copy.length > 0; i += 1) {
    out.push(copy.splice(Math.floor(rng() * copy.length), 1)[0]);
  }
  return out;
}

/** Run `fn(rng, caseIndex)` `cases` times; any failure is annotated with the seed. */
async function forAll(name, cases, fn) {
  for (let i = 0; i < cases; i += 1) {
    const seed = (BASE_SEED + Math.imul(i + 1, 0x9e3779b1)) >>> 0;
    try {
      await fn(mulberry32(seed), i);
    } catch (error) {
      error.message = `[${name}] FS_PROP_SEED=${BASE_SEED} case=${i} (case seed ${seed})\n${error.message}`;
      throw error;
    }
  }
}

const tick = (rng) =>
  chance(rng, 0.5) ? new Promise((resolve) => setImmediate(resolve)) : Promise.resolve().then(() => {});

// ---------------------------------------------------------------------------
// Site universe (read once from a real worker) and config generation
// ---------------------------------------------------------------------------

const ASCII_HOST = /^[a-z0-9.-]+$/;

let universePromise = null;
function universe() {
  if (!universePromise) {
    universePromise = (async () => {
      const bg = loadBackground();
      await bg.context.queueRefreshBlockingState();
      const read = (name) =>
        JSON.parse(
          bg.evalIn(
            `JSON.stringify(${name}.map((s) => ({ key: s.key, category: s.category, domains: [s.match, ...(s.aliases || [])] })))`
          )
        );
      return {
        delivery: read("DELIVERY_SITES"),
        fastFood: read("FAST_FOOD_SITES"),
        baselineRuleCount: bg.rules().length,
        passAlarm: bg.evalIn("PASS_ALARM"),
        scheduleAlarm: bg.evalIn("SCHEDULE_ALARM")
      };
    })();
  }
  return universePromise;
}

let customCounter = 0;
function freshCustomDomain(rng) {
  customCounter += 1;
  const prefix = chance(rng, 0.3) ? `m${int(rng, 1, 9)}.` : "";
  return `${prefix}fsprop-${customCounter}.test`;
}

/** A random but valid settings object (storage keys only). */
function genConfig(rng, uni, options) {
  const opts = options || {};
  const config = {
    enabled: chance(rng, 0.92),
    deliverySitesEnabled: chance(rng, 0.8),
    fastFoodSitesEnabled: chance(rng, 0.8),
    customSitesEnabled: chance(rng, 0.85),
    disabledDeliverySiteKeys: sample(rng, uni.delivery, int(rng, 0, 25)).map((s) => s.key),
    disabledFastFoodSiteKeys: sample(rng, uni.fastFood, int(rng, 0, 25)).map((s) => s.key),
    customSites: Array.from({ length: int(rng, 0, 8) }, () => ({
      domain: freshCustomDomain(rng),
      enabled: chance(rng, 0.7)
    }))
  };

  if (opts.filters) {
    config.enabledCountries = chance(rng, 0.5) ? sample(rng, ["JP", "US", "GB", "DE", "BR"], int(rng, 1, 3)) : [];
    config.enabledCategories = chance(rng, 0.5) ? sample(rng, ["pizza", "burger", "chicken"], int(rng, 1, 2)) : [];
  }

  return config;
}

/** What the user's settings say should be blocked, derived without background.js. */
function expectedDomains(config, uni) {
  const out = new Set();
  if (config.enabled === false) {
    return out;
  }
  const add = (domains) => domains.filter((d) => d && ASCII_HOST.test(d)).forEach((d) => out.add(d));

  if (config.deliverySitesEnabled !== false) {
    uni.delivery
      .filter((s) => !(config.disabledDeliverySiteKeys || []).includes(s.key))
      .forEach((s) => add(s.domains));
  }
  if (config.fastFoodSitesEnabled !== false) {
    uni.fastFood
      .filter((s) => !(config.disabledFastFoodSiteKeys || []).includes(s.key))
      .forEach((s) => add(s.domains));
  }
  if (config.customSitesEnabled !== false) {
    (config.customSites || []).filter((s) => s.enabled).forEach((s) => add([s.domain]));
  }
  return out;
}

/** Label-boundary suffix match on a Set, tolerating one trailing dot on the host. */
function underDomain(set, host) {
  const labels = String(host).toLowerCase().replace(/\.$/, "").split(".");
  for (let i = 0; i < labels.length; i += 1) {
    if (set.has(labels.slice(i).join("."))) {
      return true;
    }
  }
  return false;
}

// Matching 2,500 rules per probe host is quadratic in the number of probes, so
// the bulk checks use a set built from every listed requestDomains entry with the
// same semantics as helpers/dnr.js ruleMatchesHost (host, or host without one
// trailing dot, equals an entry or ends with ".<entry>"). The two are
// cross-checked in the first test on a sample, so this cannot silently drift.
const matcherCache = new WeakMap();
function entrySet(rules) {
  const key = Array.isArray(rules) ? rules : null;
  let set = key ? matcherCache.get(key) : null;
  if (!set) {
    set = new Set();
    Array.from(rules).forEach((rule) => requestDomains(rule).forEach((d) => set.add(String(d).toLowerCase())));
    if (key) matcherCache.set(key, set);
  }
  return set;
}
function anyRuleMatches(rules, host) {
  const set = entrySet(Array.isArray(rules) ? rules : Array.from(rules));
  const h = String(host).toLowerCase();
  const hosts = h.endsWith(".") ? [h, h.slice(0, -1)] : [h];
  return hosts.some((x) => {
    const labels = x.split(".");
    for (let i = 0; i < labels.length; i += 1) {
      if (set.has(labels.slice(i).join("."))) return true;
    }
    return false;
  });
}

// ---------------------------------------------------------------------------
// Worker boot helpers
// ---------------------------------------------------------------------------

async function boot(store, options) {
  const bg = loadBackground(JSON.parse(JSON.stringify(store || {})), options);
  await bg.context.queueRefreshBlockingState();
  return bg;
}

const settle = async (bg) => {
  // The chain can be extended while we wait; wait until it stops moving.
  for (let i = 0; i < 20; i += 1) {
    const before = bg.evalIn("refreshChain");
    await before.catch(() => {});
    if (bg.evalIn("refreshChain") === before) {
      return;
    }
  }
};

/**
 * Cold start: a brand-new worker generation over the persisted state of an old
 * one — same local storage, same session storage, the browser's installed
 * dynamic rules and alarms survive, module state (installed-rule cache, refresh
 * chain, token cache) does not.
 */
async function coldStart(old, options, clock) {
  const fresh = loadBackground(JSON.parse(JSON.stringify(old.store)), options);
  const oldChrome = old.evalIn("chrome");
  const newChrome = fresh.evalIn("chrome");
  newChrome.storage.session._data = JSON.parse(JSON.stringify(oldChrome.storage.session._data));
  newChrome.declarativeNetRequest._rules = JSON.parse(JSON.stringify(oldChrome.declarativeNetRequest._rules));
  Object.keys(oldChrome.alarms._set).forEach((name) => {
    newChrome.alarms._set[name] = { ...oldChrome.alarms._set[name] };
  });
  if (clock) {
    installClock(fresh, clock.now);
  }
  await fresh.context.queueRefreshBlockingState();
  return fresh;
}

/** Replace the worker realm's Date with one the test advances. */
function installClock(bg, startAt) {
  bg.evalIn(`(function () {
    const Real = Date;
    globalThis.__fsNow = ${Number(startAt)};
    class Fake extends Real {
      constructor(...args) { if (args.length === 0) { super(globalThis.__fsNow); } else { super(...args); } }
      static now() { return globalThis.__fsNow; }
    }
    globalThis.Date = Fake;
  })()`);
}
const setClock = (bg, ms) => { bg.evalIn(`globalThis.__fsNow = ${Number(ms)}`); };

/** Deliver every alarm the browser would have fired by `now`, as the browser does. */
async function fireDueAlarms(bg, now) {
  const set = bg.alarms();
  const due = Object.keys(set).filter((name) => set[name] && set[name].when <= now);
  due.forEach((name) => { delete set[name]; });
  for (const name of due) {
    bg.listeners.alarm({ name });
  }
  await settle(bg);
}

// ---------------------------------------------------------------------------
// Properties: generated rules
// ---------------------------------------------------------------------------

test("rules for random configurations are well-formed, unique and exactly what the settings ask for", async () => {
  const uni = await universe();

  await forAll("rule-generation", 8, async (rng) => {
    const config = genConfig(rng, uni);
    const bg = await boot(config);
    const rules = Array.from(bg.rules());
    const expected = expectedDomains(config, uni);

    // Structure: unique contiguous ids, one redirect rule per site, trailing-dot twin for every entry.
    const ids = rules.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, "rule ids must be unique");
    assert.deepEqual(ids, ids.map((_, i) => i + 1), "ids are 1..n");
    for (const rule of rules) {
      const list = requestDomains(rule);
      assert.ok(list.length >= 2 && list.length % 2 === 0, `rule lists bare+dotted pairs: ${list}`);
      list.filter((d) => !d.endsWith(".")).forEach((d) => assert.ok(list.includes(`${d}.`), `${d} lacks its dotted twin`));
      assert.ok(list.every((d) => ASCII_HOST.test(d)), "requestDomains must be ASCII");
      assert.equal(rule.action.type, "redirect");
      assert.deepEqual(Array.from(rule.condition.resourceTypes), ["main_frame"]);
      assert.match(rule.action.redirect.url, /^chrome-extension:\/\/test\/warning\.html\?site=[a-z0-9-]+&k=[0-9a-f]{8,}$/);
    }

    // Semantics: probe a mixed set of hosts against an independent oracle.
    const allKnown = [
      ...uni.delivery.flatMap((s) => s.domains),
      ...uni.fastFood.flatMap((s) => s.domains),
      ...config.customSites.map((s) => s.domain)
    ].filter((d) => ASCII_HOST.test(d));
    const probes = [
      ...sample(rng, Array.from(expected), 14),
      ...sample(rng, allKnown, 14),
      ...config.customSites.map((s) => s.domain)
    ];

    for (const domain of probes) {
      const variants = [
        domain,
        `${domain}.`,
        `www.${domain}`,
        `a.b.${domain}.`,
        `not${domain}`,
        `${domain}.evil.test`,
        `${domain}x`
      ];
      for (const host of variants) {
        assert.equal(
          anyRuleMatches(rules, host),
          underDomain(expected, host),
          `host ${host}: rules ${anyRuleMatches(rules, host) ? "block" : "allow"} it but settings say ${
            underDomain(expected, host) ? "block" : "allow"
          } (config ${JSON.stringify({ ...config, disabledDeliverySiteKeys: config.disabledDeliverySiteKeys.length, disabledFastFoodSiteKeys: config.disabledFastFoodSiteKeys.length })})`
        );
      }
    }

    // The fast matcher used above agrees with the shared requestDomains model.
    for (const host of sample(rng, probes, 3).flatMap((d) => [d, `${d}.`, `sub.${d}`, `x${d}`])) {
      assert.equal(anyRuleMatches(rules, host), rules.some((r) => ruleMatchesHost(r, host)), `matcher drift on ${host}`);
    }

    if (expected.size === 0) {
      assert.equal(rules.length, 0, "nothing to block means nothing installed");
    }
  });
});

test("filters (countries, categories) only ever add rules to the bucket baseline, never break structure", async () => {
  const uni = await universe();

  await forAll("filter-generation", 4, async (rng) => {
    const config = genConfig(rng, uni, { filters: true });
    const bg = await boot(config);
    const rules = Array.from(bg.rules());
    const ids = rules.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(rules.length <= uni.baselineRuleCount + config.customSites.length, "catalog is a union of de-duplicated sites");
    const seenDomains = rules.flatMap((r) => requestDomains(r).filter((d) => !d.endsWith(".")));
    assert.equal(new Set(seenDomains).size, seenDomains.length, "a domain is never listed by two rules");

    // The unfiltered baseline for the same buckets is a subset of what is installed.
    const baseline = expectedDomains(config, uni);
    for (const domain of sample(rng, Array.from(baseline), 20)) {
      assert.ok(anyRuleMatches(rules, domain), `${domain} lost when filters are on`);
    }
  });
});

test("over the cap the refresh installs the same truncated set a cold boot does; under the cap the new rules install", async () => {
  const uni = await universe();

  await forAll("over-cap", 6, async (rng) => {
    const first = genConfig(rng, uni);
    const second = genConfig(rng, uni);
    const ref = await boot(second);
    const needed = ref.rules().length;

    // Cap straddles the size of the second rule set.
    const cap = Math.max(1, needed + int(rng, -3, 3));
    const bg = await boot(first, { ruleCap: Math.max(cap, 5000) });
    const before = signature(bg.rules());
    const writesBefore = bg.ruleWrites();
    bg.setRuleCap(cap);
    await bg.changeStorage({
      enabled: second.enabled,
      deliverySitesEnabled: second.deliverySitesEnabled,
      fastFoodSitesEnabled: second.fastFoodSitesEnabled,
      customSitesEnabled: second.customSitesEnabled,
      disabledDeliverySiteKeys: second.disabledDeliverySiteKeys,
      disabledFastFoodSiteKeys: second.disabledFastFoodSiteKeys,
      customSites: second.customSites
    });
    await settle(bg);

    const inactive = second.enabled === false || needed === 0;

    if (!inactive && needed > cap) {
      const cold = await boot(second, { ruleCap: cap });
      assert.deepEqual(signature(bg.rules()), signature(cold.rules()), "over-cap incremental refresh must equal a cold boot of the same storage");
      assert.equal(bg.rules().length, cap);
    } else {
      assert.deepEqual(signature(bg.rules()), signature(ref.rules()), "within the cap the new rules are installed");
      assert.ok(bg.rules().length <= Math.max(cap, 0) || inactive);
    }
    assert.ok(bg.ruleWrites() >= writesBefore);
  });
});

test("refreshBlockingState is idempotent: repeated refreshes write nothing and change nothing", async () => {
  const uni = await universe();

  await forAll("idempotent", 4, async (rng) => {
    const bg = await boot(genConfig(rng, uni, { filters: chance(rng, 0.3) }));
    const rules = JSON.stringify(bg.rules());
    const writes = bg.ruleWrites();
    const storeBefore = JSON.stringify(bg.store);
    const alarmsBefore = JSON.stringify(bg.alarms());

    const repeats = int(rng, 2, 5);
    for (let i = 0; i < repeats; i += 1) {
      // Mix serialized and concurrent refreshes.
      if (chance(rng, 0.5)) {
        await bg.context.queueRefreshBlockingState();
      } else {
        await Promise.all([bg.context.queueRefreshBlockingState(), bg.context.queueRefreshBlockingState()]);
      }
    }

    assert.equal(JSON.stringify(bg.rules()), rules, "rules byte-identical, including the redirect token");
    assert.equal(bg.ruleWrites(), writes, "an unchanged rule set is not rewritten");
    assert.equal(JSON.stringify(bg.store), storeBefore, "a refresh of unchanged settings does not touch storage");
    assert.equal(JSON.stringify(bg.alarms()), alarmsBefore);
  });
});

// ---------------------------------------------------------------------------
// Concurrency: interleaved storage changes converge
// ---------------------------------------------------------------------------

function genPatch(rng, uni, current) {
  switch (int(rng, 0, 6)) {
    case 0: return { enabled: !current.enabled };
    case 1: return { deliverySitesEnabled: !current.deliverySitesEnabled };
    case 2: return { fastFoodSitesEnabled: !current.fastFoodSitesEnabled };
    case 3: return { customSitesEnabled: !current.customSitesEnabled };
    case 4: return { disabledDeliverySiteKeys: sample(rng, uni.delivery, int(rng, 0, 30)).map((s) => s.key) };
    case 5: return { disabledFastFoodSiteKeys: sample(rng, uni.fastFood, int(rng, 0, 30)).map((s) => s.key) };
    default:
      return {
        customSites: Array.from({ length: int(rng, 0, 6) }, () => ({
          domain: freshCustomDomain(rng),
          enabled: chance(rng, 0.7)
        }))
      };
  }
}

test("interleaved storage changes converge to what one refresh of the final state produces", async () => {
  const uni = await universe();

  await forAll("convergence", 6, async (rng) => {
    const initial = genConfig(rng, uni);
    const bg = await boot(initial);
    const finalState = { ...initial };
    const inFlight = [];

    const changes = int(rng, 2, 9);
    for (let i = 0; i < changes; i += 1) {
      const patch = genPatch(rng, uni, finalState);
      Object.assign(finalState, patch);
      // Not awaited: a settings page writing several keys, a pass alarm and a
      // second tab all land while earlier refreshes are still running.
      inFlight.push(bg.changeStorage(patch));
      if (chance(rng, 0.4)) {
        inFlight.push(bg.context.queueRefreshBlockingState());
      }
      await tick(rng);
    }

    await Promise.all(inFlight.map((p) => Promise.resolve(p).catch(() => {})));
    await settle(bg);

    const reference = await boot(finalState);
    assert.deepEqual(signature(bg.rules()), signature(reference.rules()), "stale or lost update: rules differ from a single refresh of the final state");
    assert.deepEqual(
      Array.from(bg.rules(), (r) => r.id),
      Array.from(reference.rules(), (r) => r.id),
      "rule ids are contiguous in the same order"
    );
    // Settings written by the test are exactly what is in storage: the worker never rewrote them.
    Object.keys(finalState).forEach((key) => {
      assert.equal(JSON.stringify(bg.store[key]), JSON.stringify(finalState[key]), `${key} was altered by a refresh`);
    });
  });
});

test("coalescing never drops a change that arrives while a refresh is running", async () => {
  const uni = await universe();

  await forAll("coalesce", 5, async (rng) => {
    const initial = genConfig(rng, uni);
    const bg = await boot(initial);
    const a = genPatch(rng, uni, initial);
    const b = genPatch(rng, uni, { ...initial, ...a });

    // Kick a refresh, and write the second change after it has started reading.
    const running = bg.context.queueRefreshBlockingState();
    for (let i = int(rng, 0, 6); i > 0; i -= 1) {
      await Promise.resolve();
    }
    const first = bg.changeStorage(a);
    for (let i = int(rng, 0, 6); i > 0; i -= 1) {
      await Promise.resolve();
    }
    const second = bg.changeStorage(b);
    await Promise.all([running, first, second].map((p) => Promise.resolve(p).catch(() => {})));
    await settle(bg);

    const reference = await boot({ ...initial, ...a, ...b });
    assert.deepEqual(signature(bg.rules()), signature(reference.rules()));
  });
});

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

const CONFIG_KEYS = [
  "enabled", "deliverySitesEnabled", "fastFoodSitesEnabled", "customSitesEnabled",
  "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys", "customSites"
];
const pickKeys = (store, keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]));

test("a rejected rule update keeps the old rules and never touches user settings; a cold start then heals", async () => {
  const uni = await universe();

  await forAll("crash-recovery", 3, async (rng) => {
    const first = genConfig(rng, uni);
    const second = genConfig(rng, uni);
    let failing = false;
    let failures = 0;
    const options = {
      rejectUpdate: () => {
        if (failing) {
          failures += 1;
          return "simulated browser failure";
        }
        return undefined;
      }
    };

    const bg = await boot(first, options);
    const before = signature(bg.rules());
    failing = true;

    await bg.changeStorage(pickKeys(second, CONFIG_KEYS));
    await settle(bg);

    const needsWrite = signature(bg.rules()).join("|") !== signature((await boot(second)).rules()).join("|");
    if (needsWrite) {
      assert.ok(failures >= 1, "the failing write was attempted");
    }
    assert.deepEqual(signature(bg.rules()), before, "failed update leaves the previously installed rules in place");
    CONFIG_KEYS.forEach((key) => {
      assert.equal(JSON.stringify(bg.store[key]), JSON.stringify(second[key]), `${key}: a failed refresh must not rewrite user settings`);
    });

    // The worker is killed mid-failure; the browser keeps its rules; a new worker boots.
    failing = false;
    const healed = await coldStart(bg, options);
    const reference = await boot(second);
    assert.deepEqual(signature(healed.rules()), signature(reference.rules()), "cold start installs the rules for the stored settings");
    CONFIG_KEYS.forEach((key) => {
      assert.equal(JSON.stringify(healed.store[key]), JSON.stringify(second[key]), `${key} unchanged by recovery`);
    });

    // The redirect token survives the restart (adopted from session storage / installed rules).
    const tokenOf = (rules) => {
      const m = rules.length ? /[?&]k=([0-9a-f]+)/.exec(rules[0].action.redirect.url) : null;
      return m && m[1];
    };
    if (before.length && healed.rules().length) {
      assert.equal(tokenOf(healed.rules()), tokenOf(bg.evalIn("chrome").declarativeNetRequest._rules), "token stable across restart");
    }
  });
});

test("the same worker recovers on its own once the browser stops rejecting updates", async () => {
  const uni = await universe();

  await forAll("self-heal", 4, async (rng) => {
    const first = genConfig(rng, uni);
    const second = genConfig(rng, uni);
    let failing = false;
    const bg = await boot(first, { rejectUpdate: () => (failing ? "simulated failure" : undefined) });

    failing = true;
    await bg.changeStorage(pickKeys(second, CONFIG_KEYS));
    await settle(bg);
    failing = false;

    // The next refresh trigger (here an unrelated alarm) must do the real work: a
    // failed write must not leave the worker believing the new rules are installed.
    bg.listeners.alarm({ name: uni.scheduleAlarm });
    await settle(bg);

    const reference = await boot(second);
    assert.deepEqual(signature(bg.rules()), signature(reference.rules()));
  });
});

test("a browser that rejects trailing-dot entries still gets bare-domain blocking", async () => {
  const uni = await universe();

  await forAll("dotted-fallback", 3, async (rng) => {
    const config = genConfig(rng, uni);
    config.enabled = true;
    config.customSitesEnabled = true;
    config.customSites = [{ domain: freshCustomDomain(rng), enabled: true }];
    const bg = await boot(config, {
      rejectUpdate: (cfg) =>
        (cfg.addRules || []).some((rule) => requestDomains(rule).some((d) => d.endsWith("."))) ? "dotted entry rejected" : undefined
    });

    const rules = Array.from(bg.rules());
    assert.ok(rules.length > 0 || expectedDomains(config, uni).size === 0);
    rules.forEach((rule) => assert.ok(requestDomains(rule).every((d) => !d.endsWith(".")), "retry batch has no dotted entries"));
    expectedDomains(config, uni).forEach((domain) => {
      if (domain.endsWith(".test")) {
        assert.ok(anyRuleMatches(rules, domain), `${domain} must stay blocked without dotted twins`);
      }
    });
    assert.match(bg.diag().lastDecision, /trailing-dot coverage unavailable/);
  });
});

// ---------------------------------------------------------------------------
// Passes and alarms under a fake clock
// ---------------------------------------------------------------------------

const MINUTE = 60 * 1000;

test("with a fake clock, no domain is unblocked once its pass has expired, and alarms track the next expiry", async () => {
  const uni = await universe();
  const dualDomains = ["doordash.com", "kfc.com", "grubhub.com"].filter((d) =>
    uni.delivery.concat(uni.fastFood).some((s) => s.domains.includes(d))
  );
  // A category pass is matched against the site's own metadata category (pizza,
  // chicken, ...), which is what grantPass stores for it; custom sites are "custom".
  const categoriesOf = (domain) =>
    uni.delivery.concat(uni.fastFood).filter((s) => s.domains.includes(domain)).map((s) => s.category);

  await forAll("pass-expiry", 3, async (rng) => {
    const start = Date.UTC(2026, 5, 15, 12, 0, 0);
    const customs = Array.from({ length: 3 }, () => freshCustomDomain(rng));
    const options = { openTabs: [{ id: 1 }, { id: 2 }] };
    const config = {
      enabled: true,
      deliverySitesEnabled: true,
      fastFoodSitesEnabled: true,
      customSitesEnabled: true,
      customSites: customs.map((domain) => ({ domain, enabled: true })),
      passes: []
    };

    let bg = loadBackground(JSON.parse(JSON.stringify(config)), options);
    installClock(bg, start);
    await bg.context.queueRefreshBlockingState();

    let now = start;
    const passes = [];
    const watched = [...customs, ...dualDomains];
    // Every (domain, category) entry that a pass is judged against.
    const entries = [
      ...customs.map((d) => ({ domain: d, bucket: "custom" })),
      ...dualDomains.flatMap((d) => categoriesOf(d).map((bucket) => ({ domain: d, bucket })))
    ];

    const activeAt = (t) =>
      passes.filter(
        (p) =>
          p.expiresAt > t &&
          !(t >= p.createdAt && t - p.createdAt > p.maxDurationMs) &&
          !(t < p.createdAt - MINUTE) &&
          (p.tabId === null || p.tabId === 1 || p.tabId === 2)
      );
    const covers = (pass, entry) =>
      pass.scope === "all" ||
      (pass.scope === "category" && pass.target === entry.bucket) ||
      (pass.scope === "site" && (pass.target === entry.domain || entry.domain.endsWith(`.${pass.target}`)));

    const steps = int(rng, 8, 16);
    for (let step = 0; step < steps; step += 1) {
      const action = int(rng, 0, 3);

      if (action === 0) {
        // Grant a pass (written the way the worker stores it) through a storage change.
        const scope = pick(rng, ["site", "site", "category", "all"]);
        const minutes = pick(rng, [1, 2, 5, 15, 30]);
        const target =
          scope === "all" ? "" : scope === "category" ? pick(rng, ["custom", ...entries.map((e) => e.bucket)]) : pick(rng, watched);
        const pass = {
          id: `p${step}-${now}`,
          preset: "custom",
          scope,
          target,
          createdAt: now,
          expiresAt: now + minutes * MINUTE,
          maxDurationMs: minutes * MINUTE,
          tabId: chance(rng, 0.2) ? pick(rng, [1, 9]) : null
        };
        passes.push(pass);
        await bg.changeStorage({ passes: JSON.parse(JSON.stringify(bg.store.passes || [])).concat([pass]) });
      } else if (action === 1) {
        // Time passes; the browser fires whatever alarms are due.
        now += int(rng, 10, 20 * 60) * 1000;
        setClock(bg, now);
        await fireDueAlarms(bg, now);
      } else if (action === 2 && chance(rng, 0.5)) {
        // The worker is killed and the alarm that should have woken it is missed:
        // the next worker must still not leave a domain unblocked or blocked wrongly.
        now += int(rng, 1, 10) * MINUTE;
        const dead = bg;
        bg = loadBackground(JSON.parse(JSON.stringify(dead.store)), options);
        const oldChrome = dead.evalIn("chrome");
        const newChrome = bg.evalIn("chrome");
        newChrome.storage.session._data = JSON.parse(JSON.stringify(oldChrome.storage.session._data));
        newChrome.declarativeNetRequest._rules = JSON.parse(JSON.stringify(oldChrome.declarativeNetRequest._rules));
        installClock(bg, now);
        await bg.context.queueRefreshBlockingState();
      } else {
        await bg.context.queueRefreshBlockingState();
      }

      // Oracle.
      const active = activeAt(now);
      const rules = Array.from(bg.rules());
      const globalPause = active.some((p) => p.scope === "all");

      if (globalPause) {
        assert.equal(rules.length, 0, `step ${step}: an active pause-everything pass leaves no rules`);
      }

      for (const domain of watched) {
        const domainEntries = entries.filter((e) => e.domain === domain);
        const expectBlocked =
          !globalPause && domainEntries.some((e) => !active.some((p) => covers(p, e)));
        for (const host of [domain, `${domain}.`, `www.${domain}`]) {
          assert.equal(
            anyRuleMatches(rules, host),
            expectBlocked,
            `step ${step} t=+${Math.round((now - start) / MINUTE)}m: ${host} should be ${expectBlocked ? "blocked" : "unblocked"}; ` +
              `active=${JSON.stringify(active.map((p) => [p.scope, p.target, Math.round((p.expiresAt - now) / MINUTE)]))}`
          );
        }
      }

      // Pruned storage holds exactly the live passes; the pass alarm points at the next expiry.
      const storedIds = (bg.store.passes || []).map((p) => p.id).sort();
      assert.deepEqual(storedIds, active.map((p) => p.id).sort(), `step ${step}: expired passes pruned from storage, live ones kept`);
      const next = active.map((p) => p.expiresAt).sort((a, b) => a - b)[0];
      const alarm = bg.alarms()[uni.passAlarm];
      if (next) {
        assert.ok(alarm && alarm.when === next, `step ${step}: pass alarm should be at the next expiry`);
      } else {
        assert.equal(alarm, undefined, `step ${step}: no live pass, no pass alarm`);
      }
    }

    // Everything has expired: the baseline rule set is fully restored.
    now += 2 * 24 * 60 * MINUTE;
    setClock(bg, now);
    await fireDueAlarms(bg, now);
    await bg.context.queueRefreshBlockingState();
    assert.equal(bg.rules().length, uni.baselineRuleCount + customs.length, "after every pass expired, all sites are blocked again");
    assert.deepEqual(Array.from(bg.store.passes || []), [], "no expired pass left on disk");
  });
});
