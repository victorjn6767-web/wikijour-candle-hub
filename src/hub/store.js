'use strict';
// Supabase Storage REST client (private buckets, password login as a dedicated Auth user). Never logs credentials or tokens.
const enc = p => p.split('/').map(encodeURIComponent).join('/');
class HubError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
function assertHubUrl(url, expectedHost) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.hostname === '127.0.0.1' && process.env.HUB_ALLOW_LOOPBACK === '1')) throw new HubError('hub url must be https', 0);
  if (!expectedHost || u.host !== expectedHost) throw new HubError('hub url host is not the configured Hub project host', 0);
  return u.origin;
}
class Store {
  // opts: { url, expectedHost, anonKey, email, password, fetch }
  constructor(o) {
    this.base = assertHubUrl(o.url, o.expectedHost); this.anon = o.anonKey; this.email = o.email; this.password = o.password; this.fetch = o.fetch || fetch; this.token = null; this.mem = new Map(); this.cacheDir = o.cacheDir || process.env.HUB_CACHE_DIR || ''; this.cs = { mem: 0, disk: 0, miss: 0, dropped: 0, dlBytes: 0 };
    for (const k of ['anon', 'email', 'password']) Object.defineProperty(this, k, { enumerable: false, value: this[k], writable: true }); // keep secrets out of inspect/JSON
  }
  scrub(s) { let t = String(s); for (const v of [this.token, this.anon, this.password]) if (v && v.length >= 4) t = t.split(v).join('***'); return t; }
  async login() {
    const r = await this.fetch(`${this.base}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: this.anon, 'content-type': 'application/json' }, body: JSON.stringify({ email: this.email, password: this.password }) });
    if (!r.ok) throw new HubError('login failed (' + r.status + ')', r.status);
    const j = await r.json(); if (!j.access_token) throw new HubError('login: no token', 0);
    Object.defineProperty(this, 'token', { enumerable: false, value: j.access_token, writable: true });
  }
  async req(method, url, extra, retry = true) {
    if (!this.token) await this.login();
    const r = await this.fetch(url, Object.assign({ method }, extra, { headers: Object.assign({ apikey: this.anon, authorization: 'Bearer ' + this.token }, (extra || {}).headers) }));
    if (r.status === 401 && retry) { this.token = null; return this.req(method, url, extra, false); }
    return r;
  }
  // Supabase Storage reports many errors as HTTP 400 with the real code in the JSON body ({"statusCode":"404",...}); normalise to that code.
  async eff(r) { if (r.status !== 400) return r.status; try { const sc = +(JSON.parse(await r.clone().text()).statusCode); if (sc >= 400 && sc < 600) return sc; } catch (e) { /* not JSON */ } return r.status; }
  async fail(r, what) { const st = await this.eff(r); let t = ''; try { t = (await r.text()).slice(0, 200); } catch (e) { /* ignore */ } throw new HubError(this.scrub(`${what} failed (${st}) ${t}`), st); }
  async put(bucket, path, bytes, { upsert = false } = {}) {
    const r = await this.req('POST', `${this.base}/storage/v1/object/${bucket}/${enc(path)}`, { headers: { 'content-type': 'application/octet-stream', 'x-upsert': upsert ? 'true' : 'false' }, body: bytes });
    if (!r.ok) await this.fail(r, `put ${bucket}/${path}`); await r.arrayBuffer(); return true;
  }
  async get(bucket, path, maxBytes = 1 << 20) {
    const r = await this.req('GET', `${this.base}/storage/v1/object/authenticated/${bucket}/${enc(path)}?t=${Date.now()}`);   // cache-buster: Supabase can serve a stale copy right after an overwrite (seen on the real project)
    if ((await this.eff(r)) === 404) { await r.arrayBuffer(); return null; }
    if (!r.ok) await this.fail(r, `get ${bucket}/${path}`);
    const len = +(r.headers.get('content-length') || 0); if (len > maxBytes) { await r.arrayBuffer().catch(() => {}); throw new HubError('object too large', 0); }
    const b = Buffer.from(await r.arrayBuffer()); if (b.length > maxBytes) throw new HubError('object too large', 0); return b;
  }
  // Immutable objects only (versioned month files fx/SYM/YYYY-MM.vN.m1.gz, content-addressed raw days): kept in memory for the life of this process so one run never downloads the same bytes twice.
  // Immutable objects only (month files fx/..vN.m1.gz and content-addressed raw days raw/..): memory for this process, plus an optional on-disk cache (HUB_CACHE_DIR) that survives between runs.
  // A cached copy is only trusted when it matches expectSha (callers pass the sha256 they already know); otherwise it is dropped and downloaded again.
  async getImm(bucket, path, maxBytes, expectSha, fp) {
    // fp = remote fingerprint (eTag|size|updated_at) taken from the CURRENT Supabase listing. The disk cache is used only when fp is given: the file name contains it, so ANY change of the remote object
    // (even same name and same size) makes the cached copy unreachable and the object is downloaded again. Without fp the disk cache is bypassed completely (download + verify, as without a cache).
    const k = bucket + '/' + path, ok = b => b && (!expectSha || require('crypto').createHash('sha256').update(b).digest('hex') === expectSha), m = this.mem.get(k);
    if (ok(m)) { this.cs.mem++; return m; } this.mem.delete(k);
    const f = fp ? this._df(bucket, path, fp) : null, fs = f && require('fs');
    if (f) { try { const b = fs.readFileSync(f); if (expectSha && ok(b)) { this.mem.set(k, b); this.cs.disk++; const n = new Date(); try { fs.utimesSync(f, n, n); } catch (e) { /* touch is best effort */ } return b; } this.cs.dropped++; fs.unlinkSync(f); } catch (e) { /* miss */ } }
    const b = await this.get(bucket, path, maxBytes); if (!b) return b; this.cs.miss++; this.cs.dlBytes += b.length; this.mem.set(k, b); if (f && ok(b)) this._disk(f, b);
    return b;
  }
  remember(bucket, path, bytes) { this.mem.set(bucket + '/' + path, bytes); }                    // same-run reuse only: a just-published file has no listing fingerprint yet, so it never goes to disk
  _disk(f, b) { try { const fs = require('fs'); fs.mkdirSync(this.cacheDir, { recursive: true }); const t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, b); fs.renameSync(t, f); } catch (e) { /* best effort */ } }
  _df(bucket, path, fp) { const immutable = (bucket === 'hub' && /^fx\/[^/]+\/[\d-]+\.v\d+\.m1\.gz$/.test(path)) || (bucket === 'hub-raw' && /^raw\//.test(path)); return this.cacheDir && immutable ? require('path').join(this.cacheDir, require('crypto').createHash('sha256').update(bucket + '/' + path + '\0' + fp).digest('hex')) : null; }
  // Fingerprint of a listing entry, or null when the listing does not carry what is needed (then nothing is cached for it).
  static fingerprint(o) { const m = o && o.metadata; return m && m.eTag && m.size != null && o.updated_at ? `${m.eTag}|${m.size}|${o.updated_at}` : null; }
  // Disk cache housekeeping: files not used (touched) for maxAgeMs are removed, so the cache cannot grow without bound. Only cache copies are removed, never anything in Supabase.
  cacheInfo() { const fs = require('fs'), path = require('path'); let files = 0, bytes = 0; try { for (const f of fs.readdirSync(this.cacheDir)) { if (f.endsWith('.tmp')) continue; files++; bytes += fs.statSync(path.join(this.cacheDir, f)).size; } } catch (e) { /* no cache dir */ } return { files, bytes }; }
  pruneCache(maxAgeMs) { const fs = require('fs'), path = require('path'); let removed = 0; if (!this.cacheDir) return removed; try { for (const f of fs.readdirSync(this.cacheDir)) { const q = path.join(this.cacheDir, f); try { if (f.endsWith('.tmp') || Date.now() - fs.statSync(q).mtimeMs > maxAgeMs) { fs.unlinkSync(q); removed++; } } catch (e) { /* ignore */ } } } catch (e) { /* no cache dir */ } return removed; }
  async del(bucket, path) { const r = await this.req('DELETE', `${this.base}/storage/v1/object/${bucket}/${enc(path)}`); if (!r.ok) await this.fail(r, `delete ${bucket}/${path}`); await r.arrayBuffer(); return true; }
  async list(bucket, prefix) {
    const r = await this.req('POST', `${this.base}/storage/v1/object/list/${bucket}`, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000 }) });
    if (!r.ok) await this.fail(r, `list ${bucket}/${prefix}`); return r.json();
  }
}
module.exports = { Store, HubError, assertHubUrl };
