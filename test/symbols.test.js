'use strict';
const test = require('node:test'), assert = require('node:assert');
const S = require('../src/symbols');
test('registry: 22 symbols, valid unique hub names, digits follow the app scale rule', () => {
  assert.strictEqual(S.IDS.length, 22);
  const d = id => S.REG[id].digits;
  assert.deepStrictEqual([d('XAUUSD'), d('EURUSD'), d('USDJPY'), d('EURJPY'), d('USA30IDXUSD'), d('JPNIDXJPY'), d('BRENTCMDUSD'), d('BTCUSD'), d('ETHUSD'), d('XAGUSD')], [3, 5, 3, 3, 3, 3, 3, 1, 1, 3]);
  assert.strictEqual(S.REG.USATECHIDXUSD.sym, 'USTECHIDXUSD'); assert.strictEqual(S.REG.USATECHIDXUSD.dkid, 'USATECHIDXUSD');
  for (const r of Object.values(S.REG)) assert.match(r.sym, /^[A-Z0-9]{3,12}$/);
});
test('plan: only complete months, chunked, inputs match the upload workflow', () => {
  const p = S.plan({ ids: ['XAUUSD', 'EURUSD'], fromMonth: '2025-11', toMonth: '2026-11', today: '2026-11-29', chunk: 6 });
  assert.deepStrictEqual(p.skipped, [{ month: '2026-11', reason: 'month not complete yet' }]);
  assert.strictEqual(p.runs.length, 4);
  assert.deepStrictEqual(p.runs[0], { sym: 'XAUUSD', dkid: 'XAUUSD', from: '2025-11-01', to: '2026-04-30', digits: 3 });
  assert.deepStrictEqual(p.runs[3], { sym: 'EURUSD', dkid: 'EURUSD', from: '2026-05-01', to: '2026-10-31', digits: 5 });
  assert.strictEqual(S.plan({ ids: ['XAUUSD'], fromMonth: '2026-11', toMonth: '2026-11', today: '2026-12-02' }).runs.length, 1, 'complete two days after month end');
  assert.strictEqual(S.plan({ ids: ['XAUUSD'], fromMonth: '2026-11', toMonth: '2026-11', today: '2026-12-01' }).runs.length, 0);
  assert.throws(() => S.plan({ ids: ['NOPE'], fromMonth: '2026-01', toMonth: '2026-02', today: '2026-11-29' }), /unknown symbol/);
});
test('scale guard catches a wrong digits value, never blocks unknown symbols', () => {
  const row = c => [{ t: 0, o: c, h: c, l: c, c }];
  assert.ok(S.scaleLooksRight('EURUSD', row(108000), 5)); assert.ok(!S.scaleLooksRight('EURUSD', row(108000), 3)); assert.ok(S.scaleLooksRight('XAUUSD', row(1), 3));
});
