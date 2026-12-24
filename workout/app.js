/* Lift Log prototype UI. Plain JS, no dependencies, no network. All logic lives in lib/*.js;
   this file only renders state to HTML and routes events. All text goes through WK.i18n.t and esc(). */
(function () {
  'use strict';
  var WK = window.WK, t = WK.i18n.t, esc = WK.charts.esc, units = WK.units, stats = WK.stats, timer = WK.timer, models = WK.models, ex = WK.exercises, port = WK.portability;

  var adapter;
  try { adapter = WK.storage.webStorageAdapter(window.localStorage); window.localStorage.getItem('liftlog.probe'); }
  catch (e) { adapter = WK.storage.memoryAdapter(); }
  var store = WK.storage.createStore(adapter);

  var S = null;            // the data state; null when storage could not be read (read-only error mode)
  var loadError = null;
  var ui = { view: 'workout', picker: null, routine: null, detailWorkout: null, exerciseDetail: null, search: '', muscle: '', progressEx: '', summary: null, focus: null };
  var $main = document.getElementById('main'), $nav = document.getElementById('nav'), $status = document.getElementById('status'), $banner = document.getElementById('banner');

  var VIEWS = [['workout', 'navWorkout'], ['routines', 'navRoutines'], ['exercises', 'navExercises'], ['history', 'navHistory'], ['progress', 'navProgress'], ['settings', 'navSettings']];

  // ---------- helpers ----------
  function announce(msg) { $status.textContent = ''; setTimeout(function () { $status.textContent = msg; }, 30); }
  function banner(kind, msg) { $banner.hidden = !msg; $banner.className = 'banner ' + kind; $banner.textContent = msg || ''; $banner.setAttribute('role', kind === 'err' ? 'alert' : 'status'); }
  function unit() { return S.settings.unit; }
  function exMap() { return ex.byId(S.customExercises); }
  function exName(id) { var e = exMap()[id]; return e ? e.name : id; }
  function fmtDate(ts) { return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  function fmtDur(ms) { var m = Math.round(ms / 60000); return m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min'; }
  function w(kg) { return units.format(kg, unit()); }
  function vol(kg) { return Math.round(units.fromKg(kg, unit())).toLocaleString() + ' ' + unit(); }
  function save() {
    if (!S) return;
    var r = store.save(S);
    if (!r.ok) banner('err', t('saveFailed', { reason: r.reason })); else if (!$banner.hidden && $banner.className.indexOf('err') !== -1) banner('', '');
  }
  function btn(act, label, cls, data, aria) {
    var d = ''; Object.keys(data || {}).forEach(function (k) { d += ' data-' + k + '="' + esc(data[k]) + '"'; });
    return '<button type="button" class="btn ' + (cls || '') + '" data-act="' + act + '"' + d + (aria ? ' aria-label="' + esc(aria) + '"' : '') + '>' + esc(label) + '</button>';
  }
  function opt(v, label, sel) { return '<option value="' + esc(v) + '"' + (sel ? ' selected' : '') + '>' + esc(label) + '</option>'; }
  var TYPE_KEYS = { normal: 'typeNormal', warmup: 'typeWarmup', drop: 'typeDrop', failure: 'typeFailure' };

  // ---------- views ----------
  function renderNav() {
    $nav.innerHTML = VIEWS.map(function (v) { return '<button type="button" data-act="nav" data-view="' + v[0] + '"' + (ui.view === v[0] && !ui.picker ? ' aria-current="page"' : '') + '>' + esc(t(v[1])) + '</button>'; }).join('');
  }

  function viewWorkout() {
    if (ui.summary) return viewSummary();
    if (S.active) return viewActive();
    var routines = S.routines.map(function (r) {
      return '<li><span><strong>' + esc(r.name) + '</strong> <span class="muted">' + esc(t('exercisesCount', { n: r.items.length })) + '</span></span>' + btn('start', t('startFromRoutine', { name: r.name }), 'primary', { id: r.id }) + '</li>';
    }).join('');
    return '<h2>' + esc(t('navWorkout')) + '</h2><p class="muted">' + esc(t('noActive')) + '</p>' +
      '<div class="row">' + btn('start', t('startEmpty'), 'primary', { id: '' }) + '</div>' +
      (routines ? '<section class="card" aria-labelledby="h-rt"><h3 id="h-rt">' + esc(t('routines')) + '</h3><ul class="plain">' + routines + '</ul></section>' : '<p class="muted">' + esc(t('noRoutines')) + '</p>');
  }

  function viewActive() {
    var a = S.active, rest = a.restTimer;
    var html = '<h2 id="h-active">' + esc(t('workoutInProgress')) + '</h2>' +
      '<label class="field"><span>' + esc(t('workoutName')) + '</span><input type="text" maxlength="100" data-k="wname" value="' + esc(a.name) + '"></label>';
    a.entries.forEach(function (e, ei) {
      var name = exName(e.exerciseId), prev = models.entryFromHistory(S, e.exerciseId, e.sets.length).sets;
      html += '<article class="card" aria-labelledby="en-' + ei + '"><div class="row between"><h3 id="en-' + ei + '">' + esc(name) + '</h3>' + btn('rm-entry', '✕', 'small danger', { ei: ei }, t('removeExercise', { name: name })) + '</div>';
      if (rest && rest.entryIndex === ei) {
        html += '<div class="rest" role="group" aria-label="' + esc(t('restTimer')) + '"><span class="clock" data-rest></span>' + btn('rest-adj', t('minus15'), 'small', { d: -15 }) + btn('rest-adj', t('plus15'), 'small', { d: 15 }) + btn('rest-skip', t('skipRest'), 'small') + '</div>';
      }
      html += '<table class="sets"><caption class="sr-only">' + esc(name) + '</caption><thead><tr><th scope="col">' + esc(t('sets')) + '</th><th scope="col">' + esc(t('previous')) + '</th><th scope="col">' + esc(t('setType')) + '</th><th scope="col">' + esc(t('weight', { unit: unit() })) + '</th><th scope="col">' + esc(t('reps')) + '</th><th scope="col">' + esc(t('done')) + '</th><th scope="col"><span class="sr-only">' + esc(t('delete')) + '</span></th></tr></thead><tbody>';
      e.sets.forEach(function (s, si) {
        var n = si + 1, p = prev[si], pt = p && (p.weightKg || p.reps) ? w(p.weightKg) + ' × ' + p.reps : '—';
        var key = ei + '-' + si;
        html += '<tr' + (s.done ? ' class="done"' : '') + '><td>' + n + '</td><td class="muted">' + esc(pt) + '</td>' +
          '<td><select data-k="type" data-ei="' + ei + '" data-si="' + si + '" aria-label="' + esc(t('setType') + ' ' + t('setN', { n: n })) + '">' + schemaTypes().map(function (ty) { return opt(ty, t(TYPE_KEYS[ty]), s.type === ty); }).join('') + '</select></td>' +
          '<td><input class="num" type="number" inputmode="decimal" min="0" step="any" data-k="weight" data-ei="' + ei + '" data-si="' + si + '" id="wt-' + key + '" value="' + (s.weightKg ? units.fromKg(s.weightKg, unit()) : '') + '" aria-label="' + esc(t('weight', { unit: unit() }) + ', ' + t('setN', { n: n })) + '"></td>' +
          '<td><input class="num" type="number" inputmode="numeric" min="0" step="1" data-k="reps" data-ei="' + ei + '" data-si="' + si + '" value="' + (s.reps || '') + '" aria-label="' + esc(t('reps') + ', ' + t('setN', { n: n })) + '"></td>' +
          '<td><input type="checkbox" data-k="done" data-ei="' + ei + '" data-si="' + si + '" id="dn-' + key + '"' + (s.done ? ' checked' : '') + ' aria-label="' + esc(t('markDone', { n: n })) + '"></td>' +
          '<td>' + btn('rm-set', '−', 'small', { ei: ei, si: si }, t('removeSet', { n: n })) + '</td></tr>';
      });
      html += '</tbody></table><div class="row">' + btn('add-set', t('addSet'), 'small', { ei: ei }) + btn('rest-start', t('startRest'), 'small', { ei: ei }) + '</div></article>';
    });
    html += '<div class="row">' + btn('pick-workout', t('addExercise'), '') + btn('finish', t('finish'), 'primary') + btn('discard', t('discard'), 'danger') + '</div>';
    return html;
  }
  function schemaTypes() { return WK.schema.SET_TYPES; }

  function viewSummary() {
    var s = ui.summary, w0 = s.workout;
    var prs = s.prs;
    var kinds = { heaviest: 'prHeaviest', e1rm: 'prE1rm', reps: 'prReps', volume: 'prVolume' };
    var list = prs.map(function (p) { return '<li><span>' + esc(exName(p.exerciseId)) + '</span><span class="pr">' + esc(t('newPr', { kinds: p.kinds.map(function (k) { return t(kinds[k]); }).join(', ') })) + '</span></li>'; }).join('');
    return '<h2 id="h-sum" tabindex="-1">' + esc(t('finish')) + ': ' + esc(w0.name) + '</h2><dl class="stats"><div><dt>' + esc(t('duration')) + '</dt><dd>' + esc(fmtDur(w0.endedAt - w0.startedAt)) + '</dd></div><div><dt>' + esc(t('volume')) + '</dt><dd>' + esc(vol(stats.workoutVolume(w0))) + '</dd></div><div><dt>' + esc(t('sets')) + '</dt><dd>' + stats.workoutSetCount(w0) + '</dd></div></dl>' +
      (list ? '<ul class="plain">' + list + '</ul>' : '') + '<p>' + btn('dismiss-summary', t('close'), 'primary') + '</p>';
  }

  function viewPicker() {
    var list = ex.search(ex.all(S.customExercises), ui.search, ui.muscle);
    return '<h2>' + esc(t('addExercise')) + '</h2>' + exerciseFilters() + '<ul class="plain">' + list.map(function (e) {
      return '<li><span>' + esc(e.name) + ' <span class="tag">' + esc(e.muscle) + '</span> <span class="tag">' + esc(e.equipment) + '</span></span>' + btn('choose', t('pick'), 'small primary', { id: e.id }, t('pick') + ' ' + e.name) + '</li>';
    }).join('') + '</ul><p>' + btn('cancel-pick', t('cancel'), '') + '</p>';
  }
  function exerciseFilters() {
    return '<div class="row"><label class="field"><span>' + esc(t('searchExercises')) + '</span><input type="search" data-k="search" value="' + esc(ui.search) + '" id="f-search"></label>' +
      '<label class="field"><span>' + esc(t('muscle')) + '</span><select data-k="muscle" id="f-muscle">' + opt('', t('allMuscles'), !ui.muscle) + ex.MUSCLES.map(function (m) { return opt(m, m, ui.muscle === m); }).join('') + '</select></label></div>';
  }

  function viewRoutines() {
    if (ui.routine) return viewRoutineEdit();
    return '<h2>' + esc(t('routines')) + '</h2><p>' + btn('new-routine', t('newRoutine'), 'primary') + '</p>' +
      (S.routines.length ? '<ul class="plain">' + S.routines.map(function (r) {
        return '<li><span><strong>' + esc(r.name) + '</strong> <span class="muted">' + esc(t('exercisesCount', { n: r.items.length })) + '</span></span><span class="row">' + btn('edit-routine', t('editRoutine'), 'small', { id: r.id }) + '</span></li>';
      }).join('') + '</ul>' : '<p class="muted">' + esc(t('noRoutines')) + '</p>');
  }
  function viewRoutineEdit() {
    var r = ui.routine;
    return '<h2>' + esc(r.isNew ? t('newRoutine') : t('editRoutine')) + '</h2><label class="field"><span>' + esc(t('routineName')) + '</span><input type="text" maxlength="100" data-k="rname" id="rname" value="' + esc(r.name) + '"></label>' +
      '<ul class="plain">' + r.items.map(function (it, i) {
        var name = exName(it.exerciseId);
        return '<li><span id="ri-' + i + '"><strong>' + esc(name) + '</strong></span><span class="row"><label>' + esc(t('targetSets')) + ' <input class="num" type="number" min="1" max="20" step="1" data-k="rtarget" data-i="' + i + '" value="' + it.targetSets + '" aria-describedby="ri-' + i + '"></label>' +
          btn('r-up', '↑', 'small', { i: i }, t('moveUp', { name: name })) + btn('r-down', '↓', 'small', { i: i }, t('moveDown', { name: name })) + btn('r-rm', '✕', 'small danger', { i: i }, t('removeExercise', { name: name })) + '</span></li>';
      }).join('') + '</ul><div class="row">' + btn('pick-routine', t('addExercise'), '') + btn('save-routine', t('saveRoutine'), 'primary') + (r.isNew ? '' : btn('delete-routine', t('deleteRoutine'), 'danger')) + btn('cancel-routine', t('cancel'), '') + '</div>';
  }

  function viewExercises() {
    var list = ex.search(ex.all(S.customExercises), ui.search, ui.muscle);
    var html = '<h2>' + esc(t('exercises')) + '</h2>' + exerciseFilters() + '<ul class="plain">' + list.map(function (e) {
      return '<li><span>' + esc(e.name) + ' <span class="tag">' + esc(e.muscle) + '</span> <span class="tag">' + esc(e.equipment) + '</span>' + (e.custom ? ' <span class="tag">' + esc(t('custom')) + '</span>' : '') + '</span>' + btn('ex-detail', t('exerciseStats'), 'small', { id: e.id }, t('exerciseStats') + ': ' + e.name) + '</li>';
    }).join('') + '</ul>';
    if (ui.exerciseDetail) html += exerciseDetail(ui.exerciseDetail);
    html += '<section class="card" aria-labelledby="h-new"><h3 id="h-new">' + esc(t('newExercise')) + '</h3><form id="custom-form"><label class="field"><span>' + esc(t('exerciseName')) + '</span><input type="text" required maxlength="100" name="name"></label>' +
      '<label class="field"><span>' + esc(t('muscle')) + '</span><select name="muscle">' + ex.MUSCLES.map(function (m) { return opt(m, m, false); }).join('') + '</select></label>' +
      '<label class="field"><span>' + esc(t('equipment')) + '</span><select name="equipment">' + ex.EQUIPMENT.map(function (m) { return opt(m, m, false); }).join('') + '</select></label>' +
      '<button class="btn primary" type="submit">' + esc(t('saveExercise')) + '</button></form></section>';
    return html;
  }
  function exerciseDetail(id) {
    var rec = stats.records(S.workouts, id), sess = stats.exerciseSessions(S.workouts, id).reverse();
    var html = '<section class="card" aria-labelledby="h-exd"><h3 id="h-exd" tabindex="-1">' + esc(exName(id)) + ' — ' + esc(t('exerciseStats')) + '</h3>';
    if (!rec.heaviest) return html + '<p class="muted">' + esc(t('noData')) + '</p></section>';
    html += '<dl class="stats"><div><dt>' + esc(t('heaviest')) + '</dt><dd>' + esc(w(rec.heaviest.weightKg)) + ' × ' + rec.heaviest.reps + '</dd></div><div><dt>' + esc(t('bestE1rm')) + '</dt><dd>' + esc(w(rec.bestE1rm.e1rm)) + '</dd></div><div><dt>' + esc(t('bestVolume')) + '</dt><dd>' + esc(vol(rec.bestVolume.volume)) + '</dd></div></dl>';
    var rw = Object.keys(rec.repsAtWeight).map(Number).sort(function (a, b) { return b - a; }).slice(0, 8);
    html += '<h4>' + esc(t('repsAtWeight')) + '</h4><p>' + rw.map(function (k) { return esc(w(k)) + ': ' + rec.repsAtWeight[String(k)].reps; }).join(' · ') + '</p>';
    html += '<h4>' + esc(t('history')) + '</h4><ul class="plain">' + sess.slice(0, 15).map(function (s) { return '<li><span>' + esc(fmtDate(s.date)) + '</span><span>' + esc(w(s.bestSet.weightKg)) + ' × ' + s.bestSet.reps + ' · e1RM ' + esc(w(s.bestE1rm)) + ' · ' + esc(vol(s.volume)) + '</span></li>'; }).join('') + '</ul></section>';
    return html;
  }

  function viewHistory() {
    if (ui.detailWorkout) {
      var wk = S.workouts.filter(function (x) { return x.id === ui.detailWorkout; })[0];
      if (wk) {
        var prior = S.workouts.filter(function (x) { return x.startedAt < wk.startedAt; }), prs = stats.detectPRs(prior, wk);
        return '<h2 id="h-wd" tabindex="-1">' + esc(wk.name) + '</h2><p class="muted">' + esc(fmtDate(wk.startedAt)) + ' · ' + esc(fmtDur(wk.endedAt - wk.startedAt)) + ' · ' + esc(vol(stats.workoutVolume(wk))) + '</p>' +
          wk.entries.map(function (e, ei) {
            return '<section class="card" aria-label="' + esc(exName(e.exerciseId)) + '"><h3>' + esc(exName(e.exerciseId)) + '</h3><ol>' + e.sets.map(function (s, si) {
              var pr = prs.filter(function (p) { return p.exerciseId === e.exerciseId && p.setIndex === si; })[0];
              return '<li>' + esc(w(s.weightKg)) + ' × ' + s.reps + ' <span class="tag">' + esc(t(TYPE_KEYS[s.type])) + '</span>' + (pr ? ' <span class="pr">' + esc(t('newPr', { kinds: pr.kinds.join(', ') })) + '</span>' : '') + '</li>';
            }).join('') + '</ol></section>';
          }).join('') + '<div class="row">' + btn('hist-back', t('back'), '') + btn('delete-workout', t('delete'), 'danger', { id: wk.id }) + '</div>';
      }
    }
    var list = S.workouts.slice().sort(function (a, b) { return b.startedAt - a.startedAt; });
    return '<h2>' + esc(t('history')) + '</h2>' + (list.length ? '<ul class="plain">' + list.map(function (x) {
      return '<li><span><strong>' + esc(x.name) + '</strong> <span class="muted">' + esc(fmtDate(x.startedAt)) + ' · ' + esc(vol(stats.workoutVolume(x))) + ' · ' + stats.workoutSetCount(x) + ' ' + esc(t('sets').toLowerCase()) + '</span></span>' + btn('open-workout', '→', 'small', { id: x.id }, x.name + ' ' + fmtDate(x.startedAt)) + '</li>';
    }).join('') + '</ul>' : '<p class="muted">' + esc(t('noHistory')) + '</p>');
  }

  function viewProgress() {
    var logged = {}; S.workouts.forEach(function (x) { x.entries.forEach(function (e) { logged[e.exerciseId] = true; }); });
    var ids = Object.keys(logged).sort(function (a, b) { return exName(a).localeCompare(exName(b)); });
    if (!ui.progressEx || !logged[ui.progressEx]) ui.progressEx = ids[0] || '';
    var html = '<h2>' + esc(t('progress')) + '</h2>';
    if (ui.progressEx) {
      html += '<label class="field"><span>' + esc(t('chooseExercise')) + '</span><select data-k="progressEx">' + ids.map(function (id) { return opt(id, exName(id), id === ui.progressEx); }).join('') + '</select></label>';
      var sess = stats.exerciseSessions(S.workouts, ui.progressEx);
      if (sess.length < 2) html += '<p class="muted">' + esc(t('chartNeedsTwo')) + '</p>';
      else {
        var tick = function (s) { return new Date(s.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
        html += '<div class="charts"><figure>' + WK.charts.chart(sess.map(function (s) { return { x: s.date, y: units.fromKg(s.bestE1rm, unit()), label: fmtDate(s.date) + ': ' + w(s.bestE1rm), tick: tick(s) }; }), { idPrefix: 'c1', title: t('e1rmOverTime') + ' (' + unit() + ')', desc: sess.length + ' sessions' }) + '<figcaption>' + esc(t('e1rmOverTime')) + ' (' + unit() + ')</figcaption></figure>' +
          '<figure>' + WK.charts.chart(sess.map(function (s) { return { x: s.date, y: units.fromKg(s.volume, unit()), label: fmtDate(s.date) + ': ' + vol(s.volume), tick: tick(s) }; }), { idPrefix: 'c2', title: t('volumeOverTime') + ' (' + unit() + ')', desc: sess.length + ' sessions' }) + '<figcaption>' + esc(t('volumeOverTime')) + ' (' + unit() + ')</figcaption></figure></div>';
      }
    } else html += '<p class="muted">' + esc(t('noHistory')) + '</p>';
    var wkly = stats.weeklySummary(S.workouts).slice(-12);
    if (wkly.length) {
      var wt = function (o) { return new Date(o.weekStart).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
      html += '<div class="charts"><figure>' + WK.charts.chart(wkly.map(function (o) { return { x: o.weekStart, y: o.workouts, label: wt(o) + ': ' + o.workouts, tick: wt(o) }; }), { idPrefix: 'c3', bars: true, title: t('weeklyWorkouts'), desc: wkly.length + ' weeks' }) + '<figcaption>' + esc(t('weeklyWorkouts')) + '</figcaption></figure>' +
        '<figure>' + WK.charts.chart(wkly.map(function (o) { return { x: o.weekStart, y: units.fromKg(o.volume, unit()), label: wt(o) + ': ' + vol(o.volume), tick: wt(o) }; }), { idPrefix: 'c4', bars: true, title: t('weeklyVolume') + ' (' + unit() + ')', desc: wkly.length + ' weeks' }) + '<figcaption>' + esc(t('weeklyVolume')) + ' (' + unit() + ')</figcaption></figure></div>';
    }
    return html;
  }

  function viewSettings() {
    return '<h2>' + esc(t('settings')) + '</h2><p class="muted">' + esc(t('savedLocal')) + '</p>' +
      '<label class="field"><span>' + esc(t('units')) + '</span><select data-k="unit">' + opt('kg', 'kg', unit() === 'kg') + opt('lb', 'lb', unit() === 'lb') + '</select></label>' +
      '<label class="field"><span>' + esc(t('defaultRest')) + '</span><input class="num" type="number" min="0" max="3600" step="5" data-k="restSeconds" value="' + S.settings.restSeconds + '"></label>' +
      '<div class="row">' + btn('export-json', t('exportJson'), '') + btn('export-csv', t('exportCsv'), '') + '</div>' +
      '<section class="card" aria-labelledby="h-imp"><h3 id="h-imp">' + esc(t('importJson')) + '</h3><label class="field"><span>' + esc(t('importJson')) + '</span><input type="file" accept="application/json,.json" id="import-file"></label>' +
      '<fieldset class="row"><legend class="sr-only">' + esc(t('importJson')) + '</legend><label><input type="radio" name="imode" value="merge" checked> ' + esc(t('importMerge')) + '</label><label><input type="radio" name="imode" value="replace"> ' + esc(t('importReplace')) + '</label></fieldset></section>' +
      '<section class="card bridge" aria-labelledby="h-br"><h3 id="h-br">' + esc(t('bridgeTitle')) + '</h3><p class="muted">' + esc(t('bridgeBody')) + ' (idea only, see README: not wired into FitShield.)</p></section>';
  }

  function viewError() {
    return '<h2>' + esc(t('navSettings')) + '</h2><p class="banner err" role="alert">' + esc(t('storageProblem', { reason: loadError.reason })) + '</p><p>' + btn('export-raw', 'Download stored data as-is', 'primary') + '</p>';
  }

  // ---------- render ----------
  function render() {
    renderNav();
    var f = document.activeElement, fk = f && f.id ? f.id : (f && f.getAttribute && f.getAttribute('data-act') ? null : null);
    var fdata = f && f.dataset && f.dataset.k && f.dataset.ei !== undefined ? { k: f.dataset.k, ei: f.dataset.ei, si: f.dataset.si } : null;
    if (!S) $main.innerHTML = viewError();
    else if (ui.picker) $main.innerHTML = viewPicker();
    else $main.innerHTML = ({ workout: viewWorkout, routines: viewRoutines, exercises: viewExercises, history: viewHistory, progress: viewProgress, settings: viewSettings })[ui.view]();
    var target = ui.focus ? $main.querySelector(ui.focus) : (fk ? document.getElementById(fk) : null);
    if (!target && fdata) target = $main.querySelector('[data-k="' + fdata.k + '"][data-ei="' + fdata.ei + '"][data-si="' + fdata.si + '"]');
    if (target) { target.focus(); if (target.setSelectionRange && /text|search/.test(target.type || '')) { try { var l = target.value.length; target.setSelectionRange(l, l); } catch (e) { /* not selectable */ } } }
    ui.focus = null;
    startTicker();
  }

  // ---------- rest timer (display only; the truth is timestamps in state) ----------
  var tickHandle = null, announcedFor = null;
  function startTicker() {
    var rt = S && S.active && S.active.restTimer;
    if (!rt) { if (tickHandle) { clearTimeout(tickHandle); tickHandle = null; } return; }
    if (tickHandle) clearTimeout(tickHandle);
    (function tick() {
      var cur = S && S.active && S.active.restTimer;
      if (!cur) { tickHandle = null; return; }
      var rem = timer.remainingMs(cur, Date.now()), el = $main.querySelector('[data-rest]');
      if (el) el.textContent = rem > 0 ? timer.format(rem) : t('restDone');
      if (rem === 0) {
        if (announcedFor !== cur.startedAt) { announcedFor = cur.startedAt; announce(t('restDone')); if (navigator.vibrate) { try { navigator.vibrate(200); } catch (e) { /* optional */ } } }
        tickHandle = null; return;
      }
      tickHandle = setTimeout(tick, 250);
    })();
  }
  function setRest(ei, seconds) { S.active.restTimer = timer.start(Date.now(), seconds * 1000); S.active.restTimer.entryIndex = ei; }

  // ---------- downloads ----------
  function download(name, mime, text) {
    var url = URL.createObjectURL(new Blob([text], { type: mime })), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function stamp() { return new Date().toISOString().slice(0, 10); }

  // ---------- events ----------
  function num(v, min, max, int) { var n = parseFloat(String(v).replace(',', '.')); if (!isFinite(n)) n = 0; n = Math.min(max, Math.max(min, n)); return int ? Math.floor(n) : n; }

  document.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-act]'); if (!b) return;
    var act = b.dataset.act, d = b.dataset;
    if (!S && act !== 'export-raw') return;
    var a = S && S.active;
    switch (act) {
      case 'nav': ui.view = d.view; ui.picker = null; ui.routine = null; ui.detailWorkout = null; ui.exerciseDetail = null; ui.summary = d.view === 'workout' ? ui.summary : null; ui.focus = '#main'; break;
      case 'start': if (a) return; S.active = models.startWorkout(S, d.id || null, Date.now()); save(); ui.focus = '#h-active'; break;
      case 'add-set': { var e = a.entries[+d.ei], last = e.sets[e.sets.length - 1]; e.sets.push(models.makeSet('normal', last ? last.weightKg : 0, last ? last.reps : 0)); save(); ui.focus = '[data-k="weight"][data-ei="' + d.ei + '"][data-si="' + (e.sets.length - 1) + '"]'; break; }
      case 'rm-set': a.entries[+d.ei].sets.splice(+d.si, 1); save(); break;
      case 'rm-entry': a.entries.splice(+d.ei, 1); if (a.restTimer) delete a.restTimer; save(); break;
      case 'pick-workout': ui.picker = 'workout'; ui.search = ''; ui.muscle = ''; ui.focus = '#f-search'; break;
      case 'pick-routine': ui.picker = 'routine'; ui.search = ''; ui.muscle = ''; ui.focus = '#f-search'; break;
      case 'cancel-pick': ui.picker = null; break;
      case 'choose':
        if (ui.picker === 'workout') a.entries.push(models.entryFromHistory(S, d.id, 3)); else if (ui.picker === 'routine') ui.routine.items.push({ exerciseId: d.id, targetSets: 3 });
        ui.picker = null; save(); announce(exName(d.id)); break;
      case 'rest-start': setRest(+d.ei, S.settings.restSeconds || 90); save(); break;
      case 'rest-skip': delete a.restTimer; save(); break;
      case 'rest-adj': a.restTimer = Object.assign(timer.adjust(a.restTimer, +d.d * 1000), { entryIndex: a.restTimer.entryIndex }); save(); break;
      case 'finish': {
        var done = stats.workoutSetCount(a);
        if (!done && !window.confirm(t('confirmFinishEmpty'))) return;
        var fin = models.finishWorkout(a, Date.now()), prs = stats.detectPRs(S.workouts, fin);
        if (fin.entries.length) S.workouts.push(fin);
        S.active = null; if (tickHandle) { clearTimeout(tickHandle); tickHandle = null; }
        save(); ui.summary = fin.entries.length ? { workout: fin, prs: prs } : null; ui.focus = '#h-sum'; break;
      }
      case 'dismiss-summary': ui.summary = null; break;
      case 'discard': if (!window.confirm(t('confirmDiscard'))) return; S.active = null; save(); break;
      case 'new-routine': ui.routine = { isNew: true, id: null, name: '', items: [] }; ui.focus = '#rname'; break;
      case 'edit-routine': { var r = S.routines.filter(function (x) { return x.id === d.id; })[0]; ui.routine = { isNew: false, id: r.id, name: r.name, items: models.clone(r.items) }; ui.focus = '#rname'; break; }
      case 'r-up': ui.routine.items = models.moveItem(ui.routine.items, +d.i, +d.i - 1); ui.focus = '[data-act="r-up"][data-i="' + Math.max(0, +d.i - 1) + '"]'; break;
      case 'r-down': ui.routine.items = models.moveItem(ui.routine.items, +d.i, +d.i + 1); ui.focus = '[data-act="r-down"][data-i="' + Math.min(ui.routine.items.length - 1, +d.i + 1) + '"]'; break;
      case 'r-rm': ui.routine.items.splice(+d.i, 1); break;
      case 'save-routine': {
        var rt = ui.routine, items = rt.items.map(function (i) { return { exerciseId: i.exerciseId, targetSets: i.targetSets }; });
        if (rt.isNew) S.routines.push(models.makeRoutine(rt.name, items, Date.now()));
        else S.routines = S.routines.map(function (x) { return x.id === rt.id ? { id: x.id, name: models.cleanName(rt.name, 'Routine'), items: items, updatedAt: Date.now() } : x; });
        ui.routine = null; save(); break;
      }
      case 'delete-routine': if (!window.confirm(t('confirmDeleteRoutine'))) return; S.routines = S.routines.filter(function (x) { return x.id !== ui.routine.id; }); ui.routine = null; save(); break;
      case 'cancel-routine': ui.routine = null; break;
      case 'ex-detail': ui.exerciseDetail = d.id; ui.focus = '#h-exd'; break;
      case 'open-workout': ui.detailWorkout = d.id; ui.focus = '#h-wd'; break;
      case 'hist-back': ui.detailWorkout = null; break;
      case 'delete-workout': if (!window.confirm(t('confirmDeleteWorkout'))) return; S.workouts = S.workouts.filter(function (x) { return x.id !== d.id; }); ui.detailWorkout = null; save(); break;
      case 'export-json': download('lift-log-backup-' + stamp() + '.json', 'application/json', port.exportJson(S, Date.now())); return;
      case 'export-csv': download('lift-log-sets-' + stamp() + '.csv', 'text/csv', port.exportCsv(S)); return;
      case 'export-raw': download('lift-log-raw-' + stamp() + '.txt', 'text/plain', adapter.getItem(WK.storage.KEY) || ''); return;
      default: return;
    }
    render();
  });

  // Inputs mutate state without re-rendering (keeps focus and caret); structural changes re-render.
  document.addEventListener('change', function (ev) {
    var el = ev.target, k = el.dataset && el.dataset.k;
    if (el.id === 'import-file') return importFile(el);
    if (!k || !S) return;
    var a = S.active, set = a && el.dataset.ei !== undefined ? a.entries[+el.dataset.ei] && a.entries[+el.dataset.ei].sets[+el.dataset.si] : null;
    switch (k) {
      case 'type': if (set) set.type = el.value; save(); break;
      case 'weight': if (set) set.weightKg = units.toKg(num(el.value, 0, 100000, false), unit()) > 2000 ? 2000 : units.toKg(num(el.value, 0, 100000, false), unit()); save(); el.value = set && set.weightKg ? units.fromKg(set.weightKg, unit()) : ''; break;
      case 'reps': if (set) set.reps = num(el.value, 0, 1000, true); save(); el.value = set && set.reps ? set.reps : ''; break;
      case 'done':
        if (set) { set.done = el.checked; if (el.checked && S.settings.restSeconds > 0) setRest(+el.dataset.ei, S.settings.restSeconds); save(); announce(t('markDone', { n: +el.dataset.si + 1 }) + ': ' + (el.checked ? t('yes') : t('no'))); render(); }
        break;
      case 'wname': if (a) { a.name = models.cleanName(el.value, t('untitled')); save(); } break;
      case 'rname': if (ui.routine) ui.routine.name = el.value; break;
      case 'rtarget': if (ui.routine) ui.routine.items[+el.dataset.i].targetSets = num(el.value, 1, 20, true) || 1; break;
      case 'unit': if (units.isUnit(el.value)) { S.settings.unit = el.value; save(); ui.focus = '[data-k="unit"]'; render(); } break;
      case 'restSeconds': S.settings.restSeconds = num(el.value, 0, 3600, true); save(); break;
      case 'muscle': ui.muscle = el.value; ui.focus = '#f-muscle'; render(); break;
      case 'progressEx': ui.progressEx = el.value; ui.focus = '[data-k="progressEx"]'; render(); break;
    }
  });
  document.addEventListener('input', function (ev) {
    var el = ev.target; if (!el.dataset) return;
    if (el.dataset.k === 'search') { ui.search = el.value; render(); }
    if (el.dataset.k === 'rname' && ui.routine) ui.routine.name = el.value;
  });
  document.addEventListener('submit', function (ev) {
    if (ev.target.id !== 'custom-form') return;
    ev.preventDefault(); if (!S) return;
    var f = ev.target, r = models.addCustomExercise(S, f.elements.name.value, f.elements.muscle.value, f.elements.equipment.value, Date.now());
    if (!r.ok) { banner('err', r.reason); return; }
    S.customExercises.push(r.exercise); save(); banner('ok', r.exercise.name); render();
  });

  function importFile(input) {
    var file = input.files && input.files[0]; if (!file) return;
    var mode = (document.querySelector('input[name="imode"]:checked') || {}).value || 'merge';
    var reader = new FileReader();
    reader.onerror = function () { banner('err', t('importFail', { reason: 'could not read file' })); };
    reader.onload = function () {
      var res = port.parseImport(String(reader.result));
      if (!res.ok) { banner('err', t('importFail', { reason: res.reason })); return; }
      if (mode === 'replace' && !window.confirm(t('confirmReplace'))) return;
      if (!store.snapshot('.pre-import')) { banner('err', t('importFail', { reason: 'could not back up current data' })); return; }
      var out = port.applyImport(S, res.state, mode);
      var before = S; S = out.state;
      var sv = store.save(S); if (!sv.ok) { S = before; banner('err', t('saveFailed', { reason: sv.reason })); return; }
      banner('ok', t('importOk', { n: out.added })); announce(t('importOk', { n: out.added })); render();
    };
    reader.readAsText(file);
  }

  // ---------- boot ----------
  var loaded = store.load();
  if (loaded.ok) { S = loaded.state; if (loaded.dropped && loaded.dropped.length) banner('err', 'Some old records could not be converted and were left in the backup copy: ' + loaded.dropped.length); }
  else { loadError = loaded; banner('err', t('storageProblem', { reason: loaded.reason })); }
  if (S && S.active && S.active.restTimer && timer.isStale(S.active.restTimer, Date.now())) { delete S.active.restTimer; save(); }
  if (S && S.active) ui.view = 'workout';
  render();
})();
