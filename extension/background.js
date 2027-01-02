// Runtime diagnostics. A single in-memory record of WHY blocking is (or isn't)
// active, surfaced to diagnostics.html and the popup via the getDiagnostics
// message, and echoed to the service-worker console with a [FitShield] prefix.
// This exists so the classic problem — "nothing blocks and there's no obvious
// error" — becomes a readable state instead of a white screen.
const FS_DIAG = {
  engineLoaded: false,
  coreLoaded: false,
  bootError: null,
  blocklistCount: 0,
  deliveryCount: 0,
  fastFoodCount: 0,
  lastRuleCount: 0,
  lastDecision: "not-yet-evaluated",
  blocklistFailures: [],
  lastError: null,
  schemaVersion: null,
  migration: null
};

function fsLog(...args) {
  console.log("[FitShield]", ...args);
}

function fsError(message, error) {
  FS_DIAG.lastError = {
    message: String(message),
    detail: error ? String(error && error.message ? error.message : error) : "",
    at: Date.now()
  };
  console.error("[FitShield]", message, error || "");
}

// Load the shared modules. In Chrome (MV3 service worker) this runs via
// importScripts. In Firefox they are loaded ahead of this file through the
// manifest's background.scripts array, so the globals already exist and
// importScripts is unavailable — guard for both so the same file runs in either.
//
// blocklist.js is the generated FS Engine bundle; fitshield-core.js is the
// shared decision layer (schema, schedules, passes, stats). Both are committed
// artifacts, so loading extension/ OR dist/chrome unpacked finds them. If either
// is missing the worker would otherwise die at registration with a cryptic error
// and block NOTHING — the signature of an out-of-sync folder — so catch it and
// fail LOUDLY with an actionable message.
if (typeof importScripts === "function") {
  try {
    if (typeof FitShieldBlocklist === "undefined") {
      importScripts("blocklist.js");
    }

    if (typeof FitShieldCore === "undefined") {
      importScripts("fitshield-core.js");
    }

    if (typeof FitShieldBlocklistRecords === "undefined") {
      importScripts("blocklist-records.js");
    }
  } catch (error) {
    FS_DIAG.bootError =
      'Could not load "blocklist.js" (the FS Engine bundle), "fitshield-core.js" ' +
      '(the shared decision layer) and/or "blocklist-records.js" (the shared site-record ' +
      "helpers). The loaded folder is missing a runtime file. " +
      "Fix: run `npm run sync` (regenerates extension/blocklist.js) or `node build.js`, " +
      "then Load unpacked from extension/ or dist/chrome.";
    console.error("[FitShield] FATAL:", FS_DIAG.bootError, error);
  }

  // Import and reset only: a failure here must not stop blocking.
  try {
    if (typeof FitShieldBackup === "undefined") {
      importScripts("backup.js");
    }
  } catch (error) {
    console.error("[FitShield] Could not load backup.js", error);
  }
}

if (typeof FitShieldBlocklist !== "undefined") {
  FS_DIAG.engineLoaded = true;
} else if (!FS_DIAG.bootError) {
  FS_DIAG.bootError =
    "FS Engine global (FitShieldBlocklist) is undefined — the engine bundle did not " +
    "load. Run `npm run sync` (or `node build.js`) and load extension/ or dist/chrome.";
  console.error("[FitShield] FATAL:", FS_DIAG.bootError);
}

if (typeof FitShieldCore !== "undefined") {
  FS_DIAG.coreLoaded = true;
} else if (!FS_DIAG.bootError) {
  FS_DIAG.bootError =
    "FitShieldCore is undefined — fitshield-core.js did not load. Schedules, passes, " +
    "and statistics all depend on it. Run `npm run sync` and reload the extension.";
  console.error("[FitShield] FATAL:", FS_DIAG.bootError);
}

fsLog(
  `service worker booted · engine ${FS_DIAG.engineLoaded ? "loaded" : "MISSING"}` +
    ` · core ${FS_DIAG.coreLoaded ? "loaded" : "MISSING"}` +
    (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? ` · v${chrome.runtime.getManifest().version}`
      : "")
);
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
  fsLog("diagnostics page:", chrome.runtime.getURL("diagnostics.html"));
}

const PASS_ALARM = "temporaryPassExpired";
const SCHEDULE_ALARM = "scheduleBoundaryReached";
// Safety net for changes no event announces: a timezone change or a clock jump
// moves schedule boundaries and pass expiries without touching storage, and the
// one-shot alarms above were armed against the old clock. Every 15 minutes the
// worker recomputes rules and re-arms them, so wrong state is bounded to one
// period. 15 min: short enough that a missed boundary is minor, long enough to
// be about 96 cheap wakes a day (the rule write is skipped when nothing changed).
const SAFETY_ALARM = "fitshieldSafetyRefresh";
const SAFETY_PERIOD_MINUTES = 15;

// Storage keys the worker reads. Kept explicit rather than get(null) so the
// worker never depends on unrelated keys existing.
// Sourced from FitShieldCore.SETTINGS_KEYS so there is one list, minus what the
// worker has no use for. The copy this replaces was hand-maintained and had
// drifted twice over: it fetched `siteBypasses` (which readSettings drops) and
// omitted the five keys below without meaning to.
//
// The subtraction is deliberate, not an oversight. The worker never renders a
// theme, and it reads the three count maps directly where it increments them
// (recordBlockedBrand) rather than through readSettings. Keeping them out also
// keeps them out of getBlockState's reply, which is cloned to every page that
// asks — and `blockedBy*` are unbounded, lifetime-cumulative maps.
const WORKER_UNUSED_SETTINGS = new Set([
  "blockedByDomain",
  "blockedByCategory",
  "blockedByCountry",
  "theme",
  "themeMode"
]);

// With fitshield-core.js missing there is no key list. The worker cannot block
// anything then (see the message listener's boot-error branch), but it must still
// finish loading so the diagnostics page can read FS_DIAG.bootError.
const SETTINGS_KEYS = FS_DIAG.coreLoaded
  ? FitShieldCore.SETTINGS_KEYS.filter((key) => !WORKER_UNUSED_SETTINGS.has(key))
  : [];

// The legacy delivery/fast-food site lists are sourced from the JSON blocklists.
// They are populated on demand by ensureBlocklistsLoaded() and keep the
// { key, label, match, home, ... } shape the rest of the code expects.
let DELIVERY_SITES = [];
let FAST_FOOD_SITES = [];
let blocklistsLoaded = false;
let blocklistLoadPromise = null;

// Site-record shape and keys come only from FitShieldBlocklistRecords, which the
// settings page shares: a drifting copy of the disabled*SiteKeys would unblock brands.

// Default: every web page, never file://. Null when it cannot be asked.
async function hostAccess(origins = ["*://*/*"]) {
  try {
    return await chrome.permissions.contains({ origins });
  } catch {
    return null;
  }
}

// Typed scheme and host: granting "www." or the bare host covers only itself.
async function typedHostAccess(input, host) {
  let name = host;
  let scheme = "https";
  try {
    const url = new URL(input.includes("://") ? input : `https://${input}`);
    name = toUrlFilterHost(url.hostname.replace(/\.$/, "")) || host;
    if (url.protocol === "http:") scheme = "http";
  } catch {}
  return hostAccess([`${scheme}://${name}/*`]);
}

// True when no web page at all is granted, false when some is, null if unknown.
async function hostAccessNone() {
  try {
    const { origins } = await chrome.permissions.getAll();
    return !origins.some((origin) => /^(<all_urls>|\*:|https?:)/.test(origin));
  } catch {
    return null;
  }
}

// Appended to the diagnostics decision when a catalog file could not be read, so
// a partial catalog is never reported as a complete one.
function loadNote() {
  return FS_DIAG.blocklistFailures.length > 0
    ? ` (catalog incomplete: could not read ${FS_DIAG.blocklistFailures.join(", ")})`
    : "";
}

async function ensureBlocklistsLoaded() {
  if (blocklistsLoaded) {
    return;
  }

  if (typeof FitShieldBlocklist === "undefined") {
    throw new Error(FS_DIAG.bootError || "FS Engine bundle (blocklist.js) is not loaded.");
  }

  if (!blocklistLoadPromise) {
    blocklistLoadPromise = FitShieldBlocklist.loadBlocklists()
      .then((entries) => {
        const records = FitShieldBlocklistRecords.buildSiteRecords(entries, FitShieldBlocklist);
        DELIVERY_SITES = records.filter((record) => record.type === "delivery");
        FAST_FOOD_SITES = records.filter((record) => record.type === "fast_food");
        const failures =
          typeof FitShieldBlocklist.getLoadFailures === "function" ? FitShieldBlocklist.getLoadFailures() : [];
        FS_DIAG.blocklistFailures = failures;
        // A partial load is used but never remembered as complete: the next call
        // retries the unreadable file.
        blocklistsLoaded = failures.length === 0;
        if (failures.length > 0) {
          blocklistLoadPromise = null;
          fsError("Some blocklist files could not be read", failures.join(", "));
        }
        FS_DIAG.blocklistCount = records.length;
        FS_DIAG.deliveryCount = DELIVERY_SITES.length;
        FS_DIAG.fastFoodCount = FAST_FOOD_SITES.length;
        fsLog(
          `blocklists loaded — ${DELIVERY_SITES.length} delivery + ` +
            `${FAST_FOOD_SITES.length} fast-food brands (${records.length} total)`
        );
      })
      .catch((error) => {
        fsError("Failed to load blocklists", error);
        blocklistLoadPromise = null;
        throw error;
      });
  }

  await blocklistLoadPromise;
}

// ---------------------------------------------------------------------------
// Storage: migration + normalized reads
// ---------------------------------------------------------------------------

let migrationPromise = null;
// Migrated keys not yet written (ensureMigrated); overlaid on reads.
let migratedFallback = null;
// True while migrateState itself failed: storage is still the unmigrated profile.
let migrationFailed = false;
// True once this worker knows storage is migrated (stamp current or written).
let migrationDone = false;
const unmigrated = () => !migrationDone || !!migratedFallback || migrationFailed;

// Bring storage up to the current schema exactly once per worker generation.
// An MV3 worker can be torn down at any moment, so this must be safe to run
// again on the next wake-up — migrateState is idempotent, which is what makes
// that safe.
async function ensureMigrated() {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      // Check the schema stamp before doing any of the expensive work below.
      // migrateState returns `changed: false` without writing anything once the
      // profile is at SCHEMA_VERSION, so for every profile past its first wake
      // the catalog load (814 KB of JSON) and the full-storage read were pure
      // cost — paid on every worker generation, and paid on the entry path of
      // recordEvent / recordAlternativeShown / getSettings, which a block page
      // hits while a countdown is already running.
      const stamp = await chrome.storage.local.get([FitShieldCore.SCHEMA_KEY]);

      schemaAhead = FitShieldCore.storedVersion(stamp) > FitShieldCore.SCHEMA_VERSION;

      if (FitShieldCore.storedVersion(stamp) >= FitShieldCore.SCHEMA_VERSION) {
        migratedFallback = null;
        migrationDone = true;
        FS_DIAG.schemaVersion = FitShieldCore.SCHEMA_VERSION;
        FS_DIAG.migration = "up to date";
        return;
      }

      // Read and write hold every user-data chain until storage settles, so no
      // later write can be overtaken. Only the READERS stop waiting: they are
      // then served the migrated copy from memory.
      const migration = holdingAllChains(runMigration);
      migration.catch(() => { migrationPromise = null; });
      await withTimeout(migration, WRITE_WAIT_MS, "Migrating storage", WRITE_TIMEOUT).catch((error) => {
        if (error.code !== WRITE_TIMEOUT) throw error;
        FS_DIAG.migration = "write pending";
        fsError("Storage migration has not finished; serving from memory", error);
      });
    })().catch((error) => {
      migrationPromise = null;
      throw error;
    });
  }

  return migrationPromise;
}

async function runMigration() {
  // A 0.54 site key flattened dots AND hyphens to "-", so recovering the
  // domain behind "delivery-just-eat-com" needs the real catalog to say
  // whether it was just-eat.com or just.eat.com. Loading it here is best
  // effort: a dataset that will not load must never block a migration, and
  // the recovery falls back to dropping only the ambiguous keys.
  let resolveDomain = null;

  try {
    await ensureBlocklistsLoaded();
    resolveDomain = (domain) => FitShieldBlocklist.isBlockedHost(domain) === true;
  } catch (error) {
    fsError("Blocklists unavailable during migration — ambiguous legacy passes will be dropped", error);
  }

  const raw = await chrome.storage.local.get(null);
  const result = FitShieldCore.migrateState(raw, { resolveDomain });

  FS_DIAG.schemaVersion = result.to;

  if (result.error) {
    // A failed migration leaves storage untouched. Blocking still works off
    // the legacy keys, so this degrades rather than breaks.
    migrationFailed = true;
    FS_DIAG.migration = `failed: ${result.error}`;
    fsError("Storage migration failed — the profile was left untouched", result.error);
    return;
  }

  migrationFailed = false;

  if (!result.changed) {
    migratedFallback = null;
    migrationDone = true;
    FS_DIAG.migration = "up to date";
    return;
  }

  // Only changed keys: a newer user write must not be overwritten.
  const changes = {};
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  Object.keys(result.state).forEach((key) => {
    if (!(key in raw) || !same(raw[key], result.state[key])) {
      changes[key] = result.state[key];
    }
  });
  changes[FitShieldCore.SCHEMA_KEY] = result.state[FitShieldCore.SCHEMA_KEY];

  // Set before the write: it is what readers see if the write hangs.
  migratedFallback = { ...changes };

  try {
    await storageSet(changes);
    migratedFallback = null;
    migrationDone = true;
    FS_DIAG.migration = result.notes.join("; ");
    fsLog(`storage migrated: ${result.notes.join("; ")}`);
  } catch (error) {
    // Never switch blocking off: serve the migrated state from memory, retry next call.
    FS_DIAG.migration = "write failed";
    fsError("Storage migration write failed; serving from memory", error);
    migrationPromise = null;
  }
}

// Open tab ids for tab-scoped passes (tabs.query needs no "tabs" permission). If the
// query fails the list is empty, so tab-bound passes end: fail closed, never an
// unscoped browser-wide pass.
async function openTabIds() {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.map((tab) => tab.id).filter((id) => Number.isInteger(id));
  } catch (error) {
    return [];
  }
}

// Deliberately builds fresh records on every call rather than memoizing them.
//
// Memoizing was tried and reverted: the catalogs are stable per worker generation
// so a cache is easy, but it makes every caller share one set of mutable objects,
// and a single stray `site.enabled = …` anywhere would then silently change what
// the next reader — including the rule builder — sees. Measured, the copying it
// would save is 0.12 ms per call against ~2,500 records. That is not a price
// worth paying for shared mutable state in the blocking path.
const mergeSitesWithEnabledState = (sites, disabledKeys) =>
  FitShieldBlocklistRecords.mergeEnabledState(sites, disabledKeys);

// Custom-site normalization lives only in FitShieldCore.normalizeCustomSites: it
// requires a real domain (so nothing is confirmed that no rule can block),
// deduplicates and caps the list.
async function getSettings() {
  return (await getSettingsAndRaw()).settings;
}

async function getSettingsAndRaw(hygiene) {
  await ensureMigrated();
  await ensureBlocklistsLoaded();

  const raw = await chrome.storage.local.get(SETTINGS_KEYS);
  if (migratedFallback) {
    SETTINGS_KEYS.forEach((key) => {
      if (key in migratedFallback) {
        raw[key] = migratedFallback[key];
      }
    });
  }
  // Tighten-now / loosen-at-midnight (see resolvePassLimits). readSettings
  // already reports the limits in force; this makes storage agree, so a direct
  // write of a looser value is held instead of silently honoured, and a pending
  // change that has come due is applied, on every read and on the safety alarm.
  await persistPassLimits(raw, hygiene);
  const settings = FitShieldCore.readSettings(raw);
  await loadHidden();
  settings.passes = unrevoked(settings.passes);

  // readSettings has already normalized customSites through core. This used to
  // re-derive them with a local, more permissive normalizer and overwrite core's
  // answer, which is what let the two disagree.
  return {
    raw,
    settings: {
      ...settings,
      customRecords: FitShieldBlocklistRecords.customRecords(settings.customSites),
      deliverySites: mergeSitesWithEnabledState(DELIVERY_SITES, settings.disabledDeliverySiteKeys),
      fastFoodSites: mergeSitesWithEnabledState(FAST_FOOD_SITES, settings.disabledFastFoodSiteKeys)
    }
  };
}

// ---------------------------------------------------------------------------
// Rule building
// ---------------------------------------------------------------------------

function normalizeStringList(value) {
  return FitShieldCore.toStringList(value, 5000);
}

// Build the de-duplicated set of sites to block. The catalog is the UNION of:
//   1. existing toggle behavior  (delivery / fast-food buckets + custom URLs)
//   2. metadata country blocks   (any enabled country in the entry's countries)
//   3. metadata category blocks  (the entry's category is enabled)
function getRuleCatalog(settings) {
  const byDomain = new Map();

  const addSite = (site, bucket) => {
    const domain = site.domain || site.match;

    if (domain && !byDomain.has(domain)) {
      byDomain.set(domain, { ...site, category: bucket });
    }
  };

  if (settings.deliverySitesEnabled) {
    settings.deliverySites.filter((site) => site.enabled).forEach((site) => addSite(site, "delivery"));
  }

  if (settings.fastFoodSitesEnabled) {
    settings.fastFoodSites.filter((site) => site.enabled).forEach((site) => addSite(site, "fastfood"));
  }

  if (settings.customSitesEnabled) {
    settings.customSites
      .filter((site) => site.enabled && !site.tooBroad)
      .forEach((site) => addSite(settings.customRecords.get(site.domain), "custom"));
  }

  // Built once for the whole pass, not once per entry. shouldBlockByCountry /
  // shouldBlockByCategory each build a code Set from the user's enabled list on
  // every call, so testing ~2,500 entries meant ~5,000 Set allocations per pass.
  // Same policy, same answers — see countryFilter / categoryFilter in FS Engine.
  const blockedByCountry = FitShieldBlocklist.countryFilter(settings.enabledCountries);
  const blockedByCategory = FitShieldBlocklist.categoryFilter(settings.enabledCategories);

  // A per-brand exception (disabled key) beats any country/category selection.
  const considerBranded = (site) => {
    if (site.enabled && (blockedByCountry(site) || blockedByCategory(site))) {
      addSite(site, site.type === "delivery" ? "delivery" : "fastfood");
    }
  };

  // Two walks rather than one spread: the spread built a fresh ~2,500-element
  // array on every catalog pass purely to iterate it once.
  settings.deliverySites.forEach(considerBranded);
  settings.fastFoodSites.forEach(considerBranded);

  return [...byDomain.values()];
}

// The one answer to "what would FitShield do with this host right now?". The
// diagnostics page asks it; it is built from getRuleCatalog and siteHosts, the
// same pieces createRules uses, so the two cannot drift. `ctx` carries the
// instant, the open tab ids and the evaluated schedule (see getDiagnostics).
//
// reason: custom | brand (blocked) | off (master switch) | outside-schedule |
// pass (a temporary pass covers it) | category-off (delivery / fast-food /
// custom switch is off) | brand-off (that one site is switched off) | not-listed.
function explainHost(settings, host, ctx) {
  const covers = (site) => siteHosts(site).find((h) => host === h || host.endsWith(`.${h}`));
  const catalog = getRuleCatalog(settings);
  let hit = null;

  for (const site of catalog) {
    const matchedDomain = covers(site);

    // The most specific listed domain wins, as the nested-rule priority does.
    if (matchedDomain && (!hit || matchedDomain.length > hit.matchedDomain.length)) {
      hit = { site, matchedDomain };
    }
  }

  if (hit) {
    const { site, matchedDomain } = hit;
    const base = { host, matchedDomain, key: site.key, category: site.category };
    const kind = site.category === "custom" ? "custom" : "brand";

    if (!settings.enabled) return { ...base, blocked: false, reason: "off" };
    if (!ctx.schedule.active) return { ...base, blocked: false, reason: "outside-schedule" };

    const active = FitShieldCore.activePasses(settings.passes, ctx.now, { openTabIds: ctx.tabs });
    const pass =
      active.find((p) => p.scope === "all") ||
      FitShieldCore.findCoveringPass(active, { domain: site.domain || site.match, category: site.category }, ctx.now, { openTabIds: ctx.tabs });

    if (pass) return { ...base, blocked: false, reason: "pass", passExpiresAt: pass.expiresAt };
    if (ctx.hostAccess === false) return { ...base, blocked: false, reason: "no-host-access" };
    return { ...base, blocked: true, reason: kind };
  }

  // Not blocked: say which switch is responsible when the host IS listed.
  const custom = settings.customSites.find((site) => !site.tooBroad && covers({ match: site.domain }));
  const brand = [...settings.deliverySites, ...settings.fastFoodSites].find((site) => covers(site));
  const listed = custom || brand;

  const broad = () => settings.customSites.some((s) => s.tooBroad && covers({ match: s.domain }));
  if (!listed) return { host, blocked: false, reason: broad() ? "public-suffix" : "not-listed" };

  const matchedDomain = custom ? covers({ match: custom.domain }) : covers(brand);
  const base = { host, matchedDomain, key: custom ? settings.customRecords.get(custom.domain).key : brand.key, category: custom ? "custom" : brand.type === "delivery" ? "delivery" : "fastfood" };

  if (!settings.enabled) return { ...base, blocked: false, reason: "off" };
  if (!listed.enabled) return { ...base, blocked: false, reason: "brand-off" };
  return { ...base, blocked: false, reason: "category-off" };
}

// declarativeNetRequest requestDomains values must be ASCII. Convert IDN / unicode
// hostnames to punycode so they still block, and drop anything that cannot be
// made into a valid host — a single invalid rule makes Chrome reject the ENTIRE
// updateDynamicRules batch, which silently disables all blocking.
//
// The shape is checked as well as the character set: at least two labels (a
// single label such as "com" would be a TLD-wide rule), no empty labels, no label
// over 63 characters or starting/ending with a hyphen, and no host over 253.
function isValidRuleHost(host) {
  const bare = host.endsWith(".") ? host.slice(0, -1) : host;

  return (
    bare.length > 0 &&
    bare.length <= 253 &&
    bare.includes(".") &&
    bare.split(".").every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

function toUrlFilterHost(domain) {
  const host = String(domain || "").trim().toLowerCase();

  if (!host) {
    return null;
  }

  if (/^[a-z0-9.-]+$/.test(host)) {
    return isValidRuleHost(host) ? host : null;
  }

  try {
    const ascii = new URL(`https://${host}`).hostname;
    return /^[a-z0-9.-]+$/.test(ascii) && isValidRuleHost(ascii) ? ascii : null;
  } catch {
    return null;
  }
}

const siteHosts = (site) =>
  [site.match, ...(Array.isArray(site.aliases) ? site.aliases : [])].map(toUrlFilterHost).filter(Boolean);

function createRules(settings, blockToken, coveredDomains) {
  const rules = [];

  // Built once, not per site. A `URL` + two `searchParams.set` + `toString()` per
  // site cost ~9ms across the catalog against ~0.3ms for concatenation, on the
  // worker, on the path a pass grant waits for. The result is byte-identical:
  // every site key is `[a-z0-9-]+` (domainToKey / customRecords both collapse
  // to it) and the token is hex, so nothing here ever needed escaping.
  //
  // Provenance: the token is what separates a block page WE redirected to from
  // one a website navigated the tab to itself. See ensureBlockPageToken.
  const urlBase = `${chrome.runtime.getURL("warning.html")}?site=`;
  const urlToken = blockToken ? `&${BLOCK_TOKEN_PARAM}=${blockToken}` : "";

  const hostsOf = siteHosts;
  const catalog = getRuleCatalog(settings);
  const allDomains = new Set(catalog.flatMap(hostsOf));

  catalog.forEach((site) => {
    const redirectUrl = urlBase + site.key + urlToken;

    const matchDomains = hostsOf(site);

    // ONE rule per site, matching by host (requestDomains) rather than by URL
    // text. requestDomains matches the domain and its subdomains on a label
    // boundary, so look-alikes (kfc.community, kfc.co.evil.example,
    // fake-mcdonalds.com) never match - an unanchored urlFilter "||kfc.co" did.
    // A "||d^" urlFilter fixes that but stops matching trailing-dot FQDNs
    // (a host written "kfc.com." with a trailing dot), a trivial bypass. Adding "||d.^" as a second rule per
    // domain would double the count past the 5000 dynamic-rule cap in both
    // Chrome (unsafe rules) and Firefox, which rejects the whole update and
    // silently disables all blocking. So each domain is listed twice INSIDE the
    // single rule: Chrome ignores the dot itself, Firefox needs the dotted copy.
    const requestDomains = [...new Set(matchDomains)].flatMap((domain) => [domain, `${domain}.`]);

    if (requestDomains.length === 0) {
      return;
    }

    // A passed subdomain of this brand (custom m.kfc.com under kfc.com) is carved
    // out of this rule, so the pass really opens it.
    const excluded = (coveredDomains || []).filter((d) => matchDomains.some((m) => d.endsWith(`.${m}`)));
    // A more specific site (m.kfc.com under kfc.com) outranks its parent, so
    // overlapping rules resolve deterministically.
    const nested = matchDomains.some((m) => m.split(".").some((_, i, labels) => i > 0 && allDomains.has(labels.slice(i).join("."))));

    rules.push({
      priority: nested ? 2 : 1,
      action: { type: "redirect", redirect: { url: redirectUrl } },
      condition: {
        requestDomains,
        ...(excluded.length ? { excludedRequestDomains: excluded.flatMap((d) => [d, `${d}.`]) } : {}),
        resourceTypes: ["main_frame"]
      }
    });
  });

  return rules.map((rule, index) => ({ id: index + 1, ...rule }));
}

// Every worker write goes through here. A profile stamped by a newer build is
// "not ours to rewrite": its change is deep-merged onto the stored value so the
// unknown fields survive (FitShieldBlocklistRecords.mergeOntoNewer).
// Stamp ahead of ours? Learned once per worker (ensureMigrated reads it anyway).
let schemaAhead = null;
async function storageSet(changes) {
  const R = typeof FitShieldBlocklistRecords !== "undefined" ? FitShieldBlocklistRecords : null;
  const V = FitShieldCore;
  if (R && schemaAhead === null) {
    schemaAhead = V.storedVersion(await chrome.storage.local.get([V.SCHEMA_KEY])) > V.SCHEMA_VERSION;
  }
  if (R && schemaAhead) {
    const keys = R.NEWER_MERGE_KEYS.filter((key) => key in changes);
    const stored = keys.length ? await chrome.storage.local.get(keys) : {};
    changes = { ...changes };
    keys.forEach((k) => { changes[k] = R.mergeOntoNewer(k, stored[k], changes[k]); });
  }
  await chrome.storage.local.set(changes);
  if (migratedFallback) Object.keys(changes).forEach((key) => delete migratedFallback[key]);
}

// Always resolves an array. An unreadable list (lastError, non-array) is [] and sets
// getDynamicRules.unreadable, so callers can clear by id instead of by listing.
function getDynamicRules() {
  return new Promise((resolve) => {
    chrome.declarativeNetRequest.getDynamicRules((list) => {
      getDynamicRules.unreadable = !!chrome.runtime.lastError || !Array.isArray(list);
      resolve(getDynamicRules.unreadable ? [] : list);
    });
  });
}

// Rejects with "timed out" if `promise` has not settled within `ms`. The timer is
// always cleared on settle so nothing leaks. Used where a hung platform call
// would otherwise outlast the diagnostics page's own 4 s deadline.
const DIAGNOSTICS_DEADLINE_MS = 2500;
function withTimeout(promise, ms, label, code) {
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms} ms`), { code })), ms);
  });
  return Promise.race([Promise.resolve(promise), deadline]).finally(() => {
    if (typeof clearTimeout === "function") {
      clearTimeout(timer);
    }
  });
}

// Storage writes are never abandoned: a user-data chain link is held until the
// real write settles, so writes stay strictly ordered. Only the WAIT is bounded.
// 8 s: far above a healthy write, and under the 30 s idle kill.
const WRITE_WAIT_MS = 8000;
const WRITE_TIMEOUT = "write_timeout";
const saving = (work) => withTimeout(work, WRITE_WAIT_MS, "Saving to storage", WRITE_TIMEOUT);

// The caller is answered within WRITE_WAIT_MS. `call.abandoned` tells a task
// that has not started yet to do nothing: its caller was told it failed.
function answerWithin(work) {
  const call = { abandoned: false };
  return saving(work(call)).catch((error) => {
    if (error.code === WRITE_TIMEOUT) call.abandoned = true;
    throw error;
  });
}

// Waits a moment for work nothing depends on; it carries on in its own chain.
// The task must handle its own errors.
const briefly = (work, ms = 500) => withTimeout(work, ms, "Waiting").catch(() => {});

// ---------------------------------------------------------------------------
// Block-page provenance
// ---------------------------------------------------------------------------
//
// warning.html must be web_accessible to <all_urls> (it is the redirect target), so a
// hostile page can send the tab straight to chrome-extension://<id>/warning.html?site=
// <brand>: same origin, frameId 0, and it would inflate the stats (measured in Chrome).
// Provenance a page cannot fabricate: the redirect URL carries a random token that
// exists only in the dynamic rules and chrome.storage.session; a block page records
// anything only when its URL carries the CURRENT token.
const BLOCK_TOKEN_PARAM = "k";
const BLOCK_TOKEN_KEY = "blockPageToken";

let blockPageToken = null;
let blockTokenPromise = null;

function mintBlockPageToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function tokenFromUrl(value) {
  try {
    return new URL(String(value || "")).searchParams.get(BLOCK_TOKEN_PARAM) || "";
  } catch {
    return "";
  }
}

/**
 * The token this worker generation will accept, resolved once and cached.
 *
 * An MV3 worker is torn down constantly, so this cannot live in a variable
 * alone. `chrome.storage.session` is the right home: it is memory-only, never
 * reaches disk, and is emptied when the browser closes — the exact lifetime a
 * redirect nonce should have. It needs no permission beyond `storage`.
 */
async function ensureBlockPageToken() {
  if (blockPageToken) {
    return blockPageToken;
  }

  if (!blockTokenPromise) {
    blockTokenPromise = (async () => {
      try {
        const stored = await chrome.storage.session.get([BLOCK_TOKEN_KEY]);
        const cached = stored && stored[BLOCK_TOKEN_KEY];

        if (typeof cached === "string" && cached.length >= 8) {
          return cached;
        }
      } catch (error) {
        // Session storage is unavailable on this build; fall through and adopt.
      }

      // First wake of a browser session. Dynamic rules SURVIVE a restart, so
      // adopt the token already baked into them rather than minting a new one:
      // otherwise a block page reached in the seconds before onStartup finishes
      // rebuilding would carry a token this worker had just invalidated, and a
      // genuine interruption would go uncounted.
      let token = "";

      try {
        // Bounded: a hung DNR read must not stall every message that needs the token.
        const rules = await withTimeout(getDynamicRules(), 500, "Adopting the block-page token");

        for (const rule of Array.isArray(rules) ? rules : []) {
          const found = tokenFromUrl(rule && rule.action && rule.action.redirect && rule.action.redirect.url);

          if (found) {
            token = found;
            break;
          }
        }
      } catch (error) {
        // No rules to adopt from — a fresh install, or blocking is off.
      }

      if (!token) {
        token = mintBlockPageToken();
      }

      try {
        // Memory-only and nothing to reorder, so a hung write is simply left.
        await saving(chrome.storage.session.set({ [BLOCK_TOKEN_KEY]: token }));
      } catch (error) {
        // Unstorable, but still usable for this worker generation.
      }

      return token;
    })()
      .then((token) => {
        blockPageToken = token;
        return token;
      })
      .catch((error) => {
        // A token we could not persist still beats having none: without one
        // every block page would be refused and the counters would stop moving.
        blockTokenPromise = null;
        blockPageToken = mintBlockPageToken();
        fsError("Could not resolve the block-page token", error);
        return blockPageToken;
      });
  }

  return blockTokenPromise;
}

// The rule set that is currently installed, as written by this worker. Module
// state ON PURPOSE: it dies with the worker generation, so a fresh worker always
// performs one real write and can never believe it installed something it did
// not. Without it, every refresh tore down and rewrote ~2500 identical rules —
// each of which Chrome persists to disk and re-indexes in the matcher.
let installedRuleSignature = null;
let installedRuleCount = null;
// Highest id ever installed by this worker; the unreadable-list fallback clears up to it.
let installedMaxRuleId = 0;
// Set by the safety alarm and onStartup: the next update asks the browser what
// is installed before trusting the cache. Ordinary refreshes (every settings
// change) keep the cache and add no read; the 15-minute alarm bounds how long
// externally dropped rules can stay unnoticed.
let verifyInstalledRules = false;

function installedRulesMatch(currentRules, addRules) {
  if (getDynamicRules.unreadable || !Array.isArray(currentRules) || currentRules.length !== addRules.length) {
    return false;
  }

  const ids = new Set(currentRules.map((rule) => rule && rule.id));
  return addRules.every((rule) => ids.has(rule.id));
}

async function updateDynamicRules(addRules) {
  const signature = JSON.stringify(addRules);

  const verify = verifyInstalledRules;
  verifyInstalledRules = false;

  if (installedRuleSignature === signature && !verify) {
    return undefined;
  }

  const currentRules = await withTimeout(getDynamicRules(), 1800, "Reading the installed rules");

  if (installedRuleSignature === signature && installedRulesMatch(currentRules, addRules)) {
    return undefined;
  }

  let removeRuleIds = currentRules.map((rule) => rule.id);

  if (getDynamicRules.unreadable) {
    // Unknown contents: remove every id the old or new set could use (missing ids are ignored).
    const dnr = chrome.declarativeNetRequest;
    const top = Math.max(
      installedRuleCount ?? dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? 5000,
      installedMaxRuleId,
      addRules.length
    );
    removeRuleIds = Array.from({ length: top }, (_, i) => i + 1);
  }

  return withTimeout(new Promise((resolve, reject) => {
    chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules }, () => {
      if (chrome.runtime.lastError) {
        // Nothing is known about what is installed after a failure — the next
        // call must do the real work rather than trust this cache.
        installedRuleSignature = null;
        installedRuleCount = null;
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      installedRuleSignature = signature;
      installedRuleCount = addRules.length;
      installedMaxRuleId = addRules.reduce((max, rule) => Math.max(max, rule.id || 0), 0);
      resolve();
    });
  }), 10000, "Installing the rules").catch((error) => {
    installedRuleSignature = null;
    installedRuleCount = null;
    throw error;
  });
}

// "Until I close this tab" passes: a session ALLOW rule limited to that tab
// (condition.tabIds, session rules only; no extra permission) outranks the
// brand's dynamic redirect. Resolves false when the browser lacks or rejects
// session rules. Resolves true (installed), false (API absent: the old
// browser-wide behaviour) or null (rejected: the pass fails CLOSED, see caller).
let sessionRuleSignature = null;

async function setTabPassRules(passes) {
  const dnr = chrome.declarativeNetRequest;

  if (typeof dnr.updateSessionRules !== "function") {
    return false;
  }

  const build = (dotted) =>
    passes.map((pass, index) => ({
      id: index + 1,
      priority: 10,
      action: { type: "allow" },
      condition: {
        requestDomains: dotted ? [pass.target, `${pass.target}.`] : [pass.target],
        tabIds: [pass.tabId],
        resourceTypes: ["main_frame"]
      }
    }));
  const removeRuleIds = Array.from({ length: 200 }, (_, i) => i + 1);
  const write = (addRules) =>
    new Promise((resolve) => {
      try {
        dnr.updateSessionRules({ removeRuleIds, addRules }, () => {
          resolve(chrome.runtime.lastError ? String(chrome.runtime.lastError.message || "rejected") : null);
        });
      } catch (error) {
        resolve(String((error && error.message) || "rejected"));
      }
    });
  const dotted = build(true);
  const signature = JSON.stringify(dotted);

  if (signature === sessionRuleSignature) {
    return true;
  }

  let failure = await write(dotted);

  // Mirror the dynamic-rule path: only a rejected dotted requestDomains entry
  // (older browsers) is retried without the trailing-dot twin.
  if (failure && /requestDomains|trailing|dotted|domain/i.test(failure)) {
    failure = await write(build(false));
  }

  sessionRuleSignature = failure ? null : signature;
  // null = the browser refused tab-scoped rules: the caller must fail closed.
  return failure ? null : true;
}

// `now` is the instant the refresh was decided at, so a schedule boundary that
// passed since then is armed in the past (it fires at once), never skipped.
async function syncAlarms(settings, now) {
  await chrome.alarms.clear(PASS_ALARM);
  await chrome.alarms.clear(SCHEDULE_ALARM);

  const nextPassExpiry = settings.passes
    .map((pass) => pass.expiresAt)
    .filter((expiry) => expiry > Date.now())
    .sort((a, b) => a - b)[0];

  if (nextPassExpiry) {
    await chrome.alarms.create(PASS_ALARM, { when: nextPassExpiry });
  }

  // create() with an existing name replaces it, so this never duplicates.
  await chrome.alarms.create(SAFETY_ALARM, { periodInMinutes: SAFETY_PERIOD_MINUTES });

  const boundary = FitShieldCore.nextScheduleBoundary(settings.schedule, new Date(now));

  if (boundary) {
    await chrome.alarms.create(SCHEDULE_ALARM, { when: boundary });
  }
}

let refreshChain = Promise.resolve();

// readSettings prunes repeatHistory to its retention window on every read, but a
// profile nobody touches would keep the expired rows ON DISK forever — and disk
// is where they matter, because that is what anyone with a moment at an unlocked
// machine can read. Every refresh (startup, alarm, settings change) writes the
// pruned map back, so nothing outlives its window just because the user stopped
// continuing to blocked sites.
async function pruneStoredRepeatHistory() {
  if (!(await chrome.storage.local.get(["repeatHistory"])).repeatHistory) {
    return;
  }

  // Repeat friction is the ONLY reader of this map. With the feature switched
  // off it is a brand-keyed, time-stamped record of every moment the user gave
  // in, kept on disk for a feature that is not running — which is precisely the
  // data the product promises it does not accumulate. Switching the feature off
  // therefore deletes it, rather than freezing it in place forever.
  // On the pass chain, read afresh: grantPass writes this map too.
  await queuePassUpdate(async () => {
    const raw = await chrome.storage.local.get(SETTINGS_KEYS);
    const settings = FitShieldCore.readSettings({ ...raw, ...migratedFallback });
    const wanted = settings.repeatFrictionEnabled ? settings.repeatHistory : {};

    if (raw.repeatHistory && JSON.stringify(raw.repeatHistory) !== JSON.stringify(wanted)) {
      await storageSet({ repeatHistory: wanted });
    }
  });
}

async function refreshBlockingState(attempt = 0) {
  // The rules never wait on a user-data chain: everything is judged in memory
  // from one read, and the matching storage hygiene is queued behind the chains.
  const hygiene = [];
  const settings = await getSettingsObservingClock(undefined, hygiene);
  const tabs = await openTabIds();
  // One instant for every time decision: schedule, passes and the next boundary.
  const now = Date.now();
  const schedule = FitShieldCore.evaluateSchedule(settings.schedule, new Date(now));
  const activePasses = FitShieldCore.activePasses(settings.passes, now, { openTabIds: tabs });
  const catalog = getRuleCatalog(settings);
  const hasActiveSites = catalog.length > 0;

  // Tab-bound site passes become tab-scoped allow rules when the browser supports
  // them; otherwise they stay browser-wide (the old behaviour).
  const tabBound = activePasses.filter((pass) => pass.tabId !== null && pass.scope === "site");
  const tabResult = await setTabPassRules(tabBound);
  const tabScoped = tabResult ? tabBound : [];
  // A browser that REJECTS tab-scoped session rules must not widen a one-tab
  // pass to every tab: those passes grant nothing and the brand stays blocked.
  const failedClosed = tabResult === null ? tabBound : [];
  const coverPasses = activePasses.filter((pass) => !tabScoped.includes(pass) && !failedClosed.includes(pass));

  // A domain can appear in more than one bucket (doordash.com is listed as both
  // delivery and fast-food). A pass is granted for a domain, so exclude by
  // DOMAIN — otherwise the other bucket's identical rule re-blocks the user the
  // instant they continue.
  const passCovers = (site) =>
    !!FitShieldCore.findCoveringActivePass(coverPasses, { domain: site.domain || site.match, category: site.category });
  const coveredDomains = catalog.filter(passCovers).flatMap(siteHosts);

  const rules = createRules(
    {
      ...settings,
      deliverySites: settings.deliverySites.filter((site) => !passCovers(site)),
      fastFoodSites: settings.fastFoodSites.filter((site) => !passCovers(site)),
      customSites: settings.customSites.filter((site) => !passCovers({ domain: site.domain, category: "custom" }))
    },
    await ensureBlockPageToken(),
    coveredDomains
  );

  const hasBlockingRules = rules.length > 0;
  const globalPause = activePasses.some((pass) => pass.scope === "all");

  // Hygiene only: neither a refused nor a hung write may stop rule updates.
  hygiene.push(
    prunePassesOnChain().catch((error) => fsError("Could not prune ended passes", error)),
    pruneStoredRepeatHistory().catch((error) => fsError("Could not prune repeat history", error)),
    pruneRuleBucketCategoryStats().catch((error) => fsError("Failed to repair the category breakdown", error))
  );

  // Arms the alarms, then redoes the refresh if time overtook it while it ran (a
  // pass used above expired, or the schedule flipped). At most two redos; after
  // that an immediate alarm takes over, so this can never loop.
  const armAlarms = async () => {
    await syncAlarms({ ...settings, passes: activePasses }, now);
    // With healthy storage the hygiene is done when the refresh resolves.
    await briefly(Promise.all(hygiene));

    const later = Date.now();
    const overtaken =
      activePasses.some((pass) => pass.expiresAt <= later) ||
      FitShieldCore.evaluateSchedule(settings.schedule, new Date(later)).active !== schedule.active;

    if (!overtaken) {
      return undefined;
    }
    if (attempt < 2) {
      return refreshBlockingState(attempt + 1);
    }
    return chrome.alarms.create(SCHEDULE_ALARM, { when: later });
  };

  if (!settings.enabled || !schedule.active || globalPause || !hasActiveSites || !hasBlockingRules) {
    const reason = !settings.enabled
      ? "master switch off"
      : !schedule.active
        ? "outside the active schedule window"
        : globalPause
          ? "all blocking is paused by a temporary pass"
          : !hasActiveSites
            ? "no blocklists or toggles enabled"
            : "no matching redirect rules";

    FS_DIAG.lastRuleCount = 0;
    FS_DIAG.lastDecision = `inactive — ${reason}${loadNote()}`;
    fsLog("blocking inactive —", reason);
    await updateDynamicRules([]);
    return armAlarms();
  }

  // An over-cap batch is rejected whole by the browser, so the rules are cut to
  // the cap in one atomic update, the same way on a cold boot and an incremental
  // refresh: custom sites first, then catalog priority.
  const dnr = chrome.declarativeNetRequest;
  const ruleCap =
    dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? dnr.MAX_NUMBER_OF_DYNAMIC_RULES ?? 5000;
  let capNote = "";

  if (rules.length > ruleCap) {
    const mine = (rule) => rule.action.redirect.url.includes("?site=custom-");
    rules.sort((x, y) => mine(y) - mine(x) || y.priority - x.priority);
    rules.length = ruleCap;
    // Ids were assigned before the sort and cut; renumber so installed ids are dense 1..n.
    rules.forEach((rule, index) => { rule.id = index + 1; });
    capNote = ` (browser limit ${ruleCap}: lower-priority rules left out)`;
  }

  FS_DIAG.lastRuleCount = rules.length;
  FS_DIAG.lastDecision = `active — ${rules.length} redirect rule(s)${capNote}${loadNote()}`;
  fsLog(`blocking active — ${rules.length} redirect rule(s)${capNote}`);

  try {
    await updateDynamicRules(rules);
  } catch (error) {
    // Only a rejected dotted requestDomains entry (older browsers) is retried
    // without the trailing-dot copies; any other error (quota, busy) is reported as is.
    if (!/requestDomains|trailing|dotted/i.test(String(error && error.message))) {
      FS_DIAG.lastDecision = "rules NOT updated — the browser rejected the rule update";
      fsError("Failed to install blocking rules; the previous rules were kept", error);
      throw error;
    }

    const undot = (list) => list.filter((domain) => !domain.endsWith("."));
    const undotted = rules.map(({ condition: { excludedRequestDomains: ex = [], ...c }, ...rule }) => ({
      ...rule,
      condition: { ...c, requestDomains: undot(c.requestDomains), ...(undot(ex).length ? { excludedRequestDomains: undot(ex) } : {}) }
    }));

    try {
      await updateDynamicRules(undotted);
    } catch (retryError) {
      FS_DIAG.lastDecision = "rules NOT updated — the browser rejected the rule update";
      fsError("Failed to install blocking rules; the previous rules were kept", error);
      throw error;
    }

    FS_DIAG.lastDecision = `active — ${rules.length} redirect rule(s) (trailing-dot coverage unavailable in this browser)${capNote}`;
    fsError("This browser rejected trailing-dot rule entries; blocking is active without them", error);
  }

  return armAlarms();
}

// Coalesce refreshes that have not started yet. One user action commonly asks
// for two: `grantPass` writes `passes` (which the storage listener sees) and
// then awaits a refresh itself, so a single "continue anyway" queued two full
// rebuilds on the path the user is waiting on.
//
// Only PENDING refreshes collapse, never a running one. That is what makes it
// safe: `storage.onChanged` fires after the write is committed, so a refresh
// that has not yet begun is guaranteed to read the new value when it does. A
// change arriving while a refresh is already in flight finds `refreshPending`
// false and queues its own, so nothing is dropped.
let refreshPending = false;

function queueRefreshBlockingState() {
  if (refreshPending) {
    return refreshChain;
  }

  refreshPending = true;
  refreshChain = refreshChain
    .catch(() => {})
    .then(() => {
      refreshPending = false;
      return refreshBlockingState();
    });

  return refreshChain;
}

// ---------------------------------------------------------------------------
// Block-page support
// ---------------------------------------------------------------------------

// WHO was interrupted comes from the branded records, not the rule catalog,
// whose `category` is the rule BUCKET rather than the curated category.
function findSite(settings, siteKey) {
  const matches = (entry) => entry.key === siteKey;

  // Searched in sequence rather than spread into one array. The spread allocated
  // a fresh ~2,500-element array on every block-page load and popup open, and it
  // also read the custom records unconditionally; behind the `||` it only runs when
  // the branded catalogs miss. First-match order is unchanged.
  const described =
    settings.deliverySites.find(matches) ||
    settings.fastFoodSites.find(matches) ||
    [...settings.customRecords.values()].find(matches);

  if (described) {
    return described;
  }

  // Unreachable with today's catalog sources, and cheap: this is the only path
  // that pays for rebuilding the catalog, so the block page — which wakes an
  // MV3 worker and then has to render before a countdown — no longer rebuilds
  // ~2,700 entries just to name one brand. Kept so that a future catalog source
  // which synthesizes a record still resolves instead of stranding the user on
  // an "unknown site" block page. What it returns carries a bucket, not curated
  // vocabulary, which is why recordBlockedBrand refuses to count one.
  return getRuleCatalog(settings).find((entry) => entry.key === siteKey) || null;
}


/**
 * Everything the block page needs, in ONE round trip: which brand was
 * interrupted, how long the pause is (including any repeat-access addition and
 * why), which pass options are offered, and the user's own matching preferences.
 *
 * One message rather than six matters here: the page has to render before a
 * countdown that may only be twenty seconds long, and every extra round trip to
 * an MV3 worker can pay a wake-up cost.
 */
async function getBlockContext(siteKey, options) {
  const opts = options && typeof options === "object" ? options : {};
  const settings = await getSettings();
  const site = findSite(settings, siteKey);
  const domain = site ? site.domain || site.match : "";

  const friction = FitShieldCore.repeatFrictionFor(settings.repeatHistory, domain, settings, Date.now());
  const baseSeconds = settings.timerSeconds;
  const timerSeconds = Math.min(FitShieldCore.MAX_TIMER_SECONDS, baseSeconds + friction.extraSeconds);
  // Report what was actually added: the maximum can swallow some or all of it.
  const extraSeconds = timerSeconds - baseSeconds;
  const repeat = { ...friction, repeat: extraSeconds > 0, extraSeconds };

  return {
    ok: true,
    preview: opts.preview === true,
    found: !!site,
    site: site
      ? {
          key: site.key,
          label: site.label,
          domain,
          home: site.home,
          type: site.type || "",
          category: site.category || "",
          countries: Array.isArray(site.countries) ? site.countries : [],
          specialties: Array.isArray(site.specialties) ? site.specialties : []
        }
      : null,
    timerSeconds,
    baseTimerSeconds: baseSeconds,
    repeat,
    passDurationMinutes: settings.passDurationMinutes,
    passDailyLimit: settings.passDailyLimit,
    passCooldownMinutes: settings.passCooldownMinutes,
    passLimitPending: settings.passLimitPending || null,
    ...(await readPassLimitState(settings)),
    frictionProfile: settings.frictionProfile,
    askIntent: settings.askIntent,
    preferences: {
      dietPreference: settings.dietPreference,
      pantry: settings.pantry,
      equipment: settings.equipment,
      avoidAllergens: settings.avoidAllergens,
      alternativeFavorites: settings.alternativeFavorites,
      recentAlternatives: settings.recentAlternatives,
      dismissedAlternatives: settings.dismissedAlternatives,
      customAlternatives: settings.customAlternatives
    }
  };
}

// ---------------------------------------------------------------------------
// Statistics — see fitshield-core.js for what each event means.
// ---------------------------------------------------------------------------

// Every stats write goes through ONE promise chain.
//
// recordEvent is a read-modify-write of a single `stats` object, and the block
// page fires its messages without awaiting them — so opening several delivery
// links at once (middle-click, session restore, a link farm) used to run N
// overlapping get/set cycles in one worker and store ONE interruption instead of
// N. The counter the whole panel is built on undercounted exactly in the burst a
// user is most likely to notice. Same pattern as queueRefreshBlockingState.
let statsChain = Promise.resolve();

function queueStatsUpdate(task) {
  const next = statsChain.catch(() => {}).then(task);
  // The chain must survive a failed link, or one thrown error stops every later
  // count; callers still see their own rejection through `next`.
  statsChain = next.catch(() => {});
  return next;
}

// The pass list needs the same treatment, and for a worse reason. `grantPass`
// read the whole list, appended one pass and wrote it back, unserialized — so
// two block pages granting at the same moment both read the old list and the
// second write erased the first. Measured in real Chromium against the built
// package: two brands granted, one stored; three granted, one stored; the same
// brand in two tabs granted twice, stored once.
//
// The customer sat through the pause on both tabs and was told yes on both. The
// tab whose pass was erased is interrupted again the moment it loads, while
// "Temporary passes used" counts a pass that does not exist. `repeatHistory`
// rides on the same write, so the repeat-friction escalation forgets one of the
// two continues as well.
let passChain = Promise.resolve();

function queuePassUpdate(task) {
  const next = passChain.catch(() => {}).then(task);
  passChain = next.catch(() => {});
  return next;
}

// When the user last said "end all passes". Serializing writes is not enough: a
// grant begun before the revoke can be queued behind it and land in an emptied
// list. A monotonic counter, not a timestamp, which a backward clock step would
// leave in the future, dropping every later grant.
let revokeGeneration = 0;

// Highest wall-clock time this worker has observed, persisted so a worker
// restart cannot forget it. A reading well BELOW it means the clock was stepped
// backwards (manual change; an NTP correction is far smaller than the tolerance),
// which would otherwise stretch a time-limited pass past the length it was
// granted for. Passes are revoked then, through the same generation counter
// "End all passes" uses. Missing or malformed stored values are ignored.
// When temporary passes were granted (local epoch ms), for the opt-in daily
// limit and cooldown. See evaluatePassLimit in fitshield-core.js for the clock
// rule. Deliberately NOT cleared by observeClock's backward-step revoke: the
// step removes live passes, never the record that they were granted.
const PASS_LEDGER_KEY = "passLedger";
const PASS_LIMIT_ENFORCED_KEY = "passLimitEnforced";
const PASS_LIMIT_PENDING_KEY = "passLimitPending";
const CLOCK_HIGH_WATER_KEY = "clockHighWater";
const CLOCK_STEP_TOLERANCE_MS = 60 * 1000;
const CLOCK_HIGH_WATER_WRITE_MS = 30 * 1000;

// Passes that must open nothing even while still stored: createdAt of those
// stepped out by the clock, id of those ended or refused. A write that is
// refused or still pending leaves them on disk, so the list is mirrored into
// storage.session for the next worker. Without that area, or across a browser
// restart, a late write is honoured, never beyond its own expiresAt.
const steppedOut = new Set();
const HIDDEN_PASSES_KEY = "hiddenPasses";
// What the mirror holds: key -> when the entry stops mattering.
const sessionHidden = new Map();
let hiddenRead = null;
let hiddenKnown = false;

async function readHidden() {
  if (!chrome.storage.session) return; // absent: memory only
  const get = () => saving(chrome.storage.session.get([HIDDEN_PASSES_KEY]));
  const list = (await get().catch(get))[HIDDEN_PASSES_KEY];
  const stored = new Map(Array.isArray(list) ? list : []);
  let found = false;

  for (const [key, until] of stored) {
    if (until > Date.now()) {
      found = found || !steppedOut.has(key);
      steppedOut.add(key);
      sessionHidden.set(key, until);
    }
  }

  // Rules built while this read was outstanding may honour one of these.
  if (found) queueRefreshBlockingState().catch((error) => fsError("Failed to refresh after reading ended passes", error));
}

// The one real read, shared; forgotten if it fails, so the next use retries.
function readHiddenOnce() {
  if (!hiddenRead) {
    hiddenRead = readHidden().then(() => { hiddenKnown = true; });
    hiddenRead.catch((error) => {
      hiddenRead = null;
      fsError("Could not read the ended passes", error);
    });
  }

  return hiddenRead;
}

// What the rules and pages wait for: never rejects, never long. An outstanding
// read does not stop passes being honoured, which could block valid ones for as
// long as it hangs; readHidden refreshes the rules when it arrives instead.
const loadHidden = () => (hiddenKnown ? Promise.resolve() : briefly(readHiddenOnce()));

// Best effort, never awaited. Waits for the real read, so entries not yet read
// are merged, never overwritten.
function saveHidden() {
  for (const [key, until] of sessionHidden) {
    if (until <= Date.now()) sessionHidden.delete(key);
  }

  readHiddenOnce()
    .then(() => chrome.storage.session && chrome.storage.session.set({ [HIDDEN_PASSES_KEY]: [...sessionHidden] }))
    .catch((error) => fsError("Could not keep the ended passes for a restart", error));
}

function hide(key, until) {
  steppedOut.add(key);
  sessionHidden.set(key, Number(until) || Date.now() + 25 * 60 * 60 * 1000);
  saveHidden();
}

// Passes confirmed gone from storage need no mirror entry. Memory keeps them.
function release(passes) {
  const keys = passes.filter(Boolean).flatMap((pass) => [pass.id, Number(pass.createdAt)]);
  if (keys.filter((key) => sessionHidden.delete(key)).length > 0) saveHidden();
}

const passKey = (pass) => pass.id || Number(pass.createdAt);
const unrevoked = (passes) => passes.filter((pass) => !steppedOut.has(pass.createdAt) && !steppedOut.has(pass.id));
// The mark is bookkeeping: a refused write must not stop the rules being updated.
const saveClock = (changes) => storageSet(changes).catch((error) => fsError("Could not save the clock mark", error));

// True when the clock reads well below the mark. Every stored pass is then
// revoked in memory at once; the write that removes them follows on the chain.
function judgeClock(mark, passes, own) {
  const now = Date.now();

  if (!(Number.isFinite(now) && typeof mark === "number" && Number.isFinite(mark) && mark > 0 && now < mark - CLOCK_STEP_TOLERANCE_MS)) {
    return false;
  }

  const fresh = (Array.isArray(passes) ? passes : []).filter((pass) => !steppedOut.has(Number(pass && pass.createdAt)));

  if (fresh.length > 0) {
    revokeGeneration += 1;
    if (own) own.bumps += 1;
    fresh.forEach((pass) => hide(Number(pass && pass.createdAt), pass && pass.expiresAt));
  }

  return true;
}

function observeClock() {
  return queuePassUpdate(async () => {
    const now = Date.now();

    if (!Number.isFinite(now)) {
      return;
    }

    const stored = await chrome.storage.local.get([CLOCK_HIGH_WATER_KEY, "passes"]);
    const raw = stored[CLOCK_HIGH_WATER_KEY];
    const highWater = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
    const hasPasses = Array.isArray(stored.passes) && stored.passes.length > 0;

    if (judgeClock(highWater, stored.passes)) {
      if (!hasPasses) return saveClock({ [CLOCK_HIGH_WATER_KEY]: now });
      await storageSet({ passes: [], [CLOCK_HIGH_WATER_KEY]: now }).then(
        () => release(stored.passes),
        (error) => fsError("Could not save the clock mark", error)
      );
      return;
    }

    // Only a live pass needs the mark, so a profile with no passes (the cold
    // start) costs no write. grantPass seeds it in the same write that stores
    // the pass, so protection starts with the first pass.
    if (hasPasses && (highWater === null || now > highWater + CLOCK_HIGH_WATER_WRITE_MS)) {
      await saveClock({ [CLOCK_HIGH_WATER_KEY]: now });
    }
  });
}

// Settings, with the clock check applied. The check only matters while a pass
// exists, so a profile without passes (every cold start) pays no extra storage
// read. The verdict comes from this read, never from the pass chain; the write
// is queued, collected in `hygiene` or waited on briefly.
async function getSettingsObservingClock(own, hygiene) {
  const { settings, raw } = await getSettingsAndRaw(hygiene);

  // Decide from the RAW stored passes: readSettings drops a pass whose createdAt
  // is in the future, which is exactly what a backward clock step produces.
  if (!(Array.isArray(raw && raw.passes) && raw.passes.length > 0)) {
    return settings;
  }

  const stored = await chrome.storage.local.get([CLOCK_HIGH_WATER_KEY]);
  judgeClock(stored[CLOCK_HIGH_WATER_KEY], raw.passes, own);
  const saved = observeClock().catch((error) => fsError("Could not observe the clock", error));

  if (hygiene) hygiene.push(saved);
  else await briefly(saved);

  return { ...settings, passes: unrevoked(settings.passes) };
}

function prunePassesOnChain() {
  return queuePassUpdate(async () => {
    const stored = await chrome.storage.local.get(["passes"]);
    const live = unrevoked(FitShieldCore.activePasses(stored.passes, Date.now(), { openTabIds: await openTabIds() }));

    // Every refresh calls this, and for the ordinary profile `live` and what is
    // stored are both `[]`. Writing that back was a disk write per refresh, and
    // `passes` is a REFRESH_KEY — so on an engine that fires onChanged for an
    // unchanged set(), it was also a refresh that queued another refresh.
    // Same comparison pruneStoredRepeatHistory already uses.
    if (JSON.stringify(stored.passes ?? []) !== JSON.stringify(live)) {
      const gone = (Array.isArray(stored.passes) ? stored.passes : []).filter((p) => p && !live.some((l) => l.id === p.id));
      await storageSet({ passes: live }).then(
        () => release(gone),
        (error) => fsError("Could not prune ended passes", error)
      );
    }

    return live;
  });
}

// Preview mode must be able to exercise the whole flow without touching real
// numbers, so every recording path takes the same `preview` escape hatch.
// One "left" per block page: a double-click or retry must not inflate the total.
const seenLeft = new Map();
function isRepeatLeft(message, sender) {
  if (message && message.preview === true) return false;
  const now = Date.now();
  const key = sender && sender.documentId ? sender.documentId : `${sender && sender.tab ? sender.tab.id : ""}|${sender && sender.url}`;
  const at = seenLeft.get(key);
  if (at !== undefined && (sender.documentId || now - at < 5000)) return true;
  seenLeft.delete(key);
  seenLeft.set(key, now);
  if (seenLeft.size > 32) seenLeft.delete(seenLeft.keys().next().value);
  return false;
}

// `also`: keys that land in the same write as the count, or not at all.
async function recordEvent(event, options, also) {
  const opts = options && typeof options === "object" ? options : {};

  if (opts.preview === true) {
    return { ok: true, recorded: false, preview: true };
  }

  await ensureMigrated();

  return countEvent(event, also);
}

// Callers inside another chain use this: they have already awaited the migration.
function countEvent(event, also) {
  return queueStatsUpdate(async () => {
    // Until the migration has persisted, counting on the unmigrated profile would
    // replace the legacy counters with a fresh stats object. Build on the
    // migrated copy when we hold one, and skip the write if there is none.
    // The same holds when the migration has neither finished nor left a copy.
    if (migrationFailed || (!migrationDone && !migratedFallback)) {
      return { ok: true, recorded: false };
    }
    const stored = (await chrome.storage.local.get(["stats"])).stats;
    const stats = migratedFallback && migratedFallback.stats ? migratedFallback.stats : stored;
    const next = FitShieldCore.applyStatEvent(stats, event, Date.now());
    await storageSet({ ...also, stats: next });

    return { ok: true, recorded: true, totals: next.totals };
  });
}

function incrementCount(map, key, by) {
  const next = map && typeof map === "object" && !Array.isArray(map) ? { ...map } : {};
  const cleanKey = String(key || "").trim();

  if (!cleanKey || cleanKey === "__proto__") {
    return next;
  }

  // A negative, non-finite or non-number stored value counts as zero.
  const raw = typeof next[cleanKey] === "object" ? NaN : Number(next[cleanKey]);
  const stored = Number.isFinite(raw) && raw > 0 ? raw : 0;
  const step = Number(by) || 1;
  next[cleanKey] = Math.min(FitShieldCore.MAX_STAT_TOTAL, stored + step);

  // Bounded on write at the reader's cap: evict the lowest counts, never the
  // key just recorded. Statistics only; settings are never touched.
  const keys = Object.keys(next);
  const cap = FitShieldCore.MAX_COUNT_KEYS;

  if (keys.length > cap) {
    const victims = keys
      .filter((k) => k !== cleanKey)
      .sort((a, b) => (Number(next[a]) || 0) - (Number(next[b]) || 0))
      .slice(0, keys.length - cap);
    victims.forEach((k) => delete next[k]);
  }

  return next;
}

// `category` strings that are RULE BUCKETS, not curated vocabulary: "fastfood" (the
// datasets spell it "fast_food") and "custom" (the user's own list). "delivery" and
// "fast_food" are genuine curated categories and stay allowed. A deny-list, not a
// vocabulary check, because Android counts its own app categories into this map.
const RULE_BUCKET_CATEGORIES = new Set(["fastfood", "custom"]);

// Remove the rule-bucket keys ("fastfood", "custom") the old reader left in
// `blockedByCategory`. Only those two keys, only from that map, nothing re-derived:
// the interruptions stay counted in `stats.interruptions`, `blockedByDomain` and
// `blockedByCountry`. Idempotent, writes only when it removes something, safe on
// malformed input, and runs on the stats chain so it cannot race recordBlockedBrand.
// Once a clean pass is seen nothing in this worker generation can reintroduce such a
// key, so the read is skipped; a new worker checks once more (older-build profiles).
let ruleBucketStatsClean = false;

async function pruneRuleBucketCategoryStats() {
  if (ruleBucketStatsClean) {
    return;
  }

  const { blockedByCategory } = await chrome.storage.local.get(["blockedByCategory"]);

  if (!blockedByCategory || typeof blockedByCategory !== "object" || Array.isArray(blockedByCategory)) {
    ruleBucketStatsClean = true;
    return;
  }

  const buckets = Object.keys(blockedByCategory).filter((key) =>
    RULE_BUCKET_CATEGORIES.has(String(key).trim().toLowerCase())
  );

  if (buckets.length === 0) {
    ruleBucketStatsClean = true;
    return;
  }

  await queueStatsUpdate(async () => {
    const stored = await chrome.storage.local.get(["blockedByCategory"]);
    const current = stored.blockedByCategory;

    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return;
    }

    const next = { ...current };
    const removed = buckets.filter((key) => key in next);
    removed.forEach((key) => delete next[key]);

    if (removed.length === 0) {
      return;
    }

    await storageSet({ blockedByCategory: next });
    fsLog(`category breakdown repaired — dropped the rule-bucket key(s): ${removed.join(", ")}`);
  });
}

// Record an aggregate, local-only breakdown of WHICH curated brand was
// interrupted, so the stats panel can show the most interrupted sites,
// categories, and countries. This counts only brands already on the curated
// blocklist and never stores a URL, path, timestamp, or browsing history.
async function recordBlockedBrand(meta, options) {
  const opts = options && typeof options === "object" ? options : {};

  if (opts.preview === true) {
    return { ok: true, recorded: false, preview: true };
  }

  const info = meta && typeof meta === "object" ? meta : {};
  // These become stored keys, so oversized or malformed values are dropped.
  const host = FitShieldBlocklist.normalizeHostname(info.domain);
  const domain = host.length > 253 ? "" : host;
  const name = String(info.category || "").trim().toLowerCase();
  const category = name.length > 64 ? "" : name;
  const countries = normalizeStringList(info.countries).map((code) => code.toUpperCase()).filter((code) => /^[A-Z]{2}$/.test(code));

  if (!domain && !category && countries.length === 0) {
    return { ok: true, recorded: false };
  }

  // Three more read-modify-write maps, serialized on the same chain as the
  // counters for the same reason: a burst of simultaneous blocks must not
  // collapse into one recorded brand.
  return queueStatsUpdate(async () => {
    const stored = await chrome.storage.local.get(["blockedByDomain", "blockedByCategory", "blockedByCountry"]);

    // Write only the maps that actually moved. All three were rewritten on every
    // interruption even though a block usually advances one or two of them, and
    // each is an unbounded lifetime-cumulative map — so the untouched ones were
    // being serialized to disk for nothing.
    const payload = {};

    if (domain) {
      payload.blockedByDomain = incrementCount(stored.blockedByDomain, domain, 1);
    }

    if (category && !RULE_BUCKET_CATEGORIES.has(category)) {
      payload.blockedByCategory = incrementCount(stored.blockedByCategory, category, 1);
    }

    // Count only the brand's PRIMARY (first-listed) operating market. Many
    // brands operate in dozens of countries; counting every one would let a
    // single block inflate the whole list. This still uses only curated brand
    // metadata — never the user's real location.
    const primaryCountry = countries[0];

    if (primaryCountry) {
      payload.blockedByCountry = incrementCount(stored.blockedByCountry, primaryCountry, 1);
    }

    if (Object.keys(payload).length === 0) {
      return { ok: true, recorded: false };
    }

    await storageSet(payload);
    return { ok: true, recorded: true };
  });
}

function pushHistory(key, id) {
  return serialised(async () => {
    const stored = await chrome.storage.local.get([key]);
    await storageSet({ [key]: FitShieldCore.pushRecent(stored[key], id) });
  });
}

// Remember what was shown so "show another" can move on, and what was dismissed
// so it stops coming back for a while. Local ids only.
async function recordAlternativeShown(id, options) {
  const opts = options && typeof options === "object" ? options : {};

  if (opts.preview === true) {
    return { ok: true, recorded: false, preview: true };
  }

  await ensureMigrated();
  await pushHistory("recentAlternatives", id);
  return recordEvent("alternativesViewed", opts);
}

async function recordAlternativeDismissed(id, options) {
  const opts = options && typeof options === "object" ? options : {};

  if (opts.preview === true) {
    return { ok: true, recorded: false, preview: true };
  }

  await ensureMigrated();
  await pushHistory("dismissedAlternatives", id);
  return { ok: true, recorded: true };
}

// How long a "did you make it?" question stays askable.
//
// A pending entry carried a timestamp that nothing ever read, so nothing expired
// one: the queue holds ten, the popup asks about the newest, and older ones
// resurfaced one popup-open at a time, indefinitely. A customer opening the
// popup weeks later was asked "Did you make it?" about an unnamed dish from an
// interruption they cannot remember — and that answer is the sole input to
// `alternativesMade`, which the estimate panel multiplies by a meal price. An
// answer given under that much ambiguity is noise, and this is the one statistic
// the product stakes its honesty on. Two days is long enough to cook something
// and short enough that the question is still about a meal the user remembers.
const PENDING_ALTERNATIVE_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_PENDING_ALTERNATIVES = 10;

// Well-formed, unanswered, and still recent enough to be worth asking about.
function freshPendingAlternatives(value, now) {
  const oldest = now - PENDING_ALTERNATIVE_TTL_MS;

  return (Array.isArray(value) ? value : []).filter((item) => {
    if (!item || typeof item !== "object" || !item.id) {
      return false;
    }

    const at = Number(item.at);
    // An entry written before `at` existed has no age; treat it as expired
    // rather than keep asking about it forever.
    // A day ahead is a clock set back since the choice, not a reason to erase it.
    return Number.isFinite(at) && at <= now + 24 * 60 * 60 * 1000 && at >= oldest;
  });
}

// "I'll make this" is an INTENT. It does not claim a meal happened, and it does
// not touch any calorie figure. Confirming it was actually made is a separate,
// voluntary action (markAlternativeMade) taken later from the popup.
async function recordAlternativeSelected(id, options) {
  const opts = options && typeof options === "object" ? options : {};

  if (opts.preview === true) {
    return { ok: true, recorded: false, preview: true };
  }

  await ensureMigrated();
  const now = Date.now();
  const cleanId = String(id || "").slice(0, 64);

  if (cleanId) {
    await serialised(async () => {
      const { pendingAlternatives } = await chrome.storage.local.get(["pendingAlternatives"]);
      const pending = freshPendingAlternatives(pendingAlternatives, now);

      await storageSet({
        pendingAlternatives: [...pending.filter((item) => item.id !== cleanId), { id: cleanId, at: now }].slice(
          -MAX_PENDING_ALTERNATIVES
        )
      });
    });
  }

  return recordEvent("alternativesSelected", opts);
}

async function markAlternativeMade(id, options) {
  // Same reason as revokeAllPasses: this clears a pending record and counts an
  // event, both durable, so preview stops before either.
  if (options && options.preview === true) {
    return { ok: true, preview: true };
  }

  // Counted only if this id is still pending, and removed in the same write, so a
  // repeat cannot inflate the estimate and a failed count keeps the question.
  return (await takePending(id, "alternativesMade")) || { ok: true, counted: false };
}

// Falsy when the id was not pending. `event` is counted with the removal.
async function takePending(id, event) {
  await ensureMigrated();
  const cleanId = String(id || "").slice(0, 64);

  return serialised(async () => {
    const { pendingAlternatives } = await chrome.storage.local.get(["pendingAlternatives"]);
    const pending = freshPendingAlternatives(pendingAlternatives, Date.now());
    const rest = pending.filter((item) => item.id !== cleanId);

    const found = rest.length !== pending.length;

    if (found && event) {
      return countEvent(event, { pendingAlternatives: rest });
    }
    await storageSet({ pendingAlternatives: rest });
    return found;
  });
}

// "Not this time" in the popup: forget the pending choice, count nothing.
async function dismissAlternative(id, options) {
  if (options && options.preview === true) {
    return { ok: true, removed: false, preview: true };
  }

  return { ok: true, removed: await takePending(id) };
}

// ---------------------------------------------------------------------------
// Temporary passes
// ---------------------------------------------------------------------------

/**
 * Grant a scoped temporary pass. Scope comes from a named preset so the UI and
 * the worker can never disagree about what "once" or "until tomorrow" means.
 */
async function grantPass(request) {
  const input = request && typeof request === "object" ? request : {};
  // Read before the first await, so a revoke pressed while this grant is in
  // flight can be told apart from one pressed before it started.
  const generationAtStart = revokeGeneration;

  if (input.preview === true) {
    return { ok: true, granted: false, preview: true, destination: "" };
  }

  // A clock that is not a finite, plausible instant cannot date a pass or a
  // ledger entry. Refuse (more friction, never a grant that stores nothing).
  if (!FitShieldCore.isSaneClock(Date.now())) {
    return { ok: false, granted: false, error: "The device clock is not readable.", reason: "clockError" };
  }

  const call = { abandoned: false, committed: null };

  try {
    const refusal = await saving(commitPass(input, generationAtStart, call));
    if (refusal) return refusal;
  } catch (error) {
    if (error.code !== WRITE_TIMEOUT) throw error;

    if (!call.committed) {
      // Told "not confirmed": it must open nothing, however the write ends.
      call.abandoned = true;
      if (call.pass) {
        hide(call.pass.id, call.pass.expiresAt);
        queueRefreshBlockingState().catch((e) => fsError("Failed to refresh after an unconfirmed pass", e));
      }
      return { ok: false, granted: false, error: "The pass could not be confirmed.", reason: "notConfirmed" };
    }
  }

  const { pass, site } = call.committed;

  // The pass is committed: statistics are best-effort and must not turn a live
  // pass into an error (the user would retry and stack passes).
  const counted = async () => {
    await recordEvent("passesUsed");
    await recordEvent("continued");
  };
  await briefly(counted().catch((error) => fsError("Could not record the pass statistics after granting a pass", error)), 2000);
  await queueRefreshBlockingState();

  return {
    ok: true,
    granted: true,
    pass,
    destination: site ? site.home : "",
    label: site ? site.label : "",
    expiresAt: pass.expiresAt
  };
}

// Writes the pass. Resolves the refusal to send, or nothing once call.committed is set.
async function commitPass(input, generationAtStart, call) {
  // Bumps this call's own clock observation makes: a step it detects is not a
  // revoke that overtook the grant (the pass is made with the new clock).
  const own = { bumps: 0 };
  const settings = await getSettingsObservingClock(own);
  const site = findSite(settings, input.site);

  // A site key that does not resolve must NOT fall back to some other brand —
  // that would grant access to a site the user never asked about.
  if (!site && input.presetId !== "all30" && input.presetId !== "allTomorrow") {
    return { ok: false, error: "Unknown site." };
  }

  const domain = site ? site.domain || site.match : "";
  const presetId = FitShieldCore.PASS_PRESET_IDS.includes(input.presetId) ? input.presetId : "site10";
  const preset = FitShieldCore.PASS_PRESETS[presetId];

  // "Block until tomorrow" is the one commitment button in the product — the
  // thing a customer presses at 9pm knowing they are about to cave. It did not
  // survive the very next block page, where "pause everything" is offered as a
  // normal option: one click turned blocking completely off while Settings went
  // on rendering "Blocking everything until tomorrow." Honour the commitment
  // instead. Site-scoped passes still work (the pause, the alternative and the
  // whole block page still happen), the override expires on its own at
  // midnight, and the master switch remains an escape hatch — so this is a
  // promise kept, not a trap.
  if (preset.scope === "all" && FitShieldCore.scheduleOverrideActive(settings.schedule, Date.now())) {
    return {
      ok: false,
      error: "Blocking everything until tomorrow is switched on.",
      reason: "scheduleOverride",
      until: settings.schedule.until
    };
  }

  const pass = FitShieldCore.createPass({
    presetId,
    target: preset.scope === "category" ? site && site.category : domain,
    minutes: preset.minutes === undefined ? settings.passDurationMinutes : preset.minutes,
    tabId: input.tabId,
    now: Date.now()
    // input.intent is deliberately NOT forwarded. Settings promises the "what
    // brought you here?" answer is never saved, and it used to be persisted on
    // the pass record.
  });

  // `enabled` is deliberately NOT written here. This used to set it to true,
  // unexplained: a user who had turned FitShield off in the popup, then returned
  // to a block-page tab left open from earlier and clicked "For 5 minutes",
  // silently re-armed the entire extension for after the pass expired. The
  // button says "For 5 minutes", not "turn FitShield back on", and a state
  // change nobody asked for is not a favour.
  //
  // The list is re-read INSIDE the chain rather than taken from the `settings`
  // snapshot above: that snapshot was read before any awaiting this call did,
  // so appending to it is what lost a concurrent grant in the first place.
  let supersededByRevoke = false;
  let limitRefusal = null;
  let clockRefusal = false;

  await queuePassUpdate(async () => {
    if (call.abandoned) return;

    // A revoke issued after this grant started outranks it, however the two
    // ended up ordered on the chain.
    if (revokeGeneration - own.bumps !== generationAtStart) {
      supersededByRevoke = true;
      return;
    }

    if (!FitShieldCore.isSaneClock(Date.now())) {
      clockRefusal = true;
      return;
    }

    const stored = await chrome.storage.local.get(["passes", "repeatHistory", PASS_LEDGER_KEY]);

    // The opt-in daily limit and cooldown. Decided HERE, on the same chain that
    // appends to the ledger, so two block pages granting at once cannot both
    // pass the check. Both settings default to off, which evaluates to ok.
    const verdict = FitShieldCore.evaluatePassLimit(stored[PASS_LEDGER_KEY], settings, Date.now());

    if (!verdict.ok) {
      limitRefusal = verdict;
      return;
    }
    const tabs = await openTabIds();
    const live = unrevoked(FitShieldCore.activePasses(stored.passes, Date.now(), { openTabIds: tabs }));

    // Only written while repeat friction is actually switched on: this map
    // exists to make the SECOND visit to a brand cost more, and nothing else
    // reads it. A user who turned the feature off did not ask FitShield to keep
    // noting when they ordered.
    const repeatHistory = !settings.repeatFrictionEnabled
      ? {}
      : domain
        ? FitShieldCore.recordContinue(stored.repeatHistory, domain, Date.now(), {
            windowMinutes: settings.repeatWindowMinutes
          })
        : stored.repeatHistory || {};

    // The ledger is written only when a limit or cooldown is in force: for a
    // user who never opted in this adds no storage and no record of when they
    // ordered. Ending a pass early does not touch it, so it never refunds.
    // The clock high-water mark is seeded in this same write so a later
    // backward clock step can be detected while the pass lives.
    // A pending loosening counts too: the limit is still in force until it lands.
    // A new pass replaces a live one for the same target rather than stacking.
    const kept = live.filter((p) => !(p.scope === pass.scope && p.target === pass.target && p.tabId === pass.tabId));
    const limited =
      settings.passDailyLimit > 0 || settings.passCooldownMinutes > 0 || !!settings.passLimitPending;
    const grantedAt = Date.now();

    const changes = limited
      ? {
          passes: [...kept, pass],
          repeatHistory,
          [CLOCK_HIGH_WATER_KEY]: grantedAt,
          [PASS_LEDGER_KEY]: FitShieldCore.appendPassLedger(stored[PASS_LEDGER_KEY], grantedAt)
        }
      : { passes: [...kept, pass], repeatHistory, [CLOCK_HIGH_WATER_KEY]: grantedAt };

    if (call.abandoned) return;
    call.pass = pass;
    writingPass = pass;

    try {
      await storageSet(changes);
    } finally {
      writingPass = null;
    }

    if (!call.abandoned) {
      call.committed = { pass, site };
      return;
    }

    // The write landed after the caller was told it failed: take it back before
    // anything else on this chain runs.
    await undoGrant(pass, live.filter((p) => !kept.includes(p)), stored, changes, settings).catch((error) =>
      fsError("Could not undo an unconfirmed pass", error)
    );
    queueRefreshBlockingState().catch((error) => fsError("Failed to refresh after undoing a pass", error));
  });

  if (clockRefusal) {
    return { ok: false, granted: false, error: "The device clock is not readable.", reason: "clockError" };
  }

  if (limitRefusal) {
    return {
      ok: false,
      error:
        limitRefusal.reason === "daily-limit"
          ? "The daily pass limit has been reached."
          : "A pass was granted too recently.",
      reason: limitRefusal.reason,
      ...(limitRefusal.reason === "daily-limit"
        ? { resetsAt: limitRefusal.resetsAt }
        : { availableAt: limitRefusal.availableAt }),
      passesLeftToday: limitRefusal.passesLeftToday,
      nextPassAt: limitRefusal.nextPassAt
    };
  }

  // Truthful: a dropped grant is neither reported as granted nor counted.
  if (supersededByRevoke) {
    return { ok: false, error: "Passes were ended while this one was being granted.", reason: "revoked" };
  }

  return undefined;
}

// The pass whose write is in flight, so End all passes can cover it too.
let writingPass = null;

// Chrome returns object keys sorted, Firefox in insertion order.
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
  );

// Removes an unconfirmed pass, puts back the one it replaced, and refunds the
// ledger and repeat history, each only where storage still holds what was written.
async function undoGrant(pass, replaced, before, written, settings) {
  const now = await chrome.storage.local.get(["passes", "repeatHistory", PASS_LEDGER_KEY]);
  const same = (key) => key in written && canonical(now[key]) === canonical(written[key]);
  const passes = (Array.isArray(now.passes) ? now.passes : []).filter((p) => !p || p.id !== pass.id);
  const changes = { passes: [...passes, ...replaced.filter((old) => !passes.some((p) => p && p.id === old.id))] };

  if (settings.repeatFrictionEnabled && same("repeatHistory")) changes.repeatHistory = before.repeatHistory || {};
  if (same(PASS_LEDGER_KEY)) changes[PASS_LEDGER_KEY] = before[PASS_LEDGER_KEY] || [];

  // Refused: the pass stays stored, and hidden (here and after a restart).
  await storageSet(changes);
  release([pass]);
}

// On the same chain as grantPass, so a revoke cannot be quietly undone by a
// grant already in flight: "End all passes" has to mean it. Tightening fails
// closed (the passes stop opening anything before the write is confirmed) and
// is never cancelled.
async function endAllPasses() {
  await ensureMigrated();
  await loadHidden();
  const inFlight = writingPass;
  if (inFlight) hide(inFlight.id, inFlight.expiresAt);
  const fallback = (migratedFallback && migratedFallback.passes) || [];
  fallback.forEach((p) => p && hide(passKey(p), p.expiresAt));

  // Read first, then queue at once: a later grant must stay behind this write.
  // Hidden whenever the read arrives, even after the caller has been answered.
  let seen = [];
  const reading = chrome.storage.local.get(["passes"]).then(({ passes }) => {
    seen = (Array.isArray(passes) ? passes : []).filter(Boolean);
    // By id, so a pass granted afterwards is never caught by a shared instant.
    seen.forEach((p) => hide(passKey(p), p.expiresAt));
  });
  const write = queuePassUpdate(() => storageSet({ passes: [] }));
  await Promise.all([reading, write]);
  release(inFlight ? [...seen, inFlight] : seen);
}

async function revokeAllPasses(options) {
  // Preview walks the whole flow without touching real state; ending passes is
  // durable, so it stops here exactly as grantPass and recordEvent do.
  if (options && options.preview === true) {
    return { ok: true, preview: true };
  }

  revokeGeneration += 1;

  try {
    // One bound for the write and the rule update: "ok" means the site is blocked.
    await saving(endAllPasses().then(queueRefreshBlockingState));
  } catch (error) {
    // The rules are rebuilt from the in-memory revocation whatever the write did.
    const refreshed = queueRefreshBlockingState().catch((e) => fsError("Failed to refresh after ending passes", e));
    if (error.code !== WRITE_TIMEOUT) {
      await refreshed;
      throw error;
    }
    await briefly(refreshed);
    return { ok: false, error: "Ending the passes could not be confirmed.", reason: "notConfirmed" };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// State + diagnostics
// ---------------------------------------------------------------------------

// What a surface needs to show the pass limit: passesLeftToday (null = no limit
// set), nextPassAt (epoch ms, 0 = a pass is available now) and passLimitReason
// ("" | "daily-limit" | "cooldown").
async function readPassLimitState(settings) {
  const stored = await chrome.storage.local.get([PASS_LEDGER_KEY]);
  const verdict = FitShieldCore.evaluatePassLimit(stored[PASS_LEDGER_KEY], settings, Date.now());

  return {
    passesLeftToday: verdict.passesLeftToday,
    passesUsedToday: verdict.passesUsedToday,
    nextPassAt: verdict.nextPassAt,
    passLimitReason: verdict.ok ? "" : verdict.reason
  };
}

// ---------------------------------------------------------------------------
// Pass limit changes: tighten now, loosen at the next local midnight
// ---------------------------------------------------------------------------
// One chain for every write to the limit keys, so a read-time reconcile, a
// setPassLimits message and an import cannot interleave their read-modify-write.
let limitChain = Promise.resolve();

function queueLimitUpdate(task) {
  const next = limitChain.catch(() => {}).then(task);
  limitChain = next.catch(() => {});
  return next;
}

const PASS_LIMIT_KEYS = ["passDailyLimit", "passCooldownMinutes", PASS_LIMIT_ENFORCED_KEY, PASS_LIMIT_PENDING_KEY];

async function writePassLimits(result) {
  const effective = result.effective;
  const set = {
    passDailyLimit: effective.passDailyLimit,
    passCooldownMinutes: effective.passCooldownMinutes,
    [PASS_LIMIT_ENFORCED_KEY]: {
      passDailyLimit: effective.passDailyLimit,
      passCooldownMinutes: effective.passCooldownMinutes
    }
  };

  // Remove pending BEFORE setting limits: a crash never leaves a stale loosening.
  if (result.pending) {
    set[PASS_LIMIT_PENDING_KEY] = result.pending;
  } else {
    await chrome.storage.local.remove([PASS_LIMIT_PENDING_KEY]);
  }

  await storageSet(set);
}

// Make storage agree with the limits in force. `raw` is what the caller just
// read; the work is redone from storage inside the chain. Idempotent.
async function persistPassLimits(raw, hygiene) {
  const first = FitShieldCore.resolvePassLimits({
    stored: raw,
    enforced: raw[PASS_LIMIT_ENFORCED_KEY],
    pending: raw[PASS_LIMIT_PENDING_KEY],
    now: Date.now()
  });

  if (!first.changed) {
    return;
  }

  // The read never depends on this write: readSettings reports the limits in force.
  const saved = queueLimitUpdate(async () => {
    const current = await chrome.storage.local.get(PASS_LIMIT_KEYS);
    const result = FitShieldCore.resolvePassLimits({
      stored: current,
      enforced: current[PASS_LIMIT_ENFORCED_KEY],
      pending: current[PASS_LIMIT_PENDING_KEY],
      now: Date.now()
    });

    if (result.changed) {
      await writePassLimits(result);
    }

    // Keep the caller's snapshot in step with what was just written.
    raw.passDailyLimit = result.effective.passDailyLimit;
    raw.passCooldownMinutes = result.effective.passCooldownMinutes;
    raw[PASS_LIMIT_ENFORCED_KEY] = { ...result.effective };

    if (result.pending) {
      raw[PASS_LIMIT_PENDING_KEY] = result.pending;
    } else {
      delete raw[PASS_LIMIT_PENDING_KEY];
    }
  }).catch((error) => fsError("Could not save the pass limits", error));

  if (hygiene) hygiene.push(saved);
  else await briefly(saved);
}

// Custom-site and pending-alternative changes are read-modify-write of one array.
// Done concurrently, two callers read the same list and the later write erased the
// other's change. The worker runs them on one chain, so they apply in turn.
let writeChain = Promise.resolve();

function serialised(task) {
  const next = writeChain.catch(() => {}).then(task);
  writeChain = next.catch(() => {});
  return next;
}

function updateCustomSites(request, change) {
  const input = request && typeof request === "object" ? request : {};

  if (input.preview === true) {
    return Promise.resolve({ ok: true, preview: true });
  }

  const parsed = FitShieldCore.parseCustomDomain(input.domain);

  const domain = parsed.domain || parsed.suffix;

  if (!domain) {
    return Promise.resolve({ ok: false, error: parsed.reason === "public-suffix" ? "public-suffix" : "invalid-domain" });
  }

  return answerWithin(async (call) => {
    await ensureMigrated();
    return serialised(async () => {
    if (call.abandoned) return undefined;
    const stored = await chrome.storage.local.get(["customSites", "legacy"]);
    const sites = FitShieldCore.normalizeCustomSites(stored.customSites, true);
    // A suffix can only be switched or removed where one is already stored.
    if (parsed.suffix && !sites.some((entry) => entry.domain === domain)) {
      return { ok: false, error: "public-suffix" };
    }

    const result = change(sites, domain);

    if (result.changed) {
      await storageSet(FitShieldBlocklistRecords.keepRefusedSites(FitShieldCore, { customSites: result.sites }, stored));
    }

    return result.error
      ? { ok: false, error: result.error, customSites: result.sites }
      : { ok: true, customSites: result.sites, ...(result.existed && { existed: true }) };
    });
  });
}

// {domain, enabled:boolean} -> {ok, customSites}; error "not-found" / "invalid-enabled".
function setCustomSiteEnabled(request) {
  const enabled = request && request.enabled;

  if (typeof enabled !== "boolean") {
    return Promise.resolve({ ok: false, error: "invalid-enabled" });
  }

  return updateCustomSites(request, (sites, domain) => {
    const site = sites.find((entry) => entry.domain === domain);

    if (!site) return { sites, error: "not-found" };

    const changed = site.enabled !== enabled;
    return { sites: sites.map((entry) => (entry === site ? { ...entry, enabled } : entry)), changed };
  });
}

// {domain} -> {ok, customSites}; an existing site is re-enabled ({existed:true}); error "limit" past the cap.
function addCustomSite(request) {
  return updateCustomSites(request, (sites, domain) => {
    const site = sites.find((entry) => entry.domain === domain);

    if (site?.tooBroad) return { sites, error: "public-suffix" };

    if (site) {
      return { sites: sites.map((entry) => (entry === site ? { ...entry, enabled: true } : entry)), changed: !site.enabled, existed: true };
    }

    return sites.length >= FitShieldCore.MAX_CUSTOM_SITES
      ? { sites, error: "limit" }
      : { sites: [...sites, { domain, enabled: true }], changed: true };
  });
}

// {domain} -> {ok, customSites}; removing a site that is not there still succeeds.
function removeCustomSite(request) {
  return updateCustomSites(request, (sites, domain) => {
    const kept = sites.filter((entry) => entry.domain !== domain);
    return { sites: kept, changed: kept.length !== sites.length };
  });
}

const holdingAllChains = (task) =>
  serialised(() => queuePassUpdate(() => queueStatsUpdate(() => queueLimitUpdate(task))));

// Import and reset replace whole records, so they run holding every chain.
function replaceProfile(write) {
  // A grant already under way must not put a pass back.
  revokeGeneration += 1;

  return answerWithin(async (call) => {
    await ensureMigrated();
    return holdingAllChains(async () => (call.abandoned ? undefined : write()));
  });
}

// importBackup {text} (the plain JSON; a page decrypts first) -> {ok, count,
// notCarried, trimmed}, or {ok:false, error, i18nKey, i18nSubs}.
async function importBackup(request) {
  if (request.preview === true) {
    return { ok: true, preview: true };
  }

  try {
    // A non-string reads as an empty file; parseBackup bounds the size.
    const text = typeof request.text === "string" ? request.text : "";
    const settings = FitShieldBackup.normalizeImported(FitShieldBackup.parseBackup(text));
    const count = FitShieldBackup.restoredCount(settings);

    // Nothing usable: a write would still clear passes.
    if (count) await replaceProfile(() => FitShieldBackup.applyImport(settings));

    return { ok: true, count, notCarried: FitShieldBackup.notCarried(settings), trimmed: FitShieldBackup.trimmed(settings) };
  } catch (error) {
    if (error.code === WRITE_TIMEOUT) throw error;
    const { message, i18nKey, i18nSubs, settingsWritten, restored } = error;
    return { ok: false, error: message, i18nKey, i18nSubs, settingsWritten, restored };
  }
}

// resetAll {} -> {ok, reset}.
async function resetAll(request) {
  if (request.preview === true) {
    return { ok: true, preview: true };
  }

  await replaceProfile(() => FitShieldBackup.resetAll());
  return { ok: true, reset: true };
}

// setSettings {settings?, remove?}: the pages' own writes, ordered on the same
// chains as the worker's, so neither lands under the other.
function setSettings(request) {
  if (request.preview === true) {
    return Promise.resolve({ ok: true, preview: true });
  }

  const write = FitShieldBlocklistRecords.sanitizeSettingsWrite(FitShieldCore, request);

  if (!write.ok) {
    return Promise.resolve(write);
  }

  // A grant already under way must not put back a pass this reset removes.
  if (write.remove.includes("passes")) revokeGeneration += 1;

  return answerWithin(async (call) => {
    await ensureMigrated();
    const apply = async () => {
      if (call.abandoned) return undefined;
      if (write.remove.length) await FitShieldBackup.removeHoldingLimits(write.remove);
      if (Object.keys(write.settings).length) await storageSet(write.settings);
      return { ok: true, saved: Object.keys(write.settings), removed: write.remove };
    };
    // A removal can take passes, stats and limits too: hold their chains as well.
    return write.remove.length ? holdingAllChains(apply) : serialised(apply);
  });
}

/**
 * setPassLimits {passDailyLimit, passCooldownMinutes}. Values are clamped; a
 * field that is missing or not a number keeps the value in force. Stricter
 * values apply at once (and cancel a stale pending change for that field),
 * looser ones are held in `passLimitPending` until the next local midnight.
 */
async function setPassLimits(request) {
  const input = request && typeof request === "object" ? request : {};

  if (input.preview === true) {
    return { ok: true, preview: true };
  }

  return answerWithin(async (call) => {
    await ensureMigrated();
    return queueLimitUpdate(async () => {
    if (call.abandoned) return undefined;
    const current = await chrome.storage.local.get(PASS_LIMIT_KEYS);
    const now = Date.now();
    const settled = FitShieldCore.resolvePassLimits({
      stored: current,
      enforced: current[PASS_LIMIT_ENFORCED_KEY],
      pending: current[PASS_LIMIT_PENDING_KEY],
      now
    });
    const given = (value) => typeof value === "number" && Number.isFinite(value);
    const result = FitShieldCore.resolvePassLimits({
      stored: {
        passDailyLimit: given(input.passDailyLimit) ? input.passDailyLimit : settled.effective.passDailyLimit,
        passCooldownMinutes: given(input.passCooldownMinutes)
          ? input.passCooldownMinutes
          : settled.effective.passCooldownMinutes
      },
      enforced: settled.effective,
      pending: settled.pending,
      now,
      explicit: { limit: given(input.passDailyLimit), cooldown: given(input.passCooldownMinutes) }
    });

    await writePassLimits(result);

    return { ok: true, effective: result.effective, pending: result.pending };
    });
  });
}

async function getBlockState() {
  const settings = await getSettingsObservingClock();
  const schedule = FitShieldCore.evaluateSchedule(settings.schedule);
  const tabs = await openTabIds();
  const passes = FitShieldCore.activePasses(settings.passes, Date.now(), { openTabIds: tabs });
  const passLimit = await readPassLimitState(settings);

  await briefly(expirePendingAlternatives());
  await briefly(repairSettings()); // a woken worker gets no onStartup

  return {
    ok: true,
    ...settings,
    ...passLimit,
    hostAccess: await hostAccess(),
    hostAccessNone: await hostAccessNone(),
    passes,
    scheduleActive: schedule.active,
    scheduleReason: schedule.reason,
    // Kept for older UI code and the popup's "paused" message.
    bypassUntil: passes.length > 0 ? Math.max(...passes.map((pass) => pass.expiresAt)) : 0,
    // No all-time blockedByCategory: the recap is headed "This week".
    recap: FitShieldCore.weeklyRecap(settings.stats, Date.now())
  };
}

// The popup asks its "did you make it?" question straight out of storage, so the
// expiry has to have happened before it reads. Every popup open calls
// getBlockState first, which makes this the one place that reliably runs.
async function expirePendingAlternatives() {
  try {
    await serialised(async () => {
      const { pendingAlternatives } = await chrome.storage.local.get(["pendingAlternatives"]);

      if (!Array.isArray(pendingAlternatives) || pendingAlternatives.length === 0) {
        return;
      }

      const fresh = freshPendingAlternatives(pendingAlternatives, Date.now());

      if (fresh.length !== pendingAlternatives.length) {
        await storageSet({ pendingAlternatives: fresh });
      }
    });
  } catch (error) {
    fsError("Failed to expire pending alternatives", error);
  }
}

async function getDiagnostics(testDomain) {
  const manifest = chrome.runtime.getManifest();

  let dynamicRuleCount = null;
  let dynamicRuleError = null;
  try {
    const rules = await withTimeout(getDynamicRules(), DIAGNOSTICS_DEADLINE_MS, "Reading DNR rules");
    if (getDynamicRules.unreadable) {
      dynamicRuleError = "Dynamic rules could not be read" +
        (chrome.runtime.lastError && chrome.runtime.lastError.message ? `: ${chrome.runtime.lastError.message}` : "");
    } else {
      dynamicRuleCount = rules.length;
    }
  } catch (error) {
    dynamicRuleError = String(error && error.message ? error.message : error);
  }

  const access = await hostAccess();
  const result = {
    ok: true,
    hostAccess: access,
    manifestVersion: manifest.version,
    manifestName: manifest.name,
    engineLoaded: FS_DIAG.engineLoaded,
    coreLoaded: FS_DIAG.coreLoaded,
    schemaVersion: FS_DIAG.schemaVersion,
    migration: FS_DIAG.migration,
    bootError: FS_DIAG.bootError,
    blocklistCount: FS_DIAG.blocklistCount,
    deliveryCount: FS_DIAG.deliveryCount,
    fastFoodCount: FS_DIAG.fastFoodCount,
    dynamicRuleCount,
    dynamicRuleError,
    lastRuleCount: FS_DIAG.lastRuleCount,
    // Asked now, not at the last refresh: installed rules are inert without access.
    lastDecision:
      access === false && FS_DIAG.lastDecision.startsWith("active") ? "limited — site access is not granted for all websites" : FS_DIAG.lastDecision,
    lastError: FS_DIAG.lastError,
    blockPageUrl: chrome.runtime.getURL("warning.html")
  };

  const domain = String(testDomain || "").trim();
  if (domain) {
    if (!FS_DIAG.engineLoaded) {
      result.test = { input: domain, error: "engine not loaded" };
    } else {
      try {
        await withTimeout(ensureBlocklistsLoaded(), DIAGNOSTICS_DEADLINE_MS, "Loading blocklists");
        // A scheme that is not a web one ("file:", "data:", "about:", "javascript:")
        // or a host that cannot be a domain is an error, never "would open normally".
        // "host:8080" is a port, not a scheme.
        const schemeless = /^[a-z][a-z0-9+.-]*:(?!\d|\/\/)/i.test(domain) || /^(?:file|data|blob|about|view-source|chrome|chrome-extension|moz-extension|javascript):/i.test(domain);
        const host = schemeless ? "" : FitShieldBlocklist.normalizeHostname(domain).replace(/^\*\./, "");
        const ipLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[");

        if (!host || ipLiteral || !toUrlFilterHost(host)) {
          result.test = { input: domain, host, blocked: false, error: ipLiteral ? "ip-address" : "not-a-hostname", reason: "invalid" };
        } else {
          const settings = await getSettingsObservingClock();
          result.test = {
            input: domain,
            ...explainHost(settings, host, {
              now: Date.now(),
              // "On specific sites" may still cover this one.
              hostAccess: access === false ? await typedHostAccess(domain, toUrlFilterHost(host)) : access,
              tabs: await openTabIds(),
              schedule: FitShieldCore.evaluateSchedule(settings.schedule)
            })
          };
        }
      } catch (error) {
        result.test = { input: domain, error: String(error && error.message ? error.message : error) };
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function openExtensionPage(path) {
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL(path) });
  } catch (error) {
    console.error(`Failed to open ${path}:`, error);
  }
}

// Numeric dotted-version compare: 1 / 0 / -1, or null when either side is not
// a plain dotted-number version. Trailing ".0" parts and leading zeros are equal.
function compareVersions(a, b) {
  const parse = (v) => (typeof v === "string" && /^\d{1,9}(\.\d{1,9}){0,5}$/.test(v) ? v.split(".").map(Number) : null);
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function showOnboardingOrWhatsNew(reason) {
  const currentVersion = chrome.runtime.getManifest().version;

  if (reason === "install") {
    // Guarded: a storage failure must never keep the welcome page from opening.
    try {
      await saving(storageSet({ lastSeenVersion: currentVersion }));
    } catch (error) {
      fsError("Failed to stamp lastSeenVersion on install", error);
    }
    openExtensionPage("welcome.html");
    return;
  }

  if (reason === "update") {
    const { lastSeenVersion } = await chrome.storage.local.get(["lastSeenVersion"]);

    // Show only for a strictly newer version (or an unreadable stamp, once).
    // A downgrade shows nothing and keeps the higher stamp, so the next real
    // upgrade is judged against the newest version the user has seen.
    const order = compareVersions(currentVersion, lastSeenVersion);

    if (order === null ? lastSeenVersion !== currentVersion : order > 0) {
      // Opens even if the stamp is refused: whats-new.js stamps it on load.
      await saving(storageSet({ lastSeenVersion: currentVersion })).catch((error) => fsError("Failed to stamp lastSeenVersion on update", error));
      openExtensionPage("whats-new.html");
    }
  }
}

// Writes the settings a profile lacks. onInstalled runs it in full; a later start
// reruns it as a repair, judged from what is stored, so a refused write heals.
function seedSettings(repair) {
  // This read-modify-write holds every chain that owns a key it writes, so a
  // block, pass or custom-site edit lands before or after it, never under it.
  return serialised(() => queuePassUpdate(() => queueStatsUpdate(async () => {
    // Judged here, after everything queued ahead: a slow migration may have
    // been refused since the caller looked. Never stamp over unmigrated data.
    if (unmigrated()) {
      repaired = null;
      return;
    }
    await loadHidden();

    // Only values that differ are written: pages write storage directly.
    const raw = await chrome.storage.local.get([...SETTINGS_KEYS, "legacy"]);
    const settings = FitShieldCore.readSettings(raw);

    // A newer-schema profile is not ours to rewrite: readSettings drops fields
    // this build does not know, and an older stamp would replay migrations.
    if (FitShieldCore.storedVersion(raw) > FitShieldCore.SCHEMA_VERSION) return;

    const schemaVersion = Math.max(
      FitShieldCore.storedVersion(raw),
      FitShieldCore.SCHEMA_VERSION
    );

    // Saved sites this build refuses move to legacy.customSites in the same write.
    const wanted = FitShieldBlocklistRecords.keepRefusedSites(FitShieldCore, {
      [FitShieldCore.SCHEMA_KEY]: schemaVersion,
      enabled: settings.enabled,
      timerSeconds: settings.timerSeconds,
      passDurationMinutes: settings.passDurationMinutes,
      frictionProfile: settings.frictionProfile,
      schedule: settings.schedule,
      deliverySitesEnabled: settings.deliverySitesEnabled,
      fastFoodSitesEnabled: settings.fastFoodSitesEnabled,
      customSitesEnabled: settings.customSitesEnabled,
      disabledDeliverySiteKeys: settings.disabledDeliverySiteKeys,
      disabledFastFoodSiteKeys: settings.disabledFastFoodSiteKeys,
      customSites: settings.customSites,
      passes: unrevoked(settings.passes),
      enabledCountries: settings.enabledCountries,
      enabledCategories: settings.enabledCategories,
      quickAccessCountries: settings.quickAccessCountries,
      quickAccessCategories: settings.quickAccessCategories,
      pantry: settings.pantry,
      equipment: settings.equipment,
      dietPreference: settings.dietPreference,
      stats: settings.stats
    }, raw);
    // Only absent settings are filled. A stored value is never rewritten:
    // readSettings caps and drops on read, so writing it back would cut it. The
    // exceptions lose nothing: the schema stamp, and the move of refused sites.
    // To a repair, absent stats and passes already mean none.
    for (const key of Object.keys(wanted)) {
      const keep = raw[key] === undefined
        ? !repair || (key !== "stats" && key !== "passes")
        : key === FitShieldCore.SCHEMA_KEY || (wanted.legacy && (key === "customSites" || key === "legacy"));
      if (!keep) delete wanted[key];
    }
    const changes = FitShieldBlocklistRecords.changedOnly(wanted, raw);
    // Refused (quota, IO): repairSettings retries; the rules are still installed.
    if (Object.keys(changes).length) await storageSet(changes);
  })));
}

// Never rejects. Once it succeeds, this worker does not look again.
let repaired = null;
function repairSettings() {
  repaired = repaired || ensureMigrated()
    .then(() => {
      if (!migratedFallback && !migrationFailed) return seedSettings(true);
      repaired = null; // the migration has to persist first
    })
    .catch((error) => {
      repaired = null;
      fsError("Could not save the default settings", error);
    });
  return repaired;
}

chrome.runtime.onInstalled.addListener(async (details) => {
  let onboardingRan = false;
  const onboard = async () => {
    onboardingRan = true;
    await showOnboardingOrWhatsNew(details && details.reason);
  };
  try {
    await ensureMigrated();

    // While the migration has not persisted, stamping the schema or writing
    // defaulted stats/passes would orphan the legacy counters for good (the v1
    // step never reruns on a v2 stamp). Leave storage alone; the next start retries.
    if (migratedFallback || migrationFailed) {
      fsError("onInstalled seed skipped: the storage migration has not persisted");
      await queueRefreshBlockingState();
      return;
    }

    // The rules must not wait for the seed, refused or slow.
    const seeded = seedSettings().catch((error) => fsError("onInstalled seed failed", error));

    await queueRefreshBlockingState();
    await briefly(seeded, WRITE_WAIT_MS);
  } catch (error) {
    fsError("onInstalled setup failed", error);
  } finally {
    // Onboarding always runs, whatever failed above. It never writes the schema
    // or stats, so the "no stamp after a failed migration" rule still holds.
    if (!onboardingRan) {
      try {
        await onboard();
      } catch (error) {
        fsError("onInstalled onboarding failed", error);
      }
    }
  }
});

// Removes the tab-bound passes whose tab id matches, on the pass chain.
function dropTabPasses(matches) {
  return queuePassUpdate(async () => {
    const { passes } = await chrome.storage.local.get(["passes"]);
    const list = Array.isArray(passes) ? passes : [];
    const kept = list.filter((pass) => !pass || !Number.isInteger(pass.tabId) || !matches(pass.tabId));

    if (kept.length !== list.length) {
      // Ended in memory first: a hung write must not let a reused tab id reopen.
      const gone = list.filter((pass) => !kept.includes(pass));
      gone.forEach((pass) => hide(passKey(pass), pass.expiresAt));
      await storageSet({ passes: kept });
      release(gone);
    }
  }).catch((error) => fsError("Failed to clear tab-scoped passes", error));
}

chrome.runtime.onStartup.addListener(() => {
  verifyInstalledRules = true;
  // A restart closed every tab, and the new session may reuse the ids (Firefox
  // does), so every tab-bound pass ends. The refresh waits for that removal;
  // it drops expired passes itself.
  const dropped = dropTabPasses(() => true);
  refreshChain = refreshChain.catch(() => {}).then(() => briefly(dropped));
  refreshPending = false; // a refresh queued before the removal is not enough
  queueRefreshBlockingState().catch((error) => {
    fsError("Failed to refresh blocking state on startup", error);
  });
  return repairSettings();
});

// Tab-scoped passes end when their tab does.
chrome.tabs.onRemoved.addListener((tabId) => {
  dropTabPasses((id) => id === tabId);
});

// Keys whose change requires the rule set to be rebuilt. Adding one that is not
// a rule input is not free: the sliders write their key on every `input` event,
// so a single drag queued dozens of full ~2500-rule teardown-and-rewrites.
//
// `timerSeconds` and `passDurationMinutes` were in this list and are NOT rule
// inputs — nothing `refreshBlockingState` reads depends on either. They change
// how long a pause lasts and how long a pass lasts, both of which are read back
// on demand by `getBlockContext` / `getBlockState`. Dragging a slider therefore
// no longer touches declarativeNetRequest at all.
const REFRESH_KEYS = [
  "enabled",
  "schedule",
  "scheduleEnabled",
  "scheduleStart",
  "scheduleEnd",
  "deliverySitesEnabled",
  "fastFoodSitesEnabled",
  "customSitesEnabled",
  "disabledDeliverySiteKeys",
  "disabledFastFoodSiteKeys",
  "customSites",
  "passes",
  "enabledCountries",
  "enabledCategories",
  // Not a rule input — a retention input. It decides whether `repeatHistory` is
  // kept at all, and nothing re-evaluated that when it changed: a user who
  // switched repeat friction off kept the old rows on disk until the next
  // browser restart.
  "repeatFrictionEnabled"
];

const ALL_DAY_COUNT = 7;

// The popup still writes the three flat schedule keys, and older builds only
// understood those. Whenever they change, rebuild the structured schedule from
// them so there is exactly one effective source of truth. Guarded against
// looping: it only writes when the rebuilt schedule actually differs.
// On the settings chain: a newer schedule must not land between read and write.
function syncLegacySchedule() {
  return serialised(rebuildScheduleFromLegacy);
}

async function rebuildScheduleFromLegacy() {
  const raw = await chrome.storage.local.get(["schedule", "scheduleEnabled", "scheduleStart", "scheduleEnd"]);
  const current = FitShieldCore.normalizeSchedule(raw.schedule);

  // The flat trio can only ever describe ONE window on ALL SEVEN days, so
  // rebuilding from it is lossy. Anything richer than that — "Workday lunch"
  // (Mon-Fri), "Evenings and weekends" (two windows), or any per-day schedule
  // from the advanced editor — must not be regenerated from its own lossy
  // mirror, or the worker silently replaces the schedule the user just saved
  // with a seven-day one and then blocks their Saturday lunch.
  //
  // The advanced editor writes the structured schedule AND the mirror in one
  // set(), which is exactly what used to trip this listener.
  const expressibleByFlatKeys =
    current.mode !== "windows" ||
    (current.windows.length === 1 && current.windows[0].days.length === ALL_DAY_COUNT);

  if (!expressibleByFlatKeys) {
    return;
  }

  const rebuilt = FitShieldCore.normalizeSchedule(FitShieldCore.scheduleFromLegacy(raw));

  // A temporary override lives only on the structured form; preserve it.
  rebuilt.until = current.until;

  if (JSON.stringify(rebuilt) !== JSON.stringify(current)) {
    await storageSet({ schedule: rebuilt });
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") {
    return;
  }

  // A newer stored value outranks the unsaved migrated copy.
  if (migratedFallback) Object.keys(changes).forEach((key) => delete migratedFallback[key]);

  if (changes.scheduleEnabled || changes.scheduleStart || changes.scheduleEnd) {
    syncLegacySchedule().catch((error) => fsError("Failed to sync the legacy schedule keys", error));
  }

  if (REFRESH_KEYS.some((key) => changes[key])) {
    queueRefreshBlockingState().catch((error) => {
      fsError("Failed to refresh blocking state", error);
    });
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SAFETY_ALARM) {
    verifyInstalledRules = true;
  }

  if (alarm.name === PASS_ALARM || alarm.name === SCHEDULE_ALARM || alarm.name === SAFETY_ALARM) {
    queueRefreshBlockingState().catch((error) => {
      fsError(`Failed to refresh after ${alarm.name}`, error);
    });
  }
});

for (const event of ["onAdded", "onRemoved"]) {
  chrome.permissions?.[event]?.addListener(() => {
    queueRefreshBlockingState().catch((error) => fsError("Failed to refresh after a permission change", error));
  });
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

// Every handler resolves to a response object; the table keeps the listener flat
// and makes the message surface readable in one place.
const HANDLERS = {
  getBlockState: () => getBlockState(),
  getBlockContext: (message) => getBlockContext(message.site, message),
  getDiagnostics: (message) => getDiagnostics(message.domain),
  // The sender's REAL tab wins over anything the message claims. `tabId` was
  // read from the message first, so a forged message could pin a tab-bound pass
  // to a tab the sender is not in. No FitShield page has ever sent one; only a
  // forgery would.
  grantPass: (message, sender) =>
    grantPass({
      ...message,
      tabId: sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : message.tabId
    }),
  // These write durable state, so they take the message and honour `preview`:
  // it is the one surface reachable without the redirect token.
  revokeAllPasses: (message) => revokeAllPasses(message),
  setPassLimits: (message) => setPassLimits(message),
  setCustomSiteEnabled: (message) => setCustomSiteEnabled(message),
  removeCustomSite: (message) => removeCustomSite(message),
  addCustomSite: (message) => addCustomSite(message),
  setSettings: (message) => setSettings(message),
  importBackup: (message) => importBackup(message),
  resetAll: (message) => resetAll(message),
  // Observed events: the reply is bounded, the queued record is never dropped.
  recordInterruption: (message) => saving(recordEvent("interruptions", message)),
  recordLeft: (message, sender) => (isRepeatLeft(message, sender) ? { ok: true, duplicate: true } : saving(recordEvent("left", message))),
  recordBlockedBrand: (message) => saving(recordBlockedBrand(message.meta, message)),
  recordAlternativeShown: (message) => saving(recordAlternativeShown(message.id, message)),
  recordAlternativeSelected: (message) => saving(recordAlternativeSelected(message.id, message)),
  recordAlternativeDismissed: (message) => saving(recordAlternativeDismissed(message.id, message)),
  markAlternativeMade: (message) => saving(markAlternativeMade(message.id, message)),
  dismissAlternative: (message) => saving(dismissAlternative(message.id, message))
  // No "rebuild the rules" handler: storage changes, the alarms, onStartup and
  // onInstalled cover every trigger, and an unsent message is attack surface.
};

// EVERY message, reads included (they return diet, allergens, pantry and
// recipes), must come from one of FitShield's own pages, unframed. warning.html
// is web-accessible to <all_urls> as the redirect target, so any site could put
// it in a hidden iframe and run up the statistics; the real block page is always
// a top-level main_frame redirect, so a framed sender is never one.
/** Which FitShield surface a message came from, or null if not from one. */
function senderSurface(sender) {
  if (!sender) {
    return null;
  }

  // Same extension id, and an extension-origin URL.
  if (sender.id && chrome.runtime.id && sender.id !== chrome.runtime.id) {
    return null;
  }

  // frameId is only set when the message came from a tab. 0 is the top-level
  // document; anything else is an embedded frame. The popup and other
  // tab-less surfaces carry no frameId at all and are unaffected.
  if (Number.isInteger(sender.frameId) && sender.frameId !== 0) {
    return null;
  }

  const origin = chrome.runtime.getURL("");
  const url = String(sender.url || "");

  if (!url.startsWith(origin)) {
    return null;
  }

  let params;

  try {
    params = new URL(url).searchParams;
  } catch {
    params = new URLSearchParams();
  }

  return {
    path: url.slice(origin.length).split(/[?#]/)[0],
    isBlockPage: url.slice(origin.length).split(/[?#]/)[0] === "warning.html",
    // Read from the URL, never from the message body. "Preview mode records
    // nothing" is then a property of the address the page is running at, which
    // the worker can see, rather than a flag the page asserts about itself.
    preview: params.get("preview") === "1",
    token: params.get(BLOCK_TOKEN_PARAM) || ""
  };
}

// Messages that change durable state. These get the provenance check; the
// read-only handlers still require an own, unframed surface (below) but do not
// need to prove which block page they are.
const WEB_FORGEABLE = new Set([
  "recordInterruption",
  "recordLeft",
  "recordBlockedBrand",
  "recordAlternativeShown",
  "recordAlternativeSelected",
  "recordAlternativeDismissed",
  "markAlternativeMade",
  "dismissAlternative",
  "grantPass",
  "revokeAllPasses",
  "setPassLimits",
  "setCustomSiteEnabled",
  "removeCustomSite",
  "addCustomSite",
  "setSettings",
  "importBackup",
  "resetAll"
]);

// The only pages that may send these; never the web-reachable block page.
const PAGE_ONLY = {
  setSettings: ["popup.html", "settings.html", "welcome.html"],
  importBackup: ["settings.html", "welcome.html"],
  resetAll: ["settings.html", "welcome.html"]
};

/**
 * May this sender run this message?
 *
 *  1. It must be one of our own pages, unframed.
 *  2. If it changes durable state AND it is the block page, that block page must
 *     be one WE redirected to — its URL must carry the current redirect token.
 *     The preview is exempt because it records nothing by construction, and the
 *     worker now enforces that from the URL rather than trusting the page.
 */
async function senderMayRun(type, surface) {
  if (!surface || (PAGE_ONLY[type] && !PAGE_ONLY[type].includes(surface.path))) {
    return false;
  }

  if (!WEB_FORGEABLE.has(type) || !surface.isBlockPage || surface.preview) {
    return true;
  }

  return surface.token !== "" && surface.token === (await ensureBlockPageToken());
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Strings and own keys only: ["grantPass"] coerces past the token check.
  const type = message && message.type;
  const handler = typeof type === "string" && Object.hasOwn(HANDLERS, type) && HANDLERS[type];

  if (!handler) {
    return false;
  }

  // Boot failed because the shared decision layer did not load. Nothing can be
  // blocked, granted or counted without it, so every request gets the plain
  // reason; diagnostics additionally gets the boot error, which is what the
  // diagnostics page shows the user ("run npm run sync / reinstall").
  if (!FS_DIAG.coreLoaded) {
    sendResponse(
      message.type === "getDiagnostics"
        ? { ok: false, coreLoaded: false, engineLoaded: FS_DIAG.engineLoaded, bootError: FS_DIAG.bootError, error: FS_DIAG.bootError }
        : { ok: false, error: FS_DIAG.bootError || "FitShield failed to start." }
    );
    return false;
  }

  const surface = senderSurface(sender);

  Promise.resolve()
    .then(async () => {
      if (!(await senderMayRun(message.type, surface))) {
        fsError(`Refused "${message.type}" from outside the extension`, sender && sender.url);

        // A genuine block page with a retired token is a tab left open across a
        // restart (it is our own page, unframed, WITH a token). Still refused,
        // since retired tokens are never stored; the page is told to ask for the
        // site again, which lands on a fresh block page.
        const stale = surface && surface.isBlockPage && !surface.preview && surface.token !== "";

        return stale
          ? { ok: false, error: "This block page is out of date.", reason: "staleSurface" }
          : { ok: false, error: "Refused: not a FitShield surface." };
      }

      // The block page's own address decides whether it is a preview, so a
      // page cannot claim to be recording for real, or claim not to be.
      const payload = surface.isBlockPage ? { ...message, preview: surface.preview } : message;
      return handler(payload, sender);
    })
    .then((result) => sendResponse(result || { ok: true }))
    .catch((error) => {
      fsError(`Message "${message.type}" failed`, error);
      const unconfirmed = error && error.code === WRITE_TIMEOUT;
      sendResponse({ ok: false, error: String(error && error.message ? error.message : error), ...(unconfirmed && { reason: "notConfirmed" }) });
    });

  return true;
});
