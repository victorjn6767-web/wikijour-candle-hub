'use strict';
const { Store } = require('./store');
// Writer side (GitHub Actions). Raw day files are content-addressed and immutable; month files are immutable versions; the manifest is
// built as a CANDIDATE by the upload job and only signed+published by the separate signing step.
const { lzmaDecode, parseDay, validateDay } = require('../dukascopy');
const { encode } = require('../wjm1');
const { serialize, parse, monthPath, LIM } = require('./manifest');
const { sign, sha256 } = require('./sign');
const EPOCH = 946684800, CAND = 'candidate/manifest.json';
const dayName = (sym, d, sha) => `raw/${sym}/${d.slice(0, 4)}/${d.slice(5, 7)}/${d.slice(8, 10)}.${sha.slice(0, 16)}.bi5`;
// Closed-market filler: flat candle with no volume (Dukascopy pads closed hours so every day file has 1440 rows). Never a real minute.
const isFiller = k => k.v === 0 && k.o === k.h && k.h === k.l && k.l === k.c;
// Raw days that may still be revised are never served from the disk cache: today and the 2 days before it (UTC, run clock). Older official days are immutable (their object name contains the content hash).
const volatileFrom = () => new Date((process.env.DK_NOW ? Date.parse(process.env.DK_NOW) : Date.now()) - 2 * 864e5).toISOString().slice(0, 10);
class Publisher {
  constructor({ store, sym, digits, shared, since, dropFiller }) { this.s = store; this.sym = sym; this.digits = digits; this.state = null; this.fp = new Map(); this.since = since || null; this.dropFiller = !!dropFiller; this._sh = shared || this; }   // `shared`: one holder for several symbols in the same run (one candidate manifest); since: first date the symbol exists (a stored 404 only counts before it)
  async load() { const b = await this.s.get('hub-raw', `state/${this.sym}.json`); this.state = b ? JSON.parse(b.toString('utf8')) : { days: {} }; return this.state; }
  async save() { await this.s.put('hub-raw', `state/${this.sym}.json`, Buffer.from(JSON.stringify(this.state)), { upsert: true }); }
  // fetchDay(date) -> { kind:'ok', buf } | { kind:'none' } | { kind:'fail' }. Returns { fetched, skipped, failed }.
  async syncDays(dates, fetchDay) {
    if (!this.state) await this.load();
    const have = new Set(), seen = new Set();
    for (const d of dates) { const pre = `raw/${this.sym}/${d.slice(0, 4)}/${d.slice(5, 7)}`; if (seen.has(pre)) continue; seen.add(pre); for (const o of await this.s.list('hub-raw', pre)) { have.add(`${pre}/${o.name}`); const fp = Store.fingerprint(o); if (fp) this.fp.set(`${pre}/${o.name}`, fp); } }
    const out = { fetched: 0, skipped: 0, failed: [] };
    for (const d of dates) {
      const st = this.state.days[d];
      if (st && st.kind === 'none' && this.since && d < this.since) { out.skipped++; continue; }   // a stored 'none' only counts before the symbol's first date; anywhere else it is re-checked (404 is never proof of a closed day)
      if (st && st.kind === 'ok' && have.has(st.name)) { out.skipped++; continue; }   // complete: validated earlier AND object still exists remotely
      const r = await fetchDay(d); out.fetched++;
      if (r.kind === 'none') { this.state.days[d] = { kind: 'none' }; continue; }
      const [y, m, dd] = d.split('-').map(Number);
      if (r.kind !== 'ok' || !validateDay(r.buf, y, m, dd).ok) { this.state.days[d] = { kind: 'fail' }; out.failed.push(d); continue; }
      const sha = sha256(r.buf), name = dayName(this.sym, d, sha);
      try { await this.s.put('hub-raw', name, r.buf); }
      catch (e) {
        let okRepair = false;
        if (e.status === 409) {                                   // name already taken: fine if identical, otherwise repair (delete the corrupt object, write again)
          const x = await this.s.get('hub-raw', name).catch(() => null);
          if (x && sha256(x) === sha) okRepair = true;
          else { try { await this.s.del('hub-raw', name); await this.s.put('hub-raw', name, r.buf); okRepair = true; } catch (e2) { okRepair = false; } }
        }
        if (!okRepair) { this.state.days[d] = { kind: 'fail' }; out.failed.push(d); continue; }
      }
      this.state.days[d] = { kind: 'ok', name, sha, bytes: r.buf.length };
    }
    await this.save(); return out;
  }
  // Build one month from stored raw days. Complete only if every non-Saturday date of the month is ok/none. Corrupt remote days are demoted to 'fail'.
  async buildMonth(month) {
    const [y, m] = month.split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(), rows = [], missing = [], closedDays = []; let filler = 0;
    for (let day = 1; day <= n; day++) {
      const d = `${month}-${String(day).padStart(2, '0')}`; if (new Date(d + 'T00:00:00Z').getUTCDay() === 6) continue;
      const st = this.state.days[d]; if (!st || (st.kind !== 'ok' && st.kind !== 'none')) { missing.push(d); continue; }
      if (st.kind === 'none') continue;
      const b = this.s.getImm && this.s.cacheDir ? await this.s.getImm('hub-raw', st.name, undefined, st.sha, d < volatileFrom() ? this.fp.get(st.name) : null) : await this.s.get('hub-raw', st.name);   // immutable, sha-checked: only when the opt-in disk cache (HUB_CACHE_DIR) is on; otherwise every run re-reads and re-checks the remote object as before
      if (!b || sha256(b) !== st.sha || !validateDay(b, y, m, day).ok) { this.state.days[d] = { kind: 'fail' }; missing.push(d); continue; }
      let real = 0;
      for (const k of parseDay(lzmaDecode(b), Date.UTC(y, m - 1, day) / 1e3)) {
        if (isFiller(k)) { filler++; if (this.dropFiller) continue; } else real++;
        rows.push(k);
      }
      if (!real) closedDays.push(d);                           // valid file, no real minute at all: confirmed closed day (holiday)
    }
    if (missing.length) { await this.save(); return { complete: false, missing }; }
    const bytes = encode(rows, this.digits, 1);
    return { complete: true, bytes, rows: rows.length, filler, closedDays, firstMin: rows.length ? (rows[0].t - EPOCH) / 60 : 0, lastMin: rows.length ? (rows[rows.length - 1].t - EPOCH) / 60 : 0 };
  }
  // Month = official M1 for every day whose official file is stored + PROVISIONAL rows (tick-derived, run code 1) for days that have no official file yet.
  // prov: Map(date -> sorted rows). A day with neither is "missing" (hole until data exists). Official always wins: a day with an official file never takes provisional rows,
  // so publishing the same month after the official file appears replaces the provisional minutes (new immutable version). Complete = every day official.
  async buildPartial(month, prov, ref0, fill) {
    const [y, m] = month.split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(), rows = [], srcs = [], missing = [], provDays = []; let official = 0, filled = 0, lastOfficialClose = ref0 || 0, rejected = [];
    for (let day = 1; day <= n; day++) {
      const d = `${month}-${String(day).padStart(2, '0')}`; if (new Date(d + 'T00:00:00Z').getUTCDay() === 6) continue;
      const st = this.state.days[d];
      if (st && st.kind === 'ok') {
        const b = this.s.getImm && this.s.cacheDir ? await this.s.getImm('hub-raw', st.name, undefined, st.sha, d < volatileFrom() ? this.fp.get(st.name) : null) : await this.s.get('hub-raw', st.name);   // immutable, sha-checked: only when the opt-in disk cache (HUB_CACHE_DIR) is on; otherwise every run re-reads and re-checks the remote object as before
        if (b && sha256(b) === st.sha && validateDay(b, y, m, day).ok) { official++; const dr = [], ds = []; for (const k of parseDay(lzmaDecode(b), Date.UTC(y, m - 1, day) / 1e3)) { if (this.dropFiller && isFiller(k)) continue; dr.push(k); ds.push(0); lastOfficialClose = k.c; }
          const fr = fill && fill.get(d);   // self-repair: minutes that the official file lacks are filled from ticks (marked provisional); every official minute stays untouched
          if (fr && fr.length) { const have = new Set(dr.map(k => k.t)), add = fr.filter(k => !have.has(k.t) && Math.abs(k.o / (lastOfficialClose || k.o) - 1) < 0.03); if (add.length) { const all = dr.map((k, i) => [k, 0]).concat(add.map(k => [k, 1])).sort((a, b) => a[0].t - b[0].t); dr.length = 0; ds.length = 0; for (const [k, sc] of all) { dr.push(k); ds.push(sc); } filled += add.length; } }
          for (let i = 0; i < dr.length; i++) { rows.push(dr[i]); srcs.push(ds[i]); } continue; }
        this.state.days[d] = { kind: 'fail' };
      } else if (st && st.kind === 'none' && this.since && d < this.since) continue;
      const pr = prov && prov.get(d);
      if (pr && pr.length && lastOfficialClose && Math.abs(pr[0].o / lastOfficialClose - 1) > 0.03) { rejected.push(d); missing.push(d); continue; }   // wrong price scale / bad data: never publish a provisional day that jumps >3% from the last known price
      if (pr && pr.length) { provDays.push(d); lastOfficialClose = pr[pr.length - 1].c; for (const k of pr) { rows.push(k); srcs.push(1); } } else missing.push(d);
    }
    await this.save();
    for (let i = 1; i < rows.length; i++) if (rows[i].t <= rows[i - 1].t) throw new Error('month rows not strictly increasing at ' + rows[i].t);
    const runs = require('./provisional').toRuns(srcs), bytes = encode(rows, this.digits, 1, runs);
    return { complete: !missing.length && !provDays.length && !filled, filled, missing, provDays, rejected, bytes, rows: rows.length, official, lastOfficialClose, firstMin: rows.length ? (rows[0].t - EPOCH) / 60 : 0, lastMin: rows.length ? (rows[rows.length - 1].t - EPOCH) / 60 : 0 };
  }
  async candidate() { const h = this._sh; if (!h._cand) { const b = await this.s.get('hub-raw', CAND); h._cand = b ? parse(b) : { schema: 1, seq: 1, generated: new Date(0).toISOString(), symbols: {} }; } return h._cand; }   // read ONCE per run: never re-read what this run just wrote
  // Upload a built month as a new immutable version (skipped when identical to the current one) and record it in the candidate manifest.
  async publishMonth(month, built) {
    const cand = await this.candidate(), s = cand.symbols[this.sym] || (cand.symbols[this.sym] = { side: 'bid', digits: this.digits, months: {} }), prev = s.months[month], sha = sha256(built.bytes);
    if (prev && prev.sha256 === sha) return { changed: false, v: prev.v };
    if (built.bytes.length > LIM.file) throw new Error('month file too large');
    let v = prev ? prev.v + 1 : 1;
    for (let tries = 0; ; tries++) {
      try { await this.s.put('hub', monthPath(this.sym, month, v), built.bytes); break; }
      catch (e) {
        if (e.status !== 409 || tries >= 5) throw e;                                      // name taken: if it already holds exactly these bytes (an earlier run uploaded it but its manifest entry was lost) adopt it, else try the next version
        const have = await this.s.get('hub', monthPath(this.sym, month, v), LIM.file); if (have && sha256(have) === sha) break; v++;
      }
    }
    const back = await this.s.get('hub', monthPath(this.sym, month, v), LIM.file); if (!back || sha256(back) !== sha) throw new Error('read-back verification failed'); if (this.s.remember) this.s.remember('hub', monthPath(this.sym, month, v), back);   // verified immutable bytes: later reads in this run (checker) reuse them
    s.months[month] = { v, bytes: built.bytes.length, sha256: sha, rows: built.rows, firstMin: built.firstMin, lastMin: built.lastMin };
    const h = this._sh; h._w = (h._w || Promise.resolve()).catch(() => {}).then(() => this.s.put('hub-raw', CAND, serialize(cand), { upsert: true })); await h._w; return { changed: true, v };   // manifest writes are queued: with several symbols in parallel the newest snapshot is always the last one written
  }
}
// Signing step (separate job/environment): promotes the candidate to the signed, published manifest. Never runs in the upload job.
async function finalize({ store, privatePem, now = () => new Date() }) {
  const cb = await store.get('hub-raw', CAND); if (!cb) throw new Error('no candidate manifest');
  const cand = parse(cb), cur = await store.get('hub', 'manifest.json'); let seq = 1;
  if (cur) { try { seq = parse(cur).seq + 1; } catch (e) { throw new Error('published manifest unreadable; refusing to guess the sequence'); } }
  const bytes = serialize(Object.assign({}, cand, { seq, generated: now().toISOString() }));
  parse(bytes);                                                  // never sign something the reader would reject
  const sig = sign(bytes, privatePem);
  await store.put('hub', 'manifest.json', bytes, { upsert: true }); await store.put('hub', 'manifest.sig', sig, { upsert: true });
  return { seq };
}
// Keep the two newest versions of each month file; the manifest only ever points at the newest.
async function gc({ store, manifestBytes, lists }) {   // lists: optional per-symbol directory listings the caller already fetched this run
  const m = parse(manifestBytes); let deleted = 0;
  for (const [sym, s] of Object.entries(m.symbols)) {
    const files = (lists && lists[sym]) || await store.list('hub', `fx/${sym}`);
    for (const f of files) { const mm = /^(\d{4}-\d{2})\.v(\d+)\.m1\.gz$/.exec(f.name); if (!mm) continue; const cur = s.months[mm[1]]; if (cur && +mm[2] < cur.v - 1) { await store.del('hub', `fx/${sym}/${f.name}`); deleted++; } }
  }
  return { deleted };
}
module.exports = { Publisher, finalize, gc, dayName, isFiller };
