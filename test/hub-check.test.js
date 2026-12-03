'use strict';
const test = require('node:test'), assert = require('node:assert'), { check, gapHours, scheduled } = require('../src/hub/check');
const W0 = Date.UTC(2026, 11, 2, 0, 0) / 1e3, W1 = W0 + 86400;   // Wed 2026-12-02 (US winter time: 17:00 NY = 22:00 UTC)
const mk = (skip) => { const a = []; for (let t = W0; t < W1; t += 60) if (!skip(t)) a.push(t); return a; };
test('check: calendar follows US DST (daily break 22:00-23:00 UTC in winter, 21:00-22:00 in summer)', () => {
  assert.strictEqual(scheduled('idx', Date.UTC(2026, 11, 2, 22, 30)), false); assert.strictEqual(scheduled('idx', Date.UTC(2026, 11, 2, 23, 0)), true);
  assert.strictEqual(scheduled('idx', Date.UTC(2026, 6, 1, 21, 30)), false); assert.strictEqual(scheduled('idx', Date.UTC(2026, 6, 1, 22, 0)), true);
  assert.strictEqual(scheduled('fx', Date.UTC(2026, 11, 2, 22, 30)), true);   // forex has no daily break
});
test('check: a hole in one symbol is a gap; the same time in the daily break or a short quiet hole is not', () => {
  const R = {}; for (const s of ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD']) R[s] = mk(() => false);
  R.GBPUSD = mk(t => t >= W0 + 3 * 3600 && t < W0 + 5.5 * 3600);                    // 03:00-05:30 missing
  R.USDJPY = mk(t => t >= W0 + 10 * 3600 && t < W0 + 10 * 3600 + 120);              // 2 minutes: ignored
  const o = check(R, W0, W1 + 3600 * 5, { now: W1 + 3600 * 5 });
  assert.strictEqual(o.GBPUSD.status, 'GAPS'); assert.strictEqual(o.GBPUSD.gaps.length, 1); assert.strictEqual(o.GBPUSD.gaps[0].min, 150);
  assert.deepStrictEqual(gapHours(o.GBPUSD.gaps), ['2026-12-02|3', '2026-12-02|4', '2026-12-02|5']);
  assert.strictEqual(o.USDJPY.status, 'OK'); assert.strictEqual(o.EURUSD.status, 'OK');
});
test('check: indices missing for hours while forex trades is a gap, but not inside the 22:00-23:00 UTC break', () => {
  const R = {}; for (const s of ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD']) R[s] = mk(() => false);
  for (const s of ['US30', 'NDX100', 'SPX500']) R[s] = mk(t => (t >= W0 + 10 * 3600 && t < W0 + 20 * 3600) || (t >= W0 + 22 * 3600 && t < W0 + 23 * 3600));
  const o = check(R, W0, W1, { now: W1 + 7200 });
  assert.strictEqual(o.NDX100.gaps.length, 1); assert.strictEqual(o.NDX100.gaps[0].min, 600);   // the break (22-23) is never counted
});
