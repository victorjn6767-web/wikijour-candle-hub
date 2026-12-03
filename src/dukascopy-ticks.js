'use strict';
// Dukascopy hourly tick files (<HH>h_ticks.bi5, LZMA-alone, 20-byte big-endian records: u32 ms-in-hour, u32 ask, u32 bid, f32 askVol, f32 bidVol)
// -> PROVISIONAL M1 rows (BID side, same integer scale as the official candle files). Used only for days whose official M1 file is not published yet;
// the official day always replaces it (see Publisher.buildPartial). A missing/empty hour file is simply "no ticks" (closed market or not published yet), never an error.
const { lzmaDecode } = require('./dukascopy');
const pad = n => String(n).padStart(2, '0');
const base = () => process.env.DK_BASE || 'https://datafeed.dukascopy.com/datafeed';
const tickUrl = (id, y, m, d, h) => `${base()}/${id}/${y}/${pad(m - 1)}/${pad(d)}/${pad(h)}h_ticks.bi5`;

// Returns sorted M1 rows [{t,o,h,l,c,v}] for one hour; ticks without a positive bid are ignored; volume = sum of bid volumes.
function ticksToM1(raw, hourStartSec) {
  if (raw.length % 20) throw new Error('bad tick length ' + raw.length);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength), by = new Map();
  for (let i = 0; i < raw.length; i += 20) {
    const ms = dv.getUint32(i), bid = dv.getUint32(i + 8), vol = dv.getFloat32(i + 16);
    if (ms >= 3600000 || !(bid > 0)) continue;
    const t = hourStartSec + Math.floor(ms / 60000) * 60, k = by.get(t);
    if (!k) by.set(t, { t, o: bid, h: bid, l: bid, c: bid, v: vol >= 0 ? vol : 0 });
    else { if (bid > k.h) k.h = bid; if (bid < k.l) k.l = bid; k.c = bid; k.v += vol >= 0 ? vol : 0; }
  }
  return [...by.values()].sort((a, b) => a.t - b.t);
}
async function fetchHour(id, y, m, d, h, tries = 2, waitMs = 1000) {
  // Route: the Cloudflare relay first when DK_PROXY_URL is set (GitHub runner IPs are throttled / dropped by Dukascopy), then a direct request. The relay answers 200 + x-upstream-status.
  const proxy = process.env.DK_PROXY_URL || '', direct = tickUrl(id, y, m, d, h), via = [];
  if (proxy && !process.env.DK_BASE) via.push(`${proxy}/raw?i=${id}&tf=tick&y=${y}&m=${m}&d=${d}&h=${h}`); via.push(direct);
  let why = '';
  for (let k = 0; k < tries; k++) {
    for (const url of via) {
      const px = url !== direct;
      try {
        const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 candle-hub' }, signal: AbortSignal.timeout(12000) });
        let st = r.status; if (px && r.ok) { const up = r.headers.get('x-upstream-status'); if (up && up !== '200') st = +up; }
        if (st === 404) { await r.arrayBuffer().catch(() => {}); return { kind: 'none' }; }
        if (st === 200) { const buf = Buffer.from(await r.arrayBuffer()); if (buf.length < 13) return { kind: 'none' }; let raw; try { raw = lzmaDecode(buf); } catch (e) { if (/empty output/.test(String(e.message))) return { kind: 'none' }; why = 'decode'; continue; } return { kind: 'ok', rows: ticksToM1(raw, Date.UTC(y, m - 1, d, h) / 1e3) }; }
        why = (px ? 'px' : '') + 'http' + st; await r.arrayBuffer().catch(() => {});
      } catch (e) { why = (px ? 'px:' : '') + String(e && e.message || e).slice(0, 50); }
    }
    await new Promise(r => setTimeout(r, waitMs * (k + 1)));
  }
  return { kind: 'fail', why };
}
const CTL = { pause: 0 };   // one back-off shared by every symbol/worker in the process: when the source answers 503 everybody slows down together, on success it recovers
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function provisionalDays(id, dates, nowSec, { lagSec = 600, conc = 2, prev, deadline = 0, only } = {}) {   // prev: Map(date -> rows) from the previous published version: finished hours are immutable, so they are kept and not requested again
  const jobs = [], out = new Map(), st = { hours: 0, ok: 0, none: 0, fail: 0, left: 0, why: {}, res: {} };
  for (const dt of dates) { const [y, m, d] = dt.split('-').map(Number), pr = (prev && prev.get(dt)) || [], got = new Set(pr.map(k => Math.floor((k.t - Date.UTC(y, m - 1, d) / 1e3) / 3600))); for (let h = 0; h < 24; h++) if (!got.has(h) && (!only || (only.get(dt) && only.get(dt).has(h))) && Date.UTC(y, m - 1, d, h + 1) / 1e3 + lagSec <= nowSec) jobs.push([dt, y, m, d, h]); out.set(dt, pr.slice()); }
  jobs.sort((a, b) => (b[1] - a[1]) || (b[2] - a[2]) || (b[3] - a[3]) || (b[4] - a[4]));   // newest hours first: what the chart shows first is repaired first
  let i = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    for (;;) {
      const j = jobs[i++]; if (!j) return; if (deadline && Date.now() > deadline) { st.left += jobs.length - i + 1; i = jobs.length; return; } st.hours++;
      if (CTL.pause) await sleep(CTL.pause); const r = await fetchHour(id, j[1], j[2], j[3], j[4]); st[r.kind]++; st.res[j[0] + '|' + j[4]] = r.kind; if (r.kind === 'fail' && /503|429/.test(r.why || '')) CTL.pause = Math.min(8000, (CTL.pause || 500) * 2); else if (r.kind !== 'fail') CTL.pause = Math.floor(CTL.pause / 2); if (r.why) st.why[r.why] = (st.why[r.why] || 0) + 1;
      if (r.kind === 'ok') out.get(j[0]).push(...r.rows);
    }
  }));
  for (const [k, rows] of out) { rows.sort((a, b) => a.t - b.t); out.set(k, rows.filter((r, i) => !i || r.t > rows[i - 1].t)); }
  return { days: out, stat: st };
}
module.exports = { tickUrl, ticksToM1, fetchHour, provisionalDays };
