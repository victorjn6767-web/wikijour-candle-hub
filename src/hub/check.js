'use strict';
// Data-uniformity checker: compares what is stored for EVERY symbol, minute by minute, against (a) the weekly/daily trading calendar of its class (New York time, US DST rule) and
// (b) the other symbols (a minute at which >=3 symbols have candles is "market alive"). A run of >= GAP_MIN expected-and-alive minutes with no candle is a GAP.
// Short runs (< 30 min) only count when at least half of the same-class peers have candles there (quiet-market holes are normal). Nothing here writes data: it only reports and names the hours to heal.
const CLASS = s => /^(US30|NDX100|SPX500)$/.test(s) ? 'idx' : /^(XAUUSD|XAGUSD)$/.test(s) ? 'metal' : /^(USOUSD|UKOUSD)$/.test(s) ? 'oil' : 'fx';
const sunN = (y, m, n) => { const f = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((7 - f) % 7) + (n - 1) * 7; };
function nyOffMin(ms) { const y = new Date(ms).getUTCFullYear(), a = Date.UTC(y, 2, sunN(y, 2, 2), 7), b = Date.UTC(y, 10, sunN(y, 10, 1), 6); return ms >= a && ms < b ? -240 : -300; }
// Is the class scheduled to trade at this instant? fx: Sun 17:00 NY -> Fri 17:00 NY, no daily break. metals/indices/oil: same week, plus a daily break 17:00-18:00 NY (Sun opens 18:00).
function scheduled(cls, ms) {
  const d = new Date(ms + nyOffMin(ms) * 6e4), dow = d.getUTCDay(), min = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (dow === 6) return false; if (dow === 5 && min >= 1020) return false;
  const op = cls === 'fx' ? 1020 : 1080; if (dow === 0 && min < op) return false;
  if (cls !== 'fx' && dow >= 1 && dow <= 4 && min >= 1020 && min < 1080) return false;
  return true;
}
// rowsBySym: { SYM: [t(sec) ...] sorted }, window [w0,w1) in seconds (minute aligned). Returns per-symbol report.
function check(rowsBySym, w0, w1, { gapMin = 5, now = w1 } = {}) {
  const N = Math.ceil((w1 - w0) / 60), syms = Object.keys(rowsBySym), has = {}, alive = new Uint8Array(N);
  for (const s of syms) { const a = has[s] = new Uint8Array(N); for (const t of rowsBySym[s]) { const i = Math.floor((t - w0) / 60); if (i >= 0 && i < N) { a[i] = 1; alive[i]++; } } }
  const out = {};
  for (const s of syms) {
    const cls = CLASS(s), peers = syms.filter(x => x !== s && CLASS(x) === cls), a = has[s], gaps = []; let exp = 0, miss = 0, i = 0, last = 0;
    for (let k = 0; k < N; k++) if (a[k]) last = w0 + k * 60;
    const ok = k => scheduled(cls, (w0 + k * 60) * 1e3) && alive[k] >= 3 && (w0 + k * 60) < now - 600;
    while (i < N) {
      if (!ok(i)) { i++; continue; } exp++;
      if (a[i]) { i++; continue; }
      let j = i; while (j < N && !a[j] && ok(j)) { exp++; j++; } exp--;                       // run [i,j) of expected-but-missing minutes
      const len = j - i; let pe = 0; if (len < 30 && peers.length) { for (let k = i; k < j; k++) { let c = 0; for (const p of peers) c += has[p][k]; if (c * 2 >= peers.length) pe++; } }
      if (len >= gapMin && (len >= 30 || pe * 2 >= len)) { gaps.push({ from: w0 + i * 60, to: w0 + j * 60, min: len }); miss += len; }
      i = j;
    }
    out[s] = { cls, expected: exp, missing: miss, gaps, last, status: gaps.length ? 'GAPS' : 'OK' };
  }
  return out;
}
// 'YYYY-MM-DD|H' hours (UTC) that cover the gaps: the work list for the healer.
function gapHours(gaps) { const o = new Set(); for (const g of gaps) for (let t = Math.floor(g.from / 3600) * 3600; t < g.to; t += 3600) o.add(new Date(t * 1e3).toISOString().slice(0, 10) + '|' + new Date(t * 1e3).getUTCHours()); return [...o]; }
module.exports = { CLASS, scheduled, nyOffMin, check, gapHours };
