"use strict";
/**
 * FS Engine — entry matching & filtering.
 *
 * Pure functions over blocklist entry objects (see README.md §Data contract).
 * Every function here takes the entry list EXPLICITLY — the convenience
 * wrappers that default to the last-loaded datasets live in index.js, so this
 * module stays stateless and independently testable.
 */

const { normalizeHostname, domainMatches } = require("./hostnames.js");

/**
 * Every blockable hostname for an entry: its primary apex `domain` plus any
 * `aliases` (alternate domains a brand owns). Aliases are optional metadata;
 * entries without them are unaffected. Returns a de-duplicated, normalized
 * list so callers can match a request against all of a brand's domains.
 */
function getEntryDomains(entry) {
  return computeEntryDomains(entry);
}

function computeEntryDomains(entry) {
  if (!entry || typeof entry !== "object") {
    return [];
  }

  const domains = [normalizeHostname(entry.domain)];

  if (Array.isArray(entry.aliases)) {
    entry.aliases.forEach((alias) => domains.push(normalizeHostname(alias)));
  }

  // A single-label host ("com") is a whole TLD: a bad data row must never be
  // able to block every site under it, so such values are not domains at all.
  return [...new Set(domains.filter((domain) => domain && domain.includes(".")))];
}

// Normalising a domain is the expensive part of matching (a fixed-point loop
// of regexes and a URL parse), and the same ~2,500 entry objects are matched
// over and over. Memoise the normalised domain list PER ENTRY OBJECT. The memo
// is validated against the entry's current `domain` and `aliases` values on
// every use, so an entry mutated in place is recomputed: results are always
// identical to computeEntryDomains(entry), never stale.
const domainMemo = new WeakMap();

function memoDomains(entry) {
  if (!entry || typeof entry !== "object") {
    return [];
  }

  const aliases = Array.isArray(entry.aliases) ? entry.aliases : null;
  const memo = domainMemo.get(entry);

  if (memo && memo.domain === entry.domain && sameAliases(memo.aliases, aliases)) {
    return memo.dotted;
  }

  const domains = computeEntryDomains(entry);
  // Each domain is kept beside its ".domain" suffix so matching allocates nothing.
  const dotted = domains.map((domain) => ({ domain, suffix: `.${domain}` }));
  domainMemo.set(entry, { domain: entry.domain, aliases: aliases ? aliases.slice() : null, dotted });
  return dotted;
}

function sameAliases(saved, aliases) {
  if (saved === null || aliases === null) {
    return saved === aliases;
  }

  if (saved.length !== aliases.length) {
    return false;
  }

  for (let i = 0; i < saved.length; i += 1) {
    if (saved[i] !== aliases[i]) {
      return false;
    }
  }

  return true;
}

/**
 * True when `hostname` is the entry's apex domain, one of its alias domains,
 * or a subdomain of any of those.
 */
function entryMatchesHost(entry, hostname) {
  return hostMatchesDomains(normalizeHostname(hostname), memoDomains(entry));
}

// `host` is already normalised and every domain is a normalised fixed point,
// so this is domainMatches(hostname, domain) without re-normalising either.
function hostMatchesDomains(host, domains) {
  if (!host) {
    return false;
  }

  for (let i = 0; i < domains.length; i += 1) {
    if (host === domains[i].domain || host.endsWith(domains[i].suffix)) {
      return true;
    }
  }

  return false;
}

/** Entries not explicitly disabled (`enabled: false`). */
function getEnabledEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.enabled !== false);
}

/**
 * Filter entries by any combination of metadata. Omitted/empty filters match
 * everything, so filterEntries({}, entries) returns the full list.
 *
 * @param {object} filters - { type, country, region, category, specialty }
 * @param {Array}  entries
 */
function filterEntries(filters, entries) {
  const { type, country, region, category, specialty } = filters || {};
  const source = Array.isArray(entries) ? entries : [];

  return source.filter((entry) => {
    if (!entry) {
      return false;
    }

    if (type && entry.type !== type) {
      return false;
    }

    if (country && !(entry.countries || []).includes(country)) {
      return false;
    }

    if (region && !(entry.regions || []).includes(region)) {
      return false;
    }

    if (category && entry.category !== category) {
      return false;
    }

    if (specialty && !(entry.specialties || []).includes(specialty)) {
      return false;
    }

    return true;
  });
}

/**
 * True when `hostname` should be blocked given the supplied options.
 *
 * @param {string} hostname
 * @param {object} options - { entries, type, country, region, category,
 *                             specialty, onlyEnabled = true }
 */
function isBlockedHost(hostname, options) {
  const opts = options || {};
  const { onlyEnabled = true, entries, ...filters } = opts;
  const source = Array.isArray(entries) ? entries : [];
  const pool = onlyEnabled ? getEnabledEntries(source) : source;
  const candidates = filterEntries(filters, pool);

  const host = normalizeHostname(hostname);

  return candidates.some((entry) => hostMatchesDomains(host, memoDomains(entry)));
}

module.exports = { getEntryDomains, entryMatchesHost, getEnabledEntries, filterEntries, isBlockedHost };
