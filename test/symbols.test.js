'use strict';
const test = require('node:test'), assert = require('node:assert');
const S = require('../src/symbols');
test('registry: exactly the owner\'s 20 symbols, confirmed Dukascopy ids, digits follow the app scale rule', () => {
  assert.deepStrictEqual(S.IDS, 'AUDCAD AUDUSD XAUUSD US30 NDX100 SPX500 EURUSD GBPUSD GBPJPY GBPCAD USDJPY USDCHF USDCAD NZDUSD EURJPY CADJPY UKOUSD USOUSD XAGUSD CHFJPY'.split(' '));
  const d = id => S.REG[id].digits, k = id => S.REG[id].dkid;
  assert.deepStrictEqual([k('US30'), k('NDX100'), k('SPX500'), k('UKOUSD'), k('USOUSD'), k('XAUUSD')], ['USA30IDXUSD', 'USATECHIDXUSD', 'USA500IDXUSD', 'BRENTCMDUSD', 'LIGHTCMDUSD', 'XAUUSD']);
  assert.deepStrictEqual([d('XAUUSD'), d('EURUSD'), d('AUDCAD'), d('USDJPY'), d('CADJPY'), d('CHFJPY'), d('US30'), d('NDX100'), d('SPX500'), d('UKOUSD'), d('USOUSD'), d('XAGUSD')], [3, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
  for (const r of Object.values(S.REG)) assert.match(r.sym, /^[A-Z0-9]{3,12}$/);
  for (const x of ['BTCUSD', 'ETHUSD', 'EURGBP']) assert.ok(!S.REG[x], x + ' is not in the fixed list');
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
