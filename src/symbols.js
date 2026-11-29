'use strict';
// Symbol registry + offline batch planner. No network, no secrets, nothing is published from here.
// Digits mirror the app's own Dukascopy scale rule (dkScale0): JPY crosses / metals / indices / commodities 1e3, BTC & ETH 10, everything else 1e5.
// The 20 fixed traditional symbols, exactly as the product owner listed them (2026-11-29). `sym` is the Hub/app name, `dk` the confirmed Dukascopy id.
const LIST = [['AUDCAD'], ['AUDUSD'], ['XAUUSD'], ['US30', 'USA30IDXUSD'], ['NDX100', 'USATECHIDXUSD'], ['SPX500', 'USA500IDXUSD'], ['EURUSD'], ['GBPUSD'], ['GBPJPY'], ['GBPCAD'],
  ['USDJPY'], ['USDCHF'], ['USDCAD'], ['NZDUSD'], ['EURJPY'], ['CADJPY'], ['UKOUSD', 'BRENTCMDUSD'], ['USOUSD', 'LIGHTCMDUSD'], ['XAGUSD'], ['CHFJPY']];
const IDS = LIST.map(x => x[0]);
const SYM = /^[A-Z0-9]{3,12}$/;
function digitsFor(id) {
  if (/JPY$/.test(id) && !/IDX/.test(id)) return 3;
  if (/^(XAU|XAG)/.test(id) || /IDX|CMD/.test(id)) return 3;
  if (/^(BTC|ETH)/.test(id)) return 1;
  return 5;
}
const REG = Object.fromEntries(LIST.map(([sym, dk]) => [sym, { dkid: dk || sym, sym, digits: digitsFor(dk || sym) }]));
for (const r of Object.values(REG)) if (!SYM.test(r.sym)) throw new Error('registry: bad hub symbol ' + r.sym);
if (new Set(Object.values(REG).map(r => r.sym)).size !== IDS.length || IDS.length !== 20) throw new Error('registry: must be exactly 20 distinct symbols');

const pad = n => String(n).padStart(2, '0'), lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
// A month counts as complete only once its last UTC day is at least 2 days in the past (same "recent" rule as the upload job).
function monthComplete(month, todayIso) {
  const [y, m] = month.split('-').map(Number);
  return Date.parse(todayIso + 'T00:00:00Z') - Date.parse(`${month}-${pad(lastDay(y, m))}T00:00:00Z`) >= 2 * 864e5;
}
function monthsBetween(a, b) {
  const out = []; let [y, m] = a.split('-').map(Number); const [y2, m2] = b.split('-').map(Number);
  while (y < y2 || (y === y2 && m <= m2)) { out.push(`${y}-${pad(m)}`); if (++m > 12) { m = 1; y++; } }
  return out;
}
// plan({ ids, fromMonth, toMonth, today, chunk }) -> { runs:[{sym,dkid,from,to,digits}], skipped:[{month,reason}] }
// One run per (symbol, chunk of `chunk` months): exactly the inputs of the existing hub-upload workflow. Only complete months are planned.
function plan({ ids = IDS, fromMonth, toMonth, today = new Date().toISOString().slice(0, 10), chunk = 3 }) {
  if (!/^\d{4}-\d\d$/.test(fromMonth) || !/^\d{4}-\d\d$/.test(toMonth) || !(chunk >= 1 && chunk <= 12)) throw new Error('bad plan arguments');
  const months = monthsBetween(fromMonth, toMonth), ok = months.filter(m => monthComplete(m, today)), skipped = months.filter(m => !ok.includes(m)).map(month => ({ month, reason: 'month not complete yet' }));
  const runs = [];
  for (const id of ids) {
    const r = REG[id]; if (!r) throw new Error('unknown symbol ' + id);
    for (let i = 0; i < ok.length; i += chunk) {
      const part = ok.slice(i, i + chunk), [y, m] = part[part.length - 1].split('-').map(Number);
      runs.push({ sym: r.sym, dkid: r.dkid, from: part[0] + '-01', to: `${part[part.length - 1]}-${pad(lastDay(y, m))}`, digits: r.digits });
    }
  }
  return { runs, skipped };
}
// Cheap scale guard for a decoded month: a wrong digits value shows up as prices off by a factor of 10 or more.
// bounds are wide on purpose (they catch a wrong scale, not a wrong market); null = unknown, never blocks.
const BOUNDS = { EURUSD: [0.3, 3], GBPUSD: [0.3, 3], AUDUSD: [0.2, 2], NZDUSD: [0.2, 2], USDCAD: [0.5, 3], USDCHF: [0.3, 3], EURGBP: [0.3, 2], USDJPY: [40, 300], EURJPY: [40, 400], GBPJPY: [50, 400] };
function scaleLooksRight(id, rows, digits) {
  const b = BOUNDS[id]; if (!b || !rows.length) return true; const d = Math.pow(10, digits);
  return rows.every(k => k.c / d >= b[0] && k.c / d <= b[1]);
}
module.exports = { IDS, REG, digitsFor, plan, monthComplete, monthsBetween, scaleLooksRight };
