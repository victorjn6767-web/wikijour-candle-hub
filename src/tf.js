'use strict';
// M1 -> higher timeframes. Pure functions over rows [{t,o,h,l,c,v}] (t = UTC seconds, integer prices as stored in WJM1).
// Alignment is a parameter, not a decision: default buckets are UTC-aligned (D1 at 00:00 UTC, W1 on Monday 00:00 UTC).
// A session-aligned day/week (e.g. the 22:00 UTC FX rollover) is `anchor` seconds past those boundaries. Nothing here is published.
const TF = { M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800 };
const MON = 4 * 86400;                                           // 1970-01-05 is a Monday: first Monday-aligned week boundary
const bucketOf = (t, tf, anchor) => { const off = (tf === TF.W1 ? MON : 0) + anchor; return Math.floor((t - off) / tf) * tf + off; };

function aggregate(rows, tf, { anchor = 0 } = {}) {
  if (!(tf >= 60) || tf % 60) throw new Error('bad timeframe');
  const out = []; let cur = null;
  for (let i = 0; i < rows.length; i++) {
    const k = rows[i]; if (i && k.t <= rows[i - 1].t) throw new Error('rows must be strictly increasing');
    const b = bucketOf(k.t, tf, anchor);
    if (!cur || cur.t !== b) { cur = { t: b, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, n: 1 }; out.push(cur); continue; }
    if (k.h > cur.h) cur.h = k.h; if (k.l < cur.l) cur.l = k.l; cur.c = k.c; cur.v += k.v; cur.n++;
  }
  return out;
}
// Two aggregates of consecutive ranges (e.g. two month files): the boundary bucket may be split across them; merge it back.
function mergeBars(a, b) {
  if (!a.length) return b.slice(); if (!b.length) return a.slice();
  const x = a[a.length - 1], y = b[0]; if (y.t < x.t) throw new Error('ranges overlap or are out of order');
  if (x.t !== y.t) return a.concat(b);
  const m = { t: x.t, o: x.o, h: Math.max(x.h, y.h), l: Math.min(x.l, y.l), c: y.c, v: x.v + y.v, n: x.n + y.n };
  return a.slice(0, -1).concat([m], b.slice(1));
}
// Independent check: every bar is recomputed from the M1 rows with separate code, then compared field by field.
function validate(rows, bars, tf, { anchor = 0 } = {}) {
  const errs = [], ref = new Map(); let n = 0;
  for (const k of rows) {
    const t = bucketOf(k.t, tf, anchor), r = ref.get(t);
    if (!r) ref.set(t, { o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, n: 1 }); else { r.h = Math.max(r.h, k.h); r.l = Math.min(r.l, k.l); r.c = k.c; r.v += k.v; r.n++; }
  }
  for (let i = 1; i < bars.length; i++) if (bars[i].t <= bars[i - 1].t) errs.push('buckets not increasing');
  for (const b of bars) {
    n += b.n; const r = ref.get(b.t);
    if (b.h < Math.max(b.o, b.c) || b.l > Math.min(b.o, b.c)) errs.push('ohlc ' + b.t);
    if (!r) { errs.push('bar without minutes ' + b.t); continue; }
    if (r.o !== b.o || r.h !== b.h || r.l !== b.l || r.c !== b.c || r.n !== b.n || Math.abs(r.v - b.v) > 1e-6 * Math.max(1, Math.abs(r.v))) errs.push('bar differs from its minutes ' + b.t);
  }
  if (ref.size !== bars.length) errs.push(`bucket count ${bars.length} != ${ref.size}`); if (n !== rows.length) errs.push(`row count ${n} != ${rows.length}`);
  return { ok: errs.length === 0, errors: errs.slice(0, 10) };
}
module.exports = { TF, aggregate, mergeBars, validate, bucketOf };
