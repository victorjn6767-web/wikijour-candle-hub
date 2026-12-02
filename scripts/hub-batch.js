'use strict';
// Batch orchestrator for hub-upload. Runs INSIDE GitHub Actions, so it does not depend on any person/session/browser staying online.
// Truth for "what is done" = ops/hub-state branch file progress.json (metadata only: symbol, dates, status, run ids; never market data).
// It only dispatches the existing hub-upload workflow; it never touches Supabase, secrets, the manifest or the signing job.
// A finished chunk is never dispatched again; a failed chunk is retried with exponential backoff; hub-upload itself is resumable and
// skips months that are already published (immutable versions), so even a repeated dispatch cannot duplicate or damage data.
const { execFileSync } = require('child_process'), fs = require('fs'), path = require('path');
const GH = process.env.GH_BIN || 'gh', REPO = process.env.GITHUB_REPOSITORY, UP = process.env.UPLOAD_WORKFLOW || 'hub-upload.yml', UPREF = process.env.UPLOAD_REF || 'stage1-hub-storage',
  SELF = 'hub-batch.yml', BR = process.env.STATE_BRANCH || 'hub-state', FILE = 'progress.json', DRY = process.env.DRY === 'true',
  SC = process.env.SLEEP_SCALE === undefined ? 1 : +process.env.SLEEP_SCALE, MAXTRY = +(process.env.MAX_ATTEMPTS || 8), BUDGET = +(process.env.BUDGET_MIN || 330) * 60e3;
const BASE = JSON.parse(fs.readFileSync(process.env.PLAN_FILE || path.join(__dirname, '..', 'ops', 'hub-plan.json'), 'utf8')).chunks, T0 = Date.now();
// Automatic new-month chunks: for each of the 20 fixed symbols, one monthly chunk per calendar month after the last month in the base plan, but only
// once the month is over plus GRACE_D days (Dukascopy publishes with a delay; the publisher also refuses incomplete months, so this only avoids wasted tries).
const GRACE_D = +(process.env.GRACE_DAYS || 0), TODAY = process.env.TODAY ? new Date(process.env.TODAY + 'T00:00:00Z') : new Date();
function generate() {
  if (process.env.GEN_NEW_MONTHS !== '1') return [];   // new months are now kept current by hub-refresh (official + provisional); the batch only covers the fixed historical plan
  const f = process.env.SYMBOLS_FILE || path.join(__dirname, '..', 'ops', 'symbols.json'); if (!fs.existsSync(f)) return [];
  const syms = JSON.parse(fs.readFileSync(f, 'utf8')).symbols, last = BASE.map(c => c.to).sort().pop(), out = [], have = new Set(BASE.map(c => `${c.sym}|${c.from}|${c.to}`));
  let y = +last.slice(0, 4), m = +last.slice(5, 7) + 1; if (m > 12) { m = 1; y++; }
  for (;; m++) {
    if (m > 12) { m = 1; y++; } const end = new Date(Date.UTC(y, m, 0)), ok = end.getTime() + GRACE_D * 864e5 < TODAY.getTime(); if (!ok) break;
    const from = `${y}-${String(m).padStart(2, '0')}-01`, to = end.toISOString().slice(0, 10);
    for (const x of syms) if (!have.has(`${x.sym}|${from}|${to}`)) out.push({ sym: x.sym, dkid: x.dkid, from, to, digits: x.digits, gen: true });
  }
  return out;
}
const GEN = generate(), PLAN = BASE.concat(GEN), GENK = new Set(GEN.map(c => `${c.sym}|${c.from}|${c.to}`));
const key = c => `${c.sym}|${c.from}|${c.to}`, sleep = ms => new Promise(r => setTimeout(r, ms * SC)), log = m => console.log(new Date().toISOString().slice(11, 19), m);
function gh(args, input) {
  for (let i = 0; ; i++) {
    try { return execFileSync(GH, args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 24 }); }
    catch (e) { const m = String(e.stderr || e.message); if (/HTTP 404|Not Found/.test(m) && !/rate/i.test(m)) throw Object.assign(new Error(m), { notFound: true }); if (i >= 4) throw e; log(`gh transient error (${i + 1}): ${m.slice(0, 120).replace(/\s+/g, ' ')}; retrying`); execFileSync('sleep', [String(Math.min(120, 8 * 2 ** i) * SC)]); }
  }
}
const api = (args, input) => JSON.parse(gh(['api', ...args], input) || 'null');
function loadState() {
  try { const r = api([`repos/${REPO}/contents/${FILE}?ref=${BR}`]); return { sha: r.sha, s: JSON.parse(Buffer.from(r.content, 'base64').toString('utf8')) }; }
  catch (e) { if (!e.notFound) throw e; return null; }
}
function ensureBranch() {
  try { api([`repos/${REPO}/git/ref/heads/${BR}`]); } catch (e) { if (!e.notFound) throw e; const m = api([`repos/${REPO}/git/ref/heads/main`]); api(['-X', 'POST', `repos/${REPO}/git/refs`, '-f', `ref=refs/heads/${BR}`, '-f', `sha=${m.object.sha}`]); log('created state branch'); }
}
function save(st, sha, msg) {
  st.updated = new Date().toISOString();
  const body = JSON.stringify({ message: msg, branch: BR, content: Buffer.from(JSON.stringify(st, null, 1)).toString('base64'), ...(sha ? { sha } : {}) });
  const r = api(['-X', 'PUT', `repos/${REPO}/contents/${FILE}`, '--input', '-'], body); return r.content.sha;
}
function init() {
  const seed = new Set((process.env.SEED_DONE || '').split(/\r?\n/).map(x => x.trim().replace(/\s+/g, '|')).filter(Boolean)), s = { version: 1, chunks: {} };
  for (const c of PLAN) s.chunks[key(c)] = seed.has(key(c)) ? { status: 'done', attempts: 0, note: 'seeded' } : { status: 'pending', attempts: 0 };
  return s;
}
const uploads = () => JSON.parse(gh(['run', 'list', '--workflow', UP, '-L', '15', '--json', 'databaseId,status,conclusion,createdAt,event']) || '[]');
const waitIdle = async () => { for (;;) { const a = uploads().filter(r => r.status !== 'completed'); if (!a.length) return; log(`waiting: ${a.length} hub-upload run(s) already active`); if (Date.now() - T0 > BUDGET) return 'budget'; await sleep(45e3); } };
async function runChunk(c) {
  const before = new Set(uploads().map(r => r.databaseId)), t = Date.now();
  gh(['workflow', 'run', UP, '--ref', UPREF, '-f', `sym=${c.sym}`, '-f', `dkid=${c.dkid}`, '-f', `from=${c.from}`, '-f', `to=${c.to}`, '-f', `digits=${c.digits}`]);
  let id = null; for (let i = 0; i < 24 && !id; i++) { await sleep(10e3); const n = uploads().filter(r => !before.has(r.databaseId) && r.event === 'workflow_dispatch'); if (n.length) id = n.sort((a, b) => b.databaseId - a.databaseId)[0].databaseId; }
  if (!id) return { ok: false, run: null, why: 'run not found after dispatch' };
  for (;;) { const r = JSON.parse(gh(['run', 'view', String(id), '--json', 'status,conclusion'])); if (r.status === 'completed') return { ok: r.conclusion === 'success', run: id, why: r.conclusion, ms: Date.now() - t }; if (Date.now() - t > 55 * 60e3) return { ok: false, run: id, why: 'timeout waiting' }; await sleep(30e3); }
}
const SIGN = process.env.SIGN_WORKFLOW || 'hub-sign.yml', crypto = require('crypto');
const planSig = st => crypto.createHash('sha256').update(PLAN.filter(c => (st.chunks[key(c)] || {}).status === 'done').map(key).sort().join('\n')).digest('hex').slice(0, 16);
// Final stage: after every chunk is done, sign exactly once per plan version. hub-sign itself refuses incomplete data (finalize) and re-verifies every
// month file the way the app does before it reports success; a failed or half-finished sign never publishes, and is retried with backoff.
async function runSign() {
  const sk = (id, status, conclusion) => ({ id, status, conclusion }), t = Date.now();
  const list = () => JSON.parse(gh(['run', 'list', '--workflow', SIGN, '-L', '10', '--json', 'databaseId,status,conclusion,event']) || '[]');
  const before = new Set(list().map(r => r.databaseId));
  gh(['workflow', 'run', SIGN, '--ref', UPREF]);
  let id = null; for (let i = 0; i < 24 && !id; i++) { await sleep(10e3); const n = list().filter(r => !before.has(r.databaseId) && r.event === 'workflow_dispatch'); if (n.length) id = n[0].databaseId; }
  if (!id) return { ok: false, why: 'sign run not found after dispatch' };
  for (;;) { const r = JSON.parse(gh(['run', 'view', String(id), '--json', 'status,conclusion'])); if (r.status === 'completed') return { ok: r.conclusion === 'success', run: id, why: r.conclusion }; if (Date.now() - t > 30 * 60e3) return { ok: false, run: id, why: 'timeout (status ' + r.status + ')' }; await sleep(30e3); }
}
(async () => {
  ensureBranch(); let cur = loadState(), st, sha;
  if (!cur) { st = init(); if (!DRY) sha = save(st, null, 'init progress'); log(`state initialised: ${Object.values(st.chunks).filter(x => x.status === 'done').length} seeded done of ${PLAN.length}`); } else { st = cur.s; sha = cur.sha; for (const c of PLAN) st.chunks[key(c)] = st.chunks[key(c)] || { status: 'pending', attempts: 0 }; }
  for (;;) {
    for (const c of GEN) { const x = st.chunks[key(c)]; if (x && x.status === 'blocked' && Date.now() - Date.parse(x.blocked_at || 0) > 864e5) { x.status = 'pending'; x.attempts = 0; delete x.next_try; log('re-opening blocked auto chunk ' + key(c)); } }
    const L = PLAN.map(c => [c, st.chunks[key(c)]]), left = L.filter(([, x]) => x.status === 'pending'), done = L.filter(([, x]) => x.status === 'done').length;
    log(`progress: ${done}/${PLAN.length} done, ${left.length} pending, ${L.filter(([, x]) => x.status === 'blocked').length} blocked`);
    if (!left.length && !L.some(([c, x]) => x.status === 'blocked' && !GENK.has(key(c)))) {
      const sig = planSig(st), g = st.sign || {};
      if (g.signed === sig) { log('ALL DONE and signed (' + sig + ')'); process.exit(0); }
      if (DRY) { log('dry run: all chunks done, next = hub-sign'); process.exit(0); }
      if (g.sig === sig && g.status === 'blocked') { log('hub-sign BLOCKED after ' + g.attempts + ' attempts: ' + g.last); process.exit(1); }
      if (g.sig === sig && g.next_try && Date.parse(g.next_try) > Date.now()) { await sleep(Math.min(Date.parse(g.next_try) - Date.now(), 300e3)); continue; }
      if (await waitIdle() === 'budget') { gh(['workflow', 'run', SELF, '--ref', 'main']); process.exit(0); }
      const a = g.sig === sig ? g.attempts : 0; log(`all ${PLAN.length} chunks done: dispatching hub-sign (attempt ${a + 1})`);
      const r = await runSign();
      if (r.ok) { st.sign = { sig, signed: sig, run: r.run, at: new Date().toISOString(), attempts: a + 1 }; log('hub-sign succeeded, manifest published'); }
      else { const back = Math.min(3600, +(process.env.BACKOFF_S || 120) * 2 ** a); st.sign = { sig, attempts: a + 1, last: r.why, run: r.run, next_try: new Date(Date.now() + back * 1e3).toISOString(), status: a + 1 >= MAXTRY ? 'blocked' : 'retry' }; log(`hub-sign failed (${r.why}); retry after ${back}s`); }
      sha = save(st, sha, 'sign: ' + (r.ok ? 'done' : 'failed')); continue;
    }
    if (!left.length) { log('finished with BLOCKED chunks (need a person)'); process.exit(1); }
    if (DRY) { log('dry run: next = ' + key(left[0][0])); process.exit(0); }
    if (Date.now() - T0 > BUDGET) { log('time budget reached: re-dispatching myself'); gh(['workflow', 'run', SELF, '--ref', 'main']); process.exit(0); }
    const ready = left.filter(([, x]) => !x.next_try || Date.parse(x.next_try) <= Date.now());
    if (!ready.length) { const w = Math.min(...left.map(([, x]) => Date.parse(x.next_try))) - Date.now(); log(`all pending chunks cooling down; sleeping ${Math.round(w / 1e3)}s`); await sleep(Math.min(Math.max(w, 5e3), 300e3)); continue; }
    if (await waitIdle() === 'budget') continue;
    const [c, x] = ready[0]; log(`dispatch ${key(c)} (attempt ${x.attempts + 1})`);
    const r = await runChunk(c); x.attempts++; x.last_run = r.run; x.last_result = r.why;
    if (r.ok) { x.status = 'done'; x.done_at = new Date().toISOString(); delete x.next_try; }
    else { const back = Math.min(3600, +(process.env.BACKOFF_S || 120) * 2 ** (x.attempts - 1)); x.next_try = new Date(Date.now() + back * 1e3).toISOString(); if (x.attempts >= MAXTRY) { x.status = 'blocked'; x.blocked_at = new Date().toISOString(); } log(`chunk failed (${r.why}); retry after ${back}s`); }
    sha = save(st, sha, `${key(c)}: ${x.status}`);
  }
})().catch(e => { console.error('orchestrator error:', String(e.message || e).slice(0, 400)); process.exit(1); });
