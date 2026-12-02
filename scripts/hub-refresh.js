'use strict';
// Refresh job (environment hub-prod, scheduled): keeps the CURRENT month (and the previous one until it is final) of every fixed symbol up to date, without waiting for the month to end.
//   official M1 day files that exist  ->  stored + used;   days not published yet  ->  provisional M1 from Dukascopy hourly ticks (replaced by the official day on a later run).
// Publishes immutable month versions into the CANDIDATE manifest only; the separate sign job promotes it. No signing key, no Service Role key here. Env: HUB_*, optional DK_PROXY_URL, SYMBOLS_FILE, DK_TODAY/DK_NOW (tests).
const fs = require('fs'), path = require('path');
const { decode } = require('../src/wjm1'), { monthPath } = require('../src/hub/manifest'), { fetchDay } = require('../src/dukascopy'), { provisionalDays } = require('../src/dukascopy-ticks'), { Publisher } = require('../src/hub/publish'), { storeFor, fail } = require('../src/hub/env');
const NOW = process.env.DK_NOW ? Date.parse(process.env.DK_NOW) / 1e3 : Date.now() / 1e3, TODAY = new Date(NOW * 1e3).toISOString().slice(0, 10), PROV = process.env.HUB_PROVISIONAL !== '0';
const BUDGET = +(process.env.BUDGET_SEC || 1500) * 1000, PER = +(process.env.PER_SYMBOL_SEC || 90) * 1000, t0 = Date.now(), ONLY = process.env.ONLY_SYMS ? process.env.ONLY_SYMS.split(',') : null;
const WAIT = process.env.DK_WAIT_MS === undefined ? {} : { directWaitMs: +process.env.DK_WAIT_MS, proxyWaitMs: +process.env.DK_WAIT_MS };
WAIT.directTries = process.env.DK_DIRECT_TRIES !== undefined ? +process.env.DK_DIRECT_TRIES : 2;
const SYMS = JSON.parse(fs.readFileSync(process.env.SYMBOLS_FILE || path.join(__dirname, '..', 'ops', 'symbols.json'), 'utf8')).symbols.filter(x => !ONLY || ONLY.includes(x.sym));
const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`, cur = TODAY.slice(0, 7), pv = (() => { let y = +cur.slice(0, 4), m = +cur.slice(5) - 1; if (m < 1) { m = 12; y--; } return ym(y, m); })();
const datesOf = month => { const [y, m] = month.split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(), o = []; for (let d = 1; d <= n; d++) { const s = `${month}-${String(d).padStart(2, '0')}`; if (s <= TODAY && new Date(s + 'T00:00:00Z').getUTCDay() !== 6) o.push(s); } return o; };
(async () => {
  const store = storeFor('HUB_WRITER'), shared = {}, rep = { backlog: 0, published: 0, unchanged: 0, prov: 0, rejected: 0, symbols: 0, partial: 0 };
  const loaded = []; for (const x of SYMS) { const pub = new Publisher({ store, sym: x.sym, digits: x.digits, shared }); await pub.load(); loaded.push([x, pub]); }
  loaded.sort((a, b) => (a[1].state.rf || 0) - (b[1].state.rf || 0));            // least recently refreshed first: a run that runs out of time continues with the rest next time
  for (const [x, pub] of loaded) {
    if (Date.now() - t0 > BUDGET) { console.log('budget used up; remaining symbols next run'); break; }
    const stat = {}, tsym = Date.now(), dl = () => Math.min(t0 + BUDGET, tsym + 25000); pub.state.rf = Date.now();   // official-day phase is short, so failing official downloads can never starve the tick phase
    pub.state.final = pub.state.final || {};
    const months = [pv, cur].filter(mo => !pub.state.final[mo]); let ref = 0;
    pub.state.na = pub.state.na || {};
    const getDay = async d => { if (Date.now() > dl()) return { kind: 'fail' }; if (Date.now() - (pub.state.na[d] || 0) < (process.env.NA_RETRY_MIN === undefined ? 90 : +process.env.NA_RETRY_MIN) * 60 * 1e3) return { kind: 'fail' }; pub.state.na[d] = Date.now(); const [y, m, dd] = d.split('-').map(Number); const r = await fetchDay(x.dkid, y, m, dd, stat, WAIT); return r.kind === 'ok' ? r : { kind: 'fail' }; };   // unpublished official day: retried at most every 90 min; 404 = not published yet, never a closed day
    for (const mo of months) {
      const dates = datesOf(mo); if (!dates.length) continue;
      const s = await pub.syncDays(dates, getDay);
      const pend = dates.filter(d => !(pub.state.days[d] && pub.state.days[d].kind === 'ok'));
      let prev = new Map();                                              // provisional minutes already published for this month (never lose them to a flaky tick download)
      try { const c = await pub.candidate(), e = c.symbols[x.sym] && c.symbols[x.sym].months[mo]; if (e) { const f = await store.get('hub', monthPath(x.sym, mo, e.v), 8 << 20); if (f) { const d = decode(f); let i = 0; for (const [code, len] of d.runs) { for (let j = 0; j < len; j++, i++) if (code === 1) { const r = d.rows[i], dt = new Date(r.t * 1e3).toISOString().slice(0, 10); if (pend.includes(dt)) (prev.get(dt) || prev.set(dt, []).get(dt)).push(r); } } } } } catch (e) { prev = new Map(); }
      const prov = PROV && pend.length ? await provisionalDays(x.dkid, pend, NOW, { prev, deadline: Math.min(t0 + BUDGET, Date.now() + PER) }) : null;
      const b = await pub.buildPartial(mo, prov && prov.days, ref); if (b.lastOfficialClose) ref = b.lastOfficialClose;
      rep.symbols += mo === cur ? 1 : 0; rep.rejected += b.rejected.length;
      if (!b.rows) { console.log(`${x.sym} ${mo}: no rows yet`); continue; }
      if (prov && (prov.stat.fail > 0 || prov.stat.left > 0)) rep.backlog = 1;
      const r = await pub.publishMonth(mo, b); r.changed ? rep.published++ : rep.unchanged++; if (r.changed && process.env.GITHUB_OUTPUT && !rep.flag) { rep.flag = 1; fs.appendFileSync(process.env.GITHUB_OUTPUT, 'changed=true\n'); } if (b.provDays.length) rep.prov += b.provDays.length;
      const over = mo < cur, fin = b.complete && over && !b.missing.length; if (fin) pub.state.final[mo] = 1; else if (!b.complete) rep.partial++;
      console.log(`${x.sym} ${mo}: rows=${b.rows} official=${b.official}d prov=[${b.provDays.map(d => d.slice(8)).join(',')}] missing=[${b.missing.map(d => d.slice(8)).join(',')}]${b.rejected.length ? ' REJECTED=' + b.rejected.join(',') : ''} ${r.changed ? 'published v' + r.v : 'unchanged v' + r.v}${fin ? ' FINAL' : ''} fetchedDays=${s.fetched} failed=${s.failed.length}${prov ? ' ticks=' + JSON.stringify(prov.stat) : ''}`);
    }
    await pub.save();
  }
  if (Date.now() - t0 > BUDGET) rep.backlog = 1;
  if (rep.backlog && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'backlog=true\n');
  console.log(`refresh done: ${JSON.stringify(rep)}`);
})().catch(e => fail((e && e.message) || e));
