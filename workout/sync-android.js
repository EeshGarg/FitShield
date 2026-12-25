'use strict';
// Copies the FossFit scripts (workout/lib/*.js and workout/fossfit.js) into the Android WebView bundle at
// android/app/src/main/assets/web/workout/. The WebView loads from assets/ only and has no network, so the
// canonical sources in workout/ are mirrored, never hand-edited there. Run: node workout/sync-android.js
// (--check exits 1 on drift without writing).
const fs = require('node:fs');
const path = require('node:path');
const SRC = __dirname;
const DEST = path.join(SRC, '..', 'android', 'app', 'src', 'main', 'assets', 'web', 'workout');
function files() {
  const out = [['fossfit.js', 'fossfit.js']];
  fs.readdirSync(path.join(SRC, 'lib')).filter((f) => f.endsWith('.js')).sort().forEach((f) => out.push([path.join('lib', f), path.join('lib', f)]));
  return out;
}
function sync(check) {
  const drift = [];
  files().forEach(([from, to]) => {
    const src = fs.readFileSync(path.join(SRC, from));
    const dest = path.join(DEST, to);
    const cur = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
    if (cur && cur.equals(src)) return;
    drift.push(to);
    if (!check) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, src); }
  });
  return drift;
}
if (require.main === module) {
  const check = process.argv.includes('--check'), drift = sync(check);
  console.log(check ? (drift.length ? 'drift: ' + drift.join(', ') : 'in sync') : 'copied ' + drift.length + ' file(s)');
  if (check && drift.length) process.exit(1);
}
module.exports = { sync, files, DEST };
