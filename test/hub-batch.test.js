'use strict';
process.env.HUB_ALLOW_LOOPBACK = '1';
const test = require('node:test'), assert = require('node:assert');
const { mock } = require('./mock-supabase'), { Store } = require('../src/hub/store'), { Publisher } = require('../src/hub/publish'), { parse } = require('../src/hub/manifest'), { GOOD } = require('./helpers');
const dates = []; for (let d = 1; d <= 31; d++) { const s = `2026-10-${String(d).padStart(2, '0')}`; if (new Date(s + 'T00:00:00Z').getUTCDay() !== 6) dates.push(s); }
test('several symbols in ONE run extend one candidate manifest (nothing is overwritten); without sharing the second would erase the first', async () => {
  const S = await mock().start(); S.addUser('w@x', 'pw', 'hub_writer'); test.after(() => S.stop());
  const W = new Store({ url: S.url, expectedHost: S.host, anonKey: S.anon, email: 'w@x', password: 'pw' }), shared = {}, fd = async () => ({ kind: 'ok', buf: GOOD });
  for (const [sym, dg] of [['XAUUSD', 3], ['EURUSD', 5], ['USTECHIDXUSD', 3]]) {
    const p = new Publisher({ store: W, sym, digits: dg, shared }); await p.syncDays(dates, fd); const b = await p.buildMonth('2026-10'); assert.ok(b.complete); assert.ok((await p.publishMonth('2026-10', b)).changed);
  }
  const m = parse(await W.get('hub-raw', 'candidate/manifest.json'));
  assert.deepStrictEqual(Object.keys(m.symbols).sort(), ['EURUSD', 'USTECHIDXUSD', 'XAUUSD']); assert.strictEqual(m.symbols.EURUSD.digits, 5);
  const bad = {}, a = new Publisher({ store: W, sym: 'XAUUSD', digits: 3 }), c = new Publisher({ store: W, sym: 'GBPUSD', digits: 5 });   // separate holders = the old behaviour
  await a.candidate(); await c.candidate(); assert.notStrictEqual(a._sh, c._sh);
});
