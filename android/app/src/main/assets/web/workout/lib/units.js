/* Unit conversion. All stored weights are kilograms; lb is a display unit. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.units = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var KG_PER_LB = 0.45359237; // exact international avoirdupois pound
  var UNITS = ['kg', 'lb'];

  function kgToLb(kg) { return kg / KG_PER_LB; }
  function lbToKg(lb) { return lb * KG_PER_LB; }
  function round(n, places) { var f = Math.pow(10, places); return Math.round(n * f) / f; }

  // Stored kg -> number in the user's unit, rounded for display (0.1 kg / 0.5 lb steps are common).
  function fromKg(kg, unit) { return unit === 'lb' ? round(kgToLb(kg), 2) : round(kg, 3); }
  // User-entered value in their unit -> kg, rounded to 1e-4 kg so repeated edits do not drift.
  function toKg(value, unit) { return unit === 'lb' ? round(lbToKg(value), 4) : round(value, 4); }

  function format(kg, unit) {
    var v = fromKg(kg, unit);
    return String(round(v, 1)).replace(/\.0$/, '') + ' ' + (unit === 'lb' ? 'lb' : 'kg');
  }
  function isUnit(u) { return UNITS.indexOf(u) !== -1; }

  return { KG_PER_LB: KG_PER_LB, UNITS: UNITS, kgToLb: kgToLb, lbToKg: lbToKg, fromKg: fromKg, toKg: toKg, format: format, isUnit: isUnit, round: round };
});
