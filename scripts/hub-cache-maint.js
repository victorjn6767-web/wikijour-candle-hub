'use strict';
// GitHub Actions cache housekeeping for the Candle Hub refresh cache. Touches ONLY cache entries whose key starts with CACHE_PREFIX (never data in Supabase, never other caches).
// Keeps the newest KEEP of them, deletes the rest, and warns when the repository's total Actions cache use approaches GitHub's 10 GB limit (GitHub itself evicts the least recently used entries beyond that, so this is a warning, not a failure).
// Best effort: any error is reported and the job continues; the refresh works with or without the cache.
async function maint({ fetchFn = fetch, repo, token, prefix = 'hub-imm-v1-', keep = 3, warnBytes = 8 * 2 ** 30, api = 'https://api.github.com', log = console.log }) {
  const H = { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  const j = async (m, u) => { const r = await fetchFn(api + u, { method: m, headers: H }); if (!r.ok) throw new Error(`${m} ${u} -> HTTP ${r.status}`); return r.status === 204 ? null : r.json(); };
  const usage = await j('GET', `/repos/${repo}/actions/cache/usage`), total = usage.active_caches_size_in_bytes || 0;
  const list = (await j('GET', `/repos/${repo}/actions/caches?key=${encodeURIComponent(prefix)}&sort=created_at&direction=desc&per_page=100`)).actions_caches.filter(c => c.key.startsWith(prefix));
  let deleted = 0, freed = 0; for (const c of list.slice(keep)) { await j('DELETE', `/repos/${repo}/actions/caches/${c.id}`); deleted++; freed += c.size_in_bytes || 0; }
  const ours = list.slice(0, keep).reduce((a, c) => a + (c.size_in_bytes || 0), 0), after = total - freed;
  log(`actions cache: total=${(total / 2 ** 20).toFixed(1)}MB ours(kept ${Math.min(keep, list.length)})=${(ours / 2 ** 20).toFixed(1)}MB deleted=${deleted} (${(freed / 2 ** 20).toFixed(1)}MB) totalAfter=${(after / 2 ** 20).toFixed(1)}MB`);
  if (after >= warnBytes) log(`::warning title=GitHub Actions cache near the 10 GB limit::${(after / 2 ** 30).toFixed(2)} GB used in this repository (our entries: ${(ours / 2 ** 20).toFixed(1)} MB). Other caches fill the rest: review them in Settings > Actions > Caches. Nothing else was deleted.`);
  return { total, after, deleted, freed, ours };
}
module.exports = { maint };
if (require.main === module) maint({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GH_TOKEN, prefix: process.env.CACHE_PREFIX || undefined, keep: +(process.env.CACHE_KEEP || 3) }).catch(e => { console.log('::warning::cache maintenance skipped: ' + String(e.message).slice(0, 200)); });
