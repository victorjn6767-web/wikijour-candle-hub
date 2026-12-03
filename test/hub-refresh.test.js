'use strict';
process.env.HUB_ALLOW_LOOPBACK = '1';
// Tick -> provisional M1, and the refresh job end to end (simulated Supabase + simulated Dukascopy; nothing real is contacted).
const test = require('node:test'), assert = require('node:assert'), cp = require('child_process'), http = require('http'), path = require('path');
const { ticksToM1 } = require('../src/dukascopy-ticks'), { run, GOOD } = require('./helpers'), { mock } = require('./mock-supabase'), { HubReader } = require('../src/hub/verify');
const { Store } = require('../src/hub/store'), { finalize } = require('../src/hub/publish'), { newKeyPair, keyId } = require('../src/hub/sign');
const lz = b => cp.spawnSync('xz', ['--format=lzma', '-zc'], { input: b }).stdout;
function ticks(list) { const b = Buffer.alloc(list.length * 20); list.forEach(([ms, bid, vol], i) => { b.writeUInt32BE(ms, i * 20); b.writeUInt32BE(bid + 2, i * 20 + 4); b.writeUInt32BE(bid, i * 20 + 8); b.writeFloatBE(1, i * 20 + 12); b.writeFloatBE(vol, i * 20 + 16); }); return b; }
test('ticksToM1: bid OHLC per minute, volume summed, minutes without ticks produce no row, bad records ignored', () => {
  const rows = ticksToM1(ticks([[1000, 100, 1], [20000, 105, 2], [59000, 98, 1], [61000, 99, 4], [3599999, 120, 1], [3600000, 130, 1], [5000, 0, 1]]), 1767225600);
  assert.deepStrictEqual(rows.map(r => [r.t - 1767225600, r.o, r.h, r.l, r.c, r.v]), [[0, 100, 105, 98, 98, 4], [60, 99, 99, 99, 99, 4], [3540, 120, 120, 120, 120, 1]]);
  assert.throws(() => ticksToM1(Buffer.alloc(21), 0), /bad tick length/);
});
test('refresh job: official days stay official, days without an official file become provisional, the next run replaces them, signed manifest verifies', async () => {
  const state = { officialFrom: 4, t503: false };                                   // official day files exist only for days < officialFrom of 2026-11 (days of 2026-10 always exist)
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0].split('/'), mo = +p[4] + 1, day = +p[5], f = p[6];
    if (f.endsWith('_ticks.bi5') && state.t503) { res.writeHead(503); return res.end(); }
    if (f.endsWith('_ticks.bi5')) { res.writeHead(200); return res.end(lz(ticks([[1000, 3900500, 1], [30000, 3900700, 2], [61000, 3900600, 1]]))); }
    if (mo === 11 && day >= state.officialFrom) { res.writeHead(404); return res.end(); }
    res.writeHead(200); res.end(GOOD);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const M = await mock().start(); test.after(() => { srv.close(); M.stop(); });
  M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer'); M.addUser('r@x', 'reader-pass-77c1', 'hub_reader');
  const env = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', NA_RETRY_MIN: '0', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${srv.address().port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '1', ONLY_SYMS: 'XAUUSD', DK_NOW: '2026-11-05T10:20:00Z' };
  const S = f => path.join(__dirname, '..', 'scripts', f), keys = newKeyPair(), trusted = { [keyId(keys.publicPem)]: keys.publicPem };
  const W = new Store({ url: M.url, expectedHost: M.host, anonKey: M.anon, email: 'w@x', password: 'writer-pass-9f3a' }), R = new Store({ url: M.url, expectedHost: M.host, anonKey: M.anon, email: 'r@x', password: 'reader-pass-77c1' });
  let r = await run(S('hub-refresh.js'), env); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /PROGRESS[\s\S]*check=/);
  assert.match(r.out, /XAUUSD 2026-11: .*official=3d prov=\[04,05\]/); assert.match(r.out, /published v1/);
  await finalize({ store: W, privatePem: keys.privatePem });
  const rd = new HubReader({ read: (p, max) => R.get('hub', p, max), trusted }); let d = await rd.month('XAUUSD', '2026-11');
  const nProv = d.runs.filter(x => x[0] === 1).reduce((a, x) => a + x[1], 0), nOff = d.runs.filter(x => x[0] === 0).reduce((a, x) => a + x[1], 0);
  assert.ok(nProv > 0 && nOff === 3 * 60 && nProv + nOff === d.rows.length, JSON.stringify(d.runs));
  r = await run(S('hub-refresh.js'), env); assert.match(r.out, /unchanged v1/);   // idempotent
  state.t503 = true; r = await run(S('hub-refresh.js'), Object.assign({}, env, { DK_NOW: '2026-11-05T11:30:00Z' })); assert.match(r.out, /prov=\[04,05\]/); assert.match(r.out, /unchanged v1/);   // ticks failing (503) must not shrink the published provisional minutes
  state.t503 = false; state.officialFrom = 99; r = await run(S('hub-refresh.js'), Object.assign({}, env, { DK_NOW: '2026-11-06T10:20:00Z' })); assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /official=6d prov=\[\]/); assert.match(r.out, /published v2/);   // days 4,5 became official: provisional minutes replaced by the official ones
  await finalize({ store: W, privatePem: keys.privatePem }); d = await new HubReader({ read: (p, max) => R.get('hub', p, max), trusted }).month('XAUUSD', '2026-11');
  assert.strictEqual(d.runs.filter(x => x[0] === 0).reduce((a, x) => a + x[1], 0), 6 * 60);
});
