"use strict";
// Stands in for the worker's addCustomSite: one read-modify-write of the stored
// list through `set` (so a test's storage hooks still see and can fail the write).
// A rejected write throws, which the page treats as "no reply".
async function emulateAddCustomSite(store, domain, set) {
  const sites = (Array.isArray(store.customSites) ? store.customSites : []).map((x) => ({ ...x }));
  const found = sites.find((x) => x.domain === domain);
  if (!found && sites.length >= 500) { return { ok: false, error: "limit", customSites: sites }; }
  if (found) { found.enabled = true; } else { sites.push({ domain, enabled: true }); }
  await set({ customSites: sites });
  return found ? { ok: true, customSites: sites, existed: true } : { ok: true, customSites: sites };
}
module.exports = { emulateAddCustomSite };
