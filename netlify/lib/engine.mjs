// The chain engine: every legal chain for a seed, built only from approved
// pairs. Pure — no I/O, no imports beyond chain.mjs — so the backroom, the AI
// worker and the smoke test all enumerate exactly the same lists. The AI never
// writes a chain; it only picks indexes into lists made here.
import { linksOf, SEED_RE, WORD_RE } from './chain.mjs';

export const CHAIN_CAP = 2000;
export const PHRASE_RE = /^[a-z]{2,10} [a-z]{2,10}$/;

/** WORD -> Set(WORD), uppercase, from 'a b' phrases. Also keeps the words
 *  that can start (have an out-edge) and every known word, by first letter. */
export function buildGraph(phrases) {
  const graph = new Map();
  const known = new Map();                       // letter -> Set(word), any side
  const add = w => {
    const k = w[0];
    if (!known.has(k)) known.set(k, new Set());
    known.get(k).add(w);
  };
  for (const raw of phrases || []) {
    const p = String(raw).trim().toLowerCase();
    if (!PHRASE_RE.test(p)) continue;
    const [a, b] = p.toUpperCase().split(' ');
    if (a === b) continue;
    if (!graph.has(a)) graph.set(a, new Set());
    graph.get(a).add(b);
    add(a); add(b);
  }
  const degree = new Map();
  for (const [a, set] of graph) for (const b of set) {
    degree.set(a, (degree.get(a) || 0) + 1); degree.set(b, (degree.get(b) || 0) + 1);
  }
  Object.defineProperty(graph, 'known', { value: known, enumerable: false });
  Object.defineProperty(graph, 'degree', { value: degree, enumerable: false });
  return graph;
}

const knownOf = (graph, letter) => graph.known?.get(letter) || new Set();
export const hasPhrase = (graph, a, b) => !!graph.get(a)?.has(b);
export const chainKey = words => words.join(' ');

/** Every chain {seed, words, links} whose word k starts with seed[k], each
 *  adjacent pair in the graph, no repeated word. fixed[k] pins a position. */
export function chainsForSeed(graph, seedIn, { fixed = null, cap = CHAIN_CAP } = {}) {
  const seed = String(seedIn || '').toUpperCase();
  if (!SEED_RE.test(seed)) return [];
  const n = seed.length;
  const pin = k => (Array.isArray(fixed) && fixed[k] ? String(fixed[k]).toUpperCase() : null);
  const out = [];
  const path = [];
  const walk = k => {
    if (out.length >= cap) return;
    if (k === n) { out.push({ seed, words: [...path], links: linksOf(path) }); return; }
    const from = k === 0
      ? [...graph.keys()].filter(w => w[0] === seed[0])
      : [...(graph.get(path[k - 1]) || [])].filter(w => w[0] === seed[k]);
    from.sort();
    const want = pin(k);
    for (const w of from) {
      if (want && w !== want) continue;
      if (path.includes(w)) continue;
      if (k < n - 1 && !graph.has(w)) continue;      // a dead end can only be the last word
      path.push(w); walk(k + 1); path.pop();
      if (out.length >= cap) return;
    }
  };
  walk(0);
  return out;
}

/** Number of chains for a candidate seed (the seed scout), optionally not
 *  counting chains whose key is in skip. */
export function fillable(graph, word, { skip = null, cap = 200 } = {}) {
  const all = chainsForSeed(graph, word, { cap: cap + (skip ? skip.size : 0) });
  return Math.min(cap, skip ? all.filter(c => !skip.has(chainKey(c.words))).length : all.length);
}

// Partial chains over positions [lo, hi] of the seed; counts by their end word
// (or start word). Every link inside is in the graph; capped for safety.
function partials(graph, seed, lo, hi, cap = 50000) {
  const ends = new Map(), starts = new Map();
  let total = 0;
  const path = [];
  const walk = k => {
    if (total >= cap) return;
    if (k > hi) {
      total++;
      const e = path[path.length - 1], s = path[0];
      ends.set(e, (ends.get(e) || 0) + 1);
      starts.set(s, (starts.get(s) || 0) + 1);
      return;
    }
    const pool = k === lo
      ? knownOf(graph, seed[k])
      : [...(graph.get(path[path.length - 1]) || [])].filter(w => w[0] === seed[k]);
    for (const w of pool) {
      if (path.includes(w)) continue;
      if (k < hi && !graph.has(w)) continue;
      path.push(w); walk(k + 1); path.pop();
    }
  };
  walk(lo);
  return { ends, starts };
}

/** Phrases that would complete chains for seed if approved: exactly one link
 *  of the chain is missing, and both of its words already appear in the graph.
 *  [{phrase, unlocks}] sorted by unlocks, then by how connected the two words
 *  are (a rough stand-in for how common they are), with no single word in more
 *  than perWord results so the list stays varied. */
export function nearMisses(graph, seedIn, { limit = 150, exclude = null, perWord = 12 } = {}) {
  const seed = String(seedIn || '').toUpperCase();
  if (!SEED_RE.test(seed)) return [];
  const n = seed.length;
  const score = new Map();
  for (let j = 0; j < n - 1; j++) {
    const left = partials(graph, seed, 0, j).ends;            // positions 0..j, ending word
    const right = partials(graph, seed, j + 1, n - 1).starts; // positions j+1..n-1, starting word
    for (const [a, la] of left) for (const [b, rb] of right) {
      if (a === b || hasPhrase(graph, a, b)) continue;
      const phrase = `${a} ${b}`.toLowerCase();
      if (!PHRASE_RE.test(phrase) || exclude?.has(phrase)) continue;
      score.set(phrase, (score.get(phrase) || 0) + la * rb);
    }
  }
  const deg = w => graph.degree?.get(w) || 0;
  const conn = p => { const [a, b] = p.toUpperCase().split(' '); return Math.min(deg(a), deg(b)); };
  const sorted = [...score].map(([phrase, unlocks]) => ({ phrase, unlocks, c: conn(phrase) }))
    .sort((x, y) => y.unlocks - x.unlocks || y.c - x.c || (x.phrase < y.phrase ? -1 : 1));
  const uses = new Map(), out = [];
  for (const m of sorted) {
    const [a, b] = m.phrase.split(' ');
    if ((uses.get(a) || 0) >= perWord || (uses.get(b) || 0) >= perWord) continue;
    uses.set(a, (uses.get(a) || 0) + 1); uses.set(b, (uses.get(b) || 0) + 1);
    out.push({ phrase: m.phrase, unlocks: m.unlocks });
    if (out.length >= limit) break;
  }
  return out;
}

/** Chains (over seeds) that would use phrase if it were approved. Adds the
 *  edge to graph for the count and takes it out again. */
export function unlocksWith(graph, phraseIn, seeds, { cap = 500 } = {}) {
  const phrase = String(phraseIn || '').toLowerCase();
  if (!PHRASE_RE.test(phrase)) return 0;
  const [a, b] = phrase.toUpperCase().split(' ');
  if (a === b || hasPhrase(graph, a, b)) return 0;
  const fresh = !graph.has(a);
  if (fresh) graph.set(a, new Set());
  graph.get(a).add(b);
  let n = 0;
  try {
    for (const s of seeds) {
      let fits = false;
      for (let k = 0; k < s.length - 1; k++) if (s[k] === a[0] && s[k + 1] === b[0]) { fits = true; break; }
      if (!fits) continue;
      n += chainsForSeed(graph, s, { cap }).filter(c => c.links.includes(phrase)).length;
    }
  } finally {
    graph.get(a).delete(b);
    if (fresh) graph.delete(a);
  }
  return n;
}

/** Known words a phrase "<word> x" or "x <word>" could join, for a letter. */
export function knownWord(graph, word) {
  const w = String(word || '').toUpperCase();
  return WORD_RE.test(w) && knownOf(graph, w[0]).has(w);
}

/** Build the annotation context from plain rows (loaded by pool.mjs).
 *  drafts: [{words, status}], days: [{date, holes}], leftovers: [{words}],
 *  pairs: [{phrase, status, familiarity, flags}] */
export function makeContext({ drafts = [], days = [], leftovers = [], pairs = [] } = {}) {
  const inPool = new Set(), served = new Map(), seedDates = new Map();
  for (const d of drafts) if (d.status !== 'archived' && Array.isArray(d.words)) inPool.add(chainKey(d.words));
  for (const h of leftovers) if (Array.isArray(h.words)) inPool.add(chainKey(h.words));
  for (const d of days) for (const h of d.holes || []) {
    if (!Array.isArray(h.words)) continue;
    const k = chainKey(h.words);
    if (!served.has(k) || served.get(k) < d.date) served.set(k, d.date);
    if (!seedDates.has(h.seed)) seedDates.set(h.seed, []);
    seedDates.get(h.seed).push(d.date);
  }
  const pairMap = new Map(pairs.map(p => [p.phrase, p]));
  return { inPool, served, seedDates, pairs: pairMap };
}

const latest = list => (list && list.length ? list.reduce((a, b) => (a > b ? a : b)) : null);

/** Adds {inPool, served, lastServed, seedLastServed, familiarity, flags, pendingLinks}. */
export function annotate(chains, ctx) {
  return chains.map(c => {
    const k = chainKey(c.words);
    const ratings = [], flags = new Set(), pendingLinks = [];
    for (const l of c.links || linksOf(c.words)) {
      const p = ctx.pairs.get(l);
      if (p?.familiarity != null) ratings.push(Number(p.familiarity));
      (p?.flags || []).forEach(f => flags.add(f));
      if (!p || p.status !== 'approved') pendingLinks.push(l);
    }
    const lastServed = ctx.served.get(k) || null;
    return { ...c, links: c.links || linksOf(c.words),
      inPool: ctx.inPool.has(k), served: !!lastServed, lastServed,
      seedLastServed: latest(ctx.seedDates.get(c.seed)),
      familiarity: ratings.length ? +(ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(2) : null,
      // the weakest link decides a chain; null until every link is rated
      weakest: ratings.length === (c.links || linksOf(c.words)).length ? Math.min(...ratings) : null,
      flags: [...flags].sort(), pendingLinks };
  });
}

/** Flags that keep a chain out of anything a machine picks. */
export const BLOCK_FLAGS = ['offensive', 'not_a_phrase', 'brand'];
/** Good enough to offer: no blocked flag and no link rated below `min`
 *  (annotated chains only). An unrated chain passes unless strict. */
export function playable(c, { min = 3, strict = false } = {}) {
  if ((c.flags || []).some(f => BLOCK_FLAGS.includes(f))) return false;
  if (c.weakest == null) return !strict;
  return c.weakest >= min;
}
/** Best first: weakest link, then average familiarity, then alphabetical. */
export const byQuality = (a, b) => (b.weakest ?? 3.5) - (a.weakest ?? 3.5)
  || (b.familiarity ?? 3.5) - (a.familiarity ?? 3.5)
  || chainKey(a.words).localeCompare(chainKey(b.words));

/** True if the seed plays within `window` days of date (either side). */
export function seedNear(ctx, seed, date, window) {
  const t = Date.parse(date + 'T12:00:00Z');
  return (ctx.seedDates.get(seed) || []).some(d => Math.abs(Date.parse(d + 'T12:00:00Z') - t) <= window * 86400000);
}

/** Pick up to `per` chains per seed, overlapping in at most one word, best
 *  familiarity first (unrated counts as 3.5), then cap the total, round-robin
 *  across seeds so no single seed dominates. */
export function diverse(chains, { per = 3, total = 300 } = {}) {
  const bySeed = new Map();
  for (const c of chains) {
    if (!bySeed.has(c.seed)) bySeed.set(c.seed, []);
    bySeed.get(c.seed).push(c);
  }
  const lists = [];
  for (const list of bySeed.values()) {
    list.sort(byQuality);
    const kept = [];
    for (const c of list) {
      const s = new Set(c.words);
      if (kept.some(k => k.words.filter(w => s.has(w)).length > 1)) continue;
      kept.push(c);
      if (kept.length >= per) break;
    }
    lists.push(kept);
  }
  lists.sort((a, b) => byQuality(a[0], b[0]));
  const out = [];
  for (let round = 0; out.length < total && round < per; round++)
    for (const l of lists) { if (l[round]) out.push(l[round]); if (out.length >= total) break; }
  return out;
}

// every in-graph run over seed positions lo..hi (no repeated word), capped
function runs(graph, seed, lo, hi, cap = 20000) {
  const out = [], path = [];
  const starts = lo === hi ? [...knownOf(graph, seed[lo])] : [...graph.keys()].filter(w => w[0] === seed[lo]);
  const walk = k => {
    if (out.length >= cap) return;
    if (k > hi) { out.push([...path]); return; }
    const pool = k === lo ? starts : [...(graph.get(path[path.length - 1]) || [])].filter(w => w[0] === seed[k]);
    for (const w of pool) {
      if (path.includes(w) || (k < hi && !graph.has(w))) continue;
      path.push(w); walk(k + 1); path.pop();
    }
  };
  walk(lo);
  return out;
}

/** Where a brand-new word could finish chains for a seed. lefts: words that
 *  end a full run over positions 0..n-2 (a new LAST word, starting with the
 *  seed's last letter, joins them: "<left> <new>"); rights: words that start a
 *  run over 1..n-1 (a new FIRST word joins them: "<new> <right>"). Each maps
 *  word -> how many runs it ends/starts; the top `top` of each are kept. */
export function openSlots(graph, seedIn, { top = 40 } = {}) {
  const seed = String(seedIn || '').toUpperCase();
  if (!SEED_RE.test(seed)) return { lefts: new Map(), rights: new Map() };
  const n = seed.length;
  const lefts = new Map(), rights = new Map();
  for (const p of runs(graph, seed, 0, n - 2)) lefts.set(p[p.length - 1], (lefts.get(p[p.length - 1]) || 0) + 1);
  for (const p of runs(graph, seed, 1, n - 1)) rights.set(p[0], (rights.get(p[0]) || 0) + 1);
  const best = m => new Map([...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, top));
  return { lefts: best(lefts), rights: best(rights) };
}

/** Plain plurals/third-person forms (WORDS when WORD is also a word) make weak seeds. */
export function isPlainPlural(word, dict) {
  return word.length > 3 && word.endsWith('S') && !word.endsWith('SS') && dict.has(word.slice(0, -1));
}
