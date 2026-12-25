/* Rest-timer maths. Wall-clock timestamps, never counters, so a throttled or
   suspended tab cannot drift: remaining = endsAt - now. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.timer = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var MAX_MS = 60 * 60 * 1000;

  function clampMs(ms) { ms = Number(ms); if (!isFinite(ms) || ms < 0) return 0; return Math.min(ms, MAX_MS); }
  // A timer is plain data so it can be persisted: {startedAt, durationMs}
  function start(now, durationMs) { return { startedAt: now, durationMs: clampMs(durationMs) }; }
  function endsAt(t) { return t.startedAt + t.durationMs; }
  // Clamped to [0, durationMs]: a clock set back mid-rest must not show more than the rest itself.
  function remainingMs(t, now) { return t ? Math.min(clampMs(t.durationMs), Math.max(0, endsAt(t) - now)) : 0; }
  function isDone(t, now) { return !!t && remainingMs(t, now) === 0; }
  // Add (or subtract) time, keeping the original start; never below zero total or above the cap.
  function adjust(t, deltaMs) { return { startedAt: t.startedAt, durationMs: clampMs(t.durationMs + deltaMs) }; }
  function format(ms) {
    var s = Math.ceil(Math.max(0, ms) / 1000), m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  // Is the persisted timer worth restoring after a reload? Drop timers that ended long ago.
  // A start time in the future (clock set back) is stale too.
  function isStale(t, now, graceMs) { return !t || now < t.startedAt || now - endsAt(t) > (graceMs == null ? 5 * 60 * 1000 : graceMs); }
  return { start: start, endsAt: endsAt, remainingMs: remainingMs, isDone: isDone, adjust: adjust, format: format, isStale: isStale, clampMs: clampMs, MAX_MS: MAX_MS };
});
