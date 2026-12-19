// Autopilot supply: chains the scheduler may use without a person writing them.
// Pure (no I/O), so build.mjs, the /api/today safety net and the smoke test all
// draw the same lists. Only links a reviewer rated are used: tier A is every
// link rated 4 or 5 with no flag at all, tier B allows a 3 and soft flags.
import { buildGraph, chainsForSeed, chainKey, BLOCK_FLAGS } from './engine.mjs';
import {
  HOLES_PER_DAY, LONG_BY_WEEKDAY, LINK_COOLDOWN, SEED_COOLDOWN, ECHO_WINDOW, ECHO_SHARE, NAME_COOLDOWN,
  linksOf, daysBetween, checkDay
} from './chain.mjs';

const hash = str => { let h = 2166136261; for (const ch of str) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };

/** Pairs good enough for a tier. ratings: Map phrase -> {familiarity, flags}. */
export function tierPairs(pairs, ratings, tier) {
  return pairs.filter(p => {
    const r = ratings.get(p);
    if (!r || r.familiarity == null) return false;
    const flags = r.flags || [];
    return tier === 'A' ? r.familiarity >= 4 && !flags.length
      : r.familiarity >= 3 && !flags.some(f => BLOCK_FLAGS.includes(f));
  });
}

/** {A: {3,4,5}, B: {3,4,5}} lists of {seed, words, links, auto: true}: at most
 *  `per` chains a seed (sharing at most one word with each other), none whose
 *  key is in `used`, in a stable shuffled order. B holds only chains A lacks. */
export function autoSupply({ pairs, ratings, seeds, used = new Set(), per = 4 }) {
  const out = { A: { 3: [], 4: [], 5: [] }, B: { 3: [], 4: [], 5: [] } };
  const taken = new Set(used);
  for (const tier of ['A', 'B']) {
    const graph = buildGraph(tierPairs(pairs, ratings, tier));
    for (const seed of seeds) {
      const kept = [];
      const list = chainsForSeed(graph, seed, { cap: 400 })
        .sort((a, b) => hash(chainKey(a.words)) - hash(chainKey(b.words)));
      for (const c of list) {
        const k = chainKey(c.words);
        if (taken.has(k)) continue;
        const s = new Set(c.words);
        if (kept.some(x => x.words.filter(w => s.has(w)).length > 1)) continue;
        kept.push(c); taken.add(k);
        if (kept.length >= per) break;
      }
      for (const c of kept) out[tier][seed.length].push({ seed: c.seed, words: c.words, links: c.links, auto: true });
    }
    for (const n of [3, 4, 5]) out[tier][n].sort((a, b) => hash(a.seed + a.words[1]) - hash(b.seed + b.words[1]));
  }
  return out;
}

/** One whole day from the supply when nothing else has scheduled it: the last
 *  line of defence, so it relaxes rules step by step and never returns a day
 *  that breaks a hard rule. others: [{date, name, holes}] near the date.
 *  Returns {name, holes} or null. */
export function emergencyDay({ date, supply, others = [], names = [] }) {
  const near = (others || []).filter(o => o?.date && o.date !== date)
    .map(o => ({ gap: Math.abs(daysBetween(date, o.date)), name: o.name, holes: o.holes || [] }));
  const want = LONG_BY_WEEKDAY[new Date(date + 'T12:00:00Z').getUTCDay()];
  for (const relax of [0, 1, 2]) {
    const seedGap = [SEED_COOLDOWN, 7, 0][relax];
    const busySeeds = new Set(), busyLinks = new Set(), echoes = [];
    for (const o of near) for (const h of o.holes) {
      if (o.gap <= seedGap) busySeeds.add(h.seed);
      if (o.gap <= LINK_COOLDOWN) linksOf(h.words || []).forEach(l => busyLinks.add(l));
      if (o.gap <= ECHO_WINDOW && relax < 2) echoes.push(new Set(h.words || []));
    }
    const picked = [], words = new Set(), links = new Set(), seeds = new Set();
    const take = len => {
      for (const tier of ['A', 'B']) for (const h of supply[tier][len]) {
        if (seeds.has(h.seed) || busySeeds.has(h.seed)) continue;
        if (h.words.some(w => words.has(w))) continue;
        if (h.links.some(l => links.has(l) || busyLinks.has(l))) continue;
        if (echoes.some(e => h.words.filter(w => e.has(w)).length >= ECHO_SHARE)) continue;
        picked.push(h); seeds.add(h.seed);
        h.words.forEach(w => words.add(w)); h.links.forEach(l => links.add(l));
        return true;
      }
      return false;
    };
    for (let i = 0; i < want; i++) take(5);
    const order = want >= 4 ? [4, 3, 5] : [3, 4, 5];
    while (picked.length < HOLES_PER_DAY && order.some(len => take(len))) { /* keep filling */ }
    if (picked.length < HOLES_PER_DAY) continue;
    const holes = picked.sort((a, b) => a.words.length - b.words.length)
      .map(h => ({ seed: h.seed, words: h.words, links: h.links, auto: true }));
    const recentNames = new Set(near.filter(o => o.gap <= NAME_COOLDOWN).map(o => String(o.name || '').toLowerCase()));
    const pool = names.length ? names : ['Daily Round'];
    const start = hash(date) % pool.length;
    let name = pool[start];
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[(start + i) % pool.length];
      if (!recentNames.has(cand.toLowerCase())) { name = cand; break; }
    }
    if (checkDay({ name, holes }).length) continue;
    return { name, holes };
  }
  return null;
}
