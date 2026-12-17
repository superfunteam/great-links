// The master word pool in the database: approved/pending/rejected pairs and
// seeds. tools/pairs.txt and tools/seeds.txt remain the 'repo' source; any
// repo entry missing from the tables is copied in as approved, once per file
// change, and a rejected row is never resurrected.
import { createHash } from 'node:crypto';
import { PAIRS_TEXT, SEEDS_TEXT } from './pairsdata.mjs';
import { SCHEDULE } from './scheduledata.mjs';
import { buildGraph, makeContext, PHRASE_RE } from './engine.mjs';
import { SEED_RE } from './chain.mjs';

export const REPO_PAIRS = [...new Set(PAIRS_TEXT.split('\n').map(l => l.trim().toLowerCase()).filter(l => PHRASE_RE.test(l)))];
export const REPO_SEEDS = [...new Set(String(SEEDS_TEXT || '').split('\n').map(l => l.trim().toUpperCase()).filter(l => SEED_RE.test(l)))];
const POOL_HASH = createHash('sha256').update(PAIRS_TEXT).update('\0').update(String(SEEDS_TEXT || '')).digest('hex').slice(0, 16);

let synced = false;
/** Copy missing repo pairs/seeds in as approved. Cheap after the first call. */
export async function ensurePool(sql) {
  if (synced) return false;
  const [row] = await sql`select value from org_settings where key = 'pool_sync'`;
  if (row?.value?.hash === POOL_HASH) { synced = true; return false; }
  await sql`
    insert into pool_pairs (phrase, status, source)
    select p, 'approved', 'repo' from jsonb_array_elements_text(${JSON.stringify(REPO_PAIRS)}::jsonb) p
    on conflict (phrase) do nothing`;
  await sql`
    insert into pool_seeds (word, status, source)
    select w, 'approved', 'repo' from jsonb_array_elements_text(${JSON.stringify(REPO_SEEDS)}::jsonb) w
    on conflict (word) do nothing`;
  const value = { hash: POOL_HASH, at: new Date().toISOString(), pairs: REPO_PAIRS.length, seeds: REPO_SEEDS.length };
  await sql`
    insert into org_settings (key, value, updated_at) values ('pool_sync', ${JSON.stringify(value)}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
  synced = true;
  return true;
}

/** Status of each phrase: Map phrase -> 'approved'|'pending'|'rejected'. */
export async function pairStatuses(sql, phrases) {
  const list = [...new Set(phrases)].filter(p => PHRASE_RE.test(p));
  if (!list.length) return new Map();
  const rows = await sql`
    select phrase, status from pool_pairs
    where phrase in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))`;
  return new Map(rows.map(r => [r.phrase, r.status]));
}

/** Everything the engine needs: the approved graph, approved seeds, and the
 *  annotation context (pool, served history, ratings). */
export async function loadEngine(sql) {
  await ensurePool(sql);
  const [pairs, seeds, drafts, days] = await Promise.all([
    sql`select phrase, status, familiarity, flags from pool_pairs`,
    sql`select word, status from pool_seeds`,
    sql`select seed, words, status from drafts`,
    sql`select day::text as date, holes from schedule_days`,
  ]);
  const approved = pairs.filter(p => p.status === 'approved').map(p => p.phrase);
  const graph = buildGraph(approved);
  const leftovers = SCHEDULE.leftovers || [];
  const ctx = makeContext({ drafts, days, leftovers, pairs });
  const seedStatus = new Map(seeds.map(s => [s.word, s.status]));
  const approvedSeeds = seeds.filter(s => s.status === 'approved').map(s => s.word).sort();
  // chains editors already wrote that never ran: unused reserve + approved drafts
  const served = new Set(ctx.served.keys());
  const poolChains = [];
  const seen = new Set();
  for (const h of [...leftovers, ...drafts.filter(d => d.status === 'approved')]) {
    if (!Array.isArray(h.words)) continue;
    const k = h.words.join(' ');
    if (seen.has(k) || served.has(k)) continue;
    seen.add(k); poolChains.push({ seed: h.seed, words: h.words });
  }
  return { graph, ctx, approved, pairs, seedStatus, approvedSeeds, poolChains };
}
