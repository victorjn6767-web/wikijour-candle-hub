'use strict';
// Refresh job (environment hub-prod, scheduled): keeps the CURRENT month (and the previous one until it is final) of every fixed symbol up to date, without waiting for the month to end.
//   official M1 day files that exist  ->  stored + used;   days not published yet  ->  provisional M1 from Dukascopy hourly ticks (replaced by the official day on a later run).
// Publishes immutable month versions into the CANDIDATE manifest only; the separate sign job promotes it. No signing key, no Service Role key here. Env: HUB_*, optional DK_PROXY_URL, SYMBOLS_FILE, DK_TODAY/DK_NOW (tests).
const fs = require('fs'), path = require('path');
const { decode } = require('../src/wjm1'), { monthPath } = require('../src/hub/manifest'), { fetchDay } = require('../src/dukascopy'), { provisionalDays } = require('../src/dukascopy-ticks'), { Store } = require('../src/hub/store'), { Publisher } = require('../src/hub/publish'), { storeFor, fail } = require('../src/hub/env');
const NOW = process.env.DK_NOW ? Date.parse(process.env.DK_NOW) / 1e3 : Date.now() / 1e3, TODAY = new Date(NOW * 1e3).toISOString().slice(0, 10), PROV = process.env.HUB_PROVISIONAL !== '0';
const BUDGET = +(process.env.BUDGET_SEC || 1500) * 1000, PER = +(process.env.PER_SYMBOL_SEC || 90) * 1000, t0 = Date.now(), ONLY = process.env.ONLY_SYMS ? process.env.ONLY_SYMS.split(',') : null;
const WAIT = process.env.DK_WAIT_MS === undefined ? {} : { directWaitMs: +process.env.DK_WAIT_MS, proxyWaitMs: +process.env.DK_WAIT_MS };
WAIT.directTries = process.env.DK_DIRECT_TRIES !== undefined ? +process.env.DK_DIRECT_TRIES : 2;
const SYMS = JSON.parse(fs.readFileSync(process.env.SYMBOLS_FILE || path.join(__dirname, '..', 'ops', 'symbols.json'), 'utf8')).symbols.filter(x => !ONLY || ONLY.includes(x.sym));
const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`, cur = TODAY.slice(0, 7), pv = (() => { let y = +cur.slice(0, 4), m = +cur.slice(5) - 1; if (m < 1) { m = 12; y--; } return ym(y, m); })();
const datesOf = month => { const [y, m] = month.split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(), o = []; for (let d = 1; d <= n; d++) { const s = `${month}-${String(d).padStart(2, '0')}`; if (s <= TODAY && new Date(s + 'T00:00:00Z').getUTCDay() !== 6) o.push(s); } return o; };
const SYM_CONC = Math.max(1, +(process.env.SYM_CONC || 3)), MAX_BACK = +(process.env.MAX_BACK_MONTHS || 6), NA_MIN = process.env.NA_RETRY_MIN === undefined ? 90 : +process.env.NA_RETRY_MIN;
const monthsBack = (last) => { const o = []; let [y, m] = cur.split('-').map(Number); for (let i = 0; i < MAX_BACK; i++) { o.unshift(ym(y, m)); if (--m < 1) { m = 12; y--; } } return o.filter(mo => mo >= last); };
const isDue = d => d <= TODAY && new Date(d + 'T00:00:00Z').getUTCDay() !== 6;
(async () => {
  const store = storeFor('HUB_WRITER'), shared = {}, rep = { backlog: 0, progress: 0, published: 0, unchanged: 0, prov: 0, rejected: 0, symbols: 0, partial: 0, skipped: [] }, out = {};
  const monthLists = {}, monthFp = async (sym, p) => { if (!store.cacheDir) return null; const L = monthLists[sym] || (monthLists[sym] = await store.list('hub', `fx/${sym}`).catch(() => [])), o = L.find(q => `fx/${sym}/${q.name}` === p); return o ? Store.fingerprint(o) : null; };   // disk-cache validation: fingerprint from the CURRENT listing
  const loaded = []; for (const x of SYMS) { const pub = new Publisher({ store, sym: x.sym, digits: x.digits, shared }); await pub.load(); loaded.push([x, pub]); }
  let prevRep = {}; try { const pb = await store.get('hub-raw', 'state/PROGRESS.json'); if (pb) prevRep = JSON.parse(pb.toString('utf8')).symbols || {}; } catch (e) {}
  // QUEUE: every symbol, and for each one every non-final month from (its newest published month - 1) up to the current month, so no symbol or month is ever left out of the work list.
  const cand = await loaded[0][1].candidate();
  for (const [x, pub] of loaded) {
    const have = Object.keys((cand.symbols[x.sym] && cand.symbols[x.sym].months) || {}).sort(), newest = have.length ? have[have.length - 1] : pv;
    pub.state.final = pub.state.final || {}; pub.state.na = pub.state.na || {};
    const from = newest < pv ? newest : pv; x.months = monthsBack(from).filter(mo => !pub.state.final[mo]);
  }
  loaded.sort((a, b) => (a[1].state.rf || 0) - (b[1].state.rf || 0));              // least recently refreshed first
  console.log(`queue: ${loaded.length} symbols, months per symbol: ${loaded.map(([x]) => x.sym + ':' + x.months.length).join(' ')}`);
  const PER = +(process.env.PER_SYMBOL_SEC || 0) * 1000 || Math.max(60e3, Math.floor(BUDGET * SYM_CONC / Math.max(1, loaded.length)));
  const queue = loaded.slice();
  async function doSymbol(x, pub) {
    const stat = {}, tsym = Date.now(), dl = () => Math.min(t0 + BUDGET, tsym + 25000); pub.state.rf = Date.now();   // official-day phase is short, so failing official downloads can never starve the tick phase
    const R = out[x.sym] = { months: {}, ticks: { hours: 0, ok: 0, none: 0, fail: 0, left: 0 }, at: new Date().toISOString() }; let ref = 0;
    const getDay = async d => { if (Date.now() > dl()) return { kind: 'fail' }; if (Date.now() - (pub.state.na[d] || 0) < NA_MIN * 60 * 1e3) return { kind: 'fail' }; pub.state.na[d] = Date.now(); const [y, m, dd] = d.split('-').map(Number); const r = await fetchDay(x.dkid, y, m, dd, stat, WAIT); if (r.kind === 'ok') rep.progress++; return r.kind === 'ok' ? r : { kind: 'fail' }; };   // unpublished official day: retried at most every 90 min; 404 = not published yet, never a closed day
    for (const mo of x.months) {
      const dates = datesOf(mo); if (!dates.length) continue;
      const s = await pub.syncDays(dates, getDay);
      const pend = dates.filter(d => !(pub.state.days[d] && pub.state.days[d].kind === 'ok'));
      let prev = new Map(), keep = new Map();                                              // provisional minutes already published for this month (never lose them to a flaky tick download)
      try { const c = await pub.candidate(), e = c.symbols[x.sym] && c.symbols[x.sym].months[mo]; if (e) { const f = await store.getImm('hub', monthPath(x.sym, mo, e.v), 8 << 20, e.sha256, await monthFp(x.sym, monthPath(x.sym, mo, e.v))); if (f) { const d = decode(f); let i = 0; for (const [code, len] of d.runs) { for (let j = 0; j < len; j++, i++) if (code === 1) { const r = d.rows[i], dt = new Date(r.t * 1e3).toISOString().slice(0, 10); const M2 = pend.includes(dt) ? prev : keep; (M2.get(dt) || M2.set(dt, []).get(dt)).push(r); } } } } } catch (e) { prev = new Map(); keep = new Map(); }
      const prov = PROV && pend.length ? await provisionalDays(x.dkid, pend, NOW, { prev, deadline: Math.min(t0 + BUDGET, Date.now() + PER) }) : null;
      // SELF-REPAIR: hours the last check found empty inside days that already have an official file are filled from ticks (marked provisional; official minutes are never touched). Healed rows are kept between runs.
      let fill = keep.size ? keep : null; pub.state.gt = pub.state.gt || {};
      const hs = (((prevRep[x.sym] || {}).gapHours) || []).filter(k => k.startsWith(mo) && pub.state.days[k.slice(0, 10)] && pub.state.days[k.slice(0, 10)].kind === 'ok').filter(k => { const g = pub.state.gt[k]; return !g || g.n < 3 || Date.now() - g.at > 6 * 36e5; }).slice(0, 48);
      if (PROV && hs.length) {
        const only = new Map(); for (const k of hs) { const [d, h] = k.split('|'); (only.get(d) || only.set(d, new Set()).get(d)).add(+h); }
        const fr = await provisionalDays(x.dkid, [...only.keys()], NOW, { only, deadline: Math.min(t0 + BUDGET, Date.now() + PER) });
        fill = fill || new Map(); for (const [d, rr] of fr.days) { if (!rr.length) continue; const ex = fill.get(d) || [], seen = new Set(ex.map(r => r.t)); fill.set(d, ex.concat(rr.filter(r => !seen.has(r.t))).sort((a, b) => a.t - b.t)); }
        for (const k of hs) { if (fr.stat.res[k] === 'ok') delete pub.state.gt[k]; else pub.state.gt[k] = { n: ((pub.state.gt[k] || {}).n || 0) + 1, at: Date.now() }; }
        for (const k of ['hours', 'ok', 'none', 'fail', 'left']) R.ticks[k] += fr.stat[k] || 0; rep.progress += fr.stat.ok; R.healTried = (R.healTried || 0) + hs.length;
      }
      const b = await pub.buildPartial(mo, prov && prov.days, ref, fill); if (b.lastOfficialClose) ref = b.lastOfficialClose;
      rep.symbols += mo === cur ? 1 : 0; rep.rejected += b.rejected.length;
      const due = b.missing.filter(isDue); R.months[mo] = { rows: b.rows || 0, official: b.official, filled: b.filled || 0, prov: b.provDays.length, gaps: due.length, gapDays: due.map(d => d.slice(8)) };
      if (prov) { for (const k of ['hours', 'ok', 'none', 'fail', 'left']) R.ticks[k] += prov.stat[k] || 0; rep.progress += prov.stat.ok; if (prov.stat.fail > 0 || prov.stat.left > 0) rep.backlog = 1; }
      if (!b.rows) { console.log(`${x.sym} ${mo}: no rows yet`); continue; }
      const r = await pub.publishMonth(mo, b); r.changed ? rep.published++ : rep.unchanged++; if (r.changed) { rep.progress++; if (process.env.GITHUB_OUTPUT && !rep.flag) { rep.flag = 1; fs.appendFileSync(process.env.GITHUB_OUTPUT, 'changed=true\n'); } } if (b.provDays.length) rep.prov += b.provDays.length;
      const over = mo < cur, fin = b.complete && over && !b.missing.length; if (fin) pub.state.final[mo] = 1; else if (!b.complete) rep.partial++;
      console.log(`${x.sym} ${mo}: rows=${b.rows} official=${b.official}d prov=[${b.provDays.map(d => d.slice(8)).join(',')}] missing=[${due.map(d => d.slice(8)).join(',')}]${b.rejected.length ? ' REJECTED=' + b.rejected.join(',') : ''} ${r.changed ? 'published v' + r.v : 'unchanged v' + r.v}${fin ? ' FINAL' : ''} fetchedDays=${s.fetched} failed=${s.failed.length}${prov ? ' ticks=' + JSON.stringify(prov.stat) : ''}`);
    }
    await pub.save();
  }
  // PARALLEL, CONTROLLED: SYM_CONC symbols at a time (each with its own small tick pool and a shared 503 back-off), all inside one time budget.
  await Promise.all(Array.from({ length: SYM_CONC }, async () => {
    for (;;) {
      if (Date.now() - t0 > BUDGET) return; const it = queue.shift(); if (!it) return;
      try { await doSymbol(it[0], it[1]); } catch (e) { console.log(`${it[0].sym}: ${(e && e.message) || e}`); rep.backlog = 1; }
    }
  }));
  for (const [x] of queue) rep.skipped.push(x.sym);
  if (rep.skipped.length) { console.log(`budget used up; not reached this run (first in the next run): ${rep.skipped.join(',')}`); rep.backlog = 1; }
  if (!rep.progress && !rep.skipped.length) rep.backlog = 0;                         // nothing moved this run: do not chain endlessly against a refusing source
  // CHECKER: minute-level uniformity check of everything now stored (last 10 days, every symbol) against the trading calendar and the other symbols; its gap list drives the next self-repair.
  let chk = {}; try {
    const w1 = Math.floor(NOW / 60) * 60, w0 = w1 - 10 * 86400, rowsBy = {}, cm0 = (await loaded[0][1].candidate()).symbols;
    for (const x of SYMS) { const ts = [], ms = cm0[x.sym] && cm0[x.sym].months || {}; for (const mo of new Set([new Date(w0 * 1e3).toISOString().slice(0, 7), cur])) { const e = ms[mo]; if (!e) continue; const f = await store.getImm('hub', monthPath(x.sym, mo, e.v), 8 << 20, e.sha256, await monthFp(x.sym, monthPath(x.sym, mo, e.v))); if (f) for (const r of decode(f).rows) if (r.t >= w0 && r.t < w1) ts.push(r.t); } rowsBy[x.sym] = ts.sort((a, b) => a - b); }
    chk = require('../src/hub/check').check(rowsBy, w0, w1, { now: w1 });
  } catch (e) { console.log('checker failed: ' + (e && e.message || e)); }
  const { gapHours } = require('../src/hub/check');
  for (const x of SYMS) { const c = chk[x.sym]; if (!c || !out[x.sym]) continue; const R = out[x.sym]; R.status = c.status; R.missingMin = c.missing; R.lastCandle = new Date(c.last * 1e3).toISOString(); R.gapList = c.gaps.slice(-12).map(g => `${new Date(g.from * 1e3).toISOString().slice(5, 16)}Z +${g.min}m`); R.gapHours = gapHours(c.gaps).slice(-200); }
  for (const x of SYMS) if (!chk[x.sym] && prevRep[x.sym]) { const R = out[x.sym] = out[x.sym] || prevRep[x.sym]; R.status = R.status || '?'; }
  if (Object.values(chk).some(c => c.status === 'GAPS') && rep.progress) rep.backlog = 1;
  // PROGRESS REPORT (per symbol): days received, candles stored, gaps left. Symbols not reached keep their previous record.
  const cm = (await loaded[0][1].candidate()).symbols, rows = [];
  for (const x of SYMS) {
    const R = out[x.sym] || prevRep[x.sym] || { months: {}, ticks: {} }, ms = R.months || {}, sum = f => Object.values(ms).reduce((a, m) => a + (m[f] || 0), 0);
    const stored = Object.values((cm[x.sym] && cm[x.sym].months) || {}).reduce((a, m) => a + (m.rows || 0), 0);
    R.official = sum('official'); R.provisional = sum('prov'); R.gaps = sum('gaps'); R.candles = stored; R.sym = x.sym; R.fresh = !!out[x.sym]; out[x.sym] = R; rows.push(R);
  }
  const line = r => `${r.sym.padEnd(7)} official=${String(r.official).padStart(3)}d prov=${String(r.provisional).padStart(3)}d candles=${String(r.candles).padStart(8)} gaps=${String(r.gaps).padStart(3)}d check=${r.status || '?'} missingMin=${r.missingMin === undefined ? '?' : r.missingMin} tickHoursLeft=${(r.ticks && r.ticks.left) || 0}${r.fresh ? '' : ' (previous run)'}`;
  console.log('PROGRESS\n' + rows.map(line).join('\n'));
  try { await store.put('hub-raw', 'state/PROGRESS.json', Buffer.from(JSON.stringify({ at: new Date().toISOString(), symbols: out })), { upsert: true }); } catch (e) { console.log('progress not saved: ' + e.message); }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Candle Hub progress\n| symbol | official days | provisional days | candles | gap days | check | missing minutes | open gaps | tick hours left |\n|---|---|---|---|---|---|---|---|---|\n' + rows.map(r => `| ${r.sym} | ${r.official} | ${r.provisional} | ${r.candles} | ${r.gaps} | ${r.status || '?'} | ${r.missingMin === undefined ? '?' : r.missingMin} | ${(r.gapList || []).join('<br>')} | ${(r.ticks && r.ticks.left) || 0}${r.fresh ? '' : ' (prev)'} |`).join('\n') + '\n');
  if (rep.backlog && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'backlog=true\n');
  if (store.cacheDir) {                                                                // opt-in disk cache: drop copies unused for 3 days, report what the cache did (measured, not estimated)
    const removed = store.pruneCache(3 * 86400e3), ci = store.cacheInfo(), ru = process.resourceUsage(), c = store.cs;
    const line = `cache: memHits=${c.mem} diskHits=${c.disk} downloads=${c.miss} downloadedKB=${Math.round(c.dlBytes / 1024)} droppedBad=${c.dropped} pruned=${removed} files=${ci.files} sizeKB=${Math.round(ci.bytes / 1024)} cpuMs=${Math.round((ru.userCPUTime + ru.systemCPUTime) / 1000)} maxRssMB=${Math.round(ru.maxRSS / 1024)}`;
    console.log(line); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n`' + line + '`\n');
  }
  console.log(`refresh done: ${JSON.stringify(rep)}`);
})().catch(e => fail((e && e.message) || e));
