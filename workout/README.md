# Lift Log — workout tracker exploration (prototype)

> **Status: experiment, not part of FitShield.** This lives on the branch
> `rapid-fire/fitshield/workout-tracker-exploration` so the owner can decide
> whether a free, open-source, local-first workout tracker belongs in or beside
> FitShield. Nothing here is wired into the extension, the Android app, the
> build or the release pipeline. "Lift Log" is a working title with an original
> design; it copies no other app's name, art or look.

## What it does

- **Exercise library:** 65 seed exercises written for this project (name, muscle group, equipment) plus user-defined custom exercises.
- **Routines:** create, edit, reorder (up/down buttons, keyboard friendly), set target sets, delete.
- **Live logging:** start empty or from a routine (sets pre-filled from your last session), per-set weight × reps, set type (normal / warm-up / drop / failure), mark done. A **rest timer** starts when a set is marked done and uses wall-clock timestamps (`endsAt - now`), not a counting interval, so throttled tabs cannot drift. Units are kg or lb (stored as kg, converted for display). Finish (only completed sets are kept) or discard. The in-progress workout, including the rest timer, is saved on every change and survives a reload.
- **History and records:** past workouts and details; per exercise: history, estimated 1RM, volume, and PR detection (heaviest weight, best e1RM, best session volume, most reps at a weight). Finishing a workout shows which sets set records.
- **Progress:** inline-SVG charts (no library) of e1RM and volume over time per exercise, workouts per week and volume per week.
- **Portability:** JSON backup export, strict import (hostile input is rejected with a reason; merge or replace; a copy of current data is kept before an import), CSV export of sets (with spreadsheet formula-injection guarding).

## Run it

Open `workout/index.html` from the file system, or serve the folder statically
(`npx` is not needed: any static server works, e.g. `python -m http.server` in
`workout/`). There is no build step and no dependency. The page ships a CSP with
`connect-src 'none'`; it makes no network requests.

Tests (Node's built-in runner, no dependencies):

```
node --test test/workout-math.test.js test/workout-data.test.js test/workout-ui.test.js
```

## Architecture

```
workout/
  index.html      shell: nav, status live region, <main>, script tags (CSP: no network, no inline code)
  workout.css     original design (warm paper + indigo), light/dark, reduced motion, forced colors
  app.js          UI only: renders state to HTML, event delegation, no business logic
  lib/            pure, UMD/CommonJS modules (browser global `WK.*`, or require())
    units.js        kg <-> lb (exact 0.45359237), display rounding
    stats.js        Epley e1RM, volume, records, PR detection, weekly summaries
    timer.js        rest-timer maths on timestamps
    exercises.js    seed library + search
    models.js       constructors and pure transforms (start/finish workout, reorder)
    schema.js       strict validation of the v1 state (limits, unknown fields, prototype-pollution keys)
    migrate.js      versioned migrations (v0 legacy -> v1), idempotent, never throws
    portability.js  JSON export, strict import, merge/replace, CSV
    storage.js      storage adapter + store (load/save/backup)
    charts.js       SVG builders (data in, string out)
    i18n.js         string table (English only)
```

Key decisions:

- **Single versioned state document** (`schemaVersion: 1`) under one key, behind a small localStorage-shaped adapter (`getItem/setItem/removeItem/keys`). That is the seam for chrome.storage or the Android bridge: wrap the async API behind an in-memory cache and write-through.
- **Never silently reset user data.** `migrate()` returns `{ok:false}` for anything unreadable or newer than this build; the store then does not write, the UI shows an error with a "download stored data as-is" button, and the original bytes stay put. Only a truly absent key yields an empty state. A migration first makes a verbatim backup (newest 3 kept) and refuses to overwrite if the backup fails. Records a migration cannot repair are listed, not dropped quietly.
- **Weights are stored in kg**, so switching units never rewrites history and conversions cannot accumulate error (rounded to 1e-4 kg).
- **e1RM:** Epley (B. Epley, 1985): `1RM = w × (1 + reps/30)`, `= w` for a single, not extrapolated past 30 reps. Only completed, non-warm-up sets count towards volume and records.
- **Accessibility:** semantic HTML (nav, main, tables with captions and column headers, fieldset/legend), every control labelled, 44 px targets, visible focus, skip link, polite live region for set/rest announcements (the countdown itself is not live, to avoid chatter), WCAG AA colour pairs asserted by a test in both colour schemes, `prefers-reduced-motion`, forced-colors.
- **i18n-ready:** all UI strings come from `lib/i18n.js` (`t(key, params)`); English only.

## Bridge to FitShield's purpose (idea only — not implemented)

An opt-in "Before you order" card on FitShield's block/pause page could offer
"Start a quick workout" (a link to this app or a routine) alongside the
existing home-cooked alternative: a small amount of friction that redirects
the urge instead of only blocking it. It would be off by default, local only,
and would need no data to cross between the two features. This is only
described here; the extension and the Android app are untouched. A preview
card (text only) is shown on this prototype's Settings page.

## Integration options

| | (a) Section inside the Android app WebView | (b) Sibling app sharing the design system | (c) Extension page |
| --- | --- | --- | --- |
| Fit | Where workouts actually happen (phone, gym) | Clean product boundary | Desktop only; a poor fit for logging sets at the gym |
| Scope | Dilutes FitShield's "blocker" identity; conflicts with CLAUDE.md §6 unless the owner changes it | Preserves FitShield's scope; new repo/app, new store listing | Same scope conflict, smaller blast radius |
| Permissions | Reuses the WebView; no new Android permissions; storage via the Android bridge | Own manifest, can stay at zero permissions | Needs only `storage`, but pages in the extension share its review surface |
| Cost | Lowest build cost; larger APK, more to test and review in every FitShield release | Highest: separate release train, signing, store review | Low, but little value |
| Risk | A workout bug could block a FitShield release; data schema coupling | Needs a shared design package or copy discipline | Extension-review friction for a non-blocking feature |

**Recommendation:** (b), a sibling app that reuses these pure `lib/` modules and
FitShield's visual tokens, with the optional FitShield bridge as a one-way
deep link. It keeps FitShield's scope, permissions and release gates intact and
lets the tracker ship on its own cadence. If the owner prefers a single
install, (a) is feasible with little work (the app is already plain
HTML/JS and `tools/lib/android-web.js` copies WebView files), but it should
come with an explicit scope amendment to CLAUDE.md §6. (c) is not recommended.

## Scope and positioning

FitShield is a blocker and a decision-friction tool. A workout tracker is a
fitness app, which `CLAUDE.md` §6 currently excludes. This prototype exists to
inform that decision, not to pre-empt it; the owner decides where (or whether)
it lives. All FitShield invariants are respected here: zero dependencies, no
network, no telemetry, no accounts, no new extension permissions.

## What is NOT done yet

- **Never exercised in a real browser.** This session could not launch browsers (resource rule and the Chromium suspension), so `app.js` is covered by a fake-DOM smoke test, not by real rendering, real keyboard/screen-reader use, or the repo's a11y audit. Visual polish, layout on small screens and focus behaviour are unverified.
- Not integrated into any build, locale pipeline (`_locales`), docs index or CI; no packaging.
- Android bridge/chrome.storage adapters are described, not written; storage is synchronous localStorage only. No quota handling beyond reporting the failed save.
- No supersets, per-set notes, RPE, body measurements, plate calculator, exercise images, templates sharing, or reminders. Exercise stats list the best set per session only.
- Rest-timer end notification is an `aria-live` message plus optional vibration; no sound and no background notification when the tab is closed.
- Import of the app's own backups only (no foreign formats). Merge skips records whose ids already exist (it does not reconcile edits).
- Routine editing is up/down buttons only (no drag and drop); no undo for deleting a workout beyond the pre-import backups.
- Dates use the device's local time zone for week grouping.
