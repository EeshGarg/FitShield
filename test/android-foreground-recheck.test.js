'use strict';
// Source-level wiring for the foreground re-check (the decision itself is executed
// by android/logic LogicTests.kt): one pending callback, cancelled on every exit.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'android');
const svc = fs.readFileSync(path.join(dir, 'app/src/main/java/com/usha/fitshield/FitShieldAccessibilityService.kt'), 'utf8');
const gradle = fs.readFileSync(path.join(dir, 'logic/build.gradle'), 'utf8');
const pure = fs.readFileSync(path.join(dir, 'app/src/main/java/com/usha/fitshield/ForegroundRecheck.kt'), 'utf8');

test('the pure re-check rule is Android-free and on the logic include list', () => {
  assert.doesNotMatch(pure, /import android\./);
  assert.match(gradle, /ForegroundRecheck\.kt/);
});

test('re-check is cancelled on destroy, unbind and a package change; interrupt is a comment-only no-op', () => {
  const body = (re) => { const m = svc.match(re); assert.ok(m, String(re)); return m[0]; };
  assert.match(body(/override fun onDestroy\(\) \{[\s\S]*?\n    \}/), /cancelRecheck\(\)/);
  assert.match(body(/override fun onUnbind[\s\S]*?\n    \}/), /cancelRecheck\(\)/);
  // onInterrupt must hold only comments: an interrupt says nothing about the foreground app,
  // so cancelling the pending expiry check here would leave an expired app usable.
  assert.match(svc, /override fun onInterrupt\(\) \{\s*(?:\/\/[^\n]*\n\s*)*\}/);
  assert.doesNotMatch(svc, /override fun onInterrupt\(\) \{\s*cancelRecheck\(\)/);
  assert.match(svc, /Action\.RESET -> \{[^}]*cancelRecheck\(\)/);
});

test('exactly one pending re-check: scheduling removes the previous callback first', () => {
  const m = svc.match(/private fun scheduleRecheck[\s\S]*?\n    \}/)[0];
  assert.ok(m.indexOf('removeCallbacks(recheck)') < m.indexOf('postDelayed(recheck'));
  assert.equal((svc.match(/postDelayed\(recheck/g) || []).length, 1);
});

test('the re-check adds no wakelock, alarm or exact-alarm API', () => {
  assert.doesNotMatch(svc + pure, /WakeLock|AlarmManager|setExact/);
});
