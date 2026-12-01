// wj-mcal: market-calendar Worker. Cron fetches enabled sources, merges idempotently into KV, serves a public JSON.
// Bindings: KV (namespace). Optional var ENABLE_SOURCES="nyse,ice,cme" to switch gated sources on.
import { ruleEvents, parseNyse, parseUkGov, htmlToText, mk, emptyState, mergeInto, publicJson, ymd, addDays } from './core.mjs';

const UA = 'WikiJourCalendarBot/1.0 (+https://github.com/victorjn6767-web/wikijour-candle-hub; low-rate, every 6h)';
const J = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' }, extra) });

async function http(url, kind) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: kind === 'json' ? 'application/json' : '*/*' }, signal: AbortSignal.timeout(20000) });
  const buf = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, buf, text: () => new TextDecoder().decode(buf) };
}
async function sha(buf) { const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf)); return [...d].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20); }
// A 404 / 5xx / 403 / 520 is a fetch problem, never a market closure: it only changes source health.
const bad = s => s < 200 || s >= 300;

// Document-change detector for sources whose hours are only published as documents/pages we do not parse.
function watcher(id, label, urls, auth) {
  return async (now, prev) => {
    const events = [], hashes = Object.assign({}, prev.hashes), problems = [];
    for (const u of urls) {
      let r; try { r = await http(u); } catch (e) { problems.push(u + ': ' + e.message); continue; }
      if (bad(r.status)) { problems.push(u + ': HTTP ' + r.status); continue; }
      const h = await sha(r.buf);
      if (hashes[u] && hashes[u] !== h) events.push(mk({ source: id, kind: 'notice', scope: { auth }, status: 'unconfirmed', effect: 'info', basis: 'observed-change', authority: label, reason: label + ': holiday/trading-hours document changed', date: now.slice(0, 10), url: u, note: 'change detected; hours not parsed - open the source', start: null, end: null, detail: h }));
      hashes[u] = h;
    }
    if (problems.length === urls.length) return { error: problems.join('; '), blocked: /HTTP (403|429|520|52\d)/.test(problems[0]) };
    return { events, extra: { hashes, problems }, complete: false };
  };
}
const SOURCES = {
  rules: { enabled: true, run: async now => ({ events: ruleEvents(addDays(now.slice(0, 10), -400), addDays(now.slice(0, 10), 500)), complete: true }) },
  'uk-gov': { enabled: true, terms: 'Open Government Licence v3', url: 'https://www.gov.uk/bank-holidays.json', run: async () => {
    const r = await http('https://www.gov.uk/bank-holidays.json', 'json'); if (bad(r.status)) return { error: 'HTTP ' + r.status };
    const p = parseUkGov(JSON.parse(r.text()), 'https://www.gov.uk/bank-holidays'); return p.error ? { error: p.error } : { events: p.events, complete: true };
  } },
  nyse: { enabled: false, terms: 'ICE terms of use prohibit robots/data extraction unless expressly permitted', url: 'https://www.nyse.com/trade/hours-calendars', run: async () => {
    const r = await http('https://www.nyse.com/trade/hours-calendars'); if (bad(r.status)) return { error: 'HTTP ' + r.status, blocked: r.status === 403 };
    const p = parseNyse(htmlToText(r.text()), 'https://www.nyse.com/trade/hours-calendars'); return p.error ? { error: p.error } : { events: p.events, complete: true };
  } },
  ice: { enabled: false, terms: 'ICE terms of use prohibit robots/data extraction unless expressly permitted', run: (n, p) => watcher('ice', 'ICE Futures Europe', ['https://www.ice.com/publicdocs/Trading_Schedule.pdf', 'https://www.ice.com/holidays'], 'ice')(n, p) },
  cme: { enabled: false, terms: 'CME website terms restrict copying/derivative works; Worker requests currently get HTTP 520', run: (n, p) => watcher('cme', 'CME Group', ['https://www.cmegroup.com/tools-information/holiday-calendar.html'], 'cme')(n, p) },
  dukascopy: { enabled: false, terms: 'Dukascopy terms prohibit automated access/storage without written consent', run: async () => ({ error: 'not implemented: written permission required' }) }
};

export async function runAll(env, now = new Date().toISOString()) {
  const enable = new Set(String(env.ENABLE_SOURCES || '').split(',').map(s => s.trim()).filter(Boolean));
  let state = (await env.KV.get('state', 'json')) || emptyState();
  const log = {};
  for (const [id, src] of Object.entries(SOURCES)) {
    const h = state.health[id] = Object.assign({ terms: src.terms || null }, state.health[id]);
    if (!(src.enabled || enable.has(id))) { Object.assign(h, { status: 'disabled' }); log[id] = 'disabled'; continue; }
    h.lastRun = now;
    try {
      const r = await src.run(now, h);
      if (r.error) { Object.assign(h, { status: r.blocked ? 'blocked' : 'error', error: r.error }); log[id] = h.status; continue; }
      const m = mergeInto(state, id, r.events || [], now, !!r.complete); state = m.state;
      state.health[id] = Object.assign(state.health[id], r.extra || {}, { status: 'ok', error: null, lastOk: now, events: (r.events || []).length, changed: m.changed });
      log[id] = 'ok+' + m.changed;
    } catch (e) { Object.assign(h, { status: 'error', error: String(e && e.message || e) }); log[id] = 'error'; }
  }
  state.checked = now;
  await env.KV.put('state', JSON.stringify(state));
  return log;
}

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(runAll(env)); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
    if (req.method !== 'GET') return J({ error: 'method' }, 405);
    const state = (await env.KV.get('state', 'json')) || emptyState();
    if (u.pathname === '/mcal/v1/events.json') return J(publicJson(state, new Date().toISOString()));
    if (u.pathname === '/mcal/v1/health.json') return J({ checked: state.checked || null, rev: state.rev, health: state.health });
    return J({ service: 'wj-mcal', endpoints: ['/mcal/v1/events.json', '/mcal/v1/health.json'] });
  }
};
