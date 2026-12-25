'use strict';
// Static contract for the FossFit native support (workout bridge, back button,
// keep-screen-on, rest alert, file save/import). Device behaviour is verified on a
// device; the pure rules in WorkoutRules.kt are also exercised by the :logic harness
// when it carries them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const JAVA = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'usha', 'fitshield');
const MANIFEST = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const read = (f) => fs.readFileSync(path.join(JAVA, f), 'utf8');
const bridge = read('WebAppBridge.kt');
const main = read('MainActivity.kt');
const rules = read('WorkoutRules.kt');

const noComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, '');
const permissions = (xml) => [...noComments(xml).matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]).sort();

test('new bridge methods are @JavascriptInterface', () => {
  for (const m of ['setWorkoutActive', 'setWorkoutRest', 'setWorkoutRestText', 'saveTextFile']) {
    assert.match(bridge, new RegExp('@JavascriptInterface\\s+fun ' + m + '\\('), m);
  }
});

test('bridge validates before acting', () => {
  const save = bridge.slice(bridge.indexOf('fun saveTextFile'));
  assert.ok(save.indexOf('isAllowedMime') < save.indexOf('requestSaveTextFile'));
  assert.ok(save.indexOf('isValidFileName') < save.indexOf('requestSaveTextFile'));
  assert.ok(save.indexOf('isWithinSaveLimit') < save.indexOf('requestSaveTextFile'));
  assert.match(main, /classifyRest\(/);
});

test('every native action is gated on a bundled-asset origin', () => {
  assert.match(main, /fun ifAppOrigin[\s\S]*?WebViewSecurity\.isAppOrigin/);
  for (const fn of ['setWorkoutActive', 'requestSaveTextFile']) {
    const body = main.slice(main.indexOf('fun ' + fn));
    assert.match(body.slice(0, 700), /ifAppOrigin/, fn);
  }
  assert.match(main, /fun showFileChooser[\s\S]*?isAppOrigin/);
});

test('back button, keep-screen-on cleanup and file chooser are wired', () => {
  assert.match(main, /OnBackPressedCallback/);
  assert.match(main, /canGoBack\(\)\)\s*webView\.goBack\(\)/);
  assert.match(main, /onShowFileChooser/);
  assert.match(main, /FLAG_KEEP_SCREEN_ON/);
  const destroy = main.slice(main.indexOf('override fun onDestroy'));
  assert.match(destroy.slice(0, 500), /clearFlags\(.*FLAG_KEEP_SCREEN_ON/);
  assert.match(main, /ACTION_CREATE_DOCUMENT/);
});

test('mime allowlist is exactly json, csv, plain text', () => {
  const block = rules.slice(rules.indexOf('MIME_EXTENSIONS'), rules.indexOf('NAME_PATTERN'));
  const mimes = [...block.matchAll(/"([a-z]+\/[a-z]+)" to/g)].map((m) => m[1]).sort();
  assert.deepEqual(mimes, ['application/json', 'text/csv', 'text/plain']);
});

test('clamp constants: 1 hour ahead, 5 MB, 100-char names', () => {
  assert.match(rules, /MAX_REST_AHEAD_MS: Long = 60L \* 60L \* 1000L/);
  assert.match(rules, /MAX_SAVE_BYTES: Int = 5 \* 1024 \* 1024/);
  assert.match(rules, /MAX_NAME_LENGTH: Int = 100/);
  assert.match(rules, /endsAtEpochMs <= nowEpochMs -> Rest\.Invalid/);
});

test('rules stay pure (no Android imports) so the logic harness can compile them', () => {
  assert.doesNotMatch(rules, /^import /m);
});

test('rest alert is inexact and adds no exact-alarm permission', () => {
  const rx = read('RestAlarmReceiver.kt');
  assert.match(rx, /setAndAllowWhileIdle/);
  assert.doesNotMatch(rx, /setExact/);
  assert.doesNotMatch(noComments(fs.readFileSync(MANIFEST, 'utf8')), /SCHEDULE_EXACT_ALARM|USE_EXACT_ALARM/);
  assert.match(noComments(fs.readFileSync(MANIFEST, 'utf8')), /<receiver\s+android:name="\.RestAlarmReceiver"\s+android:exported="false"/);
});

test('no new <uses-permission> compared with main', () => {
  const current = permissions(fs.readFileSync(MANIFEST, 'utf8'));
  let base;
  try {
    base = permissions(execFileSync('git', ['show', 'origin/main:android/app/src/main/AndroidManifest.xml'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { base = null; }   // no origin/main in this checkout: fall back to the pinned list
  const pinned = ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
    'android.permission.POST_NOTIFICATIONS', 'android.permission.SYSTEM_ALERT_WINDOW'];
  assert.deepEqual(current, base || pinned);
  assert.deepEqual(current, pinned);
});
