/* FossFit shell: the workout tracker UI that lives inside the FitShield Android WebView (index.html).
   Plain JS, no dependencies, no network. All logic is in lib/*.js; this file renders state to HTML strings
   and routes events. Every string goes through WK.i18n.t and every value through esc().
   Containers (ids in index.html): fossMain, fossNav, fossStatus, fossBanner, fossDialog, fossSettings,
   settingsView (the untouched FitShield blocker dashboard). Workout data lives under its own storage key
   (liftlog.state) and never mixes with the blocker's settings. */
(function () {
  'use strict';
  var WK = window.WK, t = WK.i18n.t, esc = WK.charts.esc, units = WK.units, stats = WK.stats, timer = WK.timer,
    models = WK.models, ex = WK.exercises, port = WK.portability, session = WK.session, schema = WK.schema;

  var adapter;
  try { adapter = WK.storage.webStorageAdapter(window.localStorage); window.localStorage.getItem('liftlog.probe'); }
  catch (e) { adapter = WK.storage.memoryAdapter(); }
  var store = WK.storage.createStore(adapter);

  var S = null, loadError = null, settingsBase = '';
  function markSettings() { settingsBase = S ? JSON.stringify(S.settings) : ''; } // settings as last loaded/saved: detects unsaved changes in this window
  var ui = { view: 'workout', picker: null, routine: null, detailWorkout: null, exerciseDetail: null, search: '', muscle: '', histTab: 'workouts', vmuscle: '', summary: null, focus: null, confirm: null, importText: '' };
  var $ = function (id) { return document.getElementById(id); };
  var $main = $('fossMain'), $nav = $('fossNav'), $status = $('fossStatus'), $banner = $('fossBanner'), $dialog = $('fossDialog'), $settings = $('fossSettings'), $settingsView = $('settingsView');
  var VIEWS = [['workout', 'navWorkout'], ['routines', 'navRoutines'], ['history', 'navHistory'], ['exercises', 'navExercises'], ['settings', 'navSettings']];
  var TYPE_KEYS = { normal: 'typeNormal', warmup: 'typeWarmup', drop: 'typeDrop', failure: 'typeFailure' };
  var TYPE_SHORT = { normal: '', warmup: 'W', drop: 'D', failure: 'F' };
  var api = window.FossFit = { announcements: [] };

  // ---------- helpers ----------
  function announce(msg) {
    api.announcements.push(msg); if (api.announcements.length > 50) api.announcements.shift();
    $status.textContent = ''; setTimeout(function () { $status.textContent = msg; }, 30);
  }
  function banner(kind, msg) { $banner.hidden = !msg; $banner.className = 'fx-banner ' + (kind || ''); $banner.textContent = msg || ''; $banner.setAttribute('role', kind === 'err' ? 'alert' : 'status'); }
  function unit() { return S.settings.unit; }
  function exName(id) { var e = ex.byId(S.customExercises)[id]; return e ? e.name : id; }
  function fmtDate(ts) { return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  function fmtShort(ts) { return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }
  function fmtDur(ms) { var m = Math.round(ms / 60000); return m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min'; }
  function fmtClock(ms) { var s = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60; return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (r < 10 ? '0' : '') + r; }
  function w(kg) { return units.format(kg, unit()); }
  function vol(kg) { return Math.round(units.fromKg(kg, unit())).toLocaleString() + ' ' + unit(); }
  // Another window saved since this one loaded: keep their copy verbatim, load it, add everything this window has that
  // theirs lacks (by id), and keep this window's live workout. Their live workout, if different, stays in the saved copy.
  function resolveConflict() {
    var ours = S;
    if (!store.snapshot('.other-window')) return { ok: false, reason: 'could not back up the other window\'s data' };
    var l = store.load(); if (!l.ok) return { ok: false, reason: l.reason };
    var mine = models.clone(ours); mine.active = null;
    var m = port.applyImport(l.state, mine, 'merge'); if (!m.ok) return { ok: false, reason: m.reason };
    var merged = m.state;
    // Settings: adopt the other window's unless this window changed them since it loaded; then this window's win and the
    // other window's stay in the saved copy.
    var dirty = JSON.stringify(ours.settings) !== settingsBase, theirs = JSON.stringify(l.state.settings), lost = dirty && theirs !== settingsBase && theirs !== JSON.stringify(ours.settings);
    if (dirty) merged.settings = models.clone(ours.settings);
    if (ours.active) merged.active = ours.active;
    S = merged;
    var r = store.save(S);
    if (r.ok) { var msg = t(lost ? 'mergedSettingsKept' : 'mergedElsewhere'); banner('ok', msg); announce(msg); }
    return r;
  }
  function save() {
    if (!S) return false;
    var r = store.save(S);
    if (!r.ok && r.code === 'conflict') r = resolveConflict();
    if (!r.ok) { banner('err', t('saveFailed', { reason: r.reason })); return false; }
    markSettings();
    if (!$banner.hidden && $banner.className.indexOf('err') !== -1) banner('', '');
    return true;
  }
  function btn(act, label, cls, data, aria) {
    var d = ''; Object.keys(data || {}).forEach(function (k) { d += ' data-' + k + '="' + esc(data[k]) + '"'; });
    return '<button type="button" class="' + (cls || '') + '" data-act="' + act + '"' + d + (aria ? ' aria-label="' + esc(aria) + '"' : '') + '>' + esc(label) + '</button>';
  }
  function opt(v, label, sel) { return '<option value="' + esc(v) + '"' + (sel ? ' selected' : '') + '>' + esc(label) + '</option>'; }
  function lastEntryFor(id) {
    var best = null, at = -1;
    S.workouts.forEach(function (x) { if (x.startedAt >= at) x.entries.forEach(function (e) { if (e.exerciseId === id && e.sets.length) { best = e; at = x.startedAt; } }); });
    return best;
  }
  function prevText(last, si, mode) {
    var p = last && (last.sets[si] || last.sets[last.sets.length - 1]);
    if (!p) return '—';
    if (mode === 'time') return p.seconds ? p.seconds + ' s' : '—';
    return p.weightKg || p.reps ? w(p.weightKg) + ' × ' + p.reps : '—';
  }
  function num(v, min, max, int) { var n = parseFloat(String(v).replace(',', '.')); if (!isFinite(n)) n = 0; n = Math.min(max, Math.max(min, n)); return int ? Math.floor(n) : n; }
  function groupLetter(a, ei) {
    var id = a.entries[ei].supersetId, seen = [], i;
    for (i = 0; i < a.entries.length; i++) { var g = a.entries[i].supersetId; if (g && seen.indexOf(g) === -1) seen.push(g); }
    return String.fromCharCode(65 + seen.indexOf(id) % 26);
  }

  // ---------- navigation ----------
  function renderNav() {
    $nav.innerHTML = VIEWS.map(function (v) {
      var cur = ui.view === v[0] && !ui.picker;
      return '<button type="button" data-act="nav" data-view="' + v[0] + '"' + (cur ? ' aria-current="page"' : '') + '>' + esc(t(v[1])) + (v[0] === 'workout' && S && S.active ? '<span class="sr-only"> (' + esc(t('workoutInProgress')) + ')</span><span class="fx-dot" aria-hidden="true"></span>' : '') + '</button>';
    }).join('');
  }

  // ---------- workout tab ----------
  function viewWorkout() {
    if (ui.summary) return viewSummary();
    if (S.active) return viewActive();
    var routines = S.routines.map(function (r) {
      return '<li><span><strong>' + esc(r.name) + '</strong> <span class="muted">' + esc(t('exercisesCount', { n: r.items.length })) + '</span></span>' + btn('start', t('startFromRoutine', { name: r.name }), '', { id: r.id }) + '</li>';
    }).join('');
    return '<h1 id="h-main" tabindex="-1">' + esc(t('navWorkout')) + '</h1><p class="muted">' + esc(t('noActive')) + '</p><div class="fx-row">' + btn('start', t('startEmpty'), '', { id: '' }) + '</div>' +
      '<section class="fx-card" aria-labelledby="h-rt"><h2 id="h-rt">' + esc(t('routines')) + '</h2>' + (routines ? '<ul class="fx-list">' + routines + '</ul>' : '<p class="muted">' + esc(t('noRoutines')) + '</p>') + '</section>';
  }

  function restBar(a) {
    var rt = a.restTimer; if (!rt) return '';
    var ent = a.entries[rt.entryIndex];
    return '<div class="fx-rest" role="group" aria-label="' + esc(t('restTimer')) + '"><span class="muted">' + esc(ent ? exName(ent.exerciseId) : t('restTimer')) + '</span> <span class="fx-clock" role="timer" aria-live="off" data-rest>' + esc(timer.format(timer.remainingMs(rt, Date.now()))) + '</span>' +
      btn('rest-adj', t('minus15'), 'secondary', { d: -15 }, t('minus15Label')) + btn('rest-adj', t('plus15'), 'secondary', { d: 15 }, t('plus15Label')) + btn('rest-skip', t('skipRest'), 'secondary') + '</div>';
  }

  function setRow(a, e, ei, s, si, last) {
    var n = si + 1, mode = session.modeOf(e), key = ei + '-' + si, ty = s.type, short = TYPE_SHORT[ty] || String(n);
    var inputs;
    if (mode === 'time') {
      inputs = '<input class="fx-num" type="number" inputmode="numeric" min="0" max="86400" step="1" data-k="secs" data-ei="' + ei + '" data-si="' + si + '" value="' + (s.seconds || '') + '" aria-label="' + esc(t('timeSecs') + ', ' + t('setN', { n: n })) + '">';
    } else {
      inputs = '<input class="fx-num" type="number" inputmode="decimal" min="0" step="any" data-k="weight" data-ei="' + ei + '" data-si="' + si + '" value="' + (s.weightKg ? units.fromKg(s.weightKg, unit()) : '') + '" aria-label="' + esc(t('weight', { unit: unit() }) + ', ' + t('setN', { n: n })) + '">' +
        '<span aria-hidden="true">×</span><input class="fx-num" type="number" inputmode="numeric" min="0" step="1" data-k="reps" data-ei="' + ei + '" data-si="' + si + '" value="' + (s.reps || '') + '" aria-label="' + esc(t('reps') + ', ' + t('setN', { n: n })) + '">';
    }
    return '<tr' + (s.done ? ' class="done"' : '') + '><td>' + btn('cycle-type', short, 'secondary fx-type', { ei: ei, si: si }, t('setN', { n: n }) + ', ' + t(TYPE_KEYS[ty]) + '. ' + t('changeType')) + '</td>' +
      '<td class="muted">' + esc(prevText(last, si, mode)) + '</td><td><div class="fx-inputs">' + inputs + '</div></td>' +
      '<td><label class="fx-check"><input type="checkbox" data-k="done" data-ei="' + ei + '" data-si="' + si + '" id="dn-' + key + '"' + (s.done ? ' checked' : '') + ' aria-label="' + esc(t('markDone', { n: n })) + '"></label></td>' +
      '<td>' + btn('rm-set', '−', 'secondary', { ei: ei, si: si }, t('removeSet', { n: n })) + '</td></tr>';
  }

  function viewActive() {
    var a = S.active, html = '<h1 id="h-active" tabindex="-1">' + esc(t('workoutInProgress')) + '</h1>' +
      '<p class="muted"><span>' + esc(t('elapsed')) + ' </span><span data-elapsed>' + esc(fmtClock(Date.now() - a.startedAt)) + '</span></p>' +
      '<label class="fx-field"><span>' + esc(t('workoutName')) + '</span><input type="text" maxlength="100" data-k="wname" value="' + esc(a.name) + '"></label>' +
      '<label class="fx-field"><span>' + esc(t('workoutNote')) + '</span><input type="text" maxlength="500" data-k="wnote" value="' + esc(a.note || '') + '"></label>' + restBar(a);
    a.entries.forEach(function (e, ei) {
      var name = exName(e.exerciseId), mode = session.modeOf(e), last = lastEntryFor(e.exerciseId), linked = !!e.supersetId, linkNext = session.isLinkedToNext(a, ei);
      html += '<article class="fx-card' + (linked ? ' fx-ss' : '') + '" aria-labelledby="en-' + ei + '"><div class="fx-row between"><h2 id="en-' + ei + '">' + esc(name) + '</h2>' + btn('rm-entry', '✕', 'secondary danger', { ei: ei }, t('removeExercise', { name: name })) + '</div>';
      if (linked) html += '<p class="fx-tag">' + esc(t('supersetN', { g: groupLetter(a, ei) })) + '</p>';
      html += '<div class="fx-row"><label class="fx-field"><span>' + esc(t('exerciseNote')) + '</span><input type="text" maxlength="500" data-k="enote" data-ei="' + ei + '" value="' + esc(e.note || '') + '" aria-label="' + esc(t('exerciseNoteFor', { name: name })) + '"></label>' +
        '<label class="fx-field"><span>' + esc(t('restSecondsFor')) + '</span><input class="fx-num" type="number" inputmode="numeric" min="0" max="3600" step="5" data-k="erest" data-ei="' + ei + '" value="' + session.restFor(S, e) + '" aria-label="' + esc(t('restFor', { name: name })) + '"></label>' +
        '<label class="fx-field"><span>' + esc(t('trackBy')) + '</span><select data-k="emode" data-ei="' + ei + '" aria-label="' + esc(t('trackByFor', { name: name })) + '">' + opt('reps', t('trackReps'), mode === 'reps') + opt('time', t('trackTime'), mode === 'time') + '</select></label></div>';
      html += '<table class="fx-sets"><caption class="sr-only">' + esc(name) + '</caption><thead><tr><th scope="col">' + esc(t('sets')) + '</th><th scope="col">' + esc(t('previous')) + '</th><th scope="col">' + esc(mode === 'time' ? t('timeSecs') : t('weightReps', { unit: unit() })) + '</th><th scope="col">' + esc(t('done')) + '</th><th scope="col"><span class="sr-only">' + esc(t('delete')) + '</span></th></tr></thead><tbody>';
      e.sets.forEach(function (s, si) { html += setRow(a, e, ei, s, si, last); });
      html += '</tbody></table><div class="fx-row">' + btn('add-set', t('addSet'), 'secondary', { ei: ei }, t('addSetTo', { name: name }));
      if (ei < a.entries.length - 1) html += btn('link-next', linkNext ? t('unlinkNext') : t('linkNext'), 'secondary', { ei: ei }, (linkNext ? t('unlinkNextFor', { name: name }) : t('linkNextFor', { name: name })));
      html += '</div></article>';
    });
    return html + '<div class="fx-row">' + btn('pick-workout', t('addExercise'), 'secondary') + btn('finish', t('finish'), '') + btn('discard', t('discard'), 'secondary danger') + '</div>';
  }

  function viewSummary() {
    var s = ui.summary, w0 = s.workout, kinds = { heaviest: 'prHeaviest', e1rm: 'prE1rm', reps: 'prReps', volume: 'prVolume' };
    var list = s.prs.map(function (p) { return '<li><span>' + esc(exName(p.exerciseId)) + '</span><span class="fx-pr">' + esc(t('newPr', { kinds: p.kinds.map(function (k) { return t(kinds[k]); }).join(', ') })) + '</span></li>'; }).join('');
    return '<h1 id="h-sum" tabindex="-1">' + esc(t('workoutComplete')) + ': ' + esc(w0.name) + '</h1><dl class="fx-stats"><div><dt>' + esc(t('duration')) + '</dt><dd>' + esc(fmtDur(w0.endedAt - w0.startedAt)) + '</dd></div><div><dt>' + esc(t('volume')) + '</dt><dd>' + esc(vol(stats.workoutVolume(w0))) + '</dd></div><div><dt>' + esc(t('sets')) + '</dt><dd>' + stats.workoutSetCount(w0) + '</dd></div><div><dt>' + esc(t('newPrs')) + '</dt><dd>' + s.prs.length + '</dd></div></dl>' +
      (list ? '<ul class="fx-list">' + list + '</ul>' : '<p class="muted">' + esc(t('noNewPrs')) + '</p>') + '<div class="fx-row">' + btn('dismiss-summary', t('close'), '') + btn('save-as-routine', t('saveAsRoutine'), 'secondary') + '</div>';
  }

  // ---------- picker and exercises ----------
  function exerciseFilters() {
    return '<div class="fx-row"><label class="fx-field"><span>' + esc(t('searchExercises')) + '</span><input type="search" data-k="search" value="' + esc(ui.search) + '" id="f-search"></label>' +
      '<label class="fx-field"><span>' + esc(t('muscle')) + '</span><select data-k="muscle" id="f-muscle">' + opt('', t('allMuscles'), !ui.muscle) + ex.MUSCLES.map(function (m) { return opt(m, m, ui.muscle === m); }).join('') + '</select></label></div>';
  }
  function customForm() {
    return '<section class="fx-card" aria-labelledby="h-new"><h2 id="h-new">' + esc(t('newExercise')) + '</h2><form id="custom-form"><label class="fx-field"><span>' + esc(t('exerciseName')) + '</span><input type="text" required maxlength="100" name="name"></label>' +
      '<label class="fx-field"><span>' + esc(t('muscle')) + '</span><select name="muscle">' + ex.MUSCLES.map(function (m) { return opt(m, m, false); }).join('') + '</select></label>' +
      '<label class="fx-field"><span>' + esc(t('equipment')) + '</span><select name="equipment">' + ex.EQUIPMENT.map(function (m) { return opt(m, m, false); }).join('') + '</select></label>' +
      '<button type="submit">' + esc(t('saveExercise')) + '</button></form></section>';
  }
  function tags(e) { return '<span class="fx-tag">' + esc(e.muscle) + '</span> <span class="fx-tag">' + esc(e.equipment) + '</span>' + (e.custom ? ' <span class="fx-tag">' + esc(t('custom')) + '</span>' : ''); }
  function viewPicker() {
    var list = ex.search(ex.all(S.customExercises), ui.search, ui.muscle);
    return '<h1 id="h-main" tabindex="-1">' + esc(t('addExercise')) + '</h1>' + exerciseFilters() + '<ul class="fx-list">' + list.map(function (e) {
      return '<li><span>' + esc(e.name) + ' ' + tags(e) + '</span>' + btn('choose', t('pick'), '', { id: e.id }, t('pick') + ' ' + e.name) + '</li>';
    }).join('') + '</ul><p>' + btn('cancel-pick', t('cancel'), 'secondary') + '</p>' + customForm();
  }
  function viewExercises() {
    if (ui.exerciseDetail) return exerciseDetail(ui.exerciseDetail);
    var list = ex.search(ex.all(S.customExercises), ui.search, ui.muscle);
    return '<h1 id="h-main" tabindex="-1">' + esc(t('exercises')) + '</h1>' + exerciseFilters() + '<ul class="fx-list">' + list.map(function (e) {
      return '<li><span>' + esc(e.name) + ' ' + tags(e) + '</span>' + btn('ex-detail', t('exerciseStats'), 'secondary', { id: e.id }, t('exerciseStats') + ': ' + e.name) + '</li>';
    }).join('') + '</ul>' + customForm();
  }
  function recordsDl(id) {
    var rec = stats.records(S.workouts, id);
    if (!rec.heaviest) return null;
    var best = null; Object.keys(rec.repsAtWeight).forEach(function (k) { var r = rec.repsAtWeight[k].reps; if (!best || r > best.reps) best = { reps: r, kg: +k }; });
    return '<dl class="fx-stats"><div><dt>' + esc(t('heaviest')) + '</dt><dd>' + esc(w(rec.heaviest.weightKg)) + ' × ' + rec.heaviest.reps + '</dd></div><div><dt>' + esc(t('bestE1rm')) + '</dt><dd>' + esc(w(rec.bestE1rm.e1rm)) + '</dd></div><div><dt>' + esc(t('mostReps')) + '</dt><dd>' + best.reps + ' @ ' + esc(w(best.kg)) + '</dd></div><div><dt>' + esc(t('bestVolume')) + '</dt><dd>' + esc(vol(rec.bestVolume.volume)) + '</dd></div></dl>';
  }
  function exerciseDetail(id) {
    var sess = stats.exerciseSessions(S.workouts, id), dl = recordsDl(id);
    var html = '<h1 id="h-exd" tabindex="-1">' + esc(exName(id)) + '</h1><p>' + btn('ex-back', t('back'), 'secondary') + '</p>';
    if (!dl) return html + '<p class="muted">' + esc(t('noData')) + '</p>';
    html += dl;
    if (sess.length >= 2) {
      html += '<figure class="fx-fig">' + WK.charts.chart(sess.map(function (x) { return { x: x.date, y: units.fromKg(x.bestE1rm, unit()), label: fmtDate(x.date) + ': ' + w(x.bestE1rm), tick: fmtShort(x.date) }; }), { idPrefix: 'c1', title: t('e1rmOverTime') + ' (' + unit() + ')', desc: sess.length + ' ' + t('sessions') }) + '<figcaption>' + esc(t('e1rmOverTime')) + ' (' + unit() + ')</figcaption></figure>';
    } else html += '<p class="muted">' + esc(t('chartNeedsTwo')) + '</p>';
    return html + '<h2>' + esc(t('history')) + '</h2><ul class="fx-list">' + sess.slice().reverse().slice(0, 20).map(function (x) {
      return '<li><span>' + esc(fmtDate(x.date)) + '</span><span>' + esc(w(x.bestSet.weightKg)) + ' × ' + x.bestSet.reps + ' · e1RM ' + esc(w(x.bestE1rm)) + ' · ' + esc(vol(x.volume)) + '</span></li>';
    }).join('') + '</ul>';
  }

  // ---------- routines ----------
  function viewRoutines() {
    if (ui.routine) return viewRoutineEdit();
    return '<h1 id="h-main" tabindex="-1">' + esc(t('routines')) + '</h1><p>' + btn('new-routine', t('newRoutine'), '') + '</p>' +
      (S.routines.length ? '<ul class="fx-list">' + S.routines.map(function (r) {
        return '<li><span><strong>' + esc(r.name) + '</strong> <span class="muted">' + esc(t('exercisesCount', { n: r.items.length })) + '</span></span><span class="fx-row">' +
          btn('start', t('start'), '', { id: r.id }, t('startFromRoutine', { name: r.name })) + btn('edit-routine', t('edit'), 'secondary', { id: r.id }, t('editRoutine') + ': ' + r.name) +
          btn('dup-routine', t('duplicate'), 'secondary', { id: r.id }, t('duplicate') + ': ' + r.name) + btn('del-routine', t('delete'), 'secondary danger', { id: r.id }, t('deleteRoutine') + ': ' + r.name) + '</span></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('noRoutines')) + '</p>');
  }
  function viewRoutineEdit() {
    var r = ui.routine;
    return '<h1 id="h-main" tabindex="-1">' + esc(r.isNew ? t('newRoutine') : t('editRoutine')) + '</h1><label class="fx-field"><span>' + esc(t('routineName')) + '</span><input type="text" maxlength="100" data-k="rname" id="rname" value="' + esc(r.name) + '"></label>' +
      '<ul class="fx-list">' + r.items.map(function (it, i) {
        var name = exName(it.exerciseId);
        return '<li><span id="ri-' + i + '"><strong>' + esc(name) + '</strong></span><span class="fx-row"><label>' + esc(t('targetSets')) + ' <input class="fx-num" type="number" min="1" max="20" step="1" data-k="rtarget" data-i="' + i + '" value="' + it.targetSets + '" aria-label="' + esc(t('targetSets') + ': ' + name) + '"></label>' +
          btn('r-up', '↑', 'secondary', { i: i }, t('moveUp', { name: name })) + btn('r-down', '↓', 'secondary', { i: i }, t('moveDown', { name: name })) + btn('r-rm', '✕', 'secondary danger', { i: i }, t('removeExercise', { name: name })) + '</span></li>';
      }).join('') + '</ul><div class="fx-row">' + btn('pick-routine', t('addExercise'), 'secondary') + btn('save-routine', t('saveRoutine'), '') + (r.isNew ? '' : btn('delete-routine', t('deleteRoutine'), 'secondary danger')) + btn('cancel-routine', t('cancel'), 'secondary') + '</div>';
  }

  // ---------- history ----------
  function viewHistory() {
    if (ui.detailWorkout) {
      var wk = S.workouts.filter(function (x) { return x.id === ui.detailWorkout; })[0];
      if (wk) {
        var prior = S.workouts.filter(function (x) { return x.startedAt < wk.startedAt; }), prs = stats.detectPRs(prior, wk);
        return '<h1 id="h-wd" tabindex="-1">' + esc(wk.name) + '</h1><p class="muted">' + esc(fmtDate(wk.startedAt)) + ' · ' + esc(fmtDur(wk.endedAt - wk.startedAt)) + ' · ' + esc(vol(stats.workoutVolume(wk))) + '</p>' + (wk.note ? '<p>' + esc(wk.note) + '</p>' : '') +
          wk.entries.map(function (e) {
            return '<section class="fx-card" aria-label="' + esc(exName(e.exerciseId)) + '"><h2>' + esc(exName(e.exerciseId)) + '</h2>' + (e.supersetId ? '<p class="fx-tag">' + esc(t('superset')) + '</p>' : '') + (e.note ? '<p class="muted">' + esc(e.note) + '</p>' : '') + '<ol>' + e.sets.map(function (s, si) {
              var pr = prs.filter(function (p) { return p.exerciseId === e.exerciseId && p.setIndex === si; })[0];
              return '<li>' + esc(session.modeOf(e) === 'time' ? (s.seconds || 0) + ' s' : w(s.weightKg) + ' × ' + s.reps) + ' <span class="fx-tag">' + esc(t(TYPE_KEYS[s.type])) + '</span>' + (pr ? ' <span class="fx-pr">' + esc(t('newPr', { kinds: pr.kinds.join(', ') })) + '</span>' : '') + '</li>';
            }).join('') + '</ol></section>';
          }).join('') + '<div class="fx-row">' + btn('hist-back', t('back'), 'secondary') + btn('delete-workout', t('delete'), 'secondary danger', { id: wk.id }) + '</div>';
      }
    }
    var tabs = ['workouts', 'records', 'volume'].map(function (k) { return '<button type="button" class="secondary" data-act="htab" data-tab="' + k + '" aria-pressed="' + (ui.histTab === k) + '">' + esc(t('tab_' + k)) + '</button>'; }).join('');
    var html = '<h1 id="h-main" tabindex="-1">' + esc(t('history')) + '</h1><div class="fx-row" role="group" aria-label="' + esc(t('historyView')) + '">' + tabs + '</div>';
    if (ui.histTab === 'records') return html + viewRecords();
    if (ui.histTab === 'volume') return html + viewVolume();
    var groups = session.groupByWeek(S.workouts);
    if (!groups.length) return html + '<p class="muted">' + esc(t('noHistory')) + '</p>';
    return html + groups.map(function (g, gi) {
      return '<section class="fx-card" aria-labelledby="wk-' + gi + '"><h2 id="wk-' + gi + '">' + esc(t('weekOf', { date: fmtShort(g.weekStart) })) + '</h2><p class="muted">' + esc(t('weekSummary', { n: g.workouts.length, volume: vol(g.volume), sets: g.sets })) + '</p><ul class="fx-list">' + g.workouts.map(function (x) {
        return '<li><span><strong>' + esc(x.name) + '</strong> <span class="muted">' + esc(fmtDate(x.startedAt)) + ' · ' + esc(vol(stats.workoutVolume(x))) + '</span></span>' + btn('open-workout', t('open'), 'secondary', { id: x.id }, t('open') + ': ' + x.name + ' ' + fmtDate(x.startedAt)) + '</li>';
      }).join('') + '</ul></section>';
    }).join('');
  }
  function viewRecords() {
    var logged = {}; S.workouts.forEach(function (x) { x.entries.forEach(function (e) { logged[e.exerciseId] = true; }); });
    var ids = Object.keys(logged).sort(function (a, b) { return exName(a).localeCompare(exName(b)); });
    if (!ids.length) return '<p class="muted">' + esc(t('noData')) + '</p>';
    return ids.map(function (id) { var dl = recordsDl(id); return dl ? '<section class="fx-card" aria-label="' + esc(exName(id)) + '"><h2>' + esc(exName(id)) + '</h2>' + dl + '<p>' + btn('ex-detail', t('exerciseStats'), 'secondary', { id: id }, t('exerciseStats') + ': ' + exName(id)) + '</p></section>' : ''; }).join('');
  }
  function viewVolume() {
    var data = session.muscleWeekly(S.workouts, S.customExercises, ui.vmuscle, 8), label = ui.vmuscle || t('allMuscles');
    var html = '<label class="fx-field"><span>' + esc(t('muscle')) + '</span><select data-k="vmuscle" id="f-vmuscle">' + opt('', t('allMuscles'), !ui.vmuscle) + ex.MUSCLES.map(function (m) { return opt(m, m, ui.vmuscle === m); }).join('') + '</select></label>';
    if (!data.length) return html + '<p class="muted">' + esc(t('noHistory')) + '</p>';
    html += '<figure class="fx-fig">' + WK.charts.chart(data.map(function (o) { return { x: o.weekStart, y: Math.round(units.fromKg(o.kg, unit())), label: fmtShort(o.weekStart) + ': ' + vol(o.kg), tick: fmtShort(o.weekStart) }; }), { idPrefix: 'v1', bars: true, title: t('weeklyVolumeFor', { muscle: label }) + ' (' + unit() + ')', desc: data.map(function (o) { return fmtShort(o.weekStart) + ' ' + vol(o.kg); }).join('; ') }) + '<figcaption>' + esc(t('weeklyVolumeFor', { muscle: label })) + ' (' + unit() + ')</figcaption></figure>';
    var br = session.muscleBreakdown(S.workouts, S.customExercises, data[data.length - 1].weekStart), max = br.length ? br[0].kg : 1;
    return html + '<section class="fx-card" aria-labelledby="h-br"><h2 id="h-br">' + esc(t('latestWeekByMuscle')) + '</h2><ul class="fx-list">' + (br.length ? br.map(function (b) {
      return '<li><span>' + esc(b.muscle) + '</span><span><progress max="100" value="' + Math.round(b.kg / max * 100) + '" aria-label="' + esc(b.muscle + ' ' + vol(b.kg)) + '"></progress> ' + esc(vol(b.kg)) + '</span></li>';
    }).join('') : '<li class="muted">' + esc(t('noData')) + '</li>') + '</ul></section>';
  }

  // ---------- settings (workout part; the blocker markup is static in index.html) ----------
  function viewSettingsExtra() {
    var bks = store.listBackups();
    return '<section class="fx-card" aria-labelledby="h-wset"><h2 id="h-wset" tabindex="-1">' + esc(t('workoutSettings')) + '</h2><p class="muted">' + esc(t('savedLocal')) + '</p>' +
      '<label class="fx-field"><span>' + esc(t('units')) + '</span><select data-k="unit">' + opt('kg', 'kg', unit() === 'kg') + opt('lb', 'lb', unit() === 'lb') + '</select></label>' +
      '<label class="fx-field"><span>' + esc(t('defaultRest')) + '</span><input class="fx-num" type="number" min="0" max="3600" step="5" data-k="restSeconds" value="' + S.settings.restSeconds + '"></label>' +
      '<h3>' + esc(t('backup')) + '</h3><div class="fx-row">' + btn('export-json', t('exportJson'), 'secondary') + btn('copy-json', t('copyJson'), 'secondary') + btn('export-csv', t('exportCsv'), 'secondary') + '</div>' +
      '<label class="fx-field"><span>' + esc(t('importFile')) + '</span><input type="file" accept="application/json,.json" id="import-file"></label>' +
      '<label class="fx-field"><span>' + esc(t('importPaste')) + '</span><textarea id="import-text" rows="3" data-k="importText">' + esc(ui.importText) + '</textarea></label>' +
      '<fieldset class="fx-row"><legend class="sr-only">' + esc(t('importMode')) + '</legend><label class="fx-check-row"><input type="radio" name="imode" value="merge" checked> ' + esc(t('importMerge')) + '</label><label class="fx-check-row"><input type="radio" name="imode" value="replace"> ' + esc(t('importReplace')) + '</label></fieldset>' +
      '<div class="fx-row">' + btn('import-text', t('importPasteGo'), 'secondary') + '</div>' +
      (bks.length ? '<h3>' + esc(t('savedCopies')) + '</h3><ul class="fx-list">' + bks.map(function (k) { return '<li><span class="muted">' + esc(k.replace('liftlog.', '')) + '</span>' + btn('restore-backup', t('restore'), 'secondary', { key: k }, t('restore') + ' ' + k.replace('liftlog.', '')) + '</li>'; }).join('') + '</ul>' : '') + '</section>';
  }
  function viewError() {
    var bks = store.listBackups();
    return '<h1 id="h-main" tabindex="-1">' + esc(t('navWorkout')) + '</h1><p class="fx-banner err" role="alert">' + esc(t('storageProblem', { reason: loadError.reason })) + '</p><div class="fx-row">' +
      btn('export-raw', t('downloadRaw'), '') + btn('retry-load', t('retry'), 'secondary') + (bks.length ? btn('restore-backup', t('restoreLatest'), 'secondary', { key: bks[0] }) : '') + btn('start-fresh', t('startFresh'), 'secondary danger') + '</div><p class="muted">' + esc(t('startFreshNote')) + '</p>';
  }

  // ---------- in-page confirm (WebView's window.confirm is not guaranteed to show) ----------
  function setInert(on) { [$main, $nav, $settingsView].forEach(function (el) { if (!el) return; if (on) el.setAttribute('inert', ''); else if (el.removeAttribute) el.removeAttribute('inert'); }); }
  function renderDialog() {
    var c = ui.confirm;
    if (!c) { $dialog.hidden = true; $dialog.innerHTML = ''; setInert(false); return; }
    $dialog.hidden = false;
    $dialog.innerHTML = '<div class="fx-dialog" role="alertdialog" aria-modal="true" aria-labelledby="fx-dlg-msg"><p id="fx-dlg-msg">' + esc(c.msg) + '</p><div class="fx-row">' + btn('confirm-yes', c.label || t('yes'), c.danger ? 'secondary danger' : '', {}) + btn('confirm-no', t('cancel'), 'secondary') + '</div></div>';
    setInert(true);
  }
  function ask(msg, action, label, danger) { ui.confirm = { msg: msg, action: action, label: label, danger: danger !== false }; ui.focus = '[data-act="confirm-no"]'; }

  // ---------- render ----------
  function render() {
    renderNav();
    var f = document.activeElement, fk = f && f.id ? f.id : null;
    var fdata = f && f.dataset && f.dataset.k && f.dataset.ei !== undefined ? { k: f.dataset.k, ei: f.dataset.ei, si: f.dataset.si } : null;
    var showSettings = ui.view === 'settings' && !ui.picker;
    $settingsView.hidden = !showSettings; $main.hidden = showSettings;
    if (showSettings) { $settings.innerHTML = S ? viewSettingsExtra() : ''; }
    else if (!S) $main.innerHTML = viewError();
    else if (ui.picker) $main.innerHTML = viewPicker();
    else {
      $main.innerHTML = ({ workout: viewWorkout, routines: viewRoutines, history: viewHistory, exercises: viewExercises })[ui.view]();
      if (S.active && ui.view !== 'workout') $main.innerHTML = '<p class="fx-resume">' + btn('nav', t('resumeWorkout'), 'secondary', { view: 'workout' }) + '</p>' + $main.innerHTML;
    }
    renderDialog();
    var scope = ui.confirm ? $dialog : (showSettings ? $settingsView : $main);
    var target = ui.focus ? scope.querySelector(ui.focus) : (fk ? document.getElementById(fk) : null);
    if (!target && fdata && !ui.focus) target = $main.querySelector('[data-k="' + fdata.k + '"][data-ei="' + fdata.ei + '"][data-si="' + fdata.si + '"]');
    if (target && target.focus) { target.focus(); if (target.setSelectionRange && /text|search/.test(target.type || '')) { try { var l = target.value.length; target.setSelectionRange(l, l); } catch (e) { /* not selectable */ } } }
    ui.focus = null;
    startTicker(); syncNative();
  }

  // ---------- timers: display from wall-clock timestamps; announce only start, 10 s left, and finish ----------
  var tickHandle = null, ann = { at: null, ten: false, done: false };
  function startRestAnnounce(secs) { ann = { at: S.active.restTimer.startedAt, ten: secs <= 10, done: false }; announce(t('restStarted', { time: secs >= 60 ? Math.floor(secs / 60) + ' min' + (secs % 60 ? ' ' + secs % 60 + ' s' : '') : secs + ' s' })); }
  function startTicker() {
    if (tickHandle) { clearTimeout(tickHandle); tickHandle = null; }
    if (!S || !S.active) return;
    (function tick() {
      tickHandle = null;
      var a = S && S.active; if (!a) return;
      var now = Date.now(), el = $main.querySelector('[data-elapsed]'); if (el) el.textContent = fmtClock(now - a.startedAt);
      var rt = a.restTimer;
      if (rt) {
        if (ann.at !== rt.startedAt) ann = { at: rt.startedAt, ten: false, done: false };
        var rem = timer.remainingMs(rt, now), rc = $main.querySelector('[data-rest]');
        if (rc) rc.textContent = rem > 0 ? timer.format(rem) : t('restDone');
        if (rem > 10000) { ann.ten = false; ann.done = false; }
        if (rem > 0 && rem <= 10000 && !ann.ten) { ann.ten = true; announce(t('restTenSeconds')); }
        if (rem === 0 && !ann.done) { ann.done = true; announce(t('restDone')); if (navigator.vibrate) { try { navigator.vibrate(200); } catch (e) { /* optional */ } } }
        tickHandle = setTimeout(tick, rem === 0 ? 1000 : (rem > 10000 ? 500 : 250));
        return;
      }
      tickHandle = setTimeout(tick, 1000);
    })();
  }

  // ---------- native bridge (window.Android, Android WebView only; every call is feature-detected) ----------
  // Methods return result JSON {action, ok, reason?}; failures also fire `fitshield:native-result`, which the page
  // shows itself. The page keeps its own in-page announcements: the native rest alert is inexact and is skipped
  // while the app is in the foreground.
  var NATIVE_ACTIONS = ['saveTextFile', 'setWorkoutRest', 'setWorkoutRestText', 'setWorkoutActive'];
  var MAX_REST_AHEAD_MS = 60 * 60 * 1000, MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  var nat = { active: null, rest: null };
  function bridgeHas(method) { var A = window.Android; return !!A && typeof A[method] === 'function'; }
  function native(method, call) {
    if (!bridgeHas(method)) return null;
    var raw, res = null;
    try { raw = call(window.Android); } catch (e) { res = { action: method, ok: false, reason: 'exception' }; }
    if (!res) { try { res = JSON.parse(String(raw)); } catch (e) { res = null; } }
    if (!res || typeof res !== 'object') return null;
    if (res.ok === false) nativeResult(res);
    return res;
  }
  function nativeResult(d) {
    if (!d || typeof d !== 'object' || NATIVE_ACTIONS.indexOf(d.action) === -1) return;
    var kind, msg, key = String(d.reason || '');
    if (d.action === 'saveTextFile') {
      if (d.ok) { kind = 'ok'; msg = t('exportSaved'); }
      else if (d.reason === 'cancelled') { kind = 'ok'; msg = t('exportCancelled'); }
      else { kind = 'err'; msg = t('saveFail_' + key); if (msg === 'saveFail_' + key) msg = t('saveFail_generic'); }
    } else if (!d.ok) { kind = 'err'; msg = t('nativeFail_' + d.action); }
    else return;
    var cls = 'fx-banner ' + kind;
    if ($banner.textContent === msg && $banner.className === cls && !$banner.hidden) return;
    banner(kind, msg); announce(msg);
  }
  function syncNative() {
    if (!S) return;
    var a = S.active, on = !!a;
    if (on !== nat.active) { nat.active = on; native('setWorkoutActive', function (A) { return A.setWorkoutActive(on); }); }
    var rt = a && a.restTimer, end = rt ? timer.endsAt(rt) : 0, now = Date.now();
    if (rt && end <= now) return; // already rang: leave the native alert alone, the page announces it
    if (end - now > MAX_REST_AHEAD_MS) end = 0; // native accepts at most 1 hour ahead
    if (end === nat.rest) return;
    nat.rest = end;
    if (end) {
      var title = t('restNotifTitle'), text = t('restNotifText');
      native('setWorkoutRestText', function (A) { return A.setWorkoutRestText(title, text); });
    }
    native('setWorkoutRest', function (A) { return A.setWorkoutRest(end); });
  }
  if (typeof window.addEventListener === 'function') window.addEventListener('fitshield:native-result', function (e) { nativeResult(e && e.detail); });

  // ---------- downloads / clipboard ----------
  function blobDownload(name, mime, text) {
    var url = URL.createObjectURL(new Blob([text], { type: mime })), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    announce(t('exportStarted'));
  }
  // Native "Save as" when the bridge has it; the result (saved, cancelled, failed) arrives as an event.
  function download(name, mime, text) {
    if (bridgeHas('saveTextFile')) {
      var r = native('saveTextFile', function (A) { return A.saveTextFile(name, mime, text); });
      if (r && r.ok) announce(t('exportStarted'));
      return;
    }
    blobDownload(name, mime, text);
  }
  function stamp() { var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()); }
  function copyText(text) {
    var cb = navigator.clipboard;
    if (!cb || !cb.writeText) { banner('err', t('copyUnavailable')); return; }
    cb.writeText(text).then(function () { banner('ok', t('copied')); announce(t('copied')); }, function () { banner('err', t('copyUnavailable')); });
  }

  // ---------- state helpers ----------
  function leaveWorkoutState() { ui.picker = null; ui.routine = null; ui.detailWorkout = null; ui.exerciseDetail = null; }
  function importApply(text, mode) {
    if (String(text).length > MAX_IMPORT_BYTES) { banner('err', t('importTooLarge')); return; }
    var res = port.parseImport(text);
    if (!res.ok) { banner('err', t('importFail', { reason: res.reason })); return; }
    var run = function () {
      var out = port.applyImport(S, res.state, mode);
      if (!out.ok) { banner('err', t('importFail', { reason: out.reason })); announce(t('importFail', { reason: out.reason })); return; }
      if (!store.snapshot('.pre-import')) { banner('err', t('importFail', { reason: 'could not back up current data' })); return; }
      var before = S; S = out.state;
      if (!save()) { S = before; return; }
      banner('ok', t('importOk', { n: out.added })); announce(t('importOk', { n: out.added })); render();
    };
    if (mode === 'replace') { ask(t('confirmReplace'), run, t('importReplace')); render(); } else run();
  }
  function importFile(input) {
    var file = input.files && input.files[0]; if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) { banner('err', t('importTooLarge')); announce(t('importTooLarge')); try { input.value = ''; } catch (e) { /* read-only in some hosts */ } return; }
    var mode = (document.querySelector('input[name="imode"]:checked') || {}).value || 'merge', reader = new FileReader();
    reader.onerror = function () { banner('err', t('importFail', { reason: 'could not read file' })); };
    reader.onload = function () { var txt = String(reader.result); if (txt.length > MAX_IMPORT_BYTES) { banner('err', t('importTooLarge')); return; } importApply(txt, mode); };
    reader.readAsText(file);
  }

  // ---------- events ----------
  var hasHistory = typeof history !== 'undefined' && history && typeof history.pushState === 'function';
  var histView = null; // the tab the current history entry stands for
  function pushView() { if (hasHistory) { try { history.pushState({ fx: ui.view }, ''); histView = ui.view; } catch (e) { /* not available */ } } }

  document.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-act]'); if (!b) return;
    var act = b.dataset.act, d = b.dataset;
    if (ui.confirm && act !== 'confirm-yes' && act !== 'confirm-no') return;
    if (!S && ['export-raw', 'retry-load', 'start-fresh', 'restore-backup', 'nav'].indexOf(act) === -1) return;
    var a = S && S.active;
    switch (act) {
      case 'confirm-yes': { var c = ui.confirm; ui.confirm = null; if (c && c.action) c.action(); break; }
      case 'confirm-no': ui.confirm = null; break;
      case 'nav':
        ui.view = d.view; leaveWorkoutState(); if (d.view !== 'workout') ui.summary = null;
        ui.focus = d.view === 'workout' ? (a ? '#h-active' : (ui.summary ? '#h-sum' : '#h-main')) : (d.view === 'settings' ? '#h-wset' : '#h-main'); break;
      case 'start':
        if (a) return;
        S.active = models.startWorkout(S, d.id || null, Date.now());
        S.active.entries = S.active.entries.map(function (e) { var ne = session.newEntry(S, e.exerciseId, e.sets.length || 3); return ne; });
        ui.view = 'workout'; ui.summary = null; save(); ui.focus = '#h-active'; announce(t('workoutStarted')); break;
      case 'add-set': {
        var e = a.entries[+d.ei], last = e.sets[e.sets.length - 1], ns = models.makeSet('normal', last ? last.weightKg : 0, last ? last.reps : 0);
        if (session.modeOf(e) === 'time') { ns.seconds = last ? last.seconds || 0 : 0; ns.reps = 0; }
        e.sets.push(ns); save(); ui.focus = '[data-k="' + (session.modeOf(e) === 'time' ? 'secs' : 'weight') + '"][data-ei="' + d.ei + '"][data-si="' + (e.sets.length - 1) + '"]'; break;
      }
      case 'rm-set': a.entries[+d.ei].sets.splice(+d.si, 1); save(); announce(t('setRemoved')); break;
      case 'rm-entry': { var nm = exName(a.entries[+d.ei].exerciseId), idx = +d.ei; ask(t('confirmRemoveExercise', { name: nm }), function () { session.removeEntry(a, idx); save(); render(); }, t('delete')); break; }
      case 'cycle-type': { var set = a.entries[+d.ei].sets[+d.si], order = schema.SET_TYPES; set.type = order[(order.indexOf(set.type) + 1) % order.length]; save(); announce(t('setN', { n: +d.si + 1 }) + ': ' + t(TYPE_KEYS[set.type])); ui.focus = '[data-act="cycle-type"][data-ei="' + d.ei + '"][data-si="' + d.si + '"]'; break; }
      case 'link-next': { var was = session.isLinkedToNext(a, +d.ei); session.toggleLinkNext(a, +d.ei); save(); announce(was ? t('unlinked') : t('linked')); ui.focus = '[data-act="link-next"][data-ei="' + d.ei + '"]'; break; }
      case 'pick-workout': ui.picker = 'workout'; ui.search = ''; ui.muscle = ''; ui.focus = '#f-search'; break;
      case 'pick-routine': ui.picker = 'routine'; ui.search = ''; ui.muscle = ''; ui.focus = '#f-search'; break;
      case 'cancel-pick': ui.picker = null; break;
      case 'choose':
        if (ui.picker === 'workout' && a) a.entries.push(session.newEntry(S, d.id, 3)); else if (ui.picker === 'routine' && ui.routine) ui.routine.items.push({ exerciseId: d.id, targetSets: 3 });
        ui.picker = null; save(); announce(t('added', { name: exName(d.id) })); break;
      case 'rest-skip': if (a) delete a.restTimer; save(); announce(t('restSkipped')); break;
      case 'rest-adj': if (a && a.restTimer) { a.restTimer = Object.assign(timer.adjust(a.restTimer, +d.d * 1000), { entryIndex: a.restTimer.entryIndex }); save(); } break;
      case 'finish': {
        var go = function () {
          var fin = models.finishWorkout(a, Date.now()), prs = stats.detectPRs(S.workouts, fin);
          if (fin.entries.length) S.workouts.push(fin);
          S.active = null; save(); ui.summary = fin.entries.length ? { workout: fin, prs: prs } : null; ui.focus = '#h-sum'; announce(t('workoutFinished')); render();
        };
        if (!stats.workoutSetCount(a)) ask(t('confirmFinishEmpty'), go, t('finish'), false); else go();
        break;
      }
      case 'dismiss-summary': ui.summary = null; ui.focus = '#h-main'; break;
      case 'save-as-routine': if (ui.summary) { S.routines.push(session.routineFromWorkout(ui.summary.workout, ui.summary.workout.name, Date.now())); save(); announce(t('routineSaved')); } break;
      case 'discard': ask(t('confirmDiscard'), function () { S.active = null; save(); announce(t('workoutDiscarded')); render(); }, t('discard')); break;
      case 'new-routine': ui.routine = { isNew: true, id: null, name: '', items: [] }; ui.focus = '#rname'; break;
      case 'edit-routine': { var r = S.routines.filter(function (x) { return x.id === d.id; })[0]; if (!r) return; ui.routine = { isNew: false, id: r.id, name: r.name, items: models.clone(r.items) }; ui.focus = '#rname'; break; }
      case 'dup-routine': { var cp = session.duplicateRoutine(S, d.id, Date.now()); if (cp) { S.routines.push(cp); save(); announce(t('routineDuplicated', { name: cp.name })); } break; }
      case 'del-routine': { var rid = d.id; ask(t('confirmDeleteRoutine'), function () { S.routines = S.routines.filter(function (x) { return x.id !== rid; }); save(); announce(t('routineDeleted')); render(); }, t('delete')); break; }
      case 'r-up': ui.routine.items = models.moveItem(ui.routine.items, +d.i, +d.i - 1); ui.focus = '[data-act="r-up"][data-i="' + Math.max(0, +d.i - 1) + '"]'; break;
      case 'r-down': ui.routine.items = models.moveItem(ui.routine.items, +d.i, +d.i + 1); ui.focus = '[data-act="r-down"][data-i="' + Math.min(ui.routine.items.length - 1, +d.i + 1) + '"]'; break;
      case 'r-rm': ui.routine.items.splice(+d.i, 1); break;
      case 'save-routine': {
        var rt = ui.routine, items = rt.items.map(function (i) { return { exerciseId: i.exerciseId, targetSets: i.targetSets }; });
        if (rt.isNew) S.routines.push(models.makeRoutine(rt.name, items, Date.now()));
        else S.routines = S.routines.map(function (x) { return x.id === rt.id ? { id: x.id, name: models.cleanName(rt.name, 'Routine'), items: items, updatedAt: Date.now() } : x; });
        ui.routine = null; save(); announce(t('routineSaved')); break;
      }
      case 'delete-routine': { var did = ui.routine.id; ask(t('confirmDeleteRoutine'), function () { S.routines = S.routines.filter(function (x) { return x.id !== did; }); ui.routine = null; save(); render(); }, t('delete')); break; }
      case 'cancel-routine': ui.routine = null; break;
      case 'ex-detail': ui.exerciseDetail = d.id; ui.view = 'exercises'; ui.focus = '#h-exd'; break;
      case 'ex-back': ui.exerciseDetail = null; break;
      case 'htab': ui.histTab = d.tab; ui.detailWorkout = null; break;
      case 'open-workout': ui.detailWorkout = d.id; ui.focus = '#h-wd'; break;
      case 'hist-back': ui.detailWorkout = null; break;
      case 'delete-workout': { var wid = d.id; ask(t('confirmDeleteWorkout'), function () { S.workouts = S.workouts.filter(function (x) { return x.id !== wid; }); ui.detailWorkout = null; save(); render(); }, t('delete')); break; }
      case 'export-json': download('fossfit-backup-' + stamp() + '.json', 'application/json', port.exportJson(S, Date.now())); return;
      case 'copy-json': copyText(port.exportJson(S, Date.now())); return;
      case 'export-csv': download('fossfit-sets-' + stamp() + '.csv', 'text/csv', port.exportCsv(S)); return;
      case 'export-raw': download('fossfit-raw-' + stamp() + '.txt', 'text/plain', adapter.getItem(WK.storage.KEY) || ''); return;
      case 'import-text': { var txt = ($('import-text') || {}).value || ui.importText; if (!String(txt).trim()) { banner('err', t('importFail', { reason: 'nothing pasted' })); return; } importApply(String(txt), (document.querySelector('input[name="imode"]:checked') || {}).value || 'merge'); return; }
      case 'restore-backup': { var rr = store.restore(d.key); if (!rr.ok) { banner('err', t('importFail', { reason: rr.reason })); return; } S = rr.state; loadError = null; markSettings(); banner('ok', t('restored')); announce(t('restored')); break; }
      case 'retry-load': boot(); return;
      case 'start-fresh': { var sf = store.startFresh(); if (!sf.ok) { banner('err', t('saveFailed', { reason: sf.reason })); return; } S = sf.state; loadError = null; markSettings(); banner('ok', t('startedFresh')); break; }
      default: return;
    }
    if (ui.view !== histView) pushView(); // exactly one entry per tab change
    render();
  });

  document.addEventListener('change', function (ev) {
    var el = ev.target, k = el.dataset && el.dataset.k;
    if (el.id === 'import-file') return importFile(el);
    if (!k || !S) return;
    var a = S.active, ent = a && el.dataset.ei !== undefined ? a.entries[+el.dataset.ei] : null, set = ent ? ent.sets[+el.dataset.si] : null;
    switch (k) {
      case 'weight': if (set) { set.weightKg = Math.min(2000, units.toKg(num(el.value, 0, 100000, false), unit())); save(); el.value = set.weightKg ? units.fromKg(set.weightKg, unit()) : ''; } break;
      case 'reps': if (set) { set.reps = num(el.value, 0, 1000, true); save(); el.value = set.reps || ''; } break;
      case 'secs': if (set) { set.seconds = num(el.value, 0, 86400, true); save(); el.value = set.seconds || ''; } break;
      case 'done':
        if (set) {
          var r = session.setDone(S, a, +el.dataset.ei, +el.dataset.si, el.checked, Date.now());
          save(); announce(t('markDone', { n: +el.dataset.si + 1 }) + ': ' + (el.checked ? t('yes') : t('no')));
          if (r.rest) startRestAnnounce(r.rest);
          if (r.next && r.next.ei !== +el.dataset.ei) ui.focus = '[data-k="' + (session.modeOf(a.entries[r.next.ei]) === 'time' ? 'secs' : 'weight') + '"][data-ei="' + r.next.ei + '"][data-si="' + r.next.si + '"]';
          render();
        }
        break;
      case 'wname': if (a) { a.name = models.cleanName(el.value, t('untitled')); save(); } break;
      case 'wnote': if (a) { a.note = String(el.value).slice(0, 500); if (!a.note) delete a.note; save(); } break;
      case 'enote': if (ent) { ent.note = String(el.value).slice(0, 500); if (!ent.note) delete ent.note; save(); } break;
      case 'erest': if (ent) { ent.restSeconds = num(el.value, 0, 3600, true); save(); } break;
      case 'emode': if (ent && (el.value === 'reps' || el.value === 'time')) { ent.mode = el.value; ent.sets.forEach(function (s) { if (el.value === 'time' && s.seconds == null) s.seconds = 0; }); save(); ui.focus = '[data-k="emode"][data-ei="' + el.dataset.ei + '"]'; render(); } break;
      case 'rname': if (ui.routine) ui.routine.name = el.value; break;
      case 'rtarget': if (ui.routine) ui.routine.items[+el.dataset.i].targetSets = num(el.value, 1, 20, true) || 1; break;
      case 'unit': if (units.isUnit(el.value)) { S.settings.unit = el.value; save(); ui.focus = '[data-k="unit"]'; render(); } break;
      case 'restSeconds': S.settings.restSeconds = num(el.value, 0, 3600, true); save(); break;
      case 'muscle': ui.muscle = el.value; ui.focus = '#f-muscle'; render(); break;
      case 'vmuscle': ui.vmuscle = el.value; ui.focus = '#f-vmuscle'; render(); break;
    }
  });
  document.addEventListener('input', function (ev) {
    var el = ev.target; if (!el.dataset) return;
    if (el.dataset.k === 'search') { ui.search = el.value; render(); }
    if (el.dataset.k === 'rname' && ui.routine) ui.routine.name = el.value;
    if (el.dataset.k === 'importText') ui.importText = el.value;
  });
  document.addEventListener('submit', function (ev) {
    if (ev.target.id !== 'custom-form') return;
    ev.preventDefault(); if (!S) return;
    var f = ev.target, r = models.addCustomExercise(S, f.elements.name.value, f.elements.muscle.value, f.elements.equipment.value, Date.now());
    if (!r.ok) { banner('err', r.reason); return; }
    S.customExercises.push(r.exercise); save(); banner('ok', t('added', { name: r.exercise.name })); render();
  });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && ui.confirm) { ui.confirm = null; render(); } });

  // Android hardware back: native goBack walks history, so each tab change is one entry and popstate restores that tab.
  if (hasHistory && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', function (ev) {
      if (!S) return;
      if (ui.confirm) { ui.confirm = null; pushView(); render(); return; } // Back closes the dialog, stays on the tab
      var v = ev && ev.state && ev.state.fx, ok = VIEWS.some(function (x) { return x[0] === v; });
      ui.view = ok ? v : 'workout'; histView = ui.view; leaveWorkoutState(); if (ui.view !== 'workout') ui.summary = null;
      render();
    });
  }

  // ---------- boot ----------
  function boot() {
    var loaded = store.load();
    if (loaded.ok) {
      S = loaded.state; loadError = null; markSettings();
      if (loaded.dropped && loaded.dropped.length) banner('err', t('droppedRecords', { n: loaded.dropped.length }));
      else if (loaded.migrated) banner('ok', t('migrated'));
    } else { S = null; loadError = loaded; banner('err', t('storageProblem', { reason: loaded.reason })); }
    if (S && S.active && S.active.restTimer && timer.isStale(S.active.restTimer, Date.now())) { delete S.active.restTimer; save(); }
    var st = hasHistory && history.state && history.state.fx;
    if (VIEWS.some(function (x) { return x[0] === st; })) ui.view = st; // reload keeps the tab; history is not extended
    if (S && S.active) ui.view = 'workout';
    if (hasHistory && typeof history.replaceState === 'function') { try { history.replaceState({ fx: ui.view }, ''); histView = ui.view; } catch (e) { /* not available */ } }
    render();
  }
  // Another window changed the stored data. With no workout running here, reload it; with one running, say so and let the
  // next save merge (save() resolves the conflict without discarding either side's workout).
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('storage', function (ev) {
      if (!S || (ev && ev.key && ev.key !== WK.storage.KEY)) return;
      if (S.active) { banner('ok', t('updatedElsewhere')); announce(t('updatedElsewhere')); return; }
      var l = store.load();
      if (l.ok) { S = l.state; markSettings(); banner('ok', t('updatedElsewhere')); render(); }
    });
  }
  api.state = function () { return S; };
  boot();
})();
