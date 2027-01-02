"use strict";
/**
 * FS Engine — hostname normalization & domain matching.
 *
 * Pure string logic: no I/O, no state, no environment assumptions. Every other
 * engine module builds on the semantics defined here. See README.md §Matching.
 */

const TRAILING_CHAR = /[\s.]/;

// Trailing dot(s) and whitespace. A backwards loop, not /[\s.]+$/: that regex
// backtracks quadratically on a long dot run that is not at the end.
function stripTrailing(host) {
  let end = host.length;

  while (end > 0 && TRAILING_CHAR.test(host[end - 1])) {
    end -= 1;
  }

  return host.slice(0, end);
}

/**
 * Normalize a hostname for comparison: lowercase, strip protocol/path/port and
 * a leading `www.`. Accepts bare hostnames or full URLs.
 */
function normalizeHostname(hostname) {
  // One pass can expose new work for the next ("www.www.a.com", "a.com\t."), so
  // run to a fixed point. Every pass only removes characters or re-encodes, so
  // this settles within a couple of rounds; the cap is a guard, not a limit.
  let host = normalizeHostnameOnce(hostname);

  for (let round = 0; round < 16; round += 1) {
    const next = normalizeHostnameOnce(host);

    if (next === host) {
      break;
    }

    host = next;
  }

  return host;
}

function normalizeHostnameOnce(hostname) {
  let text;

  try {
    text = String(hostname || "");
  } catch (error) {
    return ""; // uncoercible (own non-function toString): not a hostname
  }

  let host = text.trim().toLowerCase();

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
  // Order matters: cut the path first, then userinfo (everything up to the last
  // "@"), then the port. Splitting on ":" first let "kfc.com:pw@evil.com" match
  // kfc.com. A backslash is a path separator, as in WHATWG URL parsing.
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/\\?#]/)[0];
  host = host.replace(/^.*@/, "");
  host = host.startsWith("[") && host.includes("]") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  host = stripTrailing(host);
  host = host.replace(/^(?:www\.)+/, "");

  // Compare in ASCII (punycode) form so "bücher.de" and "xn--bcher-kva.de" are
  // one host. Browsers hand extensions punycode; curated data may hold unicode.
  // URL is available in Node, MV3 workers and Firefox. Unparseable input is kept.
  if (/[^\x00-\x7f]/.test(host)) {
    try {
      const ascii = new URL(`http://${host}`).hostname;
      if (ascii) {
        host = stripTrailing(ascii).replace(/^(?:www\.)+/, "");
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
