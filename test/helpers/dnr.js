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
 * Listed entries are compared as written, so the dotted copies also match a dotted host.
 */
const ruleMatchesHost = (rule, host) => {
  const h = String(host).toLowerCase();
  const hosts = h.endsWith(".") ? [h, h.slice(0, -1)] : [h];
  return requestDomains(rule).some((d) => {
    const dom = String(d).toLowerCase();
    return hosts.some((x) => x === dom || x.endsWith(`.${dom}`));
  });
};

const hasDomain = (rules, domain) => Array.from(rules).some((rule) => blocksDomain(rule, domain));

/** Set of every bare domain blocked by a rule list. */
const blockedDomains = (rules) => new Set(Array.from(rules).flatMap(bareDomains));
const hostSet = blockedDomains;

/** Stable text for comparing two rule sets by what they block. */
const signature = (rules) => Array.from(rules).map((rule) => requestDomains(rule).join(",")).sort();

/**
 * Does a main-frame load of `host` in tab `tabId` reach the block page? A
 * redirect rule (dynamic) must match, and no allow rule (session, possibly
 * scoped to tabIds) of higher priority may match the same host in that tab.
 */
const blockedInTab = (dynamicRules, sessionRules, host, tabId) => {
  const redirect = Array.from(dynamicRules || []).filter((rule) => rule.action && rule.action.type === "redirect" && ruleMatchesHost(rule, host));
  if (redirect.length === 0) return false;
  const best = Math.max(...redirect.map((rule) => rule.priority || 1));
  const allowed = Array.from(sessionRules || []).some((rule) =>
    rule.action && rule.action.type === "allow" &&
    (rule.priority || 1) >= best &&
    (!rule.condition.tabIds || rule.condition.tabIds.includes(tabId)) &&
    ruleMatchesHost(rule, host));
  return !allowed;
};

module.exports = { blockedInTab, ruleMatchesHost, hostSet, requestDomains, bareDomains, blocksDomain, hasDomain, blockedDomains, signature, isDotted };
