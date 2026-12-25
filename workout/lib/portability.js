/* JSON export/import with strict validation, and CSV export of sets. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { schema: require('./schema'), migrate: require('./migrate'), models: require('./models'), ex: require('./exercises') } : { schema: root.WK.schema, migrate: root.WK.migrate, models: root.WK.models, ex: root.WK.exercises };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.portability = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var FORMAT = 'liftlog-backup';

  function exportJson(state, now) {
    var s = deps.models.clone(state); s.active = null; // an unfinished workout is not part of a backup
    delete s.revision; // compact: a pretty-printed export of a large history would exceed the import size cap
    return JSON.stringify({ format: FORMAT, exportedAt: now || Date.now(), state: s });
  }

  // Returns {ok:true, state, notes} or {ok:false, reason}. Never throws, never partially applies.
  function parseImport(text) {
    if (typeof text !== 'string') return { ok: false, reason: 'file is not text' };
    if (text.length > deps.schema.LIMITS.maxJsonBytes) return { ok: false, reason: 'file is too large' };
    var obj;
    try { obj = JSON.parse(text); } catch (e) { return { ok: false, reason: 'not valid JSON' }; }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'top level must be an object' };
    var keys = Object.keys(obj).sort().join(',');
    if (obj.format !== FORMAT || keys !== 'exportedAt,format,state') return { ok: false, reason: 'not a ' + FORMAT + ' file' };
    if (typeof obj.exportedAt !== 'number' || !isFinite(obj.exportedAt)) return { ok: false, reason: 'invalid exportedAt' };
    if (obj.state === null || typeof obj.state !== 'object' || Array.isArray(obj.state)) return { ok: false, reason: 'missing state' };
    if (obj.state.active) return { ok: false, reason: 'backups cannot contain an in-progress workout' };
    // Older files go through migrate so the same rules apply as for local data.
    var m = deps.migrate.migrate(obj.state);
    if (!m.ok) return { ok: false, reason: m.reason };
    if (m.notes.dropped.length) return { ok: false, reason: 'file has unreadable records: ' + m.notes.dropped.slice(0, 3).join(', ') };
    return { ok: true, state: m.state, notes: m.notes };
  }

  // merge: add records whose ids are not already present. replace: take the file's records, keep the active workout.
  // The result is validated with the same limits as a load (record counts, structure, stored size). If it would not
  // load back, nothing is applied: {ok:false, reason, state: current, added: 0}.
  function applyImport(current, imported, mode) {
    var next, added = 0;
    if (mode === 'replace') { next = deps.models.clone(imported); next.active = current.active || null; added = imported.workouts.length; }
    else {
      next = deps.models.clone(current);
      var have = function (list) { var m = {}; list.forEach(function (x) { m[x.id] = true; }); return m; };
      ['customExercises', 'routines'].forEach(function (k) {
        var h = have(next[k]); imported[k].forEach(function (x) { if (!h[x.id]) next[k].push(x); });
      });
      var h = have(next.workouts);
      imported.workouts.forEach(function (w) { if (!h[w.id]) { next.workouts.push(w); added++; } });
      next.workouts.sort(function (a, b) { return a.startedAt - b.startedAt; });
    }
    var errs = deps.schema.validateState(next);
    if (errs.length) return { ok: false, reason: 'the combined data would exceed the limits (' + errs[0] + '); nothing was changed', state: current, added: 0 };
    if (JSON.stringify(next).length > deps.schema.LIMITS.maxStateBytes) return { ok: false, reason: 'the combined data would be too large to store; nothing was changed', state: current, added: 0 };
    return { ok: true, state: next, added: added };
  }

  // Text cells starting with = + - @ tab or CR are prefixed with ' so spreadsheets do not run them as formulas.
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportCsv(state) {
    var byId = deps.ex.byId(state.customExercises);
    var rows = [['date', 'workout', 'exercise', 'set_number', 'set_type', 'weight_kg', 'reps', 'done']];
    state.workouts.slice().sort(function (a, b) { return a.startedAt - b.startedAt; }).forEach(function (w) {
      w.entries.forEach(function (e) {
        e.sets.forEach(function (s, i) {
          rows.push([new Date(w.startedAt).toISOString(), w.name, byId[e.exerciseId] ? byId[e.exerciseId].name : e.exerciseId, i + 1, s.type, s.weightKg, s.reps, s.done]);
        });
      });
    });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }

  return { FORMAT: FORMAT, exportJson: exportJson, parseImport: parseImport, applyImport: applyImport, exportCsv: exportCsv, csvCell: csvCell };
});
