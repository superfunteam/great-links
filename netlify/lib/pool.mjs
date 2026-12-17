// The word pool in the database mirrors the repo. tools/pairs.txt and
// tools/seeds.txt are the approved lists and tools/pair-ratings.tsv holds the
// familiarity ratings; they are curated locally (tools/pool.mjs, tools/POOL.md)
// and ship with the site. Once per file change (a hash in org_settings), the
// tables are made to match: a repo item is approved, every other row becomes
// rejected (the row is kept), and ratings come from the ratings file.
import { createHash } from 'node:crypto';
import { PAIRS_TEXT, SEEDS_TEXT, RATINGS_TEXT } from './pairsdata.mjs';
import { SCHEDULE } from './scheduledata.mjs';
import { buildGraph, makeContext, PHRASE_RE } from './engine.mjs';
import { parsePairs, parseSeeds, parseRatings, mirrorPool } from './pool-files.mjs';

export const REPO_PAIRS = parsePairs(PAIRS_TEXT);
export const REPO_SEEDS = parseSeeds(SEEDS_TEXT);
export const REPO_RATINGS = parseRatings(RATINGS_TEXT ?? '').ratings;
const POOL_HASH = createHash('sha256').update(PAIRS_TEXT).update('\0').update(String(SEEDS_TEXT || ''))
  .update('\0').update(String(RATINGS_TEXT || '')).digest('hex').slice(0, 16);

let synced = false;
/** Make pool_pairs / pool_seeds mirror the repo files. Cheap after the first call. */
export async function ensurePool(sql) {
  if (synced) return false;
  const [row] = await sql`select value from org_settings where key = 'pool_sync'`;
  if (row?.value?.hash === POOL_HASH) { synced = true; return false; }
  const [pairs, seeds] = await Promise.all([
    sql`select phrase, status, familiarity, flags, rated_at from pool_pairs`,
    sql`select word, status from pool_seeds`,
  ]);
  const plan = mirrorPool({ pairs: REPO_PAIRS, seeds: REPO_SEEDS, ratings: REPO_RATINGS }, { pairs, seeds });
  if (plan.pairs.length) {
    await sql`
      insert into pool_pairs (phrase, status, source, familiarity, flags, rated_at)
      select x->>'phrase', x->>'status', 'repo', (x->>'familiarity')::smallint,
             array(select jsonb_array_elements_text(x->'flags')),
             case when x->>'rated' is null then null else ((x->>'rated') || 'T00:00:00Z')::timestamptz end
      from jsonb_array_elements(${JSON.stringify(plan.pairs)}::jsonb) x
      on conflict (phrase) do update set status = excluded.status, familiarity = excluded.familiarity,
        flags = excluded.flags, rated_at = excluded.rated_at`;
  }
  if (plan.seeds.length) {
    await sql`
      insert into pool_seeds (word, status, source)
      select x->>'word', x->>'status', 'repo' from jsonb_array_elements(${JSON.stringify(plan.seeds)}::jsonb) x
      on conflict (word) do update set status = excluded.status`;
  }
  const value = { hash: POOL_HASH, at: new Date().toISOString(), pairs: REPO_PAIRS.length, seeds: REPO_SEEDS.length,
                  rated: REPO_RATINGS.size, changed: plan.counts };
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
