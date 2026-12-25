/* Storage adapter + state store.
   An adapter is {getItem(key)->string|null, setItem(key,string), removeItem(key), keys()} (localStorage-shaped, synchronous).
   Later adapters can wrap the extension storage API or the Android bridge behind an in-memory cache. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { migrate: require('./migrate'), schema: require('./schema') } : { migrate: root.WK.migrate, schema: root.WK.schema };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.storage = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var KEY = 'liftlog.state', BACKUP_PREFIX = 'liftlog.backup.', CORRUPT_PREFIX = 'liftlog.corrupt.', MAX_BACKUPS = 3, MAX_CORRUPT = 5;

  function memoryAdapter(initial) {
    var m = {}; Object.keys(initial || {}).forEach(function (k) { m[k] = initial[k]; });
    return { getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; }, setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; }, keys: function () { return Object.keys(m); } };
  }
  function webStorageAdapter(ws) {
    return { getItem: function (k) { return ws.getItem(k); }, setItem: function (k, v) { ws.setItem(k, v); }, removeItem: function (k) { ws.removeItem(k); },
      keys: function () { var o = []; for (var i = 0; i < ws.length; i++) o.push(ws.key(i)); return o; } };
  }

  // Keys are PREFIX + 15-digit sequence + tag. The sequence is max(clock, highest existing sequence + 1), so it only
  // ever grows: a clock set back can never make the backup just written sort as the oldest and get pruned.
  function seqOf(k, prefix) { var n = parseInt(k.slice(prefix.length, prefix.length + 15), 10); return isFinite(n) ? n : 0; }
  function seqAny(k) { return seqOf(k, k.indexOf(CORRUPT_PREFIX) === 0 ? CORRUPT_PREFIX : BACKUP_PREFIX); }
  function bySeq(prefix) { return function (a, b) { return seqOf(a, prefix) - seqOf(b, prefix) || (a < b ? -1 : a > b ? 1 : 0); }; }

  function createStore(adapter, now) {
    var clock = now || Date.now;
    var loadedRev = 0;   // revision of the stored state this store last loaded or saved (two-window conflict detection)
    function nextKey(prefix, tag) {
      var top = 0; adapter.keys().forEach(function (k) { if (k.indexOf(prefix) === 0) top = Math.max(top, seqOf(k, prefix)); });
      var c = Number(clock()); if (!isFinite(c) || c < 0) c = 0;
      return prefix + String(Math.max(Math.floor(c), top + 1)).padStart(15, '0') + (tag || '');
    }
    // Write a verified copy under prefix, then prune the oldest beyond max, never the one just written.
    // Returns the key, or null if the copy is not (still) there afterwards.
    function keepCopy(prefix, raw, tag, max) {
      var k;
      try { k = nextKey(prefix, tag); adapter.setItem(k, raw); if (adapter.getItem(k) !== raw) return null; } catch (e) { return null; }
      try {
        var ks = adapter.keys().filter(function (x) { return x.indexOf(prefix) === 0 && x !== k; }).sort(bySeq(prefix));
        while (ks.length > max - 1) adapter.removeItem(ks.shift());
      } catch (e) { /* pruning is best effort; the new copy is not touched */ }
      try { return adapter.getItem(k) === raw ? k : null; } catch (e) { return null; }
    }
    function backup(raw, tag) { return keepCopy(BACKUP_PREFIX, raw, tag, MAX_BACKUPS) !== null; }
    function readRev() {
      var raw = adapter.getItem(KEY), m = raw == null ? null : /^\{"revision":(\d{1,16})[,}]/.exec(String(raw).slice(0, 48));
      return m ? Number(m[1]) : 0;
    }
    // Serialise with the revision first so it can be read back from the first bytes without parsing the whole state.
    function serialise(state, rev) {
      var o = { revision: rev };
      Object.keys(state).forEach(function (k) { if (k !== 'revision') o[k] = state[k]; });
      return JSON.stringify(o);
    }
    // load(): {ok:true, state, migrated, dropped} or {ok:false, reason, code}. On !ok nothing is written, so the
    // original bytes stay available for recovery; the caller must not call save() in that state.
    function load() {
      var raw;
      try { raw = adapter.getItem(KEY); } catch (e) { return { ok: false, code: 'read', reason: 'storage unavailable' }; }
      var m = deps.migrate.migrate(raw);
      if (!m.ok) return m;
      var migrated = !m.fresh && m.notes.from < m.notes.to;
      loadedRev = typeof m.state.revision === 'number' ? m.state.revision : 0;
      if (migrated) {
        // Verbatim copy first; refuse to overwrite if the copy cannot be made (or did not survive pruning).
        if (!backup(raw, '.v' + m.notes.from)) return { ok: false, code: 'backup', reason: 'could not back up before migrating' };
        try { var json = serialise(m.state, loadedRev + 1); adapter.setItem(KEY, json); loadedRev += 1; } catch (e) { return { ok: false, code: 'write', reason: 'could not save migrated data' }; }
      }
      delete m.state.revision; // the counter lives in the store, not in the state the app edits
      return { ok: true, state: m.state, migrated: migrated, dropped: m.notes.dropped };
    }
    // One setItem is atomic per key; read it back so a silent failure (a WebView that drops writes) is reported, not assumed.
    // Refuses with code 'conflict' when another window saved since this store loaded, and with 'too-large' when the
    // result would not load back (the loader caps stored size).
    function save(state) {
      try {
        if (readRev() !== loadedRev) return { ok: false, code: 'conflict', reason: 'updated in another window' };
        var json = serialise(state, loadedRev + 1);
        if (json.length > deps.schema.LIMITS.maxStateBytes) return { ok: false, code: 'too-large', reason: 'data is too large to store' };
        adapter.setItem(KEY, json);
        if (adapter.getItem(KEY) !== json) return { ok: false, reason: 'write could not be verified' };
        loadedRev += 1;
        return { ok: true };
      } catch (e) { return { ok: false, reason: (e && e.name === 'QuotaExceededError') ? 'storage is full' : 'write failed' }; }
    }
    // Unreadable data is preserved verbatim under its own prefix (pruned separately from migration backups) and verified.
    function quarantine(tag) {
      var raw; try { raw = adapter.getItem(KEY); } catch (e) { return { ok: false, reason: 'storage unavailable' }; }
      if (raw == null) return { ok: true, key: null };
      var k = keepCopy(CORRUPT_PREFIX, raw, tag, MAX_CORRUPT);
      return k ? { ok: true, key: k } : { ok: false, reason: 'could not back up the stored data' };
    }
    // After the current bytes are safely copied, the user's explicit choice overrides revision checks.
    function adopt() { try { loadedRev = readRev(); } catch (e) { /* save will report */ } }
    // Replace unreadable data with an empty state, but only after the original bytes are safely copied.
    function startFresh() {
      var q = quarantine('.corrupt'); if (!q.ok) return q;
      adopt();
      var st = deps.migrate.migrate(null).state, r = save(st);
      return r.ok ? { ok: true, state: st, backupKey: q.key } : r;
    }
    function listBackups() {
      return adapter.keys().filter(function (k) { return k.indexOf(BACKUP_PREFIX) === 0 || k.indexOf(CORRUPT_PREFIX) === 0; }).sort(function (a, b) { return seqAny(b) - seqAny(a) || (a < b ? 1 : -1); });
    }
    // Restore one backup (validated like any load). The current bytes are quarantined first so nothing is lost either way.
    function restore(key) {
      if (listBackups().indexOf(key) === -1) return { ok: false, reason: 'no such backup' };
      var m = deps.migrate.migrate(adapter.getItem(key));
      if (!m.ok) return { ok: false, reason: m.reason };
      var q = quarantine('.pre-restore'); if (!q.ok) return q;
      adopt();
      var r = save(m.state);
      return r.ok ? { ok: true, state: m.state } : r;
    }
    // Keep a copy of the current bytes (used before a destructive "replace" import).
    function snapshot(tag) { var raw = adapter.getItem(KEY); return raw == null ? true : backup(raw, tag || '.manual'); }
    return { load: load, save: save, snapshot: snapshot, quarantine: quarantine, startFresh: startFresh, listBackups: listBackups, restore: restore, KEY: KEY };
  }

  return { createStore: createStore, memoryAdapter: memoryAdapter, webStorageAdapter: webStorageAdapter, KEY: KEY, BACKUP_PREFIX: BACKUP_PREFIX, CORRUPT_PREFIX: CORRUPT_PREFIX };
});
