'use strict';
process.env.HUB_ALLOW_LOOPBACK = '1';
const test = require('node:test'), assert = require('node:assert'), cp = require('child_process');
const { mock } = require('./mock-supabase'), { Store } = require('../src/hub/store'), { Publisher, isFiller } = require('../src/hub/publish');
// A day file with `real` genuine minutes followed by flat zero-volume filler up to 1440 rows (how Dukascopy pads closed hours).
function day(real) {
  const n = 1440, b = Buffer.alloc(n * 24); let p = 3900000;
  for (let i = 0; i < n; i++) {
    let o = p, c = o, h = o, l = o, v = 0;
    if (i < real) { c = o + ((i * 7) % 9) - 4; h = Math.max(o, c) + 2; l = Math.min(o, c) - 1; v = (((i * 13) % 200) + 1) / 1e5; }
    b.writeUInt32BE(i * 60, i * 24); b.writeUInt32BE(o, i * 24 + 4); b.writeUInt32BE(c, i * 24 + 8); b.writeUInt32BE(l, i * 24 + 12); b.writeUInt32BE(h, i * 24 + 16); b.writeFloatBE(v, i * 24 + 20); p = c;
  }
  return cp.spawnSync('xz', ['--format=lzma', '-zc'], { input: b }).stdout;
}
const dates = []; for (let d = 1; d <= 31; d++) { const s = `2026-10-${String(d).padStart(2, '0')}`; if (new Date(s + 'T00:00:00Z').getUTCDay() !== 6) dates.push(s); }
const HOLIDAY = '2026-10-12', fetchDay = async d => ({ kind: 'ok', buf: day(d === HOLIDAY ? 0 : 120) });
async function env(opt = {}) {
  const S = await mock().start(); S.addUser('w@x', 'pw-writer', 'hub_writer'); test.after(() => S.stop());
  const W = new Store({ url: S.url, expectedHost: S.host, anonKey: S.anon, email: 'w@x', password: 'pw-writer' });
  return { W, pub: o => new Publisher(Object.assign({ store: W, sym: 'XAUUSD', digits: 3 }, opt, o)) };
}
test('isFiller: only a flat candle with zero volume', () => {
  assert.ok(isFiller({ o: 5, h: 5, l: 5, c: 5, v: 0 })); assert.ok(!isFiller({ o: 5, h: 5, l: 5, c: 5, v: 0.1 })); assert.ok(!isFiller({ o: 5, h: 6, l: 5, c: 5, v: 0 }));
});
test('default (flag off): month rows are unchanged (filler kept), but filler and closed days are reported', async () => {
  const E = await env(), p = E.pub(); await p.syncDays(dates, fetchDay); const b = await p.buildMonth('2026-10');
  assert.ok(b.complete); assert.strictEqual(b.rows, dates.length * 1440); assert.strictEqual(b.filler, (dates.length - 1) * 1320 + 1440); assert.deepStrictEqual(b.closedDays, [HOLIDAY]);
});
test('dropFiller on: only real minutes are stored; the holiday contributes nothing; the month is still complete', async () => {
  const E = await env({ dropFiller: true }), p = E.pub(); await p.syncDays(dates, fetchDay); const b = await p.buildMonth('2026-10');
  assert.ok(b.complete); assert.strictEqual(b.rows, (dates.length - 1) * 120); assert.deepStrictEqual(b.closedDays, [HOLIDAY]);
});
test('404 is never proof of a closed day: a stored none is re-fetched unless the date is before the symbol start', async () => {
  const E = await env(), p = E.pub(); await p.load(); p.state.days['2026-10-05'] = { kind: 'none' }; p.state.days['2026-09-01'] = { kind: 'none' };
  let asked = []; await p.syncDays(['2026-10-05', '2026-09-01'], async d => { asked.push(d); return { kind: 'fail' }; });
  assert.deepStrictEqual(asked.sort(), ['2026-09-01', '2026-10-05'], 'no since: every none is re-checked');
  const q = E.pub({ since: '2026-10-01' }); await q.load(); q.state.days['2026-09-01'] = { kind: 'none' }; asked = [];
  await q.syncDays(['2026-09-01'], async d => { asked.push(d); return { kind: 'fail' }; }); assert.deepStrictEqual(asked, [], 'before the start date a none is honoured');
});
