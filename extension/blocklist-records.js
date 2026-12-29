/**
 * FitShield blocklist site-record helpers (pure).
 *
 * Turns raw engine entries + the user's disabled-key lists into the
 * { key, label, match, domain, enabled, … } site records the UI renders. This
 * is the SAME key/record logic the background service worker uses in
 * getSettings(); it is factored out here so the settings page can rebuild the
 * block state directly from chrome.storage.local + the loaded engine when the
 * worker is unavailable (asleep, evicted, or an unbuilt/mis-loaded folder),
 * instead of snapping every toggle back to its default.
 *
 * No DOM, no chrome.*, no I/O — the engine is passed in — so both the page and
 * test/blocklist-records.test.js can use it. That test pins these records equal
 * to the worker's getBlockState output so the two copies never drift.
 */
(function (global) {
  "use strict";

  // Legacy keys stripped the TLD (kept only so pre-existing disabled-site prefs
  // still resolve). Mirrors background.js:legacyDomainToKey.
  function legacyDomainToKey(domain) {
    return String(domain || "")
      .toLowerCase()
      .replace(/\.[a-z]+$/, "")
      .replace(/[^a-z0-9]/g, "");
  }

  // Stable, collision-resistant key from the full hostname + bucket.
  // Mirrors background.js:domainToKey — must stay byte-identical so the keys the
  // page writes (disabled*SiteKeys) match the ones the worker reads.
  function domainToKey(domain, type) {
    const bucket = String(type || "site")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const host = String(domain || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

    return `${bucket}-${host}`;
  }

  // Map one engine entry to a site record. `engine` is the FitShieldBlocklist
  // API (for getEntryDomains / normalizeHostname). Mirrors
  // background.js:entryToSiteRecord.
  function entryToSiteRecord(entry, engine) {
    const domains = engine.getEntryDomains(entry);
    const domain = domains[0] || engine.normalizeHostname(entry.domain);
    const aliases = domains.slice(1);

    return {
      key: domainToKey(domain, entry.type),
      legacyKey: legacyDomainToKey(domain),
      label: entry.name || domain,
      match: domain,
      home: `https://www.${domain}/`,
      domain,
      apex: domain,
      aliases,
      type: entry.type || "",
      countries: Array.isArray(entry.countries) ? entry.countries : [],
      regions: Array.isArray(entry.regions) ? entry.regions : [],
      category: entry.category || "",
      specialties: Array.isArray(entry.specialties) ? entry.specialties : [],
      enabled: entry.enabled !== false
    };
  }

  // De-duplicate by type + domain, keeping the first record (same as the
  // worker), so a brand listed in both buckets does not appear twice per bucket.
  function buildSiteRecords(entries, engine) {
    const byTypeAndDomain = new Map();

    (Array.isArray(entries) ? entries : []).forEach((entry) => {
      if (!entry || typeof entry !== "object") {
        return;
      }
      const record = entryToSiteRecord(entry, engine);
      const dedupeKey = `${record.type}:${record.domain}`;
      if (!byTypeAndDomain.has(dedupeKey)) {
        byTypeAndDomain.set(dedupeKey, record);
      }
    });

    return disambiguateKeys([...byTypeAndDomain.values()]);
  }

  // domainToKey flattens every non-alphanumeric run to "-", so distinct hosts can
  // share a key ("x.y-z.com" / "x-y.z.com"). Keys are stored (disabled lists,
  // pass records) and put in warning-page URLs, so they must never change for a
  // domain that already has one. Only a record whose key is ALREADY TAKEN by an
  // earlier record is re-keyed (suffix = hash of its exact host); every key that
  // is unique today, which is the whole shipped catalog, is untouched.
  function hostHash(host) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < host.length; i += 1) {
      hash ^= host.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
  }

  function disambiguateKeys(records) {
    const taken = new Set(records.map((record) => record.key));
    const used = new Set();

    records.forEach((record) => {
      if (used.has(record.key)) {
        let candidate = `${record.key}-${hostHash(record.domain)}`;
        for (let n = 2; taken.has(candidate) || used.has(candidate); n += 1) {
          candidate = `${record.key}-${hostHash(record.domain)}-${n}`;
        }
        record.key = candidate;
        taken.add(candidate);
      }
      used.add(record.key);
    });

    return records;
  }

  // Custom sites -> { domain => record }. "my.shop-x.com" and "my-shop-x.com"
  // flatten to one key, so disambiguate: the first in STORED order keeps the plain
  // key (what it resolved to before), and adding a site only appends, so it can
  // never take an existing key. Sorted order would let a new site steal one.
  // Keys cover the whole list, so disabling or passing one never moves another.
  function customRecords(sites) {
    const records = (sites || []).map(({ domain, tooBroad }) => ({
      key: `custom-${domain.replace(/[^a-z0-9]+/g, "-")}`,
      label: domain,
      match: domain,
      home: `https://${domain}/`,
      domain,
      apex: domain,
      aliases: [],
      type: "custom",
      category: "custom",
      countries: [],
      regions: [],
      specialties: [],
      tooBroad
    }));

    return new Map(disambiguateKeys(records).filter((r) => !r.tooBroad).map((r) => [r.domain, r]));
  }

  // Stored entries first, then new ones; nothing stored is dropped. Storage may
  // reorder object keys, so entries are compared by their canonical text.
  const union = (stored, added) => {
    const merged = new Map();
    [].concat(stored || [], added || []).forEach((entry) => merged.set(canonical(entry), entry));
    return [...merged.values()];
  };

  // `legacy` holds data this build cannot use, so a write adds to it and never
  // replaces it: stored keys the change does not set survive, and the parked
  // lists (customSites, customAlternatives) are combined.
  function mergeLegacy(stored, next) {
    const old = plain(stored) ? stored : {};
    const added = plain(next) ? next : {};
    const merged = { ...old, ...added };
    ["customSites", "customAlternatives"].forEach((key) => {
      const list = union(old[key], added[key]);
      if (list.length) merged[key] = list;
    });
    return merged;
  }

  // Never erase a saved custom site. An entry the normaliser would not keep (an
  // older build accepted it, or it is past the cap) moves to legacy.customSites
  // in the same write that replaces the list. Returns `changes`, plus `legacy`
  // when something has to move. Idempotent.
  function keepRefusedSites(core, changes, stored) {
    const before = stored && stored.customSites;
    const kept = new Set(core.normalizeCustomSites(before, true).map((site) => site.domain));
    const refused = (Array.isArray(before) ? before : []).filter((entry) => {
      // A blank or null entry holds nothing to keep.
      if (entry === null || entry === undefined || (typeof entry === "string" && !entry.trim())) return false;
      const parsed = core.parseCustomDomain(typeof entry === "string" ? entry : entry && entry.domain);
      return !kept.has(parsed.domain || parsed.suffix);
    });

    if (!refused.length) return changes;

    return { ...changes, legacy: mergeLegacy(stored.legacy, { customSites: refused }) };
  }

  // The entries of `changes` that differ from `stored`, ignoring object key
  // order. Writing back an unchanged key would revert a page's write made since
  // the read.
  const canonical = (value) =>
    JSON.stringify(value, (key, x) => (plain(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
  const changedOnly = (changes, stored) =>
    Object.fromEntries(Object.entries(changes).filter(([key, value]) => canonical(value) !== canonical(stored[key])));

  // Apply the user's disabled-key list. Mirrors
  // background.js:mergeSitesWithEnabledState.
  function mergeEnabledState(sites, disabledKeys) {
    const disabled = new Set(disabledKeys || []);
    return (Array.isArray(sites) ? sites : []).map((site) => ({
      ...site,
      enabled: !disabled.has(site.key) && !disabled.has(site.legacyKey)
    }));
  }

  // Downgrade safety. A profile stamped by a NEWER build can carry fields this
  // build does not know (stats.totals.newCounter, history[].extra,
  // customSites[].note). The normalisers drop them, so a plain write would erase
  // them for good. Decision: keep blocking and recording, and let every write to
  // a newer profile deep-merge its change onto the stored value: our known keys
  // win, unknown keys and unknown fields inside records survive. Records match
  // by identity (domain, day, id), so removed ones stay removed. Only these
  // three keys hold records; every other key is replaced as before. Own keys
  // only, prototype keys skipped, no recursion past the fixed shape.
  const NEWER_MERGE_KEYS = ["stats", "customSites", "passes"];
  const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const own = (v) => {
    const out = {};
    Object.keys(plain(v) ? v : {}).forEach((k) => {
      if (k !== "__proto__" && k !== "constructor" && k !== "prototype") out[k] = v[k];
    });
    return out;
  };
  const onto = (old, next) => (plain(old) && plain(next) ? { ...own(old), ...own(next) } : next);
  const byId = (olds, nexts, id) => {
    const seen = new Map();
    (Array.isArray(olds) ? olds : []).forEach((o) => plain(o) && seen.set(o[id], o));
    return nexts.map((n) => (plain(n) && seen.has(n[id]) ? onto(seen.get(n[id]), n) : n));
  };

  function mergeOntoNewer(key, stored, next) {
    if (key === "customSites" && Array.isArray(next)) return byId(stored, next, "domain");
    if (key === "passes" && Array.isArray(next)) return byId(stored, next, "id");
    if (key === "stats" && plain(next)) {
      const merged = onto(stored, next);
      const old = plain(stored) ? stored : {};
      merged.totals = onto(old.totals, next.totals);
      if (Array.isArray(next.history)) merged.history = byId(old.history, next.history, "day");
      return merged;
    }
    return next;
  }

  const api = {
    NEWER_MERGE_KEYS,
    customRecords,
    keepRefusedSites,
    mergeLegacy,
    changedOnly,
    mergeOntoNewer,
    legacyDomainToKey,
    domainToKey,
    entryToSiteRecord,
    buildSiteRecords,
    mergeEnabledState
  };

  global.FitShieldBlocklistRecords = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
