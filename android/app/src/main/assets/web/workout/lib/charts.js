/* Inline-SVG chart builders. Pure: data in, SVG string out. No library, no DOM.
   All text passes through esc(). Colours come from CSS classes so themes and contrast live in CSS. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.charts = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function r1(n) { return Math.round(n * 10) / 10; }

  // points: [{x:number, y:number, label:string, tick?:string}] sorted by x. opts: {title, desc, width, height, bars}
  function chart(points, opts) {
    opts = opts || {};
    var pid = opts.idPrefix || '';
    var W = opts.width || 480, H = opts.height || 220, m = { l: 48, r: 12, t: 12, b: 28 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-labelledby="'+pid+'ct '+pid+'cd" class="chart"><title id="'+pid+'ct">' + esc(opts.title || 'Chart') + '</title><desc id="'+pid+'cd">' + esc(opts.desc || '') + '</desc>';
    if (!points.length) return head + '</svg>';
    var xs = points.map(function (p) { return p.x; }), ys = points.map(function (p) { return p.y; });
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var y1 = Math.max.apply(null, ys), y0 = opts.bars ? 0 : Math.min.apply(null, ys);
    if (y1 === y0) y1 = y0 + 1;
    if (!opts.bars) { var pad = (y1 - y0) * 0.1; y0 = Math.max(0, y0 - pad); y1 += pad; }
    function sx(x) { return m.l + (x1 === x0 ? iw / 2 : (x - x0) / (x1 - x0) * iw); }
    function sy(y) { return m.t + ih - (y - y0) / (y1 - y0) * ih; }
    var out = head;
    for (var i = 0; i <= 4; i++) {
      var v = y0 + (y1 - y0) * i / 4, y = r1(sy(v));
      out += '<line class="grid" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/><text class="axis" x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + esc(Math.round(v)) + '</text>';
    }
    if (opts.bars) {
      var bw = Math.max(4, Math.min(40, iw / points.length * 0.7));
      points.forEach(function (p, idx) {
        var cx = m.l + (idx + 0.5) * iw / points.length, top = r1(sy(p.y));
        out += '<rect class="bar" x="' + r1(cx - bw / 2) + '" y="' + top + '" width="' + r1(bw) + '" height="' + r1(m.t + ih - top) + '"><title>' + esc(p.label) + '</title></rect>';
        if (points.length <= 8 || idx % Math.ceil(points.length / 6) === 0) out += '<text class="axis" x="' + r1(cx) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(p.tick || '') + '</text>';
      });
    } else {
      out += '<polyline class="line" fill="none" points="' + points.map(function (p) { return r1(sx(p.x)) + ',' + r1(sy(p.y)); }).join(' ') + '"/>';
      points.forEach(function (p) { out += '<circle class="dot" cx="' + r1(sx(p.x)) + '" cy="' + r1(sy(p.y)) + '" r="4"><title>' + esc(p.label) + '</title></circle>'; });
      out += '<text class="axis" x="' + m.l + '" y="' + (H - 8) + '">' + esc(points[0].tick || '') + '</text><text class="axis" x="' + (W - m.r) + '" y="' + (H - 8) + '" text-anchor="end">' + esc(points[points.length - 1].tick || '') + '</text>';
    }
    return out + '</svg>';
  }
  return { chart: chart, esc: esc };
});
