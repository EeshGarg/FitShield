/* Storage adapter + state store.
   An adapter is {getItem(key)->string|null, setItem(key,string), removeItem(key), keys()} (localStorage-shaped, synchronous).
   Later adapters can wrap the extension storage API or the Android bridge behind an in-memory cache. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { migrate: require('./migrate') } : { migrate: root.WK.migrate };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.storage = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var KEY = 'liftlog.state', BACKUP_PREFIX = 'liftlog.backup.', MAX_BACKUPS = 3;

  function memoryAdapter(initial) {
    var m = {}; Object.keys(initial || {}).forEach(function (k) { m[k] = initial[k]; });
    return { getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; }, setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; }, keys: function () { return Object.keys(m); } };
  }
  function webStorageAdapter(ws) {
    return { getItem: function (k) { return ws.getItem(k); }, setItem: function (k, v) { ws.setItem(k, v); }, removeItem: function (k) { ws.removeItem(k); },
      keys: function () { var o = []; for (var i = 0; i < ws.length; i++) o.push(ws.key(i)); return o; } };
  }

  function createStore(adapter, now) {
    var clock = now || Date.now;
    function pruneBackups() {
      var ks = adapter.keys().filter(function (k) { return k.indexOf(BACKUP_PREFIX) === 0; }).sort();
      while (ks.length > MAX_BACKUPS) adapter.removeItem(ks.shift());
    }
    function backup(raw, tag) {
      try { adapter.setItem(BACKUP_PREFIX + String(clock()).padStart(15, '0') + tag, raw); pruneBackups(); return true; } catch (e) { return false; }
    }
    // load(): {ok:true, state, migrated, dropped} or {ok:false, reason, code}. On !ok nothing is written, so the
    // original bytes stay available for recovery; the caller must not call save() in that state.
    function load() {
      var raw;
      try { raw = adapter.getItem(KEY); } catch (e) { return { ok: false, code: 'read', reason: 'storage unavailable' }; }
      var m = deps.migrate.migrate(raw);
      if (!m.ok) return m;
      var migrated = !m.fresh && m.notes.from < m.notes.to;
      if (migrated) {
        // Verbatim copy first; refuse to overwrite if the copy cannot be made.
        if (!backup(raw, '.v' + m.notes.from)) return { ok: false, code: 'backup', reason: 'could not back up before migrating' };
        try { adapter.setItem(KEY, JSON.stringify(m.state)); } catch (e) { return { ok: false, code: 'write', reason: 'could not save migrated data' }; }
      }
      return { ok: true, state: m.state, migrated: migrated, dropped: m.notes.dropped };
    }
    function save(state) {
      try { adapter.setItem(KEY, JSON.stringify(state)); return { ok: true }; }
      catch (e) { return { ok: false, reason: (e && e.name === 'QuotaExceededError') ? 'storage is full' : 'write failed' }; }
    }
    // Keep a copy of the current bytes (used before a destructive "replace" import).
    function snapshot(tag) { var raw = adapter.getItem(KEY); return raw == null ? true : backup(raw, tag || '.manual'); }
    return { load: load, save: save, snapshot: snapshot, KEY: KEY };
  }

  return { createStore: createStore, memoryAdapter: memoryAdapter, webStorageAdapter: webStorageAdapter, KEY: KEY, BACKUP_PREFIX: BACKUP_PREFIX };
});
