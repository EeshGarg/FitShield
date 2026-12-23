"use strict";
/**
 * FS Engine — hostname normalization & domain matching.
 *
 * Pure string logic: no I/O, no state, no environment assumptions. Every other
 * engine module builds on the semantics defined here. See README.md §Matching.
 */

/**
 * Normalize a hostname for comparison: lowercase, strip protocol/path/port and
 * a leading `www.`. Accepts bare hostnames or full URLs.
 */
function normalizeHostname(hostname) {
  let host = String(hostname || "").trim().toLowerCase();

  if (!host) {
    return "";
  }

  if (host.includes("://")) {
    try {
      host = new URL(host).hostname;
    } catch (error) {
      // Fall through and clean it up manually below.
    }
  }

  // Drop any path, query, fragment or port that slipped through.
  host = host.split("/")[0].split("?")[0].split("#")[0].split(":")[0];
  host = host.replace(/\.+$/, ""); // trailing dot(s)
  host = host.replace(/^www\./, "");

  // Compare in ASCII (punycode) form so "bücher.de" and "xn--bcher-kva.de" are
  // one host. Browsers hand extensions punycode; curated data may hold unicode.
  // URL is available in Node, MV3 workers and Firefox. Unparseable input is kept.
  if (/[^\x00-\x7f]/.test(host)) {
    try {
      const ascii = new URL(`http://${host}`).hostname;
      if (ascii) {
        host = ascii.replace(/\.+$/, "").replace(/^www\./, "");
      }
    } catch (error) {
      // Keep the unicode form; it simply will not match an ASCII host.
    }
  }

  return host;
}

/**
 * True when `hostname` is the apex `domain` or a subdomain of it.
 * "fake-mcdonalds.com" does NOT match "mcdonalds.com" because matching is
 * anchored at a domain-label boundary.
 */
function domainMatches(hostname, domain) {
  const host = normalizeHostname(hostname);
  const apex = normalizeHostname(domain);

  if (!host || !apex) {
    return false;
  }

  return host === apex || host.endsWith(`.${apex}`);
}

module.exports = { normalizeHostname, domainMatches };
