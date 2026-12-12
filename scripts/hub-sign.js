'use strict';
// Sign job (environment hub-sign): promote the candidate manifest to the signed, published manifest, then verify it exactly as the app will.
// Env: HUB_SIGNING_KEY (PEM, secret). The key is only passed to the signer in memory; it is never written to disk or printed.
const fs = require('fs'), path = require('path');
const { finalize, gc } = require('../src/hub/publish'), { parse, monthPath } = require('../src/hub/manifest'), { HubReader } = require('../src/hub/verify'), { keyId } = require('../src/hub/sign'), { storeFor, fail, need } = require('../src/hub/env');
(async () => {
  const pem = need('HUB_SIGNING_KEY');
  const trusted = JSON.parse(fs.readFileSync(process.env.HUB_TRUSTED_FILE || path.join(__dirname, '..', 'keys', 'trusted.json'), 'utf8'));
  if (!Object.keys(trusted).length) fail('keys/trusted.json has no public key yet: run scripts/hub-keygen.js and commit the public part first');
  const crypto = require('crypto'); const pub = crypto.createPublicKey(crypto.createPrivateKey(pem)).export({ type: 'spki', format: 'pem' });
  if (!trusted[keyId(pub)]) fail('the signing key is not listed in keys/trusted.json (wrong key or file not updated)');
  const store = storeFor('HUB_WRITER');
  // Change detection: the manifest that is published RIGHT NOW (before this run replaces it). A month entry with the same version AND sha256 points at an immutable, already verified file:
  // it is not downloaded again (that re-download was ~44 MB per sign run). Everything new or different is fully verified exactly as before.
  let prev = null; try { const pb = await store.get('hub', 'manifest.json'); if (pb) prev = parse(pb); } catch (e) { prev = null; }   // unreadable previous manifest: verify everything
  const r = await finalize({ store, privatePem: pem });
  const rd = new HubReader({ read: (p, max) => store.get('hub', p, max), trusted });
  const m = await rd.manifest();                                                              // signature + structure of the manifest we just published
  // A full sweep (every month file downloaded and checked) runs on demand (HUB_VERIFY_ALL=1) and every HUB_FULL_EVERY-th manifest (default 48, about once a day at the usual cadence).
  const every = +(process.env.HUB_FULL_EVERY || 48), daily = process.env.HUB_FULL_DAILY === '1' && prev && String(prev.generated).slice(0, 10) < new Date().toISOString().slice(0, 10);   // optional (off by default): first sign of each UTC day is a full sweep
  const full = process.env.HUB_VERIFY_ALL === '1' || !prev || daily || (every > 0 && r.seq % every === 0);
  const lists = {}; let verified = 0, kept = 0, why = {};
  for (const [sym, s] of Object.entries(m.symbols)) {
    const pm = prev && prev.symbols[sym] && prev.symbols[sym].months || {};
    for (const [mo, e] of Object.entries(s.months)) {
      let need = full; const pe = pm[mo];
      if (!need && !(pe && pe.v === e.v && pe.sha256 === e.sha256 && pe.bytes === e.bytes)) need = true;            // new or changed entry
      if (!need) {                                                                                   // unchanged entry: cheap existence + size check from the directory listing (no download)
        const ls = lists[sym] || (lists[sym] = await store.list('hub', `fx/${sym}`)), f = ls.find(o => o.name === monthPath(sym, mo, e.v).slice(`fx/${sym}/`.length));
        if (!f || !f.metadata || f.metadata.size !== e.bytes) need = true;                         // missing or wrong size: full verification, which fails loudly
      }
      if (need) { await rd.month(sym, mo); verified++; } else kept++;
    }
  }
  const g = await gc({ store, manifestBytes: await store.get('hub', 'manifest.json'), lists });
  console.log(`published manifest seq=${r.seq}; reader-side verification passed for ${verified} month file(s)${full ? ' (full sweep)' : ''}; unchanged and not downloaded (existence + size checked): ${kept}; old versions deleted: ${g.deleted}`);
})().catch(e => fail((e && e.message) || e));
