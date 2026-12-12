'use strict';
// hub-sign must not re-download month files that did not change (that was ~44 MB per sign run), yet still catch a changed, missing or damaged file.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const { run, server } = require('./helpers'), { mock } = require('./mock-supabase'), { keyId, newKeyPair } = require('../src/hub/sign');
const ROOT = path.join(__dirname, '..'), S = f => path.join(ROOT, 'scripts', f), tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubi-'));
async function world() {
  const D = await server().start(), M = await mock().start(); test.after(() => Promise.all([D.stop(), M.stop()]));
  M.addUser('w@x', 'writer-pass-9f3a', 'hub_writer');
  const keys = newKeyPair(), trusted = path.join(tmp(), 'trusted.json'); fs.writeFileSync(trusted, JSON.stringify({ [keyId(keys.publicPem)]: keys.publicPem }));
  const base = { HUB_URL: M.url, HUB_HOST: M.host, HUB_ANON_KEY: M.anon, HUB_ALLOW_LOOPBACK: '1', HUB_WRITER_EMAIL: 'w@x', HUB_WRITER_PASSWORD: 'writer-pass-9f3a', DK_BASE: `http://127.0.0.1:${D.port}/datafeed`, DK_WAIT_MS: '1', DK_DIRECT_TRIES: '2', DK_TODAY: '2030-01-01', SYM: 'XAUUSD', FROM: '2026-10-01', TO: '2026-10-31', DIGITS: '3' };
  return { M, base, sign: Object.assign({}, base, { HUB_SIGNING_KEY: keys.privatePem, HUB_TRUSTED_FILE: trusted }) };
}
const monthGets = M => M.log.filter(l => l.op === 'SELECT' && l.bucket === 'hub' && /^fx\//.test(l.name)).length;
test('sign: unchanged month files are not downloaded again; new, damaged or missing ones still fail or get verified', async () => {
  const W = await world(); let r = await run(S('hub-upload.js'), W.base); assert.strictEqual(r.code, 0, r.out);
  W.M.log.length = 0; r = await run(S('hub-sign.js'), W.sign); assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /verification passed for 1 month file\(s\) \(full sweep\)/, 'first publish verifies everything'); assert.strictEqual(monthGets(W.M), 1);
  W.M.log.length = 0; r = await run(S('hub-sign.js'), W.sign); assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /seq=2; reader-side verification passed for 0 month file\(s\); unchanged and not downloaded \(existence \+ size checked\): 1/); assert.strictEqual(monthGets(W.M), 0, 'no month file was downloaded');
  W.M.log.length = 0; r = await run(S('hub-sign.js'), Object.assign({}, W.sign, { HUB_VERIFY_ALL: '1' })); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /\(full sweep\)/); assert.strictEqual(monthGets(W.M), 1, 'forced full sweep downloads it');
  W.M.log.length = 0; r = await run(S('hub-sign.js'), Object.assign({}, W.sign, { HUB_FULL_EVERY: '2' })); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /seq=4; .*\(full sweep\)/, 'periodic sweep (every 2nd manifest here)');
  const key = [...W.M.buckets.hub.keys()].find(k => /^fx\//.test(k)), good = W.M.buckets.hub.get(key);
  W.M.buckets.hub.set(key, good.subarray(0, good.length - 5));                       // damaged: wrong size -> caught WITHOUT a full sweep
  r = await run(S('hub-sign.js'), W.sign); assert.strictEqual(r.code, 1, r.out); assert.match(r.out, /size mismatch/);
  W.M.buckets.hub.delete(key);                                                       // missing -> caught
  r = await run(S('hub-sign.js'), W.sign); assert.strictEqual(r.code, 1, r.out); assert.match(r.out, /month file missing/);
  const flip = Buffer.from(good); flip[flip.length - 9] ^= 0xff; W.M.buckets.hub.set(key, flip);   // same size, different bytes: only the full sweep can see it
  r = await run(S('hub-sign.js'), Object.assign({}, W.sign, { HUB_VERIFY_ALL: '1' })); assert.strictEqual(r.code, 1, r.out);
});
test('workflows: the refresh/sign chain is capped, cron skips while busy, sign has an on-demand full sweep', () => {
  const W = f => fs.readFileSync(path.join(ROOT, '.github', 'workflows', f), 'utf8'), rf = W('hub-refresh.yml'), sg = W('hub-sign.yml'), cr = W('hub-refresh-cron.yml');
  for (const y of [rf, sg]) { assert.match(y, /MAX_CHAIN: '2'/); assert.match(y, /-lt "\$MAX_CHAIN"/); assert.match(y, /depth:/); }
  assert.ok(!/sleep 60 && gh workflow run hub-refresh\.yml --ref "\$REF"$/m.test(rf), 'no unconditional self-dispatch');
  assert.match(sg, /-f depth="\$DEPTH"/); assert.match(rf, /-f depth="\$\(\(DEPTH \+ 1\)\)"/); assert.match(sg, /HUB_VERIFY_ALL/);
  assert.match(cr, /skip: \$busy/); for (const y of [rf, sg, cr]) for (const m of y.matchAll(/^\s+run: (.*)$/gm)) assert.ok(!/\$\{\{/.test(m[1]), 'expression inside run: ' + m[1]);
});
test('sign: HUB_FULL_DAILY=1 makes the first sign of a new UTC day a full sweep (off by default)', async () => {
  const W = await world(); let r = await run(S('hub-upload.js'), W.base); assert.strictEqual(r.code, 0, r.out); r = await run(S('hub-sign.js'), W.sign); assert.strictEqual(r.code, 0, r.out);
  r = await run(S('hub-sign.js'), Object.assign({}, W.sign, { HUB_FULL_DAILY: '1' })); assert.ok(!/full sweep/.test(r.out), 'same UTC day: no sweep');
  const k = [...W.M.buckets.hub.keys()].find(x => x === 'manifest.json'), m = JSON.parse(W.M.buckets.hub.get(k).toString()); m.generated = '2026-01-01T00:00:00.000Z'; W.M.buckets.hub.set(k, Buffer.from(JSON.stringify(m)));
  r = await run(S('hub-sign.js'), Object.assign({}, W.sign, { HUB_FULL_DAILY: '1' })); assert.match(r.out, /full sweep/, 'previous manifest from an earlier UTC day: full sweep');
});
