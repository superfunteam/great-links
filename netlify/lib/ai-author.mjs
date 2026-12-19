// The AI author's pure half: candidate lists, prompts, JSON schemas and the
// validators that check everything the model sends back. No I/O and no SDK, so
// the smoke test exercises it without the API.
//
// The one rule: the model never writes a chain. It picks indexes into a list
// the engine built from approved pairs, echoing each chain so an off-by-one
// can't slip through. The word pool itself (pairs, seeds, ratings) is curated
// locally from the repo files (tools/pool.mjs, tools/POOL.md); no AI job here
// ever changes it.
import { chainsForSeed, annotate, diverse, seedNear, chainKey, playable, byQuality } from './engine.mjs';
import {
  SEED_RE, SEED_COOLDOWN, HOLES_PER_DAY, LONG_BY_WEEKDAY, checkDay, dayWarnings, normHole
} from './chain.mjs';

export const MODEL = 'claude-opus-5-5';
export const KINDS = ['seed_chains', 'generate_puzzle', 'generate_course'];
// Kinds the Backroom ran before pool curation moved to the repo; old ai_calls
// rows still carry them, so the Usage page can still filter on them.
export const LEGACY_KINDS = ['suggest_pairs', 'rate_pairs', 'scout_seeds'];
export const EFFORT = {};                              // every kind: medium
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

Familiarity ratings (1 to 5: "fam" is the average of the links' ratings and "weakest link" the lowest, when known) and flags come from earlier reviews. Use them as hints, but trust your own judgement of how common each link is.`;

const THEME_RULE = `If a theme is given, prefer chains whose words evoke it, but a strong chain off theme always beats a weak chain on theme. Never pick a weak chain just to fit the theme, and say so in "why" when a pick is only loosely on theme.`;

const LIST_RULE = `You may only choose from the numbered list you are given. For each pick give its number "i" and copy its words exactly into "chain" (words separated by single spaces) so the server can check it. Never invent, reorder or alter a chain: anything not on the list is thrown away.`;

export const SYSTEM = {
  seed_chains: `${GAME}\n\nYour task: rank candidate chains for one seed and pick the best ones (at most ${MAX_PICKS}). Score each pick 1 to 10 (10 = every link is a phrase everyone knows and the chain is a pleasure to solve; 5 = playable but one link is a stretch; below 4 = do not pick it at all). "why" is one short plain sentence, 140 characters at most, naming what makes it work or the weakest link.\n\n${THEME_RULE}\n\n${LIST_RULE}`,
  generate_puzzle: `${GAME}\n\nYour task: pick the requested number of the best puzzles from a list of candidate chains across many seeds. Prefer different seeds, different lengths when no length is asked for, and different vocabulary across picks. Score each pick 1 to 10 as an editor would. "why" is one short plain sentence, 140 characters at most.\n\n${THEME_RULE}\n\n${LIST_RULE}`,
  generate_course: `${GAME}\n\nYour task: build one day's course: exactly ${HOLES_PER_DAY} holes chosen from a numbered list, plus three name options for the course.\nRules the server will check:\n- Exactly the requested number of five-word holes; the rest are three- or four-word holes.\n- No two holes share a seed, a word or a link.\n- Prefer chains marked pool (already written by editors) when they are as good; new chains are fine too.\n- The holes should feel like a set: varied vocabulary, a mix of easier and harder, nothing that repeats another hole's idea.\nCourse names are short, warm and golf-flavoured or playful (like "Back Nine", "Left Field", "Baby Steps"), 40 characters at most, title case, and if there is a theme they should nod to it. "why" is one or two plain sentences on how the course hangs together.\nList the holes in any order; the server sorts them.\n\n${THEME_RULE}\n\nYou may only use numbers from the list. Never invent a chain.`,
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
};

// ── candidate lists ─────────────────────────────────────────────────────────

const famText = c => (c.familiarity == null ? '' : ` fam ${c.familiarity}${c.weakest == null ? '' : `, weakest link ${c.weakest}`}`);
const flagText = c => (c.flags?.length ? ` flags: ${c.flags.join(', ')}` : '');
export const listLines = (cands, { source = false } = {}) => cands.map((c, i) =>
  `${i}. ${chainText(c.words)} (${c.words.length} words${source ? ', ' + c.source : ''})${famText(c)}${flagText(c)}`).join('\n');

/** seed_chains: every engine chain for the seed, unused unless includeUsed. */
export function seedCandidates(graph, ctx, { seed, includeUsed = false }) {
  const all = annotate(chainsForSeed(graph, seed), ctx).filter(c => playable(c)).sort(byQuality);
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
    const list = annotate(chainsForSeed(graph, seed, { cap: 300 }), ctx).filter(c => !c.inPool && !c.served && playable(c));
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
  const ok = c => !seen.has(chainKey(c.words)) && !c.served && !c.pendingLinks.length && playable(c) && !seedNear(ctx, c.seed, date, SEED_COOLDOWN);
  const poolList = annotate(pool.map(h => ({ seed: h.seed, words: h.words })), ctx).filter(ok);
  for (const c of diverse(poolList, { per: 2, total: 200 })) { seen.add(chainKey(c.words)); out.push({ ...c, source: 'pool' }); }
  const fresh = [];
  for (const seed of seeds) {
    if (seedNear(ctx, seed, date, SEED_COOLDOWN)) continue;
    fresh.push(...annotate(chainsForSeed(graph, seed, { cap: 300 }), ctx).filter(c => !c.inPool && ok(c) && playable(c)));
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

export { chainKey, normHole };
