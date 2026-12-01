import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleEvents, usCalendar, parseNyse, parseUkGov, htmlToText, mk, emptyState, mergeInto, resolve, publicJson, etToUtc, SYMS, symsOfAuth } from '../worker-mcal/core.mjs';
import { runAll } from '../worker-mcal/worker.mjs';

// Real content of https://www.nyse.com/trade/hours-calendars (holiday table + footnotes), captured 2026-12-01.
const ROWS = [
  ['Holiday', '2026', '2027', '2028'],
  ['New Year’s Day', 'Thursday, January 1', 'Friday, January 1', '—*'],
  ['Martin Luther King, Jr. Day', 'Monday, January 19', 'Monday, January 18', 'Monday, January 17'],
  ['Washington&#x27;s Birthday', 'Monday, February 16', 'Monday, February 15', 'Monday, February 21'],
  ['Good Friday', 'Friday, April 3', 'Friday, March 26', 'Friday, April 14'],
  ['Memorial Day', 'Monday, May 25', 'Monday, May 31', 'Monday, May 29'],
  ['Juneteenth National Independence Day', 'Friday, June 19', 'Friday, June 18 (Juneteenth National Independence Day observed)', 'Monday, June 19'],
  ['Independence Day', 'Friday, July 3 (Independence Day observed)', 'Monday, July 5 (Independence Day observed)', 'Tuesday, July 4**'],
  ['Labor Day', 'Monday, September 7', 'Monday, September 6', 'Monday, September 4'],
  ['Thanksgiving Day', 'Thursday, November 26***', 'Thursday, November 25***', 'Thursday, November 23***'],
  ['Christmas Day', 'Friday, December 25****', 'Friday, December 24 (Christmas Day observed)', 'Monday, December 25']
];
const FOOT = [
  '** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Monday, July 3, 2028. NYSE American Equities, NYSE Arca Equities, NYSE National, and NYSE Texas late trading sessions will close at 5:00 p.m. All times are Eastern Time.',
  '*** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Friday, November 27, 2026, Friday, November 26, 2027, and Friday, November 24, 2028 (the day after Thanksgiving). NYSE American Equities, NYSE Arca Equities, NYSE National, and NYSE Texas late trading sessions will close at 5:00 p.m. All times are Eastern Time.',
  '**** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Thursday, December 24, 2026. NYSE American Equities, NYSE Arca Equities, NYSE National, and NYSE Texas late trading sessions will close at 5:00 p.m. All times are Eastern Time.'
];
const NYSE_HTML = '<html><script>var x=1</script><body><h1>Holidays &amp; Trading Hours</h1><table>' + ROWS.map(r => '<tr>' + r.map(c => '<td><span>' + c + '</span></td>').join('') + '</tr>').join('') + '</table>' + FOOT.map(f => '<p>' + f + '</p>').join('') + '</body></html>';

test('rules engine matches closures observed in published Hub data (XAUUSD)', () => {
  const ev = ruleEvents('2025-12-01', '2026-12-31');
  const closed = d => ev.some(e => e.kind === 'closed' && e.scope.cls[0] === 'metal' && e.date === d && e.status === 'estimated');
  for (const d of ['2025-12-25', '2026-01-01', '2026-04-03']) assert.ok(closed(d), d);
  assert.ok(!closed('2026-11-30') && !closed('2026-03-10'));
  assert.ok(ev.some(e => e.kind === 'early_close' && e.scope.cls[0] === 'metal' && e.date === '2026-11-27'));
  assert.ok(ev.every(e => e.status === 'estimated'));
});
test('US holiday rules reproduce the official NYSE table 2026-2028', () => {
  const p = parseNyse(htmlToText(NYSE_HTML), 'u');
  assert.equal(p.error, undefined);
  for (const y of [2026, 2027, 2028]) {
    const off = p.events.filter(e => e.kind === 'closed' && e.date.startsWith(y)).map(e => e.date).sort();
    const mine = usCalendar(y).holidays.map(h => h.date).sort();
    assert.deepEqual(mine, off, 'year ' + y);
    const offE = p.events.filter(e => e.kind === 'early_close' && e.date.startsWith(y)).map(e => e.date).sort();
    assert.deepEqual(usCalendar(y).early.map(h => h.date).sort(), offE, 'early ' + y);
  }
});
test('NYSE parser: confirmed, exact UTC times with DST', () => {
  const p = parseNyse(htmlToText(NYSE_HTML), 'u');
  const e = p.events.find(x => x.kind === 'early_close' && x.date === '2026-11-27');
  assert.equal(e.status, 'confirmed'); assert.equal(e.end, '2026-11-27T18:00:00Z'); assert.equal(e.effect, 'underlying_early_close');
  assert.equal(p.events.find(x => x.kind === 'early_close' && x.date === '2028-07-03').end, '2028-07-03T17:00:00Z');
  assert.equal(etToUtc('2026-03-09', '09:30'), '2026-03-09T13:30:00Z'); assert.equal(etToUtc('2026-03-06', '09:30'), '2026-03-06T14:30:00Z');
  assert.equal(parseNyse('no table', 'u').events.length, 0);
});
test('merge is idempotent; vanished events are withdrawn, not deleted; reappearing restores', () => {
  const now = '2026-12-01T00:00:00Z', ev = ruleEvents('2026-12-01', '2026-12-31');
  let a = mergeInto(emptyState(), 'rules', ev, now, true); assert.ok(a.changed > 0);
  const n = Object.keys(a.state.events).length;
  const b = mergeInto(a.state, 'rules', ev, '2026-12-02T00:00:00Z', true); assert.equal(b.changed, 0); assert.equal(Object.keys(b.state.events).length, n); assert.equal(b.state.rev, a.state.rev);
  const c = mergeInto(b.state, 'rules', ev.slice(1), '2026-12-03T00:00:00Z', true);
  assert.equal(Object.keys(c.state.events).length, n);
  assert.ok(c.state.events[ev[0].id].withdrawn);
  const d = mergeInto(c.state, 'rules', ev, '2026-12-04T00:00:00Z', true); assert.ok(!d.state.events[ev[0].id].withdrawn);
  const e = mergeInto(c.state, 'rules', [], '2026-12-05T00:00:00Z', false); assert.equal(e.changed, 0); // incomplete read never withdraws
});
test('official event supersedes rule estimates only for symbols it covers; others stay estimated', () => {
  const now = '2026-11-20T00:00:00Z';
  let st = mergeInto(emptyState(), 'rules', ruleEvents('2026-11-01', '2026-12-31'), now, true).state;
  st = mergeInto(st, 'nyse', parseNyse(htmlToText(NYSE_HTML), 'u').events, now, true).state;
  const r = resolve(st);
  const on = (s, d) => r.filter(e => e.date === d && e.syms.includes(s));
  const idx = on('US30', '2026-11-27'); assert.equal(idx.length, 1); assert.equal(idx[0].status, 'confirmed'); assert.equal(idx[0].effect, 'underlying_early_close');
  const gold = on('XAUUSD', '2026-11-27'); assert.equal(gold.length, 1); assert.equal(gold[0].status, 'estimated');
  assert.deepEqual(symsOfAuth('nyse').sort(), ['NDX100', 'SPX500', 'US30']);
  assert.ok(!on('EURUSD', '2026-11-27').some(e => e.status === 'confirmed'));
});
test('conflicting official events for one symbol/date become conflict', () => {
  const base = { source: 'x', kind: 'early_close', scope: { syms: ['US30'] }, status: 'confirmed', basis: 'official', effect: 'underlying_early_close', date: '2026-12-24', tz: 'UTC' };
  let st = emptyState();
  st = mergeInto(st, 'x', [mk(Object.assign({ authority: 'A', end: '2026-12-24T18:00:00Z' }, base)), mk(Object.assign({ authority: 'B', end: '2026-12-24T19:00:00Z' }, base))], '2026-12-01T00:00:00Z', false).state;
  assert.ok(resolve(st).every(e => e.status === 'conflict'));
});
test('UK bank holidays are informational and never supersede a rule estimate or imply a closure', () => {
  const p = parseUkGov({ 'england-and-wales': { events: [{ title: 'Christmas Day', date: '2026-12-25', notes: '' }, { title: 'Boxing Day', date: '2026-12-28', notes: 'Substitute day' }] } }, 'u');
  assert.ok(p.events.every(e => e.effect === 'info' && e.status === 'confirmed' && e.kind === 'bank_holiday'));
  let st = mergeInto(emptyState(), 'rules', ruleEvents('2026-12-01', '2026-12-31'), '2026-12-01T00:00:00Z', true).state;
  st = mergeInto(st, 'uk-gov', p.events, '2026-12-01T00:00:00Z', true).state;
  assert.ok(resolve(st).some(e => e.date === '2026-12-25' && e.kind === 'closed' && e.status === 'estimated' && e.syms.includes('UKOUSD')));
  assert.equal(parseUkGov({}, 'u').events.length, 0);
});
function fakeKV() { const m = new Map(); return { get: async (k, t) => { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { m.set(k, v); } }; }
test('fetch failures (404, 5xx, 403, 520, network) change source health only, never create closures; reruns do not duplicate', async () => {
  const real = globalThis.fetch;
  const UK = JSON.stringify({ 'england-and-wales': { events: [{ title: 'Summer bank holiday', date: '2026-12-28', notes: '' }] } });
  try {
    for (const code of [404, 503, 403, 520]) {
      globalThis.fetch = async u => String(u).includes('gov.uk') ? new Response(UK, { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('x', { status: code });
      const kv = fakeKV(); const env = { KV: kv, ENABLE_SOURCES: 'nyse,ice,cme' };
      await runAll(env, '2026-12-01T00:00:00Z');
      const st = await kv.get('state', 'json');
      assert.ok(['error', 'blocked'].includes(st.health.nyse.status), 'nyse ' + code);
      assert.ok(!Object.values(st.events).some(e => e.source === 'nyse' || e.source === 'cme' || e.source === 'ice'));
      assert.equal(st.health['uk-gov'].status, 'ok'); assert.equal(st.health.dukascopy.status, 'disabled');
      const n = Object.keys(st.events).length; await runAll(env, '2026-12-01T06:00:00Z');
      assert.equal(Object.keys((await kv.get('state', 'json')).events).length, n);
    }
    globalThis.fetch = async () => { throw new Error('network down'); };
    const kv = fakeKV(); await runAll({ KV: kv }, '2026-12-01T00:00:00Z'); const st = await kv.get('state', 'json');
    assert.equal(st.health['uk-gov'].status, 'error'); assert.ok(Object.keys(st.events).length > 0);
    assert.ok(publicJson(st, '2026-12-01T00:00:00Z').events.every(e => e.status === 'estimated' || e.status === 'confirmed'));
  } finally { globalThis.fetch = real; }
});
test('gated sources stay disabled by default and document-change watcher emits an unconfirmed notice', async () => {
  const real = globalThis.fetch; let ver = 'A';
  try {
    globalThis.fetch = async u => new Response(String(u).includes('gov.uk') ? '{"england-and-wales":{"events":[]}}' : 'doc ' + ver, { status: 200 });
    const kv = fakeKV(); await runAll({ KV: kv }, '2026-12-01T00:00:00Z');
    assert.equal((await kv.get('state', 'json')).health.ice.status, 'disabled');
    const env = { KV: kv, ENABLE_SOURCES: 'ice' }; await runAll(env, '2026-12-02T00:00:00Z');
    assert.ok(!Object.values((await kv.get('state', 'json')).events).some(e => e.source === 'ice'), 'baseline run: no event');
    ver = 'B'; await runAll(env, '2026-12-03T00:00:00Z');
    const n = Object.values((await kv.get('state', 'json')).events).filter(e => e.source === 'ice'); assert.ok(n.length >= 1 && n.every(e => e.status === 'unconfirmed' && e.effect === 'info'));
    await runAll(env, '2026-12-03T06:00:00Z'); assert.equal(Object.values((await kv.get('state', 'json')).events).filter(e => e.source === 'ice').length, n.length);
  } finally { globalThis.fetch = real; }
});
test('every symbol is classified; crypto is not part of the calendar', () => {
  assert.equal(SYMS.length, 20);
  assert.ok(!SYMS.some(s => /BTC|ETH/.test(s)));
});
