'use strict';
// Generators write LF; on Windows with core.autocrlf=true a checkout would
// write CRLF and every regenerated file would show as modified. .gitattributes
// pins LF, so this asserts git itself reports the pinned behaviour.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
function attr(file) {
  try {
    return execFileSync('git', ['check-attr', 'eol', 'text', '--', file], { cwd: root, encoding: 'utf8' });
  } catch (e) { return null; }
}

test('generated and compared text files are pinned to LF', (t) => {
  const probe = attr('package.json');
  if (probe === null) return t.skip('git unavailable');
  for (const f of ['data/generated/android-packages.json', 'extension/blocklist.js', 'android/gradlew', 'README.md']) {
    assert.match(attr(f), /eol: lf/, f + ' must be eol=lf');
  }
  assert.match(attr('android/gradlew.bat'), /eol: crlf/);
});
