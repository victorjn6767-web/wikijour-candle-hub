'use strict';
process.env.HUB_ALLOW_LOOPBACK = '1';
// refresh must not download the same immutable month file twice in one run (prior provisional minutes + checker), and must not download what it just verified itself.
const test = require('node:test'), assert = require('node:assert'), cp = require('child_process'), http = require('http'), path = require('path');
const { run, GOOD } = require('./helpers'), { mock } = require('./mock-supabase');
const lz = b => cp.spawnSync('xz', ['--format=lzma', '-zc'], { input: b }).stdout;
function ticks(list) { const b = Buffer.alloc(list.length * 20); list.forEach(([ms, bid, vol], i) => { b.writeUInt32BE(ms, i * 20); b.writeUInt32BE(bid + 2, i * 20 + 4); b.writeUInt32BE(bid, i * 20 + 8); b.writeFloatBE(1, i * 20 + 12); b.writeFloatBE(vol, i * 20 + 16); }); return b; }
test('refresh: each month file is downloaded at most once per run; a published month is not downloaded again by the checker', async () => {
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0].split('/'), mo = +p[4] + 1, day = +p[5], f = p[6];
    if (f.endsWith('_ticks.bi5')) { res.writeHead(200); return res.end(lz(ticks([[1000, 3900500, 1], [30000, 3900700, 2], [61000, 3900600, 1]]))); }
    if (mo === 11 && day >= 4) { res.writeHead(404); return res.end(); }
    res.writeHead(200); res.end(GOOD);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const M = await mock().start(); test.after(() => { srv.close(); M.stop(); }); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const env = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', NA_RETRY_MIN: '0', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${srv.address().port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '1', ONLY_SYMS: 'XAUUSD', DK_NOW: '2026-11-05T10:20:00Z' };
  const gets = () => { const m = {}; for (const l of M.log) if (l.op === 'SELECT' && l.bucket === 'hub' && /^fx\//.test(l.name)) m[l.name] = (m[l.name] || 0) + 1; return m; };
  const S = path.join(__dirname, '..', 'scripts', 'hub-refresh.js');
  M.log.length = 0; let r = await run(S, env); assert.strictEqual(r.code, 0, r.out); const g1 = gets();
  M.log.length = 0; r = await run(S, env); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /unchanged v1/); const g2 = gets();
  console.log('month GETs run1', JSON.stringify(g1), 'run2', JSON.stringify(g2));
  for (const g of [g1, g2]) for (const [n, c] of Object.entries(g)) assert.ok(c <= 2, `${n} downloaded ${c}x in one run`);   // 1 = the publish read-back (run 1) or the single shared read (run 2); 2 = read-back + one reader
  assert.ok(Object.values(g2).every(c => c === 1), 'unchanged month: exactly one download in the run');
  assert.ok(Object.values(g1).every(c => c === 1), 'published month: only the read-back verification, the checker reuses it');
});
test('refresh with HUB_CACHE_DIR: second run downloads no raw days or month files; a damaged cache file is dropped and fetched again (never trusted)', async () => {
  const fs = require('fs'), os = require('os');
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0].split('/'), mo = +p[4] + 1, day = +p[5], f = p[6];
    if (f.endsWith('_ticks.bi5')) { res.writeHead(200); return res.end(lz(ticks([[1000, 3900500, 1], [30000, 3900700, 2], [61000, 3900600, 1]]))); }
    if (mo === 11 && day >= 4) { res.writeHead(404); return res.end(); }
    res.writeHead(200); res.end(GOOD);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const M = await mock().start(); test.after(() => { srv.close(); M.stop(); }); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubc-'));
  const env = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', NA_RETRY_MIN: '0', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${srv.address().port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '1', ONLY_SYMS: 'XAUUSD', DK_NOW: '2026-11-05T10:20:00Z', HUB_CACHE_DIR: dir };
  const S = path.join(__dirname, '..', 'scripts', 'hub-refresh.js'), n = () => M.log.filter(l => l.op === 'SELECT' && ((l.bucket === 'hub' && /^fx\//.test(l.name)) || (l.bucket === 'hub-raw' && /^raw\//.test(l.name)))).length;
  let r = await run(S, env); assert.strictEqual(r.code, 0, r.out); const first = n();
  M.log.length = 0; r = await run(S, env); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /unchanged v1/); const second = n();
  console.log('immutable GETs: first run', first, 'second run (cache)', second);
  assert.ok(first > 0 && second === 0, `second run downloaded ${second}`);
  for (const f of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, f), Buffer.from('damaged'));       // damage every cache file
  M.log.length = 0; r = await run(S, env); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /unchanged v1/); const healed = fs.readdirSync(dir).filter(f => !f.endsWith('.tmp') && fs.readFileSync(path.join(dir, f)).toString() !== 'damaged').length; assert.ok(n() > 0 && healed === n(), `every damaged file that was needed was re-downloaded and healed (downloads ${n()}, healed ${healed})`);   // unneeded stale files are simply left alone
  assert.ok(!/REJECTED/.test(r.out), 'no rejected day from a damaged cache');
});
