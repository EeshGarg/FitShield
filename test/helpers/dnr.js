"use strict";
/**
 * Helpers for asserting on the declarativeNetRequest rules the worker builds.
 *
 * Each catalog site is ONE rule whose `condition.requestDomains` lists every
 * domain twice: bare, and with a trailing dot (a trailing-dot FQDN bypasses the
 * bare form on Firefox). requestDomains matches the domain and its subdomains on
 * a label boundary, so look-alikes (kfc.community) never match.
 */

const isDotted = (value) => String(value).endsWith(".");

/** Every domain a rule lists, as written. */
const requestDomains = (rule) => Array.from((rule && rule.condition && rule.condition.requestDomains) || []);

/** The bare (non-dotted) domains a rule blocks. */
const bareDomains = (rule) => requestDomains(rule).filter((d) => !isDotted(d));

/** True when the rule blocks `domain` AND its trailing-dot twin. */
const blocksDomain = (rule, domain) => {
  const list = requestDomains(rule);
  return list.includes(domain) && list.includes(`${domain}.`);
};

/**
 * Model of declarativeNetRequest requestDomains matching: the request host (a single
 * trailing dot stripped) equals a listed domain or ends with ".<listed domain>".
 * A host equal to or under an excludedRequestDomains entry never matches.
 * Listed entries are compared as written, so the dotted copies also match a dotted host.
 */
const ruleMatchesHost = (rule, host) => {
  const h = String(host).toLowerCase();
  const hosts = h.endsWith(".") ? [h, h.slice(0, -1)] : [h];
  const within = (list) => Array.from(list || []).some((d) => {
    const dom = String(d).toLowerCase();
    return hosts.some((x) => x === dom || x.endsWith(`.${dom}`));
  });
  // excludedRequestDomains wins: equal-or-subdomain of an entry is not matched.
  if (within(rule && rule.condition && rule.condition.excludedRequestDomains)) return false;
  return within(requestDomains(rule));
};

const hasDomain = (rules, domain) => Array.from(rules).some((rule) => blocksDomain(rule, domain));

/** Set of every bare domain blocked by a rule list. */
const blockedDomains = (rules) => new Set(Array.from(rules).flatMap(bareDomains));
const hostSet = blockedDomains;

/** Stable text for comparing two rule sets by what they block. */
const signature = (rules) => Array.from(rules).map((rule) => requestDomains(rule).join(",")).sort();

module.exports = { ruleMatchesHost, hostSet, requestDomains, bareDomains, blocksDomain, hasDomain, blockedDomains, signature, isDotted };
