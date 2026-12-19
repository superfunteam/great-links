#!/usr/bin/env node
// Word pool curation, run locally. Deterministic only: it exports work for a
// person or a Claude Code agent to judge, then validates and imports what comes
// back. It never calls an AI service. See tools/POOL.md for the workflow.
//
// The repo files are the source of truth (format: netlify/lib/pool-files.mjs);
// the Backroom mirrors them into its database on the next deploy.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph, chainsForSeed, nearMisses, openSlots, unlocksWith, fillable, isPlainPlural, chainKey } from '../netlify/lib/engine.mjs';
import { SEED_RE, LONG_BY_WEEKDAY } from '../netlify/lib/chain.mjs';
import {
  FLAGS, parsePairs, parseSeeds, badLines, addToList, isCanonical, parseTsv, parseRatings, serialiseRatings,
  parseProposals, serialiseProposals, checkRating, checkPairProposal, checkSeedProposal, normPhrase, normSeed, cell
} from '../netlify/lib/pool-files.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const P = {
  pairs: join(ROOT, 'tools/pairs.txt'),
  seeds: join(ROOT, 'tools/seeds.txt'),
  ratings: join(ROOT, 'tools/pair-ratings.tsv'),
  pairProposals: join(ROOT, 'tools/proposals/pairs.tsv'),
  seedProposals: join(ROOT, 'tools/proposals/seeds.tsv'),
  pairsRejected: join(ROOT, 'tools/pairs-rejected.txt'),
  seedsRejected: join(ROOT, 'tools/seeds-rejected.txt'),
  words: join(ROOT, 'words.txt'),
  puzzles: join(ROOT, 'puzzles.json'),
  work: join(ROOT, 'tools/.work'),
};
const rel = p => relative(process.cwd(), p) || '.';

const USAGE = `Word pool curation (no AI calls; see tools/POOL.md)

  node tools/pool.mjs stats
      Counts, ratings coverage, chains per length and five-word supply.

  node tools/pool.mjs rate export [--unrated | --all] [--batch 150] [--limit N] [--out DIR]
      Write approved pairs to rate as numbered batches (DIR/rate-001.txt, …; default
      tools/.work) plus DIR/rate-instructions.txt. --unrated (default): pairs with no
      rating. --all: every pair not rated today, so a stopped re-rating resumes.
  node tools/pool.mjs rate import <file…> [--model LABEL]
      Merge "phrase<TAB>familiarity<TAB>flags" lines into tools/pair-ratings.tsv.
      LABEL is stored as provenance (default "claude-code").

  node tools/pool.mjs expand pairs export [--seed X …] [--seeds N] [--word W --letter L] [--limit N]
      Write near misses and open slots for new pairs (tools/.work/expand-pairs.txt).
      With no --seed or --word, picks the N (default 3) five-letter seeds with the
      fewest chains. --limit caps near misses per seed (default 150).
  node tools/pool.mjs expand pairs import <file> [--model LABEL]
      Validate "phrase<TAB>why" lines and add them to tools/proposals/pairs.tsv.

  node tools/pool.mjs expand seeds export [--length N] [--limit N]
      Write candidate seeds from words.txt (tools/.work/expand-seeds.txt), best
      supplied first (default 300).
  node tools/pool.mjs expand seeds import <file> [--model LABEL]
      Validate "word<TAB>why" lines and add them to tools/proposals/seeds.tsv.

  node tools/pool.mjs review [pairs | seeds]
      List proposals with what each would unlock now.
  node tools/pool.mjs accept <item…> | --all [pairs | seeds]
      Move proposals into tools/pairs.txt / tools/seeds.txt.
  node tools/pool.mjs reject <item…> | --all [pairs | seeds]
      Move proposals into tools/pairs-rejected.txt / tools/seeds-rejected.txt.
      Items: a pair is "two words" (quote it), a seed is one word.
  node tools/pool.mjs retire "two words" … [--file F]
      Take approved pairs out of the pool (tools/pairs.txt → pairs-rejected.txt),
      and list the written holes in puzzles.json that still use them.

  node tools/pool.mjs clean
      Delete tools/.work (exports and agent output).
`;

// ── files ───────────────────────────────────────────────────────────────────
const read = (p, fallback = '') => (existsSync(p) ? readFileSync(p, 'utf8') : fallback);
const write = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, p);
};
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function load() {
  const pairsText = read(P.pairs), seedsText = read(P.seeds);
  const pairs = parsePairs(pairsText), seeds = parseSeeds(seedsText);
  const ratings = parseRatings(read(P.ratings));
  const pairProps = parseProposals(read(P.pairProposals), 'pairs');
  const seedProps = parseProposals(read(P.seedProposals), 'seeds');
  const rejectedPairs = parsePairs(read(P.pairsRejected)), rejectedSeeds = parseSeeds(read(P.seedsRejected));
  const warnings = [];
  for (const [file, text, kind] of [[P.pairs, pairsText, 'pairs'], [P.seeds, seedsText, 'seeds'],
    [P.pairsRejected, read(P.pairsRejected), 'pairs'], [P.seedsRejected, read(P.seedsRejected), 'seeds']]) {
    const bad = badLines(text, kind);
    if (bad.length) warnings.push(`${rel(file)}: ${bad.length} line(s) skipped, not a valid ${kind === 'seeds' ? 'seed (3 to 5 letters)' : 'pair (two words of 2 to 10 letters)'}: ${bad.slice(0, 4).map(b => `${b.line} "${b.text}"`).join(', ')}${bad.length > 4 ? ', …' : ''}`);
    if (!isCanonical(text, kind)) warnings.push(`${rel(file)}: not sorted and unique (accept/reject rewrite it sorted)`);
  }
  for (const [file, res] of [[P.ratings, ratings], [P.pairProposals, pairProps], [P.seedProposals, seedProps]])
    for (const e of res.errors) warnings.push(`${rel(file)}:${e.line}: ${e.reason}: "${e.text}"`);
  return {
    pairs, seeds, ratings: ratings.ratings, pairProps: pairProps.items, seedProps: seedProps.items,
    rejectedPairs, rejectedSeeds, warnings,
    get graph() { return this._g ??= buildGraph(pairs); },
  };
}
const printWarnings = S => { for (const w of S.warnings) console.log(`warning: ${w}`); };

let dictCache = null;
const dictionary = () => (dictCache ??= new Set(read(P.words).split('\n').map(w => w.trim())
  .filter(w => /^[A-Za-z]{3,5}$/.test(w)).map(w => w.toUpperCase())));

// ── args ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const [k, v] = a.slice(2).split('=');
    const flag = ['all', 'unrated', 'force', 'help'].includes(k);
    const val = v ?? (flag ? true : argv[++i]);
    if (val === undefined) die(`--${k} needs a value`);
    if (opt[k] !== undefined && !flag) opt[k] = [].concat(opt[k], val);
    else opt[k] = val;
  }
  return { pos, opt };
}
function die(msg) { console.error(`error: ${msg}`); process.exit(1); }
const int = (v, name, lo, hi) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) die(`--${name} must be a whole number from ${lo} to ${hi}`);
  return n;
};
const label = opt => cell(opt.model ?? 'claude-code').slice(0, 80) || 'claude-code';

// ── instructions shared by exports and tools/POOL.md ────────────────────────
const RUBRIC = `Familiarity, for an ordinary adult English speaker:
  5  everyone says or hears it all the time ("hot dog", "time out")
  4  common; nobody hesitates ("snake oil")
  3  known but a little niche
  2  many people would not get it
  1  very few people know it, or it is not really a phrase
Flags (zero or more, comma separated, no spaces):
  obscure       specialist or rare
  regional      mainly one country or region
  offensive     crude, a slur, or upsetting
  ambiguous     the two words do not clearly join into one phrase in a single obvious way
  brand         a trade name
  not_a_phrase  just two words next to each other`;

const PAIR_RULES = `A pair is an everyday two-word phrase or compound an ordinary adult says or reads
without thinking twice ("snake oil", "over board", "time out"). Reject anything merely
grammatical ("big dog"), obscure, technical, archaic, regional, slangy, a brand name,
crude, offensive or grim. No slurs, ever. Returning nothing is better than a weak pair.`;

// ── stats ───────────────────────────────────────────────────────────────────
function stats() {
  const S = load();
  printWarnings(S);
  const approved = new Set(S.pairs);
  const rated = S.pairs.filter(p => S.ratings.has(p));
  const dist = [0, 0, 0, 0, 0, 0], flagCount = Object.fromEntries(FLAGS.map(f => [f, 0]));
  for (const p of rated) { const r = S.ratings.get(p); dist[r.familiarity]++; r.flags.forEach(f => flagCount[f]++); }
  const stale = [...S.ratings.keys()].filter(p => !approved.has(p));
  const pct = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : '—');

  console.log('Word pool');
  console.log(`  approved pairs      ${S.pairs.length}`);
  console.log(`  approved seeds      ${S.seeds.length}  (${[3, 4, 5].map(n => `${S.seeds.filter(s => s.length === n).length}×${n}`).join(' ')})`);
  console.log(`  rejected            ${S.rejectedPairs.length} pairs, ${S.rejectedSeeds.length} seeds`);
  console.log(`  proposals           ${S.pairProps.size} pairs, ${S.seedProps.size} seeds waiting for review`);
  console.log('\nRatings');
  console.log(`  rated               ${rated.length} of ${S.pairs.length} approved pairs (${pct(rated.length, S.pairs.length)})`);
  console.log(`  familiarity         ${[5, 4, 3, 2, 1].map(n => `${n}: ${dist[n]}`).join('  ')}`);
  console.log(`  flags               ${FLAGS.map(f => `${f}: ${flagCount[f]}`).join('  ')}`);
  if (stale.length) console.log(`  stale               ${stale.length} rating(s) for pairs no longer approved (kept, ignored)`);

  const G = S.graph;
  const by = { 3: { seeds: 0, chains: 0, none: 0, thin: 0 }, 4: { seeds: 0, chains: 0, none: 0, thin: 0 }, 5: { seeds: 0, chains: 0, none: 0, thin: 0 } };
  const used = usedChains();
  let fiveUnused = 0, fiveSeedsUnused = 0, capped = 0;
  for (const s of S.seeds) {
    const list = chainsForSeed(G, s);
    if (list.length >= 2000) capped++;
    const b = by[s.length];
    b.seeds++; b.chains += list.length;
    if (!list.length) b.none++; else if (list.length < 2) b.thin++;
    if (s.length === 5) {
      const fresh = list.filter(c => !used.has(chainKey(c.words))).length;
      fiveUnused += fresh;
      if (fresh) fiveSeedsUnused++;
    }
  }
  console.log('\nChains from approved pairs');
  for (const n of [3, 4, 5]) {
    const b = by[n];
    console.log(`  ${n} words             ${String(b.chains).padStart(6)} chains over ${b.seeds} seeds  (${b.none} seeds with none, ${b.thin} with one)`);
  }
  if (capped) console.log(`  (${capped} seed(s) hit the 2,000-chain cap, so totals are a floor)`);
  const week = LONG_BY_WEEKDAY.reduce((a, b) => a + b, 0);
  const holes5 = usedHoles().filter(h => h.words.length === 5).length;
  console.log('\nFive-word supply');
  console.log(`  a week needs        ${week} five-word holes`);
  console.log(`  written puzzles     ${holes5} five-word holes in puzzles.json`);
  console.log(`  unused chains       ${fiveUnused} five-word chains not yet written or served, over ${fiveSeedsUnused} seeds`);
  console.log(`  ${`at ${week} a week`.padEnd(20)}about ${(fiveUnused / week).toFixed(1)} weeks, an upper bound: chains for one seed share words and links`);
  console.log(`  seed limit          a seed returns at most every 28 days, so ${fiveSeedsUnused} seeds give at most about ${(fiveSeedsUnused / 4).toFixed(1)} five-word holes a week`);
}

function usedHoles() {
  try { return JSON.parse(read(P.puzzles, '{"holes":[]}')).holes || []; } catch { return []; }
}
function usedChains() {
  return new Set(usedHoles().filter(h => Array.isArray(h.words)).map(h => chainKey(h.words.map(w => String(w).toUpperCase()))));
}

// ── rate ────────────────────────────────────────────────────────────────────
const RATE_MANIFEST = dir => join(dir, 'rate-manifest.json');

function rateExport(opt) {
  const S = load();
  printWarnings(S);
  const dir = opt.out ? resolve(String(opt.out)) : P.work;
  const batch = opt.batch == null ? 150 : int(opt.batch, 'batch', 1, 500);
  const limit = opt.limit == null ? Infinity : int(opt.limit, 'limit', 1, 100000);
  if (opt.all && opt.unrated) die('use --unrated or --all, not both');
  const day = today();
  const todo = S.pairs.filter(p => (opt.all ? S.ratings.get(p)?.rated !== day : !S.ratings.has(p))).slice(0, limit);
  mkdirSync(dir, { recursive: true });
  const outs = readdirSync(dir).filter(f => /^rate-\d+\.out\.tsv$/.test(f));
  if (outs.length && !opt.force) die(`${rel(dir)} still has ${outs.length} rating output file(s) (${outs.slice(0, 3).join(', ')}…). Import them, or delete them, or pass --force.`);
  for (const f of readdirSync(dir)) if (/^rate-(\d+\.txt|\d+\.out\.tsv|manifest\.json|instructions\.txt)$/.test(f)) rmSync(join(dir, f));
  if (!todo.length) { console.log(opt.all ? 'Every approved pair was rated today. Nothing to export.' : 'Every approved pair has a rating. Nothing to export.'); return; }
  const files = [];
  for (let i = 0; i < todo.length; i += batch) {
    const name = `rate-${String(files.length + 1).padStart(3, '0')}.txt`;
    write(join(dir, name), todo.slice(i, i + batch).join('\n') + '\n');
    files.push(name);
  }
  write(RATE_MANIFEST(dir), JSON.stringify({ at: new Date().toISOString(), mode: opt.all ? 'all' : 'unrated', phrases: todo, files }, null, 1) + '\n');
  const instructions = `Great Links: rate these pairs

Each rate-NNN.txt file in this folder lists two-word phrases ("pairs"), one per line.
Rate every phrase in a file and write the result next to it as rate-NNN.out.tsv
(same number). One line per phrase, tab separated, no header needed:

  phrase<TAB>familiarity<TAB>flags

Copy each phrase exactly. flags may be empty (leave the column blank) or a comma
list with no spaces. Rate every phrase; do not add phrases that are not in the file.
Example lines:

  hot dog\t5\t
  snake oil\t4\t
  bush league\t3\tregional
  cock fight\t2\toffensive,obscure

${RUBRIC}

The game: a player sees a seed word and fills one word per letter so that each
neighbouring pair of words forms a familiar phrase. Every link has to be something
an ordinary adult knows instantly; the weakest link spoils a puzzle.
`;
  write(join(dir, 'rate-instructions.txt'), instructions);
  console.log(`Exported ${todo.length} pair(s) to rate in ${files.length} batch file(s) under ${rel(dir)}/ (${files[0]}${files.length > 1 ? ` … ${files[files.length - 1]}` : ''}).`);
  console.log(`Instructions: ${rel(join(dir, 'rate-instructions.txt'))}\n`);
  console.log(instructions.split('\n').slice(2).join('\n'));
  console.log(`Then: node tools/pool.mjs rate import ${rel(dir)}/rate-*.out.tsv --model "<who rated, e.g. fable-5.2 via claude code>"`);
}

function rateImport(files, opt) {
  if (!files.length) die('give the rating file(s) to import, e.g. tools/.work/rate-*.out.tsv');
  const S = load();
  const dir = opt.out ? resolve(String(opt.out)) : P.work;
  const manifest = (() => { try { return JSON.parse(read(RATE_MANIFEST(dir))); } catch { return null; } })();
  if (!manifest?.phrases) die(`no export found (${rel(RATE_MANIFEST(dir))}). Run "node tools/pool.mjs rate export" first.`);
  const exported = new Set(manifest.phrases), approved = new Set(S.pairs);
  const model = label(opt), day = today();
  const got = new Map(), rejects = [];
  for (const f of files) {
    if (!existsSync(f)) { rejects.push({ where: f, reason: 'file not found' }); continue; }
    const { rows, errors } = parseTsv(read(f), ['phrase', 'familiarity', 'flags']);
    errors.forEach(e => rejects.push({ where: `${rel(f)}:${e.line}`, text: e.text, reason: e.reason }));
    for (const r of rows) {
      const where = `${rel(f)}:${r.line}`;
      const c = checkRating(r);
      if (c.error) { rejects.push({ where, text: r.phrase, reason: c.error }); continue; }
      if (!approved.has(c.phrase)) { rejects.push({ where, text: c.phrase, reason: 'not an approved pair' }); continue; }
      if (!exported.has(c.phrase)) { rejects.push({ where, text: c.phrase, reason: 'not in the exported set' }); continue; }
      got.set(c.phrase, { ...c, model, rated: day });
    }
  }
  for (const [p, r] of got) S.ratings.set(p, r);
  if (got.size) write(P.ratings, serialiseRatings(S.ratings));
  const d = new Date(manifest.at), since = Number.isNaN(d.getTime()) ? day
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const left = manifest.phrases.filter(p => approved.has(p) && !((S.ratings.get(p)?.rated || '') >= since));
  console.log(`Imported ${got.size} rating(s) into ${rel(P.ratings)} (model "${model}", rated ${day}).`);
  if (rejects.length) {
    console.log(`Rejected ${rejects.length} line(s):`);
    for (const r of rejects.slice(0, 50)) console.log(`  ${r.where}  ${r.text ? `"${r.text}"  ` : ''}${r.reason}`);
    if (rejects.length > 50) console.log(`  … and ${rejects.length - 50} more`);
  }
  console.log(left.length ? `${left.length} exported pair(s) still have no rating from this export (e.g. ${left.slice(0, 5).map(p => `"${p}"`).join(', ')}).` : 'Every exported pair is rated.');
  if (rejects.length) process.exitCode = 2;
}

// ── expand pairs ────────────────────────────────────────────────────────────
const knownPairs = S => new Set([...S.pairs, ...S.rejectedPairs, ...S.pairProps.keys()]);
const knownSeeds = S => new Set([...S.seeds, ...S.rejectedSeeds, ...S.seedProps.keys()]);

function expandPairsExport(opt) {
  const S = load();
  printWarnings(S);
  const G = S.graph, known = knownPairs(S);
  const limit = opt.limit == null ? 150 : int(opt.limit, 'limit', 1, 1000);
  const contexts = [];
  if (opt.word != null || opt.letter != null) {
    const word = normSeed(opt.word), letter = normSeed(opt.letter);
    if (!/^[A-Z]{2,10}$/.test(word)) die('--word must be 2 to 10 letters');
    if (!/^[A-Z]$/.test(letter)) die('--letter must be one letter');
    contexts.push({ type: 'word', word, letter });
  }
  let seeds = [].concat(opt.seed ?? []).map(normSeed);
  for (const s of seeds) if (!SEED_RE.test(s)) die(`"${s}" is not a seed (3 to 5 letters)`);
  if (!seeds.length && !contexts.length) {
    const n = opt.seeds == null ? 3 : int(opt.seeds, 'seeds', 1, 20);
    seeds = S.seeds.filter(s => s.length === 5).map(s => ({ s, c: chainsForSeed(G, s).length }))
      .sort((a, b) => a.c - b.c || (a.s < b.s ? -1 : 1)).map(x => x.s)
      .filter(s => nearMisses(G, s, { limit: 1, exclude: known }).length).slice(0, n);
  }
  for (const seed of seeds) {
    const misses = nearMisses(G, seed, { limit, exclude: known });
    const { lefts, rights } = openSlots(G, seed);
    contexts.push({ type: 'seed', seed, chains: chainsForSeed(G, seed).length, misses, lefts: [...lefts], rights: [...rights] });
  }
  const lines = [`Great Links: propose new pairs

${PAIR_RULES}

Write your proposals to tools/.work/expand-pairs.out.tsv, one per line, tab separated:

  phrase<TAB>why

phrase: two lowercase words separated by one space. why: a short note for the human
reviewer (how the phrase is used), 140 characters at most. Every proposal must fit one
of the sections below; anything else is thrown away on import. Do not propose a phrase
just because it fits: only real, common ones.
`];
  for (const c of contexts) {
    if (c.type === 'word') {
      lines.push(`── Phrases "${c.word.toLowerCase()} x", where x is one word starting with "${c.letter.toLowerCase()}"\n`);
      continue;
    }
    const n = c.seed.length;
    lines.push(`── Seed ${c.seed} (${c.chains} chain${c.chains === 1 ? '' : 's'} today). A chain needs ${n} words starting ${c.seed.split('').join(', ')}.\n`);
    lines.push(`Near misses: each would complete chains for ${c.seed} if approved (number = chains it unlocks). Pick only the real, common phrases:`);
    lines.push(c.misses.length ? c.misses.map(m => `  ${m.phrase} (${m.unlocks})`).join('\n') : '  (none)');
    lines.push(`\nOpen slots: you may also propose phrases of exactly these shapes:`);
    lines.push(`  A) "<one of these words> <a new word starting with ${c.seed[n - 1].toLowerCase()}>": ${c.lefts.map(([w]) => w.toLowerCase()).join(', ') || '(none)'}`);
    lines.push(`  B) "<a new word starting with ${c.seed[0].toLowerCase()}> <one of these words>": ${c.rights.map(([w]) => w.toLowerCase()).join(', ') || '(none)'}\n`);
  }
  lines.push('Then: node tools/pool.mjs expand pairs import tools/.work/expand-pairs.out.tsv --model "<who proposed>"');
  const text = lines.join('\n') + '\n';
  write(join(P.work, 'expand-pairs.txt'), text);
  write(join(P.work, 'expand-pairs.json'), JSON.stringify({ at: new Date().toISOString(), contexts }, null, 1) + '\n');
  console.log(`Exported ${contexts.length} context(s) to ${rel(join(P.work, 'expand-pairs.txt'))}: ${contexts.map(c => (c.type === 'word' ? `${c.word}+${c.letter}` : `${c.seed} (${c.misses.length} near misses)`)).join(', ')}.\n`);
  console.log(text);
}

function expandPairsImport(file, opt) {
  if (!file) die('give the proposals file, e.g. tools/.work/expand-pairs.out.tsv');
  if (!existsSync(file)) die(`${file} not found`);
  const S = load();
  const ctx = (() => { try { return JSON.parse(read(join(P.work, 'expand-pairs.json'))); } catch { return null; } })();
  if (!ctx?.contexts) die('no export found (tools/.work/expand-pairs.json). Run "node tools/pool.mjs expand pairs export" first.');
  const G = S.graph, known = knownPairs(S), model = label(opt), day = today();
  const { rows, errors } = parseTsv(read(file), ['phrase', 'why']);
  const rejects = errors.map(e => ({ where: `${rel(file)}:${e.line}`, text: e.text, reason: e.reason }));
  const added = [];
  for (const r of rows) {
    const c = checkPairProposal(r.phrase, ctx.contexts, { graph: G, known });
    if (c.error) { rejects.push({ where: `${rel(file)}:${r.line}`, text: c.phrase, reason: c.error }); continue; }
    const unlocks = unlocksWith(G, c.phrase, S.seeds);
    const item = { phrase: c.phrase, why: cell(r.why).slice(0, 140), unlocks, model, proposed: day };
    S.pairProps.set(c.phrase, item); known.add(c.phrase);
    added.push({ ...item, fit: c.fit });
  }
  if (added.length) write(P.pairProposals, serialiseProposals(S.pairProps, 'pairs'));
  console.log(`Added ${added.length} proposal(s) to ${rel(P.pairProposals)}.`);
  for (const a of added) console.log(`  ${a.phrase.padEnd(22)} unlocks ${String(a.unlocks).padStart(4)}  ${a.fit}${a.why ? `  · ${a.why}` : ''}`);
  if (rejects.length) {
    console.log(`Rejected ${rejects.length} line(s):`);
    for (const r of rejects.slice(0, 50)) console.log(`  ${r.where}  "${r.text}"  ${r.reason}`);
    process.exitCode = 2;
  }
  if (added.length) console.log('\nNext: node tools/pool.mjs review pairs');
}

// ── expand seeds ────────────────────────────────────────────────────────────
function expandSeedsExport(opt) {
  const S = load();
  printWarnings(S);
  const G = S.graph, known = knownSeeds(S), dict = dictionary();
  const length = opt.length == null ? null : int(opt.length, 'length', 3, 5);
  const limit = opt.limit == null ? 300 : int(opt.limit, 'limit', 1, 2000);
  const cands = [];
  for (const word of dict) {
    if ((length && word.length !== length) || known.has(word) || isPlainPlural(word, dict)) continue;
    const chains = fillable(G, word);
    if (chains >= 2) cands.push({ word, chains });
  }
  cands.sort((a, b) => b.chains - a.chains || (a.word < b.word ? -1 : 1));
  const top = cands.slice(0, limit);
  const text = `Great Links: choose new seeds

A seed is shown to every player as the puzzle's title, so it must be a well-known
everyday English word: something a ten-year-old would recognise. Prefer base words:
no plurals or verb endings (-S, -ED, -ING) unless that form is a common word in its
own right. No proper nouns, abbreviations, archaic or dialect words (words.txt is an
old dictionary full of them), crude or offensive words, slurs, words mostly used as
insults, and nothing grim. More chains is better, but only among words that pass.

Write your picks to tools/.work/expand-seeds.out.tsv, one per line, tab separated:

  word<TAB>why

why: a few words for the human reviewer. Choose only words from this list.

Candidates (${top.length} of ${cands.length}; word: chains the approved pairs can make, capped at 200):
${top.map(c => `  ${c.word}: ${c.chains}`).join('\n')}

Then: node tools/pool.mjs expand seeds import tools/.work/expand-seeds.out.tsv --model "<who chose>"
`;
  write(join(P.work, 'expand-seeds.txt'), text);
  console.log(`Exported ${top.length} candidate seed(s) to ${rel(join(P.work, 'expand-seeds.txt'))}.\n`);
  console.log(text);
}

function expandSeedsImport(file, opt) {
  if (!file) die('give the proposals file, e.g. tools/.work/expand-seeds.out.tsv');
  if (!existsSync(file)) die(`${file} not found`);
  const S = load();
  const G = S.graph, known = knownSeeds(S), dict = dictionary(), model = label(opt), day = today();
  const { rows, errors } = parseTsv(read(file), ['word', 'why']);
  const rejects = errors.map(e => ({ where: `${rel(file)}:${e.line}`, text: e.text, reason: e.reason }));
  const added = [];
  for (const r of rows) {
    const c = checkSeedProposal(r.word, { graph: G, dict, known });
    if (c.error) { rejects.push({ where: `${rel(file)}:${r.line}`, text: c.word, reason: c.error }); continue; }
    const item = { word: c.word, why: cell(r.why).slice(0, 140), chains: c.chains, model, proposed: day };
    S.seedProps.set(c.word, item); known.add(c.word);
    added.push(item);
  }
  if (added.length) write(P.seedProposals, serialiseProposals(S.seedProps, 'seeds'));
  console.log(`Added ${added.length} proposal(s) to ${rel(P.seedProposals)}.`);
  for (const a of added) console.log(`  ${a.word.padEnd(6)} ${String(a.chains).padStart(4)} chains${a.why ? `  · ${a.why}` : ''}`);
  if (rejects.length) {
    console.log(`Rejected ${rejects.length} line(s):`);
    for (const r of rejects.slice(0, 50)) console.log(`  ${r.where}  "${r.text}"  ${r.reason}`);
    process.exitCode = 2;
  }
  if (added.length) console.log('\nNext: node tools/pool.mjs review seeds');
}

// ── review / accept / reject ────────────────────────────────────────────────
function review(kind) {
  const S = load();
  printWarnings(S);
  const G = S.graph;
  if (kind !== 'seeds') {
    console.log(`Pair proposals (${S.pairProps.size})`);
    if (!S.pairProps.size) console.log('  none');
    const list = [...S.pairProps.values()].map(p => ({ ...p, now: unlocksWith(G, p.phrase, S.seeds) }))
      .sort((a, b) => b.now - a.now || (a.phrase < b.phrase ? -1 : 1));
    for (const p of list) console.log(`  ${p.phrase.padEnd(22)} unlocks ${String(p.now).padStart(4)} chain(s)  ${p.model || '?'} ${p.proposed || ''}${p.why ? `\n      ${p.why}` : ''}`);
  }
  if (kind !== 'pairs') {
    if (kind !== 'seeds') console.log('');
    console.log(`Seed proposals (${S.seedProps.size})`);
    if (!S.seedProps.size) console.log('  none');
    const list = [...S.seedProps.values()].map(s => ({ ...s, now: chainsForSeed(G, s.word).length }))
      .sort((a, b) => b.now - a.now || (a.word < b.word ? -1 : 1));
    for (const s of list) console.log(`  ${s.word.padEnd(6)} ${String(s.now).padStart(4)} chain(s)  ${s.model || '?'} ${s.proposed || ''}${s.why ? `\n      ${s.why}` : ''}`);
  }
  if (S.pairProps.size || S.seedProps.size) console.log('\nAccept with: node tools/pool.mjs accept "two words" WORD …   Reject with: node tools/pool.mjs reject …');
}

function move(action, items, opt) {
  const S = load();
  let pairs = [], seeds = [];
  if (opt.all) {
    const kind = items[0];
    if (kind && !['pairs', 'seeds'].includes(kind)) die('--all takes "pairs", "seeds" or nothing');
    if (kind !== 'seeds') pairs = [...S.pairProps.keys()];
    if (kind !== 'pairs') seeds = [...S.seedProps.keys()];
  } else {
    if (!items.length) die(`give the proposals to ${action}, or --all`);
    const missing = [];
    for (const raw of items) {
      if (/\s/.test(raw.trim())) { const p = normPhrase(raw); (S.pairProps.has(p) ? pairs : missing).push(p); }
      else { const w = normSeed(raw); (S.seedProps.has(w) ? seeds : missing).push(w); }
    }
    if (missing.length) die(`not in the proposals: ${missing.map(m => `"${m}"`).join(', ')}. Only proposals can be ${action}ed (see tools/POOL.md).`);
  }
  if (!pairs.length && !seeds.length) { console.log('No proposals to move.'); return; }
  if (pairs.length) {
    if (action === 'accept') write(P.pairs, addToList(read(P.pairs), pairs, 'pairs'));
    else write(P.pairsRejected, addToList(read(P.pairsRejected), pairs, 'pairs'));
    pairs.forEach(p => S.pairProps.delete(p));
    write(P.pairProposals, serialiseProposals(S.pairProps, 'pairs'));
  }
  if (seeds.length) {
    if (action === 'accept') write(P.seeds, addToList(read(P.seeds), seeds, 'seeds'));
    else write(P.seedsRejected, addToList(read(P.seedsRejected), seeds, 'seeds'));
    seeds.forEach(w => S.seedProps.delete(w));
    write(P.seedProposals, serialiseProposals(S.seedProps, 'seeds'));
  }
  const dest = action === 'accept' ? [rel(P.pairs), rel(P.seeds)] : [rel(P.pairsRejected), rel(P.seedsRejected)];
  if (pairs.length) console.log(`${action === 'accept' ? 'Accepted' : 'Rejected'} ${pairs.length} pair(s) into ${dest[0]}: ${pairs.join(', ')}`);
  if (seeds.length) console.log(`${action === 'accept' ? 'Accepted' : 'Rejected'} ${seeds.length} seed(s) into ${dest[1]}: ${seeds.join(', ')}`);
  if (action === 'accept' && pairs.length) console.log('New pairs have no rating yet: node tools/pool.mjs rate export');
}

// ── retire ──────────────────────────────────────────────────────────────────
function retire(items, opt) {
  const S = load();
  if (opt.file) items = [...items, ...read(String(opt.file)).split('\n').map(l => l.split('\t')[0].trim()).filter(Boolean)];
  if (!items.length) die('give the approved pairs to retire, e.g. retire "wind ow"');
  const approved = new Set(S.pairs);
  const gone = [...new Set(items.map(normPhrase))];
  const missing = gone.filter(p => !approved.has(p));
  if (missing.length) die(`not approved pairs: ${missing.map(m => `"${m}"`).join(', ')}`);
  const drop = new Set(gone);
  write(P.pairs, read(P.pairs).split('\n').filter(l => !drop.has(l.trim().toLowerCase())).join('\n'));
  write(P.pairsRejected, addToList(read(P.pairsRejected), gone, 'pairs'));
  console.log(`Retired ${gone.length} pair(s) into ${rel(P.pairsRejected)}: ${gone.join(', ')}`);
  const hit = usedHoles().filter(h => (h.links || []).some(l => drop.has(String(l).toLowerCase())));
  if (hit.length) {
    console.log(`\n${hit.length} written hole(s) in puzzles.json still use them:`);
    for (const h of hit) console.log(`  ${h.seed}: ${h.words.join(' ')}`);
  }
}

// ── main ────────────────────────────────────────────────────────────────────
const { pos, opt } = parseArgs(process.argv.slice(2));
const [cmd, sub, sub2, ...rest] = pos;
if (!cmd || opt.help || cmd === 'help') { console.log(USAGE); process.exit(0); }
switch (cmd) {
  case 'stats': stats(); break;
  case 'rate':
    if (sub === 'export') rateExport(opt);
    else if (sub === 'import') rateImport([sub2, ...rest].filter(Boolean), opt);
    else die('rate export | rate import <file…>');
    break;
  case 'expand':
    if (sub === 'pairs' && sub2 === 'export') expandPairsExport(opt);
    else if (sub === 'pairs' && sub2 === 'import') expandPairsImport(rest[0], opt);
    else if (sub === 'seeds' && sub2 === 'export') expandSeedsExport(opt);
    else if (sub === 'seeds' && sub2 === 'import') expandSeedsImport(rest[0], opt);
    else die('expand pairs|seeds export|import');
    break;
  case 'review':
    if (sub && !['pairs', 'seeds'].includes(sub)) die('review [pairs | seeds]');
    review(sub); break;
  case 'accept': case 'reject': move(cmd, [sub, sub2, ...rest].filter(Boolean), opt); break;
  case 'retire': retire([sub, sub2, ...rest].filter(Boolean), opt); break;
  case 'clean': rmSync(P.work, { recursive: true, force: true }); console.log(`Deleted ${rel(P.work)}.`); break;
  default: console.log(USAGE); die(`unknown command "${cmd}"`);
}
