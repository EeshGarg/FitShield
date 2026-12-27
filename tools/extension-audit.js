#!/usr/bin/env node
"use strict";
/**
 * Extension package audit. Verifies the committed manifest is a correct
 * Chromium MV3 base, that the per-browser manifest derivations in build.js
 * keep their contract, and that the PACKAGED file graph is closed — every
 * page script, runtime fetch target, engine dataset, and manifest-referenced
 * resource resolves inside the staged package layout, and no runtime source in
 * extension/ is left out of the package.
 *
 * The staged set is computed from build.js's own FILES/DIRS mapping (plus the
 * generated blocklist.js and manifest.json), so this audit can run before any
 * build and still describe exactly what build.js will ship.
 *
 * Errors: anything that would break the loaded extension (missing script,
 * unreachable fetch target, inline <script> under the MV3 CSP, manifest keys
 * that don't match the runtime, version drift). Warnings: unexpected extras
 * that load fine but deserve a look (e.g. an unused permission).
 */

const fs = require("fs");
const path = require("path");
const { Reporter, runCli } = require("./lib/report");
const load = require("./lib/load");
const build = require("../build.js");
const engine = require("../FS Engine");

// The permissions background.js actually uses: storage (settings/stats),
// declarativeNetRequest (redirect rules), alarms (bypass + schedule timers).
const REQUIRED_PERMISSIONS = ["storage", "declarativeNetRequest", "alarms"];

// Package-relative paths the runtime fetches or importScripts at runtime
// (background.js, recipes.js, whats-new.js, i18n.js), beyond what the HTML
// pages reference via <script src>.
const RUNTIME_TARGETS = ["blocklist.js", "data/recipes.json", "changelog.json", "_locales/en/messages.json"];

const posix = (p) => p.split(path.sep).join("/");

// Every path build.js stages, as package-relative forward-slash names.
function stagedFileSet() {
  const staged = new Set(["manifest.json", "blocklist.js"]);
  for (const [, dest] of build.FILES) {
    staged.add(posix(dest));
  }
  for (const [srcDir, destDir] of build.DIRS) {
    const walk = (dir, rel) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), childRel);
        } else if (entry.isFile()) {
          staged.add(`${posix(destDir)}/${childRel}`);
        }
      }
    };
    if (fs.existsSync(srcDir)) {
      walk(srcDir, "");
    }
  }
  return staged;
}

function checkManifestShape(reporter, manifest, pkg) {
  reporter.check(manifest.manifest_version === 3, `manifest_version must be 3 (got ${manifest.manifest_version})`);
  reporter.check(manifest.default_locale === "en", `default_locale must be "en" (got "${manifest.default_locale}")`);

  // The committed manifest is the Chromium base form: service worker only.
  // build.js derives the Firefox event-page form; background.scripts committed
  // here would make Chrome warn on every load.
  const bg = manifest.background || {};
  reporter.check(bg.service_worker === "background.js", `background.service_worker must be "background.js" (got "${bg.service_worker}")`);
  reporter.check(!bg.scripts, "committed manifest must not contain background.scripts (Firefox form is derived by build.js)");

  // __MSG_*__ names used by the manifest must exist in the default locale.
  const en = load.loadLocale("en");
  if (reporter.check(!en.error, `_locales/en/messages.json unreadable: ${en.error}`)) {
    for (const value of [manifest.name, manifest.description, (manifest.action || {}).default_title]) {
      const msg = /^__MSG_(\w+)__$/.exec(String(value || ""));
      if (msg && !(msg[1] in en.data)) {
        reporter.fail(`manifest references missing locale message "${msg[1]}"`);
      }
    }
  }

  // Permissions: the exact set the runtime needs — a missing one breaks
  // blocking/timers silently, an extra one hurts store review for nothing.
  const permissions = manifest.permissions || [];
  for (const permission of REQUIRED_PERMISSIONS) {
    reporter.check(permissions.includes(permission), `missing required permission "${permission}"`);
  }
  for (const permission of permissions) {
    if (!REQUIRED_PERMISSIONS.includes(permission)) {
      reporter.warn(`permission "${permission}" is not used by the runtime — drop it or document why`);
    }
  }
  reporter.check(
    (manifest.host_permissions || []).includes("<all_urls>"),
    'host_permissions must include "<all_urls>" (declarativeNetRequest redirects cover every ordering site)'
  );

  // The DNR redirect target must be web-accessible or Chrome blocks the
  // redirect at match time.
  const war = manifest.web_accessible_resources || [];
  const warningEntry = war.find((e) => (e.resources || []).includes("warning.html"));
  if (reporter.check(!!warningEntry, "web_accessible_resources must expose warning.html (the DNR redirect target)")) {
    reporter.check(
      (warningEntry.matches || []).includes("<all_urls>"),
      'warning.html web_accessible_resources entry must match "<all_urls>"'
    );
  }

  // A custom CSP used to be reported as suspicious on the assumption that any
  // deviation from the MV3 default was a relaxation. It is the opposite here:
  // the default constrains `script-src` and `object-src` and leaves `img-src`
  // and `connect-src` WIDE OPEN, which was measured — a remote <img> injected
  // into settings.html loaded, the exact shape of a tracking beacon. So the
  // declared policy is a hardening, and what this check must catch is a policy
  // that gives that ground back.
  const csp = manifest.content_security_policy;

  if (csp) {
    const pages = typeof csp === "string" ? csp : csp.extension_pages || "";
    const directive = (name) => {
      const found = pages.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `));
      return found ? found.slice(name.length).trim() : null;
    };

    // 'unsafe-inline' in style-src is the one concession: these pages carry
    // <style> blocks. It cannot execute script, so it does not open egress.
    [
      ["script-src", /'unsafe-inline'|'unsafe-eval'|https?:|\*/],
      ["connect-src", /https?:|wss?:|\*/],
      ["img-src", /https?:|\*/],
      ["object-src", /https?:|\*/]
    ].forEach(([name, dangerous]) => {
      const value = directive(name);

      if (value === null) {
        reporter.warn(`content_security_policy does not constrain ${name} — it falls back to the permissive default`);
        return;
      }

      if (dangerous.test(value)) {
        reporter.fail(`content_security_policy ${name} allows a remote or unsafe source: "${value}"`);
      }
    });

    // frame-ancestors was left out on the stated grounds that Chrome accepts the
    // directive but does not apply it to a web-accessible resource. That
    // reasoning was challenged by a verification lane which measured the framed
    // block page RUNNING inside a hostile document without it. Whether or not
    // Chrome enforces it in every case, it is one line, both engines accept it,
    // and the block page is never legitimately framed — it is a top-level
    // redirect target. A reason to omit a defence has to be better than "it may
    // be redundant".
    if (!/frame-ancestors\s+'none'/.test(pages)) {
      reporter.fail(
        "content_security_policy does not set frame-ancestors 'none' — the block page is web-accessible, " +
          "so any site can try to frame it"
      );
    }

    reporter.note("content_security_policy tightens the MV3 default (script, connect, img and object all 'self')");
  } else {
    reporter.warn(
      "manifest declares no content_security_policy — the MV3 default leaves img-src and connect-src open to any host"
    );
  }

  // Firefox packaging metadata (AMO requires the id + data collection keys).
  const gecko = (manifest.browser_specific_settings || {}).gecko || {};
  reporter.check(!!gecko.id, "browser_specific_settings.gecko.id is required for AMO signing");
  reporter.check(!!gecko.strict_min_version, "browser_specific_settings.gecko.strict_min_version is required (declarativeNetRequest baseline)");

  // Version must agree across manifest, package.json, and the changelog head.
  const pkgOk = pkg.version === manifest.version || pkg.version.startsWith(`${manifest.version}.`);
  reporter.check(pkgOk, `package.json version ${pkg.version} does not match manifest version ${manifest.version}`);
  try {
    const changelog = load.readJson(path.join(load.ROOT, "changelog.json"));
    const latest = ((changelog.entries || [])[0] || {}).version;
    reporter.check(latest === manifest.version, `changelog.json latest entry ${latest} does not match manifest version ${manifest.version}`);
  } catch (error) {
    reporter.fail(`changelog.json unreadable: ${error.message}`);
  }
}

function checkDerivedManifests(reporter, manifest) {
  const chrome = build.chromeManifest(manifest);
  reporter.check(!("browser_specific_settings" in chrome), "chrome manifest derivation must strip browser_specific_settings");

  const firefox = build.firefoxManifest(manifest);
  const scripts = (firefox.background || {}).scripts || [];
  const expected = build.BACKGROUND_SCRIPTS;
  reporter.check(
    scripts.length === expected.length && scripts.every((script, index) => script === expected[index]),
    `firefox manifest derivation must load ${JSON.stringify(expected)} (got ${JSON.stringify(scripts)})`
  );
  // background.js is last on purpose: it references the globals the earlier
  // files define, so a reordering here would break Firefox at load time.
  reporter.check(
    scripts[scripts.length - 1] === "background.js",
    "background.js must be the LAST firefox background script (it depends on the others)"
  );
}

// Every resource the manifest points at must exist in the staged package.
function checkManifestResources(reporter, manifest, staged) {
  const refs = new Set();
  Object.values(manifest.icons || {}).forEach((p) => refs.add(p));
  Object.values((manifest.action || {}).default_icon || {}).forEach((p) => refs.add(p));
  if ((manifest.action || {}).default_popup) refs.add(manifest.action.default_popup);
  if ((manifest.options_ui || {}).page) refs.add(manifest.options_ui.page);
  if ((manifest.background || {}).service_worker) refs.add(manifest.background.service_worker);
  (manifest.web_accessible_resources || []).forEach((e) => (e.resources || []).forEach((r) => refs.add(r)));

  refs.forEach((ref) => {
    reporter.check(staged.has(posix(ref)), `manifest references "${ref}" but build.js does not stage it`);
  });
  return refs.size;
}

// Page graph: every <script src>/<link href>/<img src> in the packaged HTML
// resolves inside the package, and no page carries an inline <script> (the
// MV3 default CSP silently refuses to run it).
function checkPageGraph(reporter, staged) {
  const htmlFiles = build.FILES.map(([, dest]) => posix(dest)).filter((dest) => dest.endsWith(".html"));
  let checkedRefs = 0;

  for (const page of htmlFiles) {
    const html = fs.readFileSync(path.join(load.EXTENSION_DIR, page), "utf8");

    for (const tag of html.match(/<script\b[^>]*>/g) || []) {
      const src = /\ssrc="([^"]+)"/.exec(tag);
      if (!src) {
        reporter.fail(`${page}: inline <script> is blocked by the MV3 default CSP`);
        continue;
      }
      checkedRefs++;
      reporter.check(staged.has(posix(src[1])), `${page}: <script src="${src[1]}"> is not in the staged package`);
    }

    for (const tag of html.match(/<(?:link|img)\b[^>]*>/g) || []) {
      const ref = /\s(?:href|src)="([^"]+)"/.exec(tag);
      if (!ref || /^(https?:|data:|#|mailto:)/.test(ref[1])) {
        continue;
      }
      checkedRefs++;
      reporter.check(staged.has(posix(ref[1])), `${page}: references "${ref[1]}" which is not in the staged package`);
    }
  }
  return checkedRefs;
}

// Runtime fetch()/importScripts targets and the engine's dataset contract.
function checkRuntimeTargets(reporter, staged) {
  for (const target of RUNTIME_TARGETS) {
    reporter.check(staged.has(target), `runtime fetch target "${target}" is not in the staged package`);
  }
  for (const dataset of engine.BLOCKLIST_FILES) {
    reporter.check(staged.has(posix(dataset)), `engine dataset "${dataset}" is not in the staged package`);
  }
}

// Generated/synced artifacts that live in extension/ but are NOT hand-authored
// sources build.js copies verbatim: blocklist.js is the engine bundle written by
// bundleEngine (build.js) and mirrored into extension/ by `npm run sync` so the
// source folder loads unpacked. It is exempt from the orphan check; its presence
// and freshness are owned by tools/sync-audit.js.
const GENERATED_SOURCES = new Set(["blocklist.js"]);

// No orphaned runtime sources: every js/html file in extension/ must be staged
// by build.js — a file that exists but never ships is dead code or a packaging
// bug waiting to be found in production.
function checkNoOrphans(reporter) {
  const shipped = new Set(build.FILES.map(([src]) => posix(path.relative(load.EXTENSION_DIR, src))));
  const sources = fs
    .readdirSync(load.EXTENSION_DIR)
    // .css is in this list because the minimum-layout contract lives in one:
    // a stylesheet that exists but is not staged would take the layout floor
    // out of the shipped package while every source-level check still passed.
    .filter(
      (name) =>
        (name.endsWith(".js") || name.endsWith(".html") || name.endsWith(".css")) &&
        !GENERATED_SOURCES.has(name)
    );
  for (const name of sources) {
    reporter.check(shipped.has(name), `extension/${name} is not staged by build.js — ship it or delete it`);
  }
  return sources.length;
}

// Extension APIs the shipped package must never touch, and why each one is
// named. The invariant is FitShield's own, not any one browser's: this extension
// declares exactly three permissions — storage, declarativeNetRequest, alarms —
// and promises no network calls, no telemetry, no accounts and no cloud. Every
// API below reaches outside that box. A call to one is not a crash to be caught
// in review either: in an engine that does not implement it the namespace is
// simply `undefined`, so the feature silently does nothing, and in an engine
// that DOES implement it the call may well succeed — which is the worse
// outcome, because it works and the promise is broken.
//
// Grepping the shipped bytes is the only check that holds. A permission audit
// alone does not: several of these need no manifest permission at all, so a
// single line added to any page script would ship a capability the manifest
// never declared and the privacy policy denies.
const FORBIDDEN_APIS = [
  ["chrome.gcm", "a Google Cloud Messaging push channel — a live network dependency on Google, and telemetry by construction"],
  ["chrome.identity.getProfileUserInfo", "reads the signed-in Google account's email and id — FitShield has no accounts and wants no identity"],
  ["chrome.system", "host hardware and network interface inventory — device fingerprinting surface, and nothing here needs it"],
  ["chrome.enterprise", "enterprise device/platform keys — managed-device identity well outside a food blocker"],
  ["chrome.offscreen", "an offscreen document, i.e. hidden page execution outside the declared pages"],
  ["chrome.sidePanel", "a UI surface the manifest does not declare"],
  ["chrome.userScripts", "arbitrary user script injection — a code-execution surface, and not a declared permission"],
  ["chrome.declarativeContent", "page-content-driven actions, undeclared and redundant beside declarativeNetRequest"],
  ["chrome.declarativeNetRequestFeedback", "rule-match feedback, i.e. a log of which sites the user visited — the exact data FitShield promises never to collect"]
];

// Every JS byte the package ships: the hand-authored sources build.js copies
// (read from their real source paths, which ARE the staged bytes) plus the
// generated engine bundle, which is produced here rather than read from dist/ so
// this runs on a clean checkout with no build. The HTML pages are scanned too —
// inline <script> is rejected elsewhere, but an inline event-handler attribute
// would not be, and it is still shipped script.
function shippedScriptSources() {
  const sources = build.FILES.filter(([, dest]) => /\.(js|html)$/.test(dest)).map(([src, dest]) => ({
    name: posix(dest),
    text: fs.readFileSync(src, "utf8")
  }));
  sources.push({ name: "blocklist.js", text: build.bundleEngine() });
  return sources;
}

const normalise = (text) => text.replace(/\s*\.\s*/g, ".").replace(/\bbrowser\./g, "chrome.");

// No shipped source may reach for an API outside the three declared permissions.
function checkApiSurface(reporter) {
  const sources = shippedScriptSources();

  for (const [api, why] of FORBIDDEN_APIS) {
    for (const source of sources) {
      // Compared against a normalised copy, not the raw text: whitespace around
      // a dot is not meaningful to the engine, and the `browser.` alias the shim
      // exposes is the same API as `chrome.`. Without both, the check would be a
      // formatting convention rather than an invariant.
      if (normalise(source.text).includes(api)) {
        reporter.fail(
          `${source.name} uses ${api}, which the shipped package must not touch: ${why}. ` +
            `FitShield declares exactly ${JSON.stringify(REQUIRED_PERMISSIONS)} and promises no network calls, ` +
            `telemetry, accounts or cloud — remove the call, or the permission set and that promise are both false.`
        );
      }
    }
  }

  reporter.note(
    `${sources.length} shipped source file(s) scanned for APIs outside the declared permission set ` +
      `(${FORBIDDEN_APIS.length} checked)`
  );
  return sources.length;
}

// `options.manifest` audits an in-memory manifest instead of the committed
// one, so tests can prove the checks reject a hostile manifest without ever
// writing to the tracked file (concurrent suites read it).
function extensionAudit(options) {
  const injected = options && typeof options === "object" && options.manifest ? options.manifest : null;
  const reporter = new Reporter("Extension package");

  let manifest;
  let pkg;
  try {
    manifest = injected || load.manifest();
    pkg = load.pkg();
  } catch (error) {
    reporter.fail(`manifest/package.json invalid: ${error.message}`);
    return reporter;
  }

  const staged = stagedFileSet();

  checkManifestShape(reporter, manifest, pkg);
  checkDerivedManifests(reporter, manifest);
  const manifestRefs = checkManifestResources(reporter, manifest, staged);
  const pageRefs = checkPageGraph(reporter, staged);
  checkRuntimeTargets(reporter, staged);
  checkApiSurface(reporter);
  const sources = checkNoOrphans(reporter);

  reporter.note(
    `${staged.size} staged files · ${manifestRefs} manifest refs · ${pageRefs} page refs · ` +
    `${RUNTIME_TARGETS.length + engine.BLOCKLIST_FILES.length} runtime targets · ${sources} extension sources`
  );
  return reporter;
}

if (require.main === module) {
  runCli(extensionAudit);
}

module.exports = extensionAudit;
