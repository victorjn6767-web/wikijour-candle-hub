// Market-calendar core. Pure functions, no I/O: shared by the Worker (worker.js) and the tests.
// Event statuses: confirmed (official authority of that market) | unconfirmed (one non-authoritative
// signal) | estimated (derived from calendar rules) | conflict (sources disagree).
// Absence of data / HTTP 404 / 5xx is NEVER turned into a closure here: only explicit events are.
export const VERSION = 1;

export const SYMBOLS = {
  AUDCAD: 'fx', AUDUSD: 'fx', EURUSD: 'fx', GBPUSD: 'fx', GBPJPY: 'fx', GBPCAD: 'fx', USDJPY: 'fx',
  USDCHF: 'fx', USDCAD: 'fx', NZDUSD: 'fx', EURJPY: 'fx', CADJPY: 'fx', CHFJPY: 'fx',
  XAUUSD: 'metal', XAGUSD: 'metal', US30: 'idx', NDX100: 'idx', SPX500: 'idx', UKOUSD: 'oil', USOUSD: 'oil'
};
// Which official authority is responsible for the market underlying each symbol (not for the broker's CFD).
export const AUTH = {
  XAUUSD: ['cme'], XAGUSD: ['cme'], US30: ['nyse', 'cme'], NDX100: ['nyse', 'cme'], SPX500: ['nyse', 'cme'],
  USOUSD: ['cme'], UKOUSD: ['ice']
};
export const SYMS = Object.keys(SYMBOLS);
export const symsOfCls = c => SYMS.filter(s => SYMBOLS[s] === c);
export const symsOfAuth = a => SYMS.filter(s => (AUTH[s] || []).includes(a));
// Weekly profile, New York local time (DST handled by the client/engine). Sunday=0.
export const PROFILES = {
  fx: { tz: 'America/New_York', open: { dow: 0, hm: '17:00' }, close: { dow: 5, hm: '17:00' }, dailyBreak: null },
  metal: { tz: 'America/New_York', open: { dow: 0, hm: '18:00' }, close: { dow: 5, hm: '17:00' }, dailyBreak: ['17:00', '18:00'] },
  idx: { tz: 'America/New_York', open: { dow: 0, hm: '18:00' }, close: { dow: 5, hm: '17:00' }, dailyBreak: ['17:00', '18:00'] },
  oil: { tz: 'America/New_York', open: { dow: 0, hm: '18:00' }, close: { dow: 5, hm: '17:00' }, dailyBreak: ['17:00', '18:00'] }
};

const DAY = 864e5;
const p2 = n => String(n).padStart(2, '0');
export const ymd = ms => { const d = new Date(ms); return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()); };
export const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const addDays = (s, n) => ymd(parseYmd(s) + n * DAY);
const dow = s => new Date(parseYmd(s)).getUTCDay();
function nthDow(y, m, wd, n) { const f = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((wd - f + 7) % 7) + (n - 1) * 7; }
function lastDow(y, m, wd) { const l = new Date(Date.UTC(y, m + 1, 0)); return l.getUTCDate() - ((l.getUTCDay() - wd + 7) % 7); }
const S = (y, m, d) => y + '-' + p2(m + 1) + '-' + p2(d);

// US Eastern offset (minutes) for a UTC instant: DST from 2nd Sunday of March 02:00 local to 1st Sunday of Nov 02:00 local.
export function nyOffMin(ms) {
  const y = new Date(ms).getUTCFullYear();
  const a = Date.UTC(y, 2, nthDow(y, 2, 0, 2), 7), b = Date.UTC(y, 10, nthDow(y, 10, 0, 1), 6);
  return ms >= a && ms < b ? -240 : -300;
}
// Local New York date+time -> UTC ISO string (seconds precision).
export function etToUtc(date, hm) {
  const [h, m] = hm.split(':').map(Number);
  const guess = parseYmd(date) + (h * 60 + m) * 6e4;
  let u = guess - nyOffMin(guess - 5 * 36e5) * 6e4;
  u = guess - nyOffMin(u) * 6e4;
  return new Date(u).toISOString().replace('.000Z', 'Z');
}
export function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
    mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
  return S(y, mo - 1, da);
}
// NYSE-style observed holidays + early closes for one year (the same rule set NYSE publishes).
export function usCalendar(y) {
  const shift = (m, d) => { const s = S(y, m, d), w = dow(s); return w === 6 ? addDays(s, -1) : w === 0 ? addDays(s, 1) : s; };
  const hol = [];
  const ny = S(y, 0, 1); if (dow(ny) !== 6) hol.push({ date: dow(ny) === 0 ? addDays(ny, 1) : ny, key: 'new_year', name: 'New Year\'s Day' });
  hol.push({ date: S(y, 0, nthDow(y, 0, 1, 3)), key: 'mlk', name: 'Martin Luther King Jr. Day' });
  hol.push({ date: S(y, 1, nthDow(y, 1, 1, 3)), key: 'presidents', name: 'Washington\'s Birthday' });
  hol.push({ date: addDays(easter(y), -2), key: 'good_friday', name: 'Good Friday' });
  hol.push({ date: S(y, 4, lastDow(y, 4, 1)), key: 'memorial', name: 'Memorial Day' });
  if (y >= 2022) hol.push({ date: shift(5, 19), key: 'juneteenth', name: 'Juneteenth' });
  hol.push({ date: shift(6, 4), key: 'independence', name: 'Independence Day' });
  hol.push({ date: S(y, 8, nthDow(y, 8, 1, 1)), key: 'labor', name: 'Labor Day' });
  const tg = S(y, 10, nthDow(y, 10, 4, 4)); hol.push({ date: tg, key: 'thanksgiving', name: 'Thanksgiving Day' });
  hol.push({ date: shift(11, 25), key: 'christmas', name: 'Christmas Day' });
  const early = [{ date: addDays(tg, 1), key: 'thanksgiving_fri', name: 'Day after Thanksgiving' }];
  const c24 = S(y, 11, 24); if (dow(c24) >= 1 && dow(c24) <= 4) early.push({ date: c24, key: 'christmas_eve', name: 'Christmas Eve' });
  const j3 = S(y, 6, 3); if (dow(j3) >= 1 && dow(j3) <= 4 && dow(S(y, 6, 4)) !== 0) early.push({ date: j3, key: 'july3', name: 'Day before Independence Day' });
  return { holidays: hol, early };
}

const h53 = s => { let a = 0xdeadbeef, b = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909); return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36); };
export function mk(e) {
  const scopeKey = JSON.stringify(e.scope || {});
  const ev = Object.assign({ start: null, end: null, tz: 'UTC', exact: false, url: null, note: '', effect: 'direct', basis: 'rules' }, e);
  ev.id = h53([ev.source, ev.kind, scopeKey, ev.date, ev.start || '', ev.end || '', ev.effect].join('|'));
  return ev;
}

// ---------- rules engine (status: estimated) ----------
// Observed in published Hub data (XAUUSD, whole UTC day without ticks): 2025-12-25, 2026-01-01, 2026-04-03.
export function ruleEvents(from, to) {
  const out = [], y0 = +from.slice(0, 4), y1 = +to.slice(0, 4);
  const inR = d => d >= from && d <= to;
  const full = d => ({ date: d, start: d + 'T00:00:00Z', end: addDays(d, 1) + 'T00:00:00Z', tz: 'UTC' });
  for (let y = y0; y <= y1; y++) {
    const us = usCalendar(y);
    const xmas = S(y, 11, 25), ny = S(y, 0, 1), gf = addDays(easter(y), -2);
    for (const cls of ['metal', 'idx', 'oil']) {
      for (const [d, why] of [[xmas, 'Christmas Day'], [ny, 'New Year\'s Day'], [gf, 'Good Friday']]) if (inR(d))
        out.push(mk(Object.assign({ source: 'rules', kind: 'closed', scope: { cls: [cls] }, status: 'estimated', reason: why, basis: 'rules', note: cls === 'metal' ? 'observed closed in Hub data (XAUUSD)' : '' }, full(d))));
    }
    for (const [d, why] of [[xmas, 'Christmas Day'], [ny, 'New Year\'s Day'], [S(y, 11, 24), 'Christmas Eve'], [S(y, 11, 31), 'New Year\'s Eve'], [gf, 'Good Friday']]) if (inR(d) && dow(d) >= 1 && dow(d) <= 5)
      out.push(mk({ source: 'rules', kind: 'hours_change', scope: { cls: ['fx'] }, status: 'estimated', reason: why, date: d, note: 'reduced liquidity / possible shortened session; times unknown' }));
    for (const h of us.holidays) {
      if ([xmas, ny, gf].includes(h.date) || !inR(h.date) || dow(h.date) === 0 || dow(h.date) === 6) continue;
      for (const cls of ['metal', 'idx', 'oil']) out.push(mk({ source: 'rules', kind: 'hours_change', scope: { cls: [cls] }, status: 'estimated', reason: h.name + ' (US)', date: h.date, note: 'US market holiday: shortened/changed hours possible; times unknown' }));
    }
    for (const h of us.early) if (inR(h.date))
      for (const cls of ['metal', 'idx', 'oil']) out.push(mk({ source: 'rules', kind: 'early_close', scope: { cls: [cls] }, status: 'estimated', reason: h.name, date: h.date, note: 'early close expected; time unknown (observed XAUUSD 2026-11-27: last tick 19:44 UTC)' }));
  }
  return out;
}

// ---------- source parsers ----------
const MON = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const dateRe = /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+([A-Z][a-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?/g;
export function htmlToText(h) {
  return h.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/(tr|p|h\d|li|div)>/g, '\n')
    .replace(/<\/t[dh]>/g, ' | ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, '\'').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
}
// NYSE "Holidays & Trading Hours" page (official). Gated by terms: enabled only if explicitly allowed.
export function parseNyse(text, url) {
  const years = [], out = [];
  const head = text.match(/Holiday\s*\|\s*(20\d\d)\s*\|\s*(20\d\d)\s*\|\s*(20\d\d)\s*\|/);
  if (!head) return { events: [], error: 'nyse: holiday table header not found' };
  head.slice(1).forEach(y => years.push(+y));
  for (const line of text.split('\n')) {
    const cells = line.split('|').map(s => s.trim());
    if (cells.length < 5 || !/\d/.test(cells[1] || '')) continue;
    cells.slice(1, 4).forEach((c, i) => {
      dateRe.lastIndex = 0; const m = dateRe.exec(c); if (!m || !MON[m[1].toLowerCase()]) return;
      const d = S(years[i], MON[m[1].toLowerCase()] - 1, +m[2]);
      out.push(mk({ source: 'nyse', kind: 'closed', scope: { auth: 'nyse' }, status: 'confirmed', effect: 'underlying_closed', basis: 'official', authority: 'NYSE', reason: cells[0].replace(/\*+/g, ''), date: d, start: etToUtc(d, '00:00'), end: etToUtc(addDays(d, 1), '00:00'), tz: 'America/New_York', exact: true, url }));
    });
  }
  for (const line of text.split('\n')) {
    if (!/close early at/i.test(line)) continue;
    const t = line.match(/early at (\d{1,2}):(\d\d)\s*p\.m\./i); if (!t) continue;
    const hm = p2(+t[1] + 12) + ':' + t[2];
    const sent = line.split(/NYSE American|All times/)[0]; dateRe.lastIndex = 0; let m;
    while ((m = dateRe.exec(sent))) { if (!m[3] || !MON[m[1].toLowerCase()]) continue; const d = S(+m[3], MON[m[1].toLowerCase()] - 1, +m[2]);
      out.push(mk({ source: 'nyse', kind: 'early_close', scope: { auth: 'nyse' }, status: 'confirmed', effect: 'underlying_early_close', basis: 'official', authority: 'NYSE', reason: 'Early close', date: d, start: null, end: etToUtc(d, hm), tz: 'America/New_York', exact: true, url })); }
  }
  return { events: out };
}
// UK government bank holidays (Open Government Licence). Informational: not a closure by itself.
export function parseUkGov(json, url) {
  const ev = (json && json['england-and-wales'] && json['england-and-wales'].events) || null;
  if (!ev) return { events: [], error: 'ukgov: unexpected shape' };
  return { events: ev.map(e => mk({ source: 'uk-gov', kind: 'bank_holiday', scope: { syms: ['GBPUSD', 'GBPJPY', 'GBPCAD', 'UKOUSD'] }, status: 'confirmed', effect: 'info', basis: 'official', authority: 'UK Government', reason: e.title + (e.notes ? ' (' + e.notes + ')' : ''), date: e.date, url, note: 'bank holiday: informational, not proof of a trading closure' })) };
}

// ---------- merge / resolve ----------
export function emptyState() { return { v: VERSION, rev: 0, events: {}, health: {} }; }
const sig = e => JSON.stringify([e.kind, e.status, e.start, e.end, e.reason, e.url, e.note, e.effect, e.scope]);
// Idempotent upsert: the same event id never creates a second record. Events that vanished from a source that
// was read completely are marked withdrawn (never deleted).
export function mergeInto(state, source, events, nowIso, complete) {
  const st = JSON.parse(JSON.stringify(state)), seen = new Set(); let changed = 0;
  for (const e of events) {
    seen.add(e.id); const old = st.events[e.id];
    if (!old) { st.events[e.id] = Object.assign({}, e, { firstSeen: nowIso, lastSeen: nowIso, rev: 1 }); changed++; continue; }
    const wasW = old.withdrawn;
    if (sig(old) !== sig(e) || wasW) { Object.assign(old, e, { firstSeen: old.firstSeen, rev: old.rev + 1 }); delete old.withdrawn; delete old.withdrawnAt; changed++; }
    old.lastSeen = nowIso;
  }
  if (complete) for (const e of Object.values(st.events)) if (e.source === source && !seen.has(e.id) && !e.withdrawn && e.date >= nowIso.slice(0, 10)) { e.withdrawn = true; e.withdrawnAt = nowIso; changed++; }
  if (changed) st.rev++;
  return { state: st, changed };
}
// Per-symbol resolution: official events supersede rule estimates of the same date for the symbols they cover;
// two official events with different timing for the same symbol/date become `conflict`.
export function resolve(state) {
  const live = Object.values(state.events).filter(e => !e.withdrawn);
  const symsOf = e => { const s = e.scope || {}; if (s.syms) return s.syms; if (s.cls) return s.cls.flatMap(symsOfCls); if (s.auth) return symsOfAuth(s.auth); return []; };
  const official = live.filter(e => e.basis === 'official' && e.effect !== 'info');
  const cover = new Set(); official.forEach(e => symsOf(e).forEach(s => cover.add(s + '|' + e.date)));
  const out = [];
  for (const e of live) {
    let syms = symsOf(e);
    if (e.basis !== 'official') syms = syms.filter(s => !cover.has(s + '|' + e.date));
    if (!syms.length) continue;
    out.push(Object.assign({}, e, { syms }));
  }
  const by = {};
  for (const e of out) if (e.basis === 'official' && e.effect !== 'info') for (const s of e.syms) (by[s + '|' + e.date] = by[s + '|' + e.date] || []).push(e);
  for (const list of Object.values(by)) if (list.length > 1 && new Set(list.map(e => e.kind + '|' + (e.end || '') + '|' + e.authority)).size > 1) {
    const kinds = new Set(list.map(e => e.kind + '|' + (e.end || '')));
    if (kinds.size > 1) list.forEach(e => { e.status = 'conflict'; });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  return out;
}
export function publicJson(state, nowIso, pastDays = 30) {
  const from = addDays(nowIso.slice(0, 10), -pastDays);
  const events = resolve(state).filter(e => e.date >= from).map(e => {
    const { firstSeen, lastSeen, rev, ...r } = e; return Object.assign(r, { seen: lastSeen, first: firstSeen });
  });
  return { v: VERSION, generated: nowIso, rev: state.rev, profiles: PROFILES, symbols: SYMBOLS, events, health: state.health };
}
