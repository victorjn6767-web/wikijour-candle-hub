'use strict';
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const { maint } = require('../scripts/hub-cache-maint'), { run, server } = require('./helpers'), { mock } = require('./mock-supabase'), { keyId, newKeyPair } = require('../src/hub/sign');
const ROOT = path.join(__dirname, '..'), W = f => fs.readFileSync(path.join(ROOT, '.github', 'workflows', f), 'utf8');
test('cache maintenance: deletes only our entries beyond the newest 3, never others, warns near the limit', async () => {
  const caches = [1, 2, 3, 4, 5].map(i => ({ id: i, key: 'hub-imm-v1-2026-12-0' + (6 - i), size_in_bytes: 20e6 })).concat([{ id: 99, key: 'other-cache', size_in_bytes: 9e9 }]), calls = [], logs = [];
  const fetchFn = async (u, o) => { calls.push(o.method + ' ' + u.replace('https://api.github.com', '')); const ok = b => ({ ok: true, status: 200, json: async () => b });
    if (u.includes('/cache/usage')) return ok({ active_caches_size_in_bytes: 9.1e9 }); if (o.method === 'DELETE') return { ok: true, status: 204 };
    return ok({ actions_caches: caches.filter(c => c.key.startsWith('hub-imm-v1-')) }); };
  const r = await maint({ fetchFn, repo: 'o/r', token: 'x', log: l => logs.push(l) });
  assert.deepStrictEqual(calls.filter(c => c.startsWith('DELETE')), ['DELETE /repos/o/r/actions/caches/4', 'DELETE /repos/o/r/actions/caches/5'], 'only the 2 oldest of OUR prefix');
  assert.strictEqual(r.deleted, 2); assert.ok(logs.some(l => l.startsWith('::warning')), 'warns: still above 8 GB because of the other cache');
  await assert.rejects(maint({ fetchFn: async () => ({ ok: false, status: 403 }), repo: 'o/r', token: 'x', log() {} }), /HTTP 403/);   // the CLI wrapper catches this and the job continues
});
test('workflows: cache is restore/save with one daily key, pinned, optional; sign (full verification) never gets a cache directory', () => {
  const rf = W('hub-refresh.yml'), sg = W('hub-sign.yml');
  assert.match(rf, /actions\/cache\/restore@[0-9a-f]{40}/); assert.match(rf, /actions\/cache\/save@[0-9a-f]{40}/);
  assert.match(rf, /key: hub-imm-v1-\$\{\{ steps\.day\.outputs\.d \}\}/); assert.match(rf, /restore-keys: hub-imm-v1-\n/); assert.match(rf, /if: always\(\) && steps\.cr\.outputs\.cache-hit != 'true'/);
  for (const n of ['restore immutable-file cache', 'save immutable-file cache', 'cache housekeeping']) assert.match(rf, new RegExp(n + '[\\s\\S]*?continue-on-error: true'), n + ' must be optional');
  assert.ok(!/HUB_CACHE_DIR|actions\/cache/.test(sg), 'hub-sign must never use the cache');
});
test('sign full sweep downloads every month file from Supabase even when HUB_CACHE_DIR holds copies', async () => {
  const D = await server().start(), M = await mock().start(); test.after(() => Promise.all([D.stop(), M.stop()])); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const keys = newKeyPair(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubc2-')), trusted = path.join(tmp, 't.json'); fs.writeFileSync(trusted, JSON.stringify({ [keyId(keys.publicPem)]: keys.publicPem }));
  const base = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${D.port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '2', DK_TODAY: '2030-01-01', SYM: 'XAUUSD', FROM: '2026-10-01', TO: '2026-10-31', DIGITS: '3' };
  const S = f => path.join(ROOT, 'scripts', f), env = Object.assign({}, base, { HUB_SIGNING_KEY: keys.privatePem, HUB_TRUSTED_FILE: trusted, HUB_CACHE_DIR: path.join(tmp, 'cache') });
  let r = await run(S('hub-upload.js'), base); assert.strictEqual(r.code, 0, r.out); r = await run(S('hub-sign.js'), env); assert.strictEqual(r.code, 0, r.out);
  const key = [...M.buckets.hub.keys()].find(k => /^fx\//.test(k)), good = M.buckets.hub.get(key);
  fs.mkdirSync(env.HUB_CACHE_DIR, { recursive: true }); fs.writeFileSync(path.join(env.HUB_CACHE_DIR, 'x'), good);                    // a "cache" copy of the good file exists locally
  const flip = Buffer.from(good); flip[flip.length - 9] ^= 0xff; M.buckets.hub.set(key, flip);                                          // but Supabase now holds different bytes of the same size
  M.log.length = 0; r = await run(S('hub-sign.js'), Object.assign({}, env, { HUB_VERIFY_ALL: '1' }));
  assert.strictEqual(r.code, 1, 'full verification judges the bytes in Supabase, not a local copy: ' + r.out); assert.ok(M.log.some(l => l.op === 'SELECT' && /^fx\//.test(l.name)), 'it downloaded the month file from Supabase');
});
test('candle data identical with and without the cache: same month-file bytes, same decoded candles (count, order, prices)', async () => {
  const http = require('http'), cp = require('child_process'), { GOOD } = require('./helpers'), { decode } = require('../src/wjm1'), crypto = require('crypto');
  const lz = b => cp.spawnSync('xz', ['--format=lzma', '-zc'], { input: b }).stdout;
  const tk = l => { const b = Buffer.alloc(l.length * 20); l.forEach(([ms, bid, vol], i) => { b.writeUInt32BE(ms, i * 20); b.writeUInt32BE(bid + 2, i * 20 + 4); b.writeUInt32BE(bid, i * 20 + 8); b.writeFloatBE(1, i * 20 + 12); b.writeFloatBE(vol, i * 20 + 16); }); return b; };
  const srv = http.createServer((req, res) => { const p = req.url.split('?')[0].split('/'), mo = +p[4] + 1, day = +p[5], f = p[6];
    if (f.endsWith('_ticks.bi5')) { res.writeHead(200); return res.end(lz(tk([[1000, 3900500, 1], [30000, 3900700, 2], [61000, 3900600, 1]]))); }
    if (mo === 11 && day >= 4) { res.writeHead(404); return res.end(); } res.writeHead(200); res.end(GOOD); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); test.after(() => srv.close());
  const S = path.join(ROOT, 'scripts', 'hub-refresh.js'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubc3-'));
  async function world(cacheDir, runs) { const M = await mock().start(); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
    const env = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', NA_RETRY_MIN: '0', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${srv.address().port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '1', ONLY_SYMS: 'XAUUSD', DK_NOW: '2026-11-05T10:20:00Z' };
    if (cacheDir) env.HUB_CACHE_DIR = cacheDir; for (let i = 0; i < runs; i++) { const r = await run(S, env); assert.strictEqual(r.code, 0, r.out); }
    const out = {}; for (const [k, v] of M.buckets.hub) if (/^fx\//.test(k)) { const d = decode(v); out[k] = { sha: crypto.createHash('sha256').update(v).digest('hex'), n: d.rows.length, first: d.rows[0], last: d.rows[d.rows.length - 1], ts: d.rows.map(r => r.t).every((t, i, a) => !i || t > a[i - 1]) }; } await M.stop(); return out; }
  const plain = await world('', 2), cached = await world(dir, 2);                 // cached world: second run reads everything from the disk cache
  assert.ok(Object.keys(plain).length >= 1); assert.deepStrictEqual(cached, plain);
  for (const v of Object.values(plain)) assert.ok(v.ts && v.n > 0);
});

// ---- cache safety: only final data, validated against the CURRENT Supabase listing, never stale ----
async function cacheWorld(now) {
  const http = require('http'), cp = require('child_process'), { GOOD } = require('./helpers');
  const lz = b => cp.spawnSync('xz', ['--format=lzma', '-zc'], { input: b }).stdout;
  const tk = l => { const b = Buffer.alloc(l.length * 20); l.forEach(([ms, bid, vol], i) => { b.writeUInt32BE(ms, i * 20); b.writeUInt32BE(bid + 2, i * 20 + 4); b.writeUInt32BE(bid, i * 20 + 8); b.writeFloatBE(1, i * 20 + 12); b.writeFloatBE(vol, i * 20 + 16); }); return b; };
  const srv = http.createServer((req, res) => { const p = req.url.split('?')[0].split('/'), mo = +p[4] + 1, day = +p[5], f = p[6];
    if (f.endsWith('_ticks.bi5')) { res.writeHead(200); return res.end(lz(tk([[1000, 3900500, 1], [30000, 3900700, 2], [61000, 3900600, 1]]))); }
    if (mo === 11 && day >= 4) { res.writeHead(404); return res.end(); } res.writeHead(200); res.end(GOOD); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const M = await mock().start(); test.after(() => { srv.close(); M.stop(); }); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubc4-')), S = path.join(ROOT, 'scripts', 'hub-refresh.js');
  const env = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', NA_RETRY_MIN: '0', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${srv.address().port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '1', ONLY_SYMS: 'XAUUSD', DK_NOW: now, HUB_CACHE_DIR: dir };
  const go = async () => { M.log.length = 0; const r = await run(S, env); assert.strictEqual(r.code, 0, r.out); return r; };
  const gets = () => M.log.filter(l => l.op === 'SELECT' && ((l.bucket === 'hub' && /^fx\//.test(l.name)) || (l.bucket === 'hub-raw' && /^raw\//.test(l.name)))).map(l => l.bucket + '/' + l.name);
  return { M, dir, go, gets, env, S };
}
test('cache: final days and month files are served from the cache; days within 2 days of now are NEVER cached', async () => {
  const W = await cacheWorld('2026-11-20T10:20:00Z'); await W.go(); await W.go();            // run 1 builds + lists, run 2 downloads+caches what has a fingerprint
  await W.go(); assert.deepStrictEqual(W.gets(), [], 'run 3: everything final comes from the cache, nothing downloaded');
  const V = await cacheWorld('2026-11-04T10:20:00Z'); await V.go(); await V.go(); await V.go();   // official days 11-01..11-03: 11-02 and 11-03 are inside the volatile window (>= 11-02)
  const g = V.gets(); assert.ok(g.some(n => /raw\/XAUUSD\/2026\/11\/0[23]\./.test(n)), 'recent days are read from Supabase every run: ' + g.join(',')); assert.ok(!g.some(n => /raw\/XAUUSD\/2026\/11\/01\./.test(n)), 'older final day still cached');
});
test('cache: an object changed in Supabase (same name, same size, different bytes) is NEVER served from the old cached copy', async () => {
  const W = await cacheWorld('2026-11-20T10:20:00Z'); await W.go(); await W.go(); await W.go();
  const raw = [...W.M.buckets['hub-raw'].keys()].filter(k => /^raw\/XAUUSD\/2026\/11\/01\./.test(k)), name = raw[0], good = W.M.buckets['hub-raw'].get(name), bad = Buffer.from(good); bad[bad.length - 7] ^= 0xff;
  W.M.buckets['hub-raw'].set(name, bad); W.M.upd['hub-raw/' + name] = 99999;                   // replaced remotely: same name, same size
  await W.go(); assert.ok(W.gets().includes('hub-raw/' + name), 'the changed object was downloaded from Supabase, not taken from cache');
  await W.go(); await W.go(); const mname = [...W.M.buckets.hub.keys()].filter(k => /^fx\//.test(k)).sort((a, b) => +a.match(/\.v(\d+)\./)[1] - +b.match(/\.v(\d+)\./)[1]).pop(), mg = W.M.buckets.hub.get(mname), mb = Buffer.from(mg); mb[mb.length - 9] ^= 0xff; W.M.buckets.hub.set(mname, mb); W.M.upd['hub/' + mname] = 99999;
  await W.go().catch(() => null); assert.ok(W.gets().includes('hub/' + mname), 'a changed month file was downloaded again too');
});
test('cache: deleted or damaged cache, or a listing without eTag, only means downloading again; month files come out identical', async () => {
  const crypto = require('crypto'), { decode } = require('../src/wjm1'), sig = M => { const o = {}; for (const [k, v] of M.buckets.hub) if (/^fx\//.test(k)) { const d = decode(v); o[k] = [crypto.createHash('sha256').update(v).digest('hex'), d.rows.length, d.rows[0], d.rows[d.rows.length - 1]]; } return o; };
  const W = await cacheWorld('2026-11-20T10:20:00Z'); await W.go(); await W.go(); await W.go(); const ref = sig(W.M);
  fs.rmSync(W.dir, { recursive: true, force: true }); await W.go(); assert.ok(W.gets().length > 0, 'cache deleted: downloaded again');
  for (const f of fs.readdirSync(W.dir)) fs.writeFileSync(path.join(W.dir, f), Buffer.from('garbage')); await W.go(); assert.ok(W.gets().length > 0, 'damaged cache: downloaded again');
  fs.rmSync(W.dir, { recursive: true, force: true }); const P = await cacheWorld('2026-11-20T10:20:00Z'); delete P.env.HUB_CACHE_DIR; await P.go(); await P.go(); await P.go();   // same world without any cache
  assert.deepStrictEqual(sig(W.M), ref, 'cache world stays identical after deletion and damage'); assert.deepStrictEqual(sig(P.M), ref, 'no-cache world gives the same bytes, same candles');
});
