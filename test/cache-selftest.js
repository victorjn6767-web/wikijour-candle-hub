'use strict';
// Real two-run cache check, run by .github/workflows/hub-cache-selftest.yml against an IN-PROCESS simulated Supabase (never the real project, no secrets).
// Dataset is synthetic but sized like the real refresh working set: 20 symbols x 2 months of raw days (~11 KB each) and 40 month files (~165 KB each).
process.env.HUB_ALLOW_LOOPBACK = '1';
const crypto = require('crypto'), fs = require('fs'), path = require('path'), { mock } = require('./mock-supabase'), { Store } = require('../src/hub/store'), { dayName } = require('../src/hub/publish'), { monthPath } = require('../src/hub/manifest');
const sha = b => crypto.createHash('sha256').update(b).digest('hex'), bytes = (seed, n) => { const out = Buffer.alloc(n); let h = crypto.createHash('sha256').update(seed).digest(), i = 0; while (i < n) { h.copy(out, i, 0, Math.min(32, n - i)); i += 32; h = crypto.createHash('sha256').update(h).digest(); } return out; };
(async () => {
  const dir = process.env.HUB_CACHE_DIR, M = await mock().start(); M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const SY = ['AUDCAD', 'CADJPY', 'CHFJPY', 'EURJPY', 'GBPCAD', 'GBPJPY', 'GBPUSD', 'NDX100', 'NZDUSD', 'SPX500', 'UKOUSD', 'US30', 'USDCAD', 'USDCHF', 'USDJPY', 'USOUSD', 'XAGUSD', 'AUDUSD', 'EURUSD', 'XAUUSD'], items = [];
  for (const sym of SY) {
    for (let d = 1; d <= 44; d++) { const date = `2026-${d > 22 ? '12' : '11'}-${String(d % 22 + 1).padStart(2, '0')}`, b = bytes(sym + date + d, 11200), name = dayName(sym, date, sha(b)); M.buckets['hub-raw'].set(name, b); items.push(['hub-raw', name, sha(b)]); }
    for (let m = 0; m < 2; m++) { const name = monthPath(sym, `2026-1${m + 1}`, 3 + m), b = bytes(name, 165000); M.buckets.hub.set(name, b); items.push(['hub', name, sha(b)]); } }
  const st = new Store({ url: M.url, expectedHost: M.host, anonKey: M.anon, email: 'w@x', password: 'writer-pass-9f3a', cacheDir: dir });
  const before = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0, t0 = Date.now(), c0 = process.cpuUsage();
  for (const [b, n, h] of items) { const got = await st.getImm(b, n, 8 << 20, h, 'fp-' + h); if (!got || sha(got) !== h) throw new Error('bad bytes ' + n); }
  const cpu = process.cpuUsage(c0), ci = st.cacheInfo();
  console.log('RESULT ' + JSON.stringify({ items: items.length, cacheFilesBeforeRun: before, diskHits: st.cs.disk, downloads: st.cs.miss, droppedBad: st.cs.dropped, downloadedMB: +(st.cs.dlBytes / 2 ** 20).toFixed(2), cacheFiles: ci.files, cacheMB: +(ci.bytes / 2 ** 20).toFixed(2), ms: Date.now() - t0, cpuMs: Math.round((cpu.user + cpu.system) / 1000), maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024) }));
  await M.stop(); process.exit(0);
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
