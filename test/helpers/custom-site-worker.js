"use strict";
/**
 * Page-test stand-in for the worker's four custom-site messages
 * (updateCustomSites, addCustomSite, setCustomSiteEnabled, removeCustomSite in
 * extension/background.js).
 *
 * It re-implements the worker's CONTRACT: input is normalised with the real
 * FitShieldCore.parseCustomDomain / normalizeCustomSites, the error codes are
 * invalid-domain, public-suffix, invalid-enabled, not-found and limit
 * (FitShieldCore.MAX_CUSTOM_SITES), errors carry the unchanged `customSites`
 * where the worker's do, an existing site re-added replies `existed: true`,
 * `preview: true` answers without touching storage, and every message for one
 * store runs on one serialised chain.
 *
 * It is not the worker. test/custom-site-worker-contract.test.js replays one
 * scripted sequence against this helper and against the real background.js and
 * asserts identical replies and identical stored lists, so the two cannot drift.
 *
 * `set` is the page's own chrome.storage.local.set, so a test's storage hooks
 * (latency, change events, failures) still see the write; a rejected write
 * rejects the reply, which the page treats as no reply.
 */

const core = require("../../extension/fitshield-core.js");

const TYPES = new Set(["addCustomSite", "setCustomSiteEnabled", "removeCustomSite"]);
const chains = new WeakMap();

function update(store, set, request, change) {
  const input = request && typeof request === "object" ? request : {};
  if (input.preview === true) { return Promise.resolve({ ok: true, preview: true }); }
  const parsed = core.parseCustomDomain(input.domain);
  const domain = parsed.domain || parsed.suffix;
  if (!domain) {
    return Promise.resolve({ ok: false, error: parsed.reason === "public-suffix" ? "public-suffix" : "invalid-domain" });
  }
  const prior = chains.get(store) || Promise.resolve();
  const next = prior.catch(() => {}).then(async () => {
    const sites = core.normalizeCustomSites(store.customSites, true);
    // A suffix can only be switched or removed where one is already stored.
    if (parsed.suffix && !sites.some((entry) => entry.domain === domain)) { return { ok: false, error: "public-suffix" }; }
    const result = change(sites, domain);
    if (result.changed) { await set({ customSites: result.sites }); }
    return result.error
      ? { ok: false, error: result.error, customSites: result.sites }
      : { ok: true, customSites: result.sites, ...(result.existed && { existed: true }) };
  });
  chains.set(store, next.catch(() => {}));
  return next;
}

/** Returns a promise of the worker's reply, or undefined when `message` is not a custom-site message. */
function handleCustomSiteMessage(store, message, set) {
  if (!message || !TYPES.has(message.type)) { return undefined; }
  const write = set || (async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); });

  if (message.type === "setCustomSiteEnabled") {
    const enabled = message.enabled;
    if (typeof enabled !== "boolean") { return Promise.resolve({ ok: false, error: "invalid-enabled" }); }
    return update(store, write, message, (sites, domain) => {
      const site = sites.find((entry) => entry.domain === domain);
      if (!site) { return { sites, error: "not-found" }; }
      return { sites: sites.map((entry) => (entry === site ? { ...entry, enabled } : entry)), changed: site.enabled !== enabled };
    });
  }
  if (message.type === "addCustomSite") {
    return update(store, write, message, (sites, domain) => {
      const site = sites.find((entry) => entry.domain === domain);
      if (site && site.tooBroad) { return { sites, error: "public-suffix" }; }
      if (site) {
        return { sites: sites.map((entry) => (entry === site ? { ...entry, enabled: true } : entry)), changed: !site.enabled, existed: true };
      }
      return sites.length >= core.MAX_CUSTOM_SITES
        ? { sites, error: "limit" }
        : { sites: [...sites, { domain, enabled: true }], changed: true };
    });
  }
  return update(store, write, message, (sites, domain) => {
    const kept = sites.filter((entry) => entry.domain !== domain);
    return { sites: kept, changed: kept.length !== sites.length };
  });
}

module.exports = { handleCustomSiteMessage };
