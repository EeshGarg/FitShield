'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'exercises', 'exercises.json');
const doc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const list = doc.exercises;
const byId = new Map(list.map((e) => [e.id, e]));
const E = doc.enums;

test('library size and file size', () => {
  assert.ok(list.length >= 250, 'entries: ' + list.length);
  assert.ok(fs.statSync(FILE).size < 400 * 1024, 'JSON must be under 400 KB');
  assert.ok(list.filter((e) => e.equipment === 'bodyweight').length >= 60);
});

test('ids are unique kebab-case', () => {
  assert.strictEqual(byId.size, list.length);
  list.forEach((e) => assert.match(e.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, e.id));
});

test('enums are exactly the documented sets and values are valid', () => {
  assert.deepStrictEqual(E.equipment, ['barbell', 'dumbbell', 'kettlebell', 'machine', 'cable', 'band', 'bodyweight', 'smith', 'trap-bar', 'ez-bar', 'plate', 'suspension', 'other']);
  assert.deepStrictEqual(E.mechanic, ['compound', 'isolation']);
  assert.deepStrictEqual(E.force, ['push', 'pull', 'static']);
  assert.deepStrictEqual(E.category, ['strength', 'cardio', 'mobility', 'plyometric']);
  assert.deepStrictEqual(E.tracking, ['weight+reps', 'reps', 'time', 'distance+time', 'weight+time']);
  assert.deepStrictEqual(E.contraindications, ['shoulder', 'knee', 'lower-back', 'wrist', 'elbow', 'hip', 'neck', 'ankle']);
  list.forEach((e) => {
    assert.ok(typeof e.name === 'string' && e.name.trim(), e.id + ' name');
    assert.ok(E.primary.includes(e.primary), e.id + ' primary');
    assert.ok(E.primary.includes(e.muscle), e.id + ' legacy muscle');
    assert.ok(Array.isArray(e.secondary) && e.secondary.every((m) => E.primary.includes(m) && m !== e.primary), e.id + ' secondary');
    assert.ok(E.equipment.includes(e.equipment), e.id + ' equipment');
    assert.ok(E.mechanic.includes(e.mechanic), e.id + ' mechanic');
    assert.ok(E.force.includes(e.force), e.id + ' force');
    assert.ok(E.category.includes(e.category), e.id + ' category');
    assert.ok(E.tracking.includes(e.tracking), e.id + ' tracking');
    assert.ok(typeof e.pattern === 'string' && e.pattern, e.id + ' pattern');
    assert.ok(Array.isArray(e.contraindications) && e.contraindications.every((c) => E.contraindications.includes(c)), e.id + ' contraindications');
  });
});

test('substitutions exist, are not self, share a primary muscle, and use different equipment', () => {
  list.forEach((e) => {
    assert.ok(Array.isArray(e.substitutions), e.id);
    assert.strictEqual(new Set(e.substitutions).size, e.substitutions.length, e.id + ' duplicate substitution');
    e.substitutions.forEach((sid) => {
      assert.notStrictEqual(sid, e.id, e.id + ' substitutes itself');
      const o = byId.get(sid);
      assert.ok(o, e.id + ' has dangling substitution ' + sid);
      assert.strictEqual(o.primary, e.primary, e.id + ' -> ' + sid + ' primary differs');
      assert.notStrictEqual(o.equipment, e.equipment, e.id + ' -> ' + sid + ' same equipment');
    });
  });
});

test('every exercise has 3 to 6 plain image-free steps', () => {
  list.forEach((e) => {
    assert.ok(Array.isArray(e.steps) && e.steps.length >= 3 && e.steps.length <= 6, e.id + ' step count');
    e.steps.forEach((s) => {
      assert.ok(typeof s === 'string' && s.trim().length >= 10 && s.length <= 220, e.id + ' step length');
      assert.ok(!/shown|picture|image|photo|diagram|illustrat/i.test(s), e.id + ' step mentions media: ' + s);
    });
  });
});

test('names are unique and cardio is never weight-tracked', () => {
  const names = list.map((e) => e.name.toLowerCase());
  assert.strictEqual(new Set(names).size, names.length, 'duplicate names');
  list.filter((e) => e.category === 'cardio').forEach((e) => assert.ok(['time', 'distance+time', 'reps'].includes(e.tracking), e.id));
});

test('seed ids from the prototype library keep their meaning where they overlap', () => {
  const seed = require('../workout/lib/exercises.js').SEED;
  seed.forEach((s) => {
    const o = byId.get(s.id);
    if (o) assert.strictEqual(o.muscle, s.muscle === 'full body' || s.muscle === 'cardio' ? o.muscle : s.muscle, s.id + ' muscle drifted');
  });
});
