<!-- FitShield is under active engineering (CLAUDE.md section 7). Product scope and invariants: CLAUDE.md section 6. -->

## What and why

<!-- One or two sentences, and link the issue. -->

## Scope

- [ ] This change is inside product scope and the invariants in CLAUDE.md section 6 (a blocker and decision-friction tool; no fitness, calorie, meal-planning or social feature; no new permission, network call, telemetry, account or dependency).
- [ ] Engine changes are made in `FS Engine/`, not in a generated copy (`extension/blocklist.js`, Android web copies, the engine mirror).

## Checklist

- [ ] `npm test` passes
- [ ] `npm run validate` passes (no validator loosened to get there)
- [ ] No new dependencies (runtime, build, or test)
- [ ] Permissions unchanged: `storage`, `declarativeNetRequest`, `alarms`
- [ ] No network calls, telemetry, accounts, or cloud
- [ ] Any migration is idempotent, versioned, and does not reset user data on missing or malformed input
- [ ] Docs updated, and no doc or product text claims something the code does not do
- [ ] Changelog entry added if the change is user-visible
- [ ] No failing test was deleted or loosened; a changed test asserts behaviour
