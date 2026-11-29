'use strict';
// Provisional-data layer. INACTIVE: no script, workflow or publisher calls this yet, and `enabled()` is false unless HUB_PROVISIONAL=1.
// Model: a month is a list of M1 rows plus `runs` [[sourceCode, length]] (WJM1 already carries runs). Source 0 = final Dukascopy, 1 = provisional.
// Rules that make replacement safe:
//   * final rows are never changed by a provisional row;
//   * provisional rows are only kept AFTER the last final minute (a provisional minute inside the final span is dropped, never invented into a gap);
//   * applying the same final rows twice gives the same result (idempotent).
// Nothing here assumes how often Dukascopy publishes; the caller decides when final rows exist.
const SRC = { FINAL: 0, PROV: 1 };
const enabled = () => process.env.HUB_PROVISIONAL === '1';

function toRuns(srcs) { const runs = []; for (const s of srcs) { const l = runs[runs.length - 1]; if (l && l[0] === s) l[1]++; else runs.push([s, 1]); } return runs; }
function fromRuns(runs, n) { const out = []; for (const [c, l] of runs) for (let i = 0; i < l; i++) out.push(c); if (out.length !== n) throw new Error('runs do not cover the rows'); return out; }

// Provider rows use float prices; the Hub stores integers scaled by 10^digits. Rejects anything that is not a sane candle.
function normalize(rows, digits) {
  const d = Math.pow(10, digits), out = []; let prev = -1;
  for (const r of rows) {
    const k = { t: r.t, o: Math.round(r.o * d), h: Math.round(r.h * d), l: Math.round(r.l * d), c: Math.round(r.c * d), v: Number.isFinite(r.v) && r.v >= 0 ? r.v : 0 };
    if (!Number.isInteger(k.t) || k.t % 60 || k.t <= prev) throw new Error('provisional rows: bad or unsorted time'); prev = k.t;
    if (!(k.o > 0 && k.h > 0 && k.l > 0 && k.c > 0) || k.h < Math.max(k.o, k.c) || k.l > Math.min(k.o, k.c)) throw new Error('provisional rows: bad ohlc at ' + k.t);
    out.push(k);
  }
  return out;
}
// current = { rows, runs } (may already hold provisional rows); final = sorted final rows. Returns the new { rows, runs } plus an audit.
function applyFinal(current, final) {
  const have = fromRuns(current.runs || [[SRC.FINAL, current.rows.length]], current.rows.length), lastFinal = final.length ? final[final.length - 1].t : -Infinity;
  const finalAt = new Map(final.map(k => [k.t, k])), audit = { replaced: 0, changed: 0, maxAbsDiff: 0, droppedNoFinal: 0, keptProvisional: 0 };
  const rows = final.slice(), srcs = final.map(() => SRC.FINAL), tail = [];
  current.rows.forEach((k, i) => {
    if (have[i] === SRC.FINAL) { if (!finalAt.has(k.t)) throw new Error('final data dropped a minute that was already final: ' + k.t); return; }
    const f = finalAt.get(k.t);
    if (f) { audit.replaced++; const diff = Math.max(Math.abs(f.o - k.o), Math.abs(f.h - k.h), Math.abs(f.l - k.l), Math.abs(f.c - k.c)); if (diff) { audit.changed++; if (diff > audit.maxAbsDiff) audit.maxAbsDiff = diff; } }
    else if (k.t <= lastFinal) audit.droppedNoFinal++; else { tail.push(k); audit.keptProvisional++; }
  });
  for (const k of tail) { rows.push(k); srcs.push(SRC.PROV); }
  return { rows, runs: toRuns(srcs), audit };
}
// Add provisional rows after the final span of `current`. Existing rows (final or provisional) win; only strictly newer minutes are added.
function overlay(current, prov) {
  const have = fromRuns(current.runs || [[SRC.FINAL, current.rows.length]], current.rows.length), last = current.rows.length ? current.rows[current.rows.length - 1].t : -Infinity;
  const rows = current.rows.slice(), srcs = have.slice(); let added = 0;
  for (const k of prov) if (k.t > last) { rows.push(k); srcs.push(SRC.PROV); added++; }
  return { rows, runs: toRuns(srcs), added };
}
module.exports = { SRC, enabled, normalize, applyFinal, overlay, toRuns, fromRuns };
