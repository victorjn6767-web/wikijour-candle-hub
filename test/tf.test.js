'use strict';
const test = require('node:test'), assert = require('node:assert');
const { TF, aggregate, mergeBars, validate } = require('../src/tf');
// deterministic M1 rows: Mon 2026-10-05 00:00 UTC .. Sun 2026-10-11, with a weekend gap and a few holes
function rows(fromIso, minutes, skip = () => false) {
  const t0 = Date.parse(fromIso) / 1e3, out = []; let p = 3900000;
  for (let i = 0; i < minutes; i++) { if (skip(i)) continue; const o = p, c = o + ((i * 7) % 11) - 5, h = Math.max(o, c) + (i % 4), l = Math.min(o, c) - (i % 3); p = c; out.push({ t: t0 + i * 60, o, h, l, c, v: (i % 5) + 1 }); }
  return out;
}
const R = rows('2026-10-05T00:00:00Z', 7 * 1440, i => i % 17 === 5 || (i >= 5 * 1440 + 1320 && i < 6 * 1440 + 1320));
test('every timeframe passes the independent validation (UTC alignment)', () => {
  for (const [name, tf] of Object.entries(TF)) { const b = aggregate(R, tf); const v = validate(R, b, tf); assert.ok(v.ok, name + ' ' + JSON.stringify(v.errors)); }
});
test('hand-checked H1 bucket and gaps are not filled', () => {
  const b = aggregate(R, TF.H1), first = R.filter(k => k.t < R[0].t + 3600);
  assert.strictEqual(b[0].t, R[0].t); assert.strictEqual(b[0].n, first.length); assert.strictEqual(b[0].o, first[0].o); assert.strictEqual(b[0].c, first[first.length - 1].c);
  assert.strictEqual(b[0].h, Math.max(...first.map(k => k.h))); assert.strictEqual(b[0].l, Math.min(...first.map(k => k.l)));
  assert.ok(b.every((x, i) => !i || x.t > b[i - 1].t)); assert.ok(b.length < 7 * 24, 'weekend hours without M1 produce no bar');
});
test('W1 buckets start on Monday 00:00 UTC; D1 on 00:00 UTC; anchor shifts a session-aligned day', () => {
  assert.strictEqual(new Date(aggregate(R, TF.W1)[0].t * 1e3).toISOString(), '2026-10-05T00:00:00.000Z');
  assert.strictEqual(new Date(aggregate(R, TF.D1)[1].t * 1e3).toISOString(), '2026-10-06T00:00:00.000Z');
  const a = aggregate(R, TF.D1, { anchor: 22 * 3600 }); assert.ok(a.every(x => (x.t - 22 * 3600) % 86400 === 0)); assert.ok(validate(R, a, TF.D1, { anchor: 22 * 3600 }).ok);
});
test('month-by-month aggregation merged equals whole-range aggregation (bucket split across the boundary)', () => {
  const cut = R.findIndex(k => k.t >= Date.parse('2026-10-07T13:20:00Z') / 1e3);
  for (const tf of [TF.M15, TF.H1, TF.H4, TF.D1, TF.W1]) assert.deepStrictEqual(mergeBars(aggregate(R.slice(0, cut), tf), aggregate(R.slice(cut), tf)), aggregate(R, tf), 'tf ' + tf);
});
test('validation really detects wrong aggregates', () => {
  const b = aggregate(R, TF.H1); const bad = (f) => { const c = b.map(x => ({ ...x })); f(c); return validate(R, c, TF.H1); };
  assert.ok(!bad(c => { c[3].h += 5; }).ok); assert.ok(!bad(c => { c[4].o += 1; }).ok); assert.ok(!bad(c => { c[5].c -= 1; }).ok); assert.ok(!bad(c => { c[6].v += 10; }).ok); assert.ok(!bad(c => { c.splice(7, 1); }).ok); assert.ok(!bad(c => { c[8].t += 60; }).ok);
});
test('input guards', () => { assert.throws(() => aggregate([{ t: 120, o: 1, h: 1, l: 1, c: 1, v: 0 }, { t: 60, o: 1, h: 1, l: 1, c: 1, v: 0 }], 300), /increasing/); assert.throws(() => aggregate(R, 90), /timeframe/); assert.deepStrictEqual(aggregate([], 300), []); });
