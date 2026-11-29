'use strict';
const test = require('node:test'), assert = require('node:assert');
const P = require('../src/hub/provisional'), { encode, decode } = require('../src/wjm1');
const row = (t, c, v = 1) => ({ t, o: c - 1, h: c + 2, l: c - 3, c, v });
const T = 1760000040;                                    // multiple of 60
const fin = n => Array.from({ length: n }, (_, i) => row(T + i * 60, 1000 + i));
test('disabled by default', () => { delete process.env.HUB_PROVISIONAL; assert.strictEqual(P.enabled(), false); process.env.HUB_PROVISIONAL = '1'; assert.strictEqual(P.enabled(), true); delete process.env.HUB_PROVISIONAL; });
test('normalize: float prices become integers, junk is refused', () => {
  const r = P.normalize([{ t: T, o: 4012.3456, h: 4013.1, l: 4012, c: 4012.9, v: 3 }], 3); assert.deepStrictEqual(r[0], { t: T, o: 4012346, h: 4013100, l: 4012000, c: 4012900, v: 3 });
  assert.throws(() => P.normalize([{ t: T + 5, o: 1, h: 1, l: 1, c: 1 }], 3), /time/); assert.throws(() => P.normalize([{ t: T, o: 5, h: 4, l: 3, c: 5 }], 3), /ohlc/);
  assert.throws(() => P.normalize([{ t: T, o: 1, h: 1, l: 1, c: 1 }, { t: T, o: 1, h: 1, l: 1, c: 1 }], 3), /unsorted/);
});
test('overlay adds only newer minutes, existing rows win, runs describe the sources', () => {
  const cur = { rows: fin(5), runs: [[0, 5]] }, prov = [row(T + 3 * 60, 9999), row(T + 5 * 60, 2000), row(T + 6 * 60, 2001)];
  const o = P.overlay(cur, prov); assert.strictEqual(o.added, 2); assert.strictEqual(o.rows.length, 7); assert.deepStrictEqual(o.runs, [[0, 5], [1, 2]]); assert.strictEqual(o.rows[3].c, 1003);
});
test('applyFinal: final replaces provisional, tail stays provisional, final rows are never touched, idempotent', () => {
  const base = P.overlay({ rows: fin(2), runs: [[0, 2]] }, [row(T + 2 * 60, 1500), row(T + 3 * 60, 1501), row(T + 4 * 60, 1502), row(T + 5 * 60, 1503)]);
  const final = [...fin(2), row(T + 2 * 60, 1600), row(T + 4 * 60, 1502)];           // minute 3 has no final candle; minute 2 differs; minute 4 identical
  const r = P.applyFinal(base, final);
  assert.deepStrictEqual(r.audit, { replaced: 2, changed: 1, maxAbsDiff: 100, droppedNoFinal: 1, keptProvisional: 1 });
  assert.deepStrictEqual(r.rows.map(k => k.t), [0, 1, 2, 4, 5].map(i => T + i * 60)); assert.deepStrictEqual(r.runs, [[0, 4], [1, 1]]); assert.strictEqual(r.rows[2].c, 1600);
  const r2 = P.applyFinal(r, final); assert.deepStrictEqual({ rows: r2.rows, runs: r2.runs }, { rows: r.rows, runs: r.runs }); assert.strictEqual(r2.audit.replaced, 0);
  assert.throws(() => P.applyFinal(r, fin(1)), /already final/);
});
test('rows + runs survive the real WJM1 codec, so provenance is stored, not guessed', () => {
  const o = P.overlay({ rows: fin(4), runs: [[0, 4]] }, [row(T + 4 * 60, 2000), row(T + 5 * 60, 2001)]);
  const d = decode(encode(o.rows, 3, 1, o.runs)); assert.deepStrictEqual(d.rows.map(k => k.c), o.rows.map(k => k.c)); assert.deepStrictEqual(d.runs, [[0, 4], [1, 2]]);
});
