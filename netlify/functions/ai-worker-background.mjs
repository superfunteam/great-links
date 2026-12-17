// The AI author's worker: a Netlify background function (15-minute limit, the
// caller gets a 202 at once). The backroom's ai_start queues a job and pokes
// this with the shared BACKROOM_KEY; we run it and write the outcome back to
// ai_jobs. A job always ends done or error, whatever happens in between.
//
// The model only ever CHOOSES from lists the engine built from approved pairs,
// and everything it returns is re-checked by netlify/lib/ai-author.mjs.
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../lib/db.mjs';
import { secretEquals } from '../lib/staff.mjs';
import { loadEngine, ensurePool } from '../lib/pool.mjs';
import { DICT_TEXT } from '../lib/dictdata.mjs';
import { fillable, chainKey } from '../lib/engine.mjs';
import { LONG_BY_WEEKDAY, HOLES_PER_DAY } from '../lib/chain.mjs';
import {
  MODEL, SYSTEM, SCHEMA, EFFORT, RATE_BATCH, tokensOf, costOf, weekdayOf,
  seedCandidates, seedChainsPrompt, puzzleCandidates, puzzlePrompt, courseCandidates, coursePrompt,
  pairContext, suggestPrompt, ratePrompt, scoutPrompt,
  validatePicks, validateCourse, validateSuggest, validateRatings, validateScout, unlocksFor, isPlainPlural
} from '../lib/ai-author.mjs';

/** An error whose message is safe and useful to show an editor. */
class Friendly extends Error {}

const todayET = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (date, n) => {
  const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function friendlyApiError(e) {
  const status = Number(e?.status) || 0;
  if (status === 401 || status === 403 || /authentication method|api.?key/i.test(String(e?.message || ''))) return 'The AI service is not set up on this site.';
  if (status === 429) return 'The AI service is busy right now. Try again in a minute.';
  if (status === 529 || status >= 500) return 'The AI service is having trouble right now. Try again shortly.';
  if (status === 400 || status === 413) return 'The AI service did not accept this request.';
  if (/connect|fetch|network|ECONN|ETIMEDOUT|timed? ?out/i.test(String(e?.message || e))) return 'Could not reach the AI service. Try again shortly.';
  return 'The AI service returned an error. Try again shortly.';
}

let client;
/** The one door to Anthropic: every request is timed, priced and logged to
 *  ai_calls (failures and refusals included), and its usage added to the job.
 *  Returns {data, message}: data is the parsed JSON output. */
async function callClaude(sql, job, { kind, system, messages, schema, effort, maxTokens = 32000 }) {
  client ??= new Anthropic();
  const started = Date.now();
  let message = null, err = null, stream = null;
  try {
    stream = client.messages.stream({
      model: MODEL,
      max_tokens: maxTokens,
      thinking: { type: 'adaptive' },
      output_config: { effort, format: { type: 'json_schema', schema } },
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages,
    });
    message = await stream.finalMessage();
  } catch (e) { err = e; }
  const ms = Date.now() - started;
  // Netlify bills only requests that end successfully: a thrown (HTTP-level)
  // failure costs 0; a 200 is billed from its usage whatever the stop_reason.
  const usage = err ? null : message?.usage || null;
  const model = message?.model || MODEL;
  const t = tokensOf(usage), c = costOf(model, usage);
  const stop = message?.stop_reason || null;
  const headers = (err ? err.headers : stream?.response?.headers) || null;
  const hdr = name => { try { return (headers?.get ? headers.get(name) : headers?.[name]) || null; } catch { return null; } };
  const requestId = (err ? err.requestID : stream?.request_id) || hdr('request-id');
  const nfRequestId = hdr('x-nf-request-id');
  let error = null;
  if (err) error = `${err?.status || ''} ${String(err?.message || err)}`.trim().slice(0, 500);
  else if (stop === 'refusal') error = 'refusal';
  else if (stop === 'max_tokens') error = 'max_tokens';
  try {
    await sql`
      insert into ai_calls (job_id, kind, model, staff_id, input_tokens, output_tokens, cache_read_tokens,
                            cache_write_tokens, ms, stop_reason, ok, error, request_id, nf_request_id, cost_usd, credits)
      values (${job.id}::bigint, ${kind}, ${model}, ${job.created_by ?? null}::bigint,
              ${t.inputTokens}, ${t.outputTokens}, ${t.cacheReadTokens}, ${t.cacheWriteTokens}, ${ms},
              ${stop}, ${!error}, ${error}, ${requestId}, ${nfRequestId}, ${c.costUsd}, ${c.credits})`;
  } catch (e) { /* the log must never be the second failure */ }
  const u = job.usage;
  u.calls++; u.ms += ms; u.inputTokens += t.inputTokens; u.outputTokens += t.outputTokens;
  u.cacheReadTokens += t.cacheReadTokens; u.cacheWriteTokens += t.cacheWriteTokens;
  u.costUsd = Math.round((u.costUsd + c.costUsd) * 1e6) / 1e6;
  u.credits = Math.round((u.credits + c.credits) * 1e4) / 1e4;
  if (!c.priced) u.unpriced = true;

  if (err) throw new Friendly(friendlyApiError(err));
  if (stop === 'refusal') throw new Friendly('The model declined this request.');
  if (stop === 'max_tokens') throw new Friendly('The model ran out of room before it finished. Try a smaller request.');
  const text = (message.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  try { return { data: JSON.parse(text), message }; }
  catch { throw new Friendly('The model sent back something we could not read. Try again.'); }
}

async function progress(sql, job, done, total, label) {
  try { await sql`update ai_jobs set progress = ${JSON.stringify({ done, total, label })}::jsonb where id = ${job.id}::bigint`; }
  catch (e) { /* progress is cosmetic */ }
}

const effortOf = kind => EFFORT[kind] || 'medium';

// ── handlers: each returns the job's result ────────────────────────────────

async function seedChains(sql, job, input) {
  const E = await loadEngine(sql);
  const candidates = seedCandidates(E.graph, E.ctx, input);
  const approvedSeed = E.seedStatus.get(input.seed) === 'approved';
  if (!candidates.length) return { seed: input.seed, approvedSeed, candidates: [], picks: [],
    note: input.includeUsed ? 'No chains for this seed in the approved pairs.' : 'No unused chains for this seed in the approved pairs.' };
  await progress(sql, job, 0, 1, `Opus is reading ${candidates.length} chains for ${input.seed}`);
  const { data } = await callClaude(sql, job, { kind: 'seed_chains', system: SYSTEM.seed_chains, schema: SCHEMA.seed_chains,
    effort: effortOf('seed_chains'), messages: [{ role: 'user', content: seedChainsPrompt(input, candidates) }] });
  const { picks, rejected } = validatePicks(data, candidates);
  if (!picks.length && rejected.length) throw new Friendly('The model did not return any chains from the list. Try again.');
  return { seed: input.seed, approvedSeed, candidates, picks, rejected };
}

async function generatePuzzle(sql, job, input) {
  const E = await loadEngine(sql);
  const candidates = puzzleCandidates(E.graph, E.ctx, E.approvedSeeds, { length: input.length, today: todayET() });
  if (!candidates.length) throw new Friendly('There are no unused chains to choose from. Grow the pool first.');
  await progress(sql, job, 0, 1, `Opus is reading ${candidates.length} chains`);
  const { data } = await callClaude(sql, job, { kind: 'generate_puzzle', system: SYSTEM.generate_puzzle, schema: SCHEMA.generate_puzzle,
    effort: effortOf('generate_puzzle'), messages: [{ role: 'user', content: puzzlePrompt(input, candidates) }] });
  const { picks, rejected } = validatePicks(data, candidates, { max: input.count, uniqueSeeds: true });
  if (!picks.length) throw new Friendly('The model did not return any chains from the list. Try again.');
  return { candidates, picks, rejected };
}

async function generateCourse(sql, job, input) {
  const { date } = input;
  const E = await loadEngine(sql);
  const quota = LONG_BY_WEEKDAY[weekdayOf(date)];
  const neighbours = await sql`
    select day::text as date, name, holes from schedule_days
    where day between ${addDays(date, -45)}::date and ${addDays(date, 45)}::date and day <> ${date}::date`;
  const candidates = courseCandidates(E.graph, E.ctx, { pool: E.poolChains, seeds: E.approvedSeeds, date });
  const five = candidates.filter(c => c.words.length === 5).length;
  if (five < quota || candidates.length - five < HOLES_PER_DAY - quota)
    throw new Friendly(`Not enough unused chains for this day (it needs ${quota} five-word holes). Grow the pool first.`);
  await progress(sql, job, 0, 1, `Opus is reading ${candidates.length} chains`);
  const messages = [{ role: 'user', content: coursePrompt(input, candidates, quota) }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, message } = await callClaude(sql, job, { kind: 'generate_course', system: SYSTEM.generate_course,
      schema: SCHEMA.generate_course, effort: effortOf('generate_course'), messages });
    const res = validateCourse(data, candidates, { date, quota, neighbours });
    if (!res.errors.length) {
      return { date, holes: res.holes.map(h => ({ seed: h.seed, words: h.words, links: h.links, source: h.source,
                 familiarity: h.familiarity, flags: h.flags })),
               names: res.names, why: res.why, warnings: res.warnings, attempts: attempt + 1 };
    }
    if (attempt === 0) {
      await progress(sql, job, 0, 1, 'Opus is fixing its first attempt');
      messages.push({ role: 'assistant', content: (message.content || []).filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text })) });
      messages.push({ role: 'user', content: `That course does not pass the checks:\n- ${res.errors.join('\n- ')}\nChoose again from the same list.` });
    } else {
      throw new Friendly(`The model could not build a valid course: ${res.errors[0]}`);
    }
  }
}

async function suggestPairs(sql, job, input) {
  const E = await loadEngine(sql);
  const existing = new Set(E.pairs.map(p => p.phrase));
  const pc = input.seed ? pairContext(E.graph, input.seed, existing) : null;
  await progress(sql, job, 0, 1, input.seed
    ? `Opus is reading ${pc.misses.length} possible pairs for ${input.seed}`
    : `Opus is thinking of pairs for ${input.word}`);
  const { data } = await callClaude(sql, job, { kind: 'suggest_pairs', system: SYSTEM.suggest_pairs, schema: SCHEMA.suggest_pairs,
    effort: effortOf('suggest_pairs'), messages: [{ role: 'user', content: suggestPrompt(input, pc) }] });
  const { items, skipped } = validateSuggest(data, input, pc, { graph: E.graph, existing });
  const added = [];
  for (const it of items) {
    const unlocks = it.unlocks ?? unlocksFor(E.graph, it.phrase, E.approvedSeeds);
    const rows = await sql`
      insert into pool_pairs (phrase, status, source, note, proposed_by)
      values (${it.phrase}, 'pending', 'ai', ${it.why || null}, ${job.created_by ?? null}::bigint)
      on conflict (phrase) do nothing returning phrase`;
    if (rows.length) added.push({ phrase: it.phrase, why: it.why, unlocks, kind: it.kind });
    else skipped.push({ phrase: it.phrase, reason: 'already in the pool' });
  }
  return { seed: input.seed || null, word: input.word || null, letter: input.letter || null, added, skipped };
}

async function ratePairs(sql, job, input) {
  await ensurePool(sql);
  const rows = input.phrases
    ? await sql`select phrase from pool_pairs
                where phrase in (select jsonb_array_elements_text(${JSON.stringify(input.phrases)}::jsonb)) order by phrase`
    : await sql`select phrase from pool_pairs where status = 'approved' and familiarity is null
                order by phrase limit ${input.limit}::int`;
  const list = rows.map(r => r.phrase);
  if (!list.length) return { requested: 0, rated: 0, missing: [], note: 'Every approved pair is already rated.' };
  const batches = [];
  for (let i = 0; i < list.length; i += RATE_BATCH) batches.push(list.slice(i, i + RATE_BATCH));
  let rated = 0, stoppedEarly = null;
  const missing = [];
  for (let b = 0; b < batches.length; b++) {
    await progress(sql, job, rated, list.length, `Opus is rating pairs (${rated} of ${list.length} rated)`);
    let res;
    try {
      const rate = async list => validateRatings((await callClaude(sql, job, { kind: 'rate_pairs', system: SYSTEM.rate_pairs,
        schema: SCHEMA.rate_pairs, effort: effortOf('rate_pairs'), maxTokens: 24000,
        messages: [{ role: 'user', content: ratePrompt(list) }] })).data, list);
      res = await rate(batches[b]);
      // the model sometimes stops short: ask once more for just the ones it skipped
      if (res.missing.length) {
        try {
          const again = await rate(res.missing);
          res = { ratings: [...res.ratings, ...again.ratings], missing: again.missing };
        } catch (e) { if (!res.ratings.length) throw e; }   // keep what the first call gave
      }
    } catch (e) {
      if (b === 0 && !rated) throw e;              // nothing saved yet: the whole job failed
      stoppedEarly = e instanceof Friendly ? e.message : 'Something went wrong part way through.';
      break;
    }
    if (res.ratings.length) {
      await sql`
        update pool_pairs p set familiarity = (x->>'familiarity')::smallint,
          flags = array(select jsonb_array_elements_text(x->'flags')), rated_at = now()
        from jsonb_array_elements(${JSON.stringify(res.ratings)}::jsonb) x
        where p.phrase = x->>'phrase'`;
    }
    rated += res.ratings.length;
    missing.push(...res.missing);
  }
  await progress(sql, job, rated, list.length, `${rated} of ${list.length} rated`);
  return { requested: list.length, rated, missing: missing.slice(0, 100), missingCount: missing.length,
           ...(stoppedEarly ? { stoppedEarly } : {}) };
}

async function scoutSeeds(sql, job, input) {
  const E = await loadEngine(sql);
  const skip = new Set([...E.ctx.served.keys(), ...E.ctx.inPool]);
  const cands = [];
  const dict = new Set(DICT_TEXT.split('\n'));
  for (const word of dict) {
    if (!word || (input.length && word.length !== input.length) || E.seedStatus.has(word) || isPlainPlural(word, dict)) continue;
    const chains = fillable(E.graph, word, { skip });
    if (chains >= 2) cands.push({ word, chains });
  }
  cands.sort((a, b) => b.chains - a.chains || (a.word < b.word ? -1 : 1));
  const top = cands.slice(0, 300);
  if (!top.length) return { added: [], skipped: [], note: 'No new words can make two or more unused chains yet.' };
  await progress(sql, job, 0, 1, `Opus is reading ${top.length} candidate seeds`);
  const { data } = await callClaude(sql, job, { kind: 'scout_seeds', system: SYSTEM.scout_seeds, schema: SCHEMA.scout_seeds,
    effort: effortOf('scout_seeds'), messages: [{ role: 'user', content: scoutPrompt(input, top) }] });
  const picks = validateScout(data, top, { limit: input.limit });
  const added = [], skipped = [];
  for (const p of picks) {
    const rows = await sql`
      insert into pool_seeds (word, status, source, note, proposed_by)
      values (${p.word}, 'pending', 'ai', ${p.why || null}, ${job.created_by ?? null}::bigint)
      on conflict (word) do nothing returning word`;
    (rows.length ? added : skipped).push(p);
  }
  return { added, skipped: skipped.map(p => p.word) };
}

const HANDLERS = { seed_chains: seedChains, generate_puzzle: generatePuzzle, generate_course: generateCourse,
                   suggest_pairs: suggestPairs, rate_pairs: ratePairs, scout_seeds: scoutSeeds };

/** Run one queued job to completion. Exported for local scripts. */
export async function runJob(sql, jobId) {
  const [job] = await sql`
    update ai_jobs set status = 'running', started_at = now(), progress = null
    where id = ${jobId}::bigint and status = 'queued'
    returning id, kind, input, created_by`;
  if (!job) return null;                                     // already taken, or gone
  job.id = Number(job.id);
  job.created_by = job.created_by == null ? null : Number(job.created_by);
  job.usage = { model: MODEL, calls: 0, ms: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
                cacheWriteTokens: 0, costUsd: 0, credits: 0 };
  let status = 'done', result = null, error = null;
  try {
    const handler = HANDLERS[job.kind];
    if (!handler) throw new Friendly('Unknown AI job.');
    result = await handler(sql, job, job.input || {});
  } catch (e) {
    status = 'error';
    if (e instanceof Friendly) error = e.message;
    else {
      error = 'Something went wrong while the AI was working. Try again.';
      try {
        await sql`insert into error_log (ref, op, message)
                  values (${'AI-' + job.id}, ${'ai:' + job.kind}, ${String(e?.stack || e?.message || e).slice(0, 500)})`;
      } catch (x) { /* swallow */ }
    }
  }
  try {
    await sql`
      update ai_jobs set status = ${status}, result = ${result == null ? null : JSON.stringify(result)}::jsonb,
        error = ${error}, usage = ${JSON.stringify(job.usage)}::jsonb, finished_at = now()
      where id = ${job.id}::bigint`;
  } catch (e) {
    // e.g. a result too big to store: still end the job
    await sql`update ai_jobs set status = 'error', error = 'The result could not be saved. Try a smaller request.',
                usage = ${JSON.stringify(job.usage)}::jsonb, finished_at = now() where id = ${job.id}::bigint`.catch(() => {});
  }
  return { status, error };
}

export default async (req) => {
  const key = process.env.BACKROOM_KEY;
  if (req.method !== 'POST' || !key || !secretEquals(req.headers.get('x-ai-key') || '', key))
    return new Response('Not authorised.', { status: 401 });
  let body = null;
  try { body = await req.json(); } catch { /* fall through */ }
  const jobId = Number(body?.jobId);
  if (!Number.isSafeInteger(jobId) || jobId <= 0) return new Response('No job.', { status: 400 });
  await runJob(db(), jobId);
  return new Response('ok');
};
