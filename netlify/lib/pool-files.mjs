// The word pool's repo files, parsed and written in one place so the server
// (pool.mjs), the local curation CLI (tools/pool.mjs) and the smoke test agree
// on the format. Pure: no I/O.
//
//   tools/pairs.txt              approved pairs, "word word" per line, lowercase, sorted, unique
//   tools/seeds.txt              approved seeds, one per line, uppercase, sorted, unique
//   tools/pair-ratings.tsv       phrase  familiarity  flags  model  rated
//   tools/proposals/pairs.tsv    phrase  why  unlocks  model  proposed
//   tools/proposals/seeds.tsv    word    why  chains   model  proposed
//   tools/pairs-rejected.txt     rejected pair candidates (never proposed again)
//   tools/seeds-rejected.txt     rejected seed candidates
//
// The repo is the source of truth; mirrorPool() works out how the database
// tables must change to match it.
import { PHRASE_RE, hasPhrase, fillable, isPlainPlural } from './engine.mjs';
import { SEED_RE } from './chain.mjs';

export const FLAGS = ['obscure', 'regional', 'offensive', 'ambiguous', 'brand', 'not_a_phrase'];
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const RATINGS_HEADER = ['phrase', 'familiarity', 'flags', 'model', 'rated'];
export const PAIR_PROPOSALS_HEADER = ['phrase', 'why', 'unlocks', 'model', 'proposed'];
export const SEED_PROPOSALS_HEADER = ['word', 'why', 'chains', 'model', 'proposed'];

const lines = text => String(text ?? '').split(/\r?\n/);
/** One TSV field: no tabs or line breaks, trimmed. */
export const cell = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const normPhrase = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
export const normSeed = v => String(v ?? '').trim().toUpperCase();

// ── plain lists ─────────────────────────────────────────────────────────────

/** pairs.txt / pairs-rejected.txt → sorted unique valid phrases. */
export function parsePairs(text) {
  return [...new Set(lines(text).map(normPhrase).filter(l => PHRASE_RE.test(l)))].sort(byKey);
}
/** seeds.txt / seeds-rejected.txt → sorted unique valid seeds. */
export function parseSeeds(text) {
  return [...new Set(lines(text).map(normSeed).filter(l => SEED_RE.test(l)))].sort(byKey);
}
/** Lines that are not blank and not valid (so a typo in pairs.txt is noticed). */
export function badLines(text, kind) {
  const ok = kind === 'seeds' ? l => SEED_RE.test(normSeed(l)) : l => PHRASE_RE.test(normPhrase(l));
  return lines(text).map((l, i) => ({ line: i + 1, text: l })).filter(x => x.text.trim() && !ok(x.text));
}
/** A list file's text with items added: every existing non-blank line is kept
 *  (even one the parser would skip, so nothing is silently dropped), items are
 *  normalised, and the result is sorted, unique, one per line. */
export function addToList(text, items, kind = 'pairs') {
  const norm = kind === 'seeds' ? normSeed : normPhrase;
  const all = new Set([...lines(text).map(l => l.trim()).filter(Boolean), ...items.map(norm)]);
  return all.size ? [...all].sort(byKey).join('\n') + '\n' : '';
}
/** True when the valid lines are already sorted, unique and normalised. */
export function isCanonical(text, kind = 'pairs') {
  const norm = kind === 'seeds' ? normSeed : normPhrase, re = kind === 'seeds' ? SEED_RE : PHRASE_RE;
  const raw = lines(text).map(l => l.trim()).filter(l => re.test(norm(l)));
  const want = kind === 'seeds' ? parseSeeds(text) : parsePairs(text);
  return raw.length === want.length && raw.every((l, i) => l === want[i]);
}
/** A list file's text: sorted, unique, one per line, trailing newline. */
export function serialiseList(items, kind = 'pairs') {
  const list = kind === 'seeds' ? parseSeeds(items.join('\n')) : parsePairs(items.join('\n'));
  return list.length ? list.join('\n') + '\n' : '';
}

// ── TSV ─────────────────────────────────────────────────────────────────────

/** Rows of a TSV with the given header. Blank lines and '#' comments are
 *  skipped; a first line equal to the header is skipped. Returns
 *  {rows:[{...}], errors:[{line, text, reason}]} with raw string fields. */
export function parseTsv(text, header) {
  const rows = [], errors = [];
  lines(text).forEach((raw, i) => {
    if (!raw.trim() || raw.trimStart().startsWith('#')) return;
    const parts = raw.split('\t');
    if (i === 0 && parts[0].trim() === header[0]) return;
    if (parts.length > header.length) { errors.push({ line: i + 1, text: raw, reason: `more than ${header.length} columns` }); return; }
    const row = {};
    header.forEach((h, k) => { row[h] = (parts[k] ?? '').trim(); });
    row.line = i + 1;
    rows.push(row);
  });
  return { rows, errors };
}

export function serialiseTsv(header, rows) {
  return [header.join('\t'), ...rows.map(r => header.map(h => cell(r[h])).join('\t'))].join('\n') + '\n';
}

/** Flags field "a,b" → sorted unique allowed flags, or null if any is unknown. */
export function parseFlags(v) {
  const list = String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (list.some(f => !FLAGS.includes(f))) return null;
  return [...new Set(list)].sort(byKey);
}

/** One rating's fields → {phrase, familiarity, flags} or {error}. */
export function checkRating({ phrase, familiarity, flags }) {
  const p = normPhrase(phrase);
  if (!PHRASE_RE.test(p)) return { error: 'not a pair (two words of 2 to 10 letters)' };
  const f = Number(String(familiarity ?? '').trim());
  if (!Number.isInteger(f) || f < 1 || f > 5) return { error: 'familiarity must be 1 to 5' };
  const fl = Array.isArray(flags) ? parseFlags(flags.join(',')) : parseFlags(flags);
  if (!fl) return { error: `flags must come from: ${FLAGS.join(', ')}` };
  return { phrase: p, familiarity: f, flags: fl };
}

/** pair-ratings.tsv → {ratings: Map phrase -> {phrase, familiarity, flags, model, rated}, errors}.
 *  A later line for the same phrase wins. */
export function parseRatings(text) {
  const { rows, errors } = parseTsv(text, RATINGS_HEADER);
  const ratings = new Map();
  for (const r of rows) {
    const c = checkRating(r);
    if (c.error) { errors.push({ line: r.line, text: r.phrase, reason: c.error }); continue; }
    if (r.rated && !DATE_RE.test(r.rated)) { errors.push({ line: r.line, text: r.phrase, reason: 'rated must be YYYY-MM-DD' }); continue; }
    ratings.set(c.phrase, { ...c, model: cell(r.model), rated: r.rated || null });
  }
  return { ratings, errors };
}

export function serialiseRatings(ratings) {
  const rows = [...ratings.values()].sort((a, b) => byKey(a.phrase, b.phrase))
    .map(r => ({ ...r, flags: (r.flags || []).join(',') }));
  return serialiseTsv(RATINGS_HEADER, rows);
}

/** proposals/pairs.tsv or proposals/seeds.tsv → {items: Map key -> row, errors}. */
export function parseProposals(text, kind) {
  const pairs = kind === 'pairs';
  const header = pairs ? PAIR_PROPOSALS_HEADER : SEED_PROPOSALS_HEADER;
  const { rows, errors } = parseTsv(text, header);
  const items = new Map();
  for (const r of rows) {
    const key = pairs ? normPhrase(r.phrase) : normSeed(r.word);
    if (!(pairs ? PHRASE_RE : SEED_RE).test(key)) { errors.push({ line: r.line, text: key, reason: pairs ? 'not a pair' : 'not a seed' }); continue; }
    const n = r[pairs ? 'unlocks' : 'chains'];
    items.set(key, { [pairs ? 'phrase' : 'word']: key, why: cell(r.why), [pairs ? 'unlocks' : 'chains']: n === '' ? null : Number(n) || 0,
                     model: cell(r.model), proposed: r.proposed || null });
  }
  return { items, errors };
}

export function serialiseProposals(items, kind) {
  const pairs = kind === 'pairs';
  const key = pairs ? 'phrase' : 'word';
  const rows = [...items.values()].sort((a, b) => byKey(a[key], b[key]));
  return serialiseTsv(pairs ? PAIR_PROPOSALS_HEADER : SEED_PROPOSALS_HEADER, rows);
}

// ── proposal checks (tools/pool.mjs expand … import) ───────────────────────

/** One proposed pair against the exported contexts. contexts:
 *  [{type:'seed', seed, misses:[{phrase, unlocks}], lefts:[[WORD, n]], rights:[[WORD, n]]}
 *   | {type:'word', word, letter}]
 *  known: every phrase already approved, rejected or proposed.
 *  Returns {phrase, fit} or {phrase, error}. */
export function checkPairProposal(raw, contexts, { graph, known }) {
  const phrase = normPhrase(raw);
  if (!PHRASE_RE.test(phrase)) return { phrase, error: 'not two lowercase words of 2 to 10 letters' };
  const [a, b] = phrase.toUpperCase().split(' ');
  if (a === b) return { phrase, error: 'same word twice' };
  if (known.has(phrase) || hasPhrase(graph, a, b)) return { phrase, error: 'already approved, rejected or proposed' };
  for (const c of contexts || []) {
    if (c.type === 'word') {
      if (a === c.word && b[0] === c.letter) return { phrase, fit: `${c.word.toLowerCase()} + ${c.letter.toLowerCase()}…` };
      continue;
    }
    if ((c.misses || []).some(m => m.phrase === phrase)) return { phrase, fit: `near miss for ${c.seed}` };
    const last = c.seed[c.seed.length - 1], first = c.seed[0];
    if (b[0] === last && (c.lefts || []).some(([w]) => w === a)) return { phrase, fit: `new last word for ${c.seed}` };
    if (a[0] === first && (c.rights || []).some(([w]) => w === b)) return { phrase, fit: `new first word for ${c.seed}` };
  }
  return { phrase, error: 'does not fit any exported near miss or open slot' };
}

/** One proposed seed. dict: Set of 3-5 letter words.txt words, uppercase;
 *  known: seeds already approved, rejected or proposed. Returns {word, chains} or {word, error}. */
export function checkSeedProposal(raw, { graph, dict, known }) {
  const word = normSeed(raw);
  if (!SEED_RE.test(word)) return { word, error: 'a seed is 3 to 5 letters, A to Z' };
  if (!dict.has(word)) return { word, error: 'not in words.txt' };
  if (isPlainPlural(word, dict)) return { word, error: 'a plain plural or -s form' };
  if (known.has(word)) return { word, error: 'already approved, rejected or proposed' };
  const chains = fillable(graph, word);
  if (chains < 2) return { word, error: `only ${chains} chain${chains === 1 ? '' : 's'} from approved pairs (needs 2)` };
  return { word, chains };
}

// ── DB mirror ───────────────────────────────────────────────────────────────

const dayOf = v => {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && DATE_RE.test(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
const sameFlags = (a, b) => (a || []).slice().sort().join(',') === (b || []).slice().sort().join(',');

/** What pool_pairs / pool_seeds must become to mirror the repo.
 *  repo: {pairs: [phrase], seeds: [word], ratings: Map phrase -> {familiarity, flags, rated}}
 *  db:   {pairs: [{phrase, status, familiarity, flags, rated_at}], seeds: [{word, status}]}
 *  A repo item is approved; every other row becomes rejected (the row stays);
 *  familiarity, flags and rated come from the ratings file (null/[] when unrated).
 *  Returns only rows that must change: {pairs:[{phrase, status, familiarity, flags, rated}],
 *  seeds:[{word, status}], counts}. rated is 'YYYY-MM-DD' or null. */
export function mirrorPool(repo, db) {
  const approvedPairs = new Set(repo.pairs || []), approvedSeeds = new Set(repo.seeds || []);
  const ratings = repo.ratings || new Map();
  const target = phrase => {
    const r = ratings.get(phrase);
    return { familiarity: r ? r.familiarity : null, flags: r ? [...r.flags] : [], rated: r ? r.rated || null : null };
  };
  const pairs = [], seeds = [];
  const counts = { pairsAdded: 0, pairsApproved: 0, pairsRejected: 0, ratingsChanged: 0, seedsAdded: 0, seedsApproved: 0, seedsRejected: 0 };
  const seenPairs = new Set();
  for (const row of db.pairs || []) {
    seenPairs.add(row.phrase);
    const status = approvedPairs.has(row.phrase) ? 'approved' : 'rejected';
    const t = target(row.phrase);
    const statusChanged = row.status !== status;
    const ratingChanged = (row.familiarity ?? null) !== t.familiarity || !sameFlags(row.flags, t.flags) || dayOf(row.rated_at) !== t.rated;
    if (!statusChanged && !ratingChanged) continue;
    if (statusChanged) counts[status === 'approved' ? 'pairsApproved' : 'pairsRejected']++;
    if (ratingChanged) counts.ratingsChanged++;
    pairs.push({ phrase: row.phrase, status, ...t });
  }
  for (const phrase of approvedPairs) {
    if (seenPairs.has(phrase)) continue;
    counts.pairsAdded++;
    pairs.push({ phrase, status: 'approved', ...target(phrase) });
  }
  const seenSeeds = new Set();
  for (const row of db.seeds || []) {
    seenSeeds.add(row.word);
    const status = approvedSeeds.has(row.word) ? 'approved' : 'rejected';
    if (row.status === status) continue;
    counts[status === 'approved' ? 'seedsApproved' : 'seedsRejected']++;
    seeds.push({ word: row.word, status });
  }
  for (const word of approvedSeeds) {
    if (seenSeeds.has(word)) continue;
    counts.seedsAdded++;
    seeds.push({ word, status: 'approved' });
  }
  return { pairs, seeds, counts };
}
