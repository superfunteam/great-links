// The AI author's pure half: candidate lists, prompts, JSON schemas and the
// validators that check everything the model sends back. No I/O and no SDK, so
// the smoke test exercises it without the API.
//
// The one rule: the model never writes a chain. It picks indexes into a list
// the engine built from approved pairs, echoing each chain so an off-by-one
// can't slip through. Anything it proposes (pairs, seeds) is stored pending and
// does nothing until a person approves it.
import {
  chainsForSeed, nearMisses, annotate, diverse, seedNear, chainKey, PHRASE_RE, hasPhrase, unlocksWith
} from './engine.mjs';
import {
  SEED_RE, WORD_RE, SEED_COOLDOWN, HOLES_PER_DAY, LONG_BY_WEEKDAY, checkDay, dayWarnings, normHole
} from './chain.mjs';

export const MODEL = 'claude-opus-5-5';
export const KINDS = ['seed_chains', 'generate_puzzle', 'generate_course', 'suggest_pairs', 'rate_pairs', 'scout_seeds'];
export const FLAGS = ['obscure', 'regional', 'offensive', 'ambiguous', 'brand', 'not_a_phrase'];
export const EFFORT = { rate_pairs: 'low' };          // everything else: medium
export const RATE_BATCH = 150;
export const MAX_SEED_CANDIDATES = 200;
export const MAX_PICKS = 12;

// ── cost estimates ──────────────────────────────────────────────────────────
// USD per million tokens, from Netlify's "Pricing for AI features" (Anthropic
// list prices; cache write = 5-minute). These are ESTIMATES computed from token
// counts; the Netlify bill is authoritative. Netlify bills only requests that
// end successfully: an HTTP-level failure costs 0, while a 200 is billed from
// its usage even on refusal or max_tokens. output_tokens already includes
// thinking tokens.
export const PRICES = {
  'claude-opus-5-5':   { input: 4.00, output: 20.00, cacheWrite: 5.00, cacheRead: 0.20 },
  'claude-sonnet-5-5': { input: 2.00, output: 10.00, cacheWrite: 2.50, cacheRead: 0.10 },
  'claude-haiku-5-5':  { input: 0.10, output: 0.50,  cacheWrite: 0.12, cacheRead: 0.01 },
};
// Netlify AI Gateway: "$1 USD of AI model usage = 180 credits"
export const CREDITS_PER_USD = 180;

/** Token counts from an API usage object (missing fields count as 0). */
export function tokensOf(usage) {
  const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  return { inputTokens: n(usage?.input_tokens), outputTokens: n(usage?.output_tokens),
           cacheReadTokens: n(usage?.cache_read_input_tokens), cacheWriteTokens: n(usage?.cache_creation_input_tokens) };
}

/** {costUsd, credits, priced} for one call. Unknown model -> 0, priced false. */
export function costOf(model, usage) {
  const t = tokensOf(usage), p = PRICES[model];
  if (!p) return { costUsd: 0, credits: 0, priced: false };
  const usd = (t.inputTokens * p.input + t.outputTokens * p.output +
               t.cacheWriteTokens * p.cacheWrite + t.cacheReadTokens * p.cacheRead) / 1e6;
  const costUsd = Math.round(usd * 1e6) / 1e6;
  return { costUsd, credits: Math.round(costUsd * CREDITS_PER_USD * 1e4) / 1e4, priced: true };
}

export const cleanWhy = (v, max = 140) => String(v ?? '').normalize('NFKC')
  .replace(/[\u0000-\u001F\u007F<>]/g, ' ').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const theme = v => cleanWhy(v, 80);
const chainText = words => words.join(' ');
const normChain = v => String(v ?? '').toUpperCase().replace(/[^A-Z]+/g, ' ').trim();
export const weekdayOf = date => new Date(date + 'T12:00:00Z').getUTCDay();

// ── input validation (ai_start) ─────────────────────────────────────────────

/** Clean and check one job's input. Returns {input} or {error}. */
export function checkInput(kind, raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const th = theme(r.theme) || null;
  switch (kind) {
    case 'seed_chains': {
      const seed = String(r.seed ?? '').toUpperCase().trim();
      if (!SEED_RE.test(seed)) return { error: 'Seeds are 3 to 5 letters, A to Z.' };
      return { input: { seed, theme: th, includeUsed: !!r.includeUsed } };
    }
    case 'generate_puzzle': {
      const length = r.length == null || r.length === '' ? null : Number(r.length);
      if (length != null && ![3, 4, 5].includes(length)) return { error: 'Length is 3, 4, 5 or any.' };
      const count = r.count == null || r.count === '' ? 6 : Number(r.count);
      if (!Number.isInteger(count) || count < 1 || count > 10) return { error: 'Ask for 1 to 10 puzzles.' };
      return { input: { length, theme: th, count } };
    }
    case 'generate_course': {
      const date = String(r.date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T12:00:00Z'))
          || new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) !== date) return { error: 'That is not a date.' };
      return { input: { date, theme: th } };
    }
    case 'suggest_pairs': {
      if (r.seed != null && r.seed !== '') {
        const seed = String(r.seed).toUpperCase().trim();
        if (!SEED_RE.test(seed)) return { error: 'Seeds are 3 to 5 letters, A to Z.' };
        return { input: { seed } };
      }
      const word = String(r.word ?? '').toUpperCase().trim(), letter = String(r.letter ?? '').toUpperCase().trim();
      if (!WORD_RE.test(word)) return { error: 'Give a seed, or a word of 2 to 10 letters.' };
      if (!/^[A-Z]$/.test(letter)) return { error: 'Give the letter the next word should start with.' };
      return { input: { word, letter } };
    }
    case 'rate_pairs': {
      if (Array.isArray(r.phrases) && r.phrases.length) {
        const phrases = [...new Set(r.phrases.slice(0, 1500).map(p => String(p).trim().toLowerCase()))].filter(p => PHRASE_RE.test(p));
        if (!phrases.length) return { error: 'None of those are pairs.' };
        return { input: { phrases, limit: phrases.length } };
      }
      const limit = r.limit == null || r.limit === '' ? 600 : Number(r.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1500) return { error: 'Rate 1 to 1,500 pairs at a time.' };
      return { input: { limit } };
    }
    case 'scout_seeds': {
      const length = r.length == null || r.length === '' ? null : Number(r.length);
      if (length != null && ![3, 4, 5].includes(length)) return { error: 'Length is 3, 4, 5 or any.' };
      const limit = r.limit == null || r.limit === '' ? 30 : Number(r.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 60) return { error: 'Scout 1 to 60 seeds at a time.' };
      return { input: { length, limit } };
    }
    default: return { error: 'Unknown AI job.' };
  }
}

// ── prompts ─────────────────────────────────────────────────────────────────

const GAME = `You help the editors of Great Links, a daily word-chain puzzle played by a general audience.

How a hole works: a SEED word of 3 to 5 letters is shown. The player fills in one word per seed letter, each word starting with that letter, and every neighbouring pair of words must form a familiar two-word phrase or compound. Example, seed SOFT: SNAKE, OIL, FIELD, TRIP (snake oil, oil field, field trip). The first word is given; the player works out the rest from the links alone, so every link has to be something an ordinary adult says or reads without thinking twice.

What makes a good chain:
- Every link is an everyday phrase or compound: "hot dog", "field trip", "over board". The weakest link decides the chain; one strained link spoils it.
- No obscure, technical, archaic, regional or slangy links, no brand names, nothing crude, offensive, violent or about tragedy.
- The intended word should be reachable from its neighbours. A link that could be finished many ways is fine as long as the intended one is common.
- Variety: different vocabulary across chains. Avoid leaning on the same filler words (OUT, OFF, UP, OVER) again and again, and avoid picks that share words with each other.

Familiarity ratings (1 to 5, average of the links' ratings, when known) and flags come from earlier reviews. Use them as hints, but trust your own judgement of how common each link is.`;

const THEME_RULE = `If a theme is given, prefer chains whose words evoke it, but a strong chain off theme always beats a weak chain on theme. Never pick a weak chain just to fit the theme, and say so in "why" when a pick is only loosely on theme.`;

const LIST_RULE = `You may only choose from the numbered list you are given. For each pick give its number "i" and copy its words exactly into "chain" (words separated by single spaces) so the server can check it. Never invent, reorder or alter a chain: anything not on the list is thrown away.`;

export const SYSTEM = {
  seed_chains: `${GAME}\n\nYour task: rank candidate chains for one seed and pick the best ones (at most ${MAX_PICKS}). Score each pick 1 to 10 (10 = every link is a phrase everyone knows and the chain is a pleasure to solve; 5 = playable but one link is a stretch; below 4 = do not pick it at all). "why" is one short plain sentence, 140 characters at most, naming what makes it work or the weakest link.\n\n${THEME_RULE}\n\n${LIST_RULE}`,
  generate_puzzle: `${GAME}\n\nYour task: pick the requested number of the best puzzles from a list of candidate chains across many seeds. Prefer different seeds, different lengths when no length is asked for, and different vocabulary across picks. Score each pick 1 to 10 as an editor would. "why" is one short plain sentence, 140 characters at most.\n\n${THEME_RULE}\n\n${LIST_RULE}`,
  generate_course: `${GAME}\n\nYour task: build one day's course: exactly ${HOLES_PER_DAY} holes chosen from a numbered list, plus three name options for the course.\nRules the server will check:\n- Exactly the requested number of five-word holes; the rest are three- or four-word holes.\n- No two holes share a seed, a word or a link.\n- Prefer chains marked pool (already written by editors) when they are as good; new chains are fine too.\n- The holes should feel like a set: varied vocabulary, a mix of easier and harder, nothing that repeats another hole's idea.\nCourse names are short, warm and golf-flavoured or playful (like "Back Nine", "Left Field", "Baby Steps"), 40 characters at most, title case, and if there is a theme they should nod to it. "why" is one or two plain sentences on how the course hangs together.\nList the holes in any order; the server sorts them.\n\n${THEME_RULE}\n\nYou may only use numbers from the list. Never invent a chain.`,
  suggest_pairs: `${GAME}\n\nYour task: help grow the approved list of two-word phrases ("pairs") that chains are built from. Every pair you return is reviewed by a person before it is used, so be strict: only real, common phrases or compounds that an ordinary adult would recognise instantly ("snake oil", "over board", "time out"). Reject anything that is merely grammatical ("big dog"), obscure, technical, regional, a brand name or crude. Returning nothing is better than returning a weak pair. "why" is a short plain note for the reviewer, 140 characters at most (for example how the phrase is used).`,
  rate_pairs: `${GAME}\n\nYour task: rate how familiar each two-word phrase ("pair") is to an ordinary adult English speaker, and flag problems.\nFamiliarity: 5 = everyone says or hears it all the time ("hot dog", "time out"); 4 = common, nobody hesitates ("snake oil"); 3 = known but a little niche; 2 = many people would not get it; 1 = very few people know it, or it is not really a phrase.\nFlags (zero or more): obscure (specialist or rare), regional (mainly one country or region), offensive (crude, slur, or upsetting), ambiguous (the two words do not clearly join into one phrase in a single obvious way), brand (a trade name), not_a_phrase (just two words next to each other).\nReturn one rating for EVERY phrase you are given, in the order given, copying each phrase exactly. Never skip a phrase and never return an empty list.`,
  scout_seeds: `${GAME}\n\nYour task: choose new SEED words. A seed is shown to every player as the puzzle's title, so it must be a well-known everyday English word: something a ten-year-old would recognise. Prefer base words: no plurals or verb endings (-S, -ED, -ING) unless that form is a common word in its own right (NEWS, BLESSED). No proper nouns, abbreviations, archaic or dialect words, crude or offensive words, slurs or words that are mostly used as insults, and nothing grim. Each candidate is listed with how many chains it can make; more chains is better, but only among words that pass the bar. "why" is a few words for the reviewer, 140 characters at most. Choose only from the list, copying each word exactly.`,
};

// ── schemas (strict JSON; ranges are stated in descriptions and checked here) ─

const obj = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const str = description => ({ type: 'string', description });
const int = description => ({ type: 'integer', description });

const PICK = obj({ i: int('Number of the chain in the list.'), chain: str('The chain\'s words exactly as listed.'),
  score: int('1 to 10.'), why: str('One short sentence, 140 characters at most.') });
export const SCHEMA = {
  seed_chains: obj({ picks: { type: 'array', items: PICK, description: `At most ${MAX_PICKS}, best first.` } }),
  generate_puzzle: obj({ picks: { type: 'array', items: PICK, description: 'Best first.' } }),
  generate_course: obj({
    holes: { type: 'array', items: int('Number of a chain in the list.'), description: `Exactly ${HOLES_PER_DAY} numbers.` },
    names: { type: 'array', items: str('A course name, 40 characters at most.'), description: 'Exactly 3 name options, best first.' },
    why: str('One or two sentences.'),
  }),
  suggest_pairs: obj({
    choose: { type: 'array', items: obj({ phrase: str('Exactly as listed.'), why: str('Short note for the reviewer.') }),
              description: 'Phrases from the offered list that are real, common phrases.' },
    propose: { type: 'array', items: obj({ phrase: str('Two lowercase words separated by one space.'), why: str('Short note for the reviewer.') }),
               description: 'At most 10 new phrases in the allowed shapes.' },
  }),
  rate_pairs: obj({ ratings: { type: 'array', items: obj({
    phrase: str('Exactly as given.'), familiarity: int('1 to 5.'),
    flags: { type: 'array', items: { type: 'string', enum: FLAGS } } }) } }),
  scout_seeds: obj({ picks: { type: 'array', items: obj({ word: str('Exactly as listed.'), why: str('A few words.') }) } }),
};

// ── candidate lists ─────────────────────────────────────────────────────────

const famText = c => (c.familiarity == null ? '' : ` fam ${c.familiarity}`);
const flagText = c => (c.flags?.length ? ` flags: ${c.flags.join(', ')}` : '');
export const listLines = (cands, { source = false } = {}) => cands.map((c, i) =>
  `${i}. ${chainText(c.words)} (${c.words.length} words${source ? ', ' + c.source : ''})${famText(c)}${flagText(c)}`).join('\n');

/** seed_chains: every engine chain for the seed, unused unless includeUsed. */
export function seedCandidates(graph, ctx, { seed, includeUsed = false }) {
  const all = annotate(chainsForSeed(graph, seed), ctx);
  return (includeUsed ? all : all.filter(c => !c.inPool && !c.served)).slice(0, MAX_SEED_CANDIDATES);
}

export function seedChainsPrompt(input, cands) {
  return `Seed: ${input.seed}\n${input.theme ? `Theme: ${input.theme}\n` : 'No theme.\n'}` +
    `Pick up to ${Math.min(MAX_PICKS, cands.length)} of these ${cands.length} chains:\n\n${listLines(cands)}`;
}

/** generate_puzzle: chains over approved seeds, nothing in the pool or served,
 *  no seed served within SEED_COOLDOWN of today; up to 3 per seed, 300 total. */
export function puzzleCandidates(graph, ctx, seeds, { length = null, today }) {
  const out = [];
  for (const seed of seeds) {
    if (length && seed.length !== length) continue;
    if (seedNear(ctx, seed, today, SEED_COOLDOWN)) continue;
    const list = annotate(chainsForSeed(graph, seed, { cap: 300 }), ctx).filter(c => !c.inPool && !c.served);
    out.push(...list);
  }
  return diverse(out, { per: 3, total: 300 });
}

export function puzzlePrompt(input, cands) {
  return `${input.theme ? `Theme: ${input.theme}\n` : 'No theme.\n'}${input.length ? `Length: ${input.length}-word chains only.\n` : ''}` +
    `Pick the ${Math.min(input.count, cands.length)} best of these ${cands.length} chains:\n\n${listLines(cands)}`;
}

/** generate_course: unused editor-written chains (pool) plus new engine chains,
 *  none whose seed plays within SEED_COOLDOWN of the date. */
export function courseCandidates(graph, ctx, { pool, seeds, date }) {
  const seen = new Set(), out = [];
  const ok = c => !seen.has(chainKey(c.words)) && !c.served && !c.pendingLinks.length && !seedNear(ctx, c.seed, date, SEED_COOLDOWN);
  const poolList = annotate(pool.map(h => ({ seed: h.seed, words: h.words })), ctx).filter(ok);
  for (const c of diverse(poolList, { per: 2, total: 200 })) { seen.add(chainKey(c.words)); out.push({ ...c, source: 'pool' }); }
  const fresh = [];
  for (const seed of seeds) {
    if (seedNear(ctx, seed, date, SEED_COOLDOWN)) continue;
    fresh.push(...annotate(chainsForSeed(graph, seed, { cap: 300 }), ctx).filter(c => !c.inPool && ok(c)));
  }
  // five-word chains are the scarce resource: make sure plenty are offered
  const five = diverse(fresh.filter(c => c.words.length === 5), { per: 2, total: 60 });
  const rest = diverse(fresh.filter(c => c.words.length < 5), { per: 1, total: 90 });
  for (const c of [...five, ...rest]) { if (seen.has(chainKey(c.words))) continue; seen.add(chainKey(c.words)); out.push({ ...c, source: 'new' }); }
  return out;
}

export function coursePrompt(input, cands, quota) {
  return `Date: ${input.date} (${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][weekdayOf(input.date)]})\n` +
    `${input.theme ? `Theme: ${input.theme}\n` : 'No theme.\n'}` +
    `Five-word holes required: exactly ${quota}. The other ${HOLES_PER_DAY - quota} holes must be 3 or 4 words.\n\n` +
    `Candidates (${cands.length}):\n\n${listLines(cands, { source: true })}`;
}

/** suggest_pairs from a seed: near misses, plus the anchor words a brand-new
 *  word could attach to (first slot or last slot). */
export function pairContext(graph, seed, exclude) {
  const misses = nearMisses(graph, seed, { limit: 150, exclude });
  const n = seed.length;
  // words that end a full left run over positions 0..n-2 (a new last word joins them)
  const lefts = new Map(), rights = new Map();
  for (const p of runs(graph, seed, 0, n - 2)) lefts.set(p[p.length - 1], (lefts.get(p[p.length - 1]) || 0) + 1);
  for (const p of runs(graph, seed, 1, n - 1)) rights.set(p[0], (rights.get(p[0]) || 0) + 1);
  const top = m => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 40);
  return { misses, lefts: new Map(top(lefts)), rights: new Map(top(rights)) };
}

// every in-graph run over seed positions lo..hi (no repeated word), capped
function runs(graph, seed, lo, hi, cap = 20000) {
  const out = [], path = [];
  const starts = lo === hi ? [...(graph.known?.get(seed[lo]) || [])] : [...graph.keys()].filter(w => w[0] === seed[lo]);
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

export function suggestPrompt(input, pc) {
  if (input.word) {
    return `Word: ${input.word.toLowerCase()}\nPropose up to 10 common phrases of the shape "${input.word.toLowerCase()} x", where x is one word starting with "${input.letter.toLowerCase()}". Leave "choose" empty.`;
  }
  const seed = input.seed, n = seed.length;
  const lines = [`Seed: ${seed}. A chain needs ${n} words starting ${seed.split('').join(', ')}.`];
  lines.push(`\nOffered phrases. Each would complete chains for this seed if approved (number = chains it unlocks). Choose only the real, common ones:\n`);
  lines.push(pc.misses.map(m => `${m.phrase} (${m.unlocks})`).join('\n') || '(none)');
  lines.push(`\nYou may also propose up to 10 new phrases in exactly one of these shapes:`);
  lines.push(`A) "<one of these words> <a new word starting with ${seed[n - 1].toLowerCase()}>": ${[...pc.lefts.keys()].map(w => w.toLowerCase()).join(', ') || '(none)'}`);
  lines.push(`B) "<a new word starting with ${seed[0].toLowerCase()}> <one of these words>": ${[...pc.rights.keys()].map(w => w.toLowerCase()).join(', ') || '(none)'}`);
  return lines.join('\n');
}

export function ratePrompt(batch) {
  return `Rate all ${batch.length} of these phrases (your "ratings" list must have ${batch.length} entries):\n\n${batch.join('\n')}`;
}

/** Drop plain plurals/third-person forms (WORDS when WORD is also a word): weak seeds. */
export function isPlainPlural(word, dict) {
  return word.length > 3 && word.endsWith('S') && !word.endsWith('SS') && dict.has(word.slice(0, -1));
}

export function scoutPrompt(input, cands) {
  return `Choose up to ${input.limit} new seeds from these ${cands.length} candidates (word: chains it can make):\n\n` +
    cands.map(c => `${c.word}: ${c.chains}`).join('\n');
}

// ── validators ──────────────────────────────────────────────────────────────

/** Picks by index; each must echo its chain. Returns {picks, rejected}. */
export function validatePicks(raw, cands, { max = MAX_PICKS, uniqueSeeds = false } = {}) {
  const picks = [], rejected = [], used = new Set(), seeds = new Set();
  for (const p of Array.isArray(raw?.picks) ? raw.picks : []) {
    const i = p?.i;
    if (!Number.isInteger(i) || i < 0 || i >= cands.length) { rejected.push({ i, reason: 'not in the list' }); continue; }
    if (normChain(p.chain) !== chainText(cands[i].words)) { rejected.push({ i, reason: 'chain does not match the list' }); continue; }
    if (used.has(i)) { rejected.push({ i, reason: 'duplicate' }); continue; }
    if (uniqueSeeds && seeds.has(cands[i].seed)) { rejected.push({ i, reason: 'seed already picked' }); continue; }
    const score = Number(p.score);
    if (!Number.isFinite(score)) { rejected.push({ i, reason: 'no score' }); continue; }
    used.add(i); seeds.add(cands[i].seed);
    picks.push({ i, score: Math.min(10, Math.max(1, Math.round(score))), why: cleanWhy(p.why) });
    if (picks.length >= max) break;
  }
  return { picks, rejected };
}

/** A course: 5 distinct in-range indexes, the weekday's five-word quota, three
 *  names; then the same day checks as day_check. Returns {errors, holes, names, why, warnings}. */
export function validateCourse(raw, cands, { date, quota, neighbours = [] }) {
  const errors = [];
  const idx = Array.isArray(raw?.holes) ? raw.holes : [];
  if (idx.length !== HOLES_PER_DAY) errors.push(`Return exactly ${HOLES_PER_DAY} holes, not ${idx.length}.`);
  const bad = idx.filter(i => !Number.isInteger(i) || i < 0 || i >= cands.length);
  if (bad.length) errors.push(`These are not numbers from the list: ${bad.join(', ')}.`);
  if (new Set(idx).size !== idx.length) errors.push('A chain was used twice.');
  const names = (Array.isArray(raw?.names) ? raw.names : []).map(v => cleanWhy(v, 60)).filter(Boolean);
  const longNames = names.filter(nm => nm.length > 40);
  if (longNames.length) errors.push(`Course names are 40 characters at most: ${longNames.join(' / ')}.`);
  const okNames = [...new Set(names.filter(nm => nm.length <= 40))].slice(0, 3);
  if (!okNames.length) errors.push('Give three course names.');
  if (errors.length) return { errors };
  const holes = idx.map(i => cands[i]);
  const five = holes.filter(h => h.words.length === 5).length;
  if (five !== quota) errors.push(`This day needs exactly ${quota} five-word holes; you chose ${five}.`);
  const dayErrors = checkDay({ name: okNames[0], holes });
  dayErrors.forEach(e => errors.push(e.hole == null ? e.msg : `Hole ${chainText(holes[e.hole].words)}: ${e.msg}`));
  if (errors.length) return { errors };
  const order = holes.map((h, k) => ({ h, k })).sort((a, b) => a.h.words.length - b.h.words.length || a.k - b.k).map(x => x.h);
  const warnings = dayWarnings(date, okNames[0], order, neighbours)
    .map(w => (w.hole == null ? w.msg : `${order[w.hole].seed}: ${w.msg}`));
  return { errors: [], holes: order, names: okNames, why: cleanWhy(raw.why, 500), warnings };
}

/** suggest_pairs. choose must come from the offered list; propose must fit an
 *  allowed shape. existing = phrases already in pool_pairs (any status).
 *  Returns {items:[{phrase, why, unlocks, kind}], skipped:[{phrase, reason}]}. */
export function validateSuggest(raw, input, pc, { graph, existing }) {
  const items = [], skipped = [], seen = new Set();
  const offered = new Map((pc?.misses || []).map(m => [m.phrase, m.unlocks]));
  const take = (p, kind, unlocks) => {
    seen.add(p.phrase); items.push({ phrase: p.phrase, why: cleanWhy(p.why), unlocks, kind });
  };
  const clean = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  for (const c of Array.isArray(raw?.choose) ? raw.choose : []) {
    const phrase = clean(c?.phrase);
    if (input.word) { skipped.push({ phrase, reason: 'not offered' }); continue; }
    if (!offered.has(phrase)) { skipped.push({ phrase, reason: 'not offered' }); continue; }
    if (seen.has(phrase)) continue;
    if (existing.has(phrase)) { skipped.push({ phrase, reason: 'already in the pool' }); continue; }
    take({ phrase, why: c.why }, 'near_miss', offered.get(phrase));
  }
  let proposed = 0;
  for (const c of Array.isArray(raw?.propose) ? raw.propose : []) {
    const phrase = clean(c?.phrase);
    if (!PHRASE_RE.test(phrase)) { skipped.push({ phrase, reason: 'not two words of 2 to 10 letters' }); continue; }
    const [a, b] = phrase.toUpperCase().split(' ');
    let unlocks = null;
    if (input.word) {
      if (a !== input.word || b[0] !== input.letter) { skipped.push({ phrase, reason: 'wrong shape' }); continue; }
    } else {
      const seed = input.seed;
      const A = pc.lefts.has(a) && b[0] === seed[seed.length - 1];
      const B = pc.rights.has(b) && a[0] === seed[0];
      if (!A && !B) {
        if (offered.has(phrase)) unlocks = offered.get(phrase);          // a near miss proposed instead of chosen
        else { skipped.push({ phrase, reason: 'wrong shape' }); continue; }
      } else unlocks = (A ? pc.lefts.get(a) : 0) + (B ? pc.rights.get(b) : 0);
    }
    if (a === b) { skipped.push({ phrase, reason: 'same word twice' }); continue; }
    if (seen.has(phrase)) continue;
    if (existing.has(phrase) || hasPhrase(graph, a, b)) { skipped.push({ phrase, reason: 'already in the pool' }); continue; }
    if (proposed >= 10) { skipped.push({ phrase, reason: 'over the limit of 10' }); continue; }
    proposed++;
    take({ phrase, why: c.why }, 'new', unlocks);
  }
  return { items, skipped };
}

/** rate_pairs: one rating per phrase in the batch. Returns {ratings, missing}. */
export function validateRatings(raw, batch) {
  const want = new Set(batch), got = new Map();
  for (const r of Array.isArray(raw?.ratings) ? raw.ratings : []) {
    const phrase = String(r?.phrase ?? '').trim().toLowerCase();
    if (!want.has(phrase) || got.has(phrase)) continue;
    const f = Number(r.familiarity);
    if (!Number.isInteger(f) || f < 1 || f > 5) continue;
    const flags = [...new Set((Array.isArray(r.flags) ? r.flags : []).filter(x => FLAGS.includes(x)))].sort();
    got.set(phrase, { phrase, familiarity: f, flags });
  }
  return { ratings: [...got.values()], missing: batch.filter(p => !got.has(p)) };
}

/** scout_seeds: words from the list only. */
export function validateScout(raw, cands, { limit }) {
  const by = new Map(cands.map(c => [c.word, c])), out = [], seen = new Set();
  for (const p of Array.isArray(raw?.picks) ? raw.picks : []) {
    const word = String(p?.word ?? '').trim().toUpperCase();
    if (!by.has(word) || seen.has(word)) continue;
    seen.add(word);
    out.push({ word, chains: by.get(word).chains, why: cleanWhy(p.why) });
    if (out.length >= limit) break;
  }
  return out;
}

/** How many chains, over the given seeds, use the phrase once approved. */
export const unlocksFor = (graph, phrase, seeds) => unlocksWith(graph, phrase, seeds);

export { chainKey, normHole };
