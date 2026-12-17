// The AI author's worker: a Netlify background function (15-minute limit, the
// caller gets a 202 at once). The backroom's ai_start queues a job and pokes
// this with the shared BACKROOM_KEY; we run it and write the outcome back to
// ai_jobs. A job always ends done or error, whatever happens in between.
//
// The model only ever CHOOSES from lists the engine built from approved pairs,
// and everything it returns is re-checked by netlify/lib/ai-author.mjs. The word
// pool is curated in the repo (tools/POOL.md); no job here changes it.
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../lib/db.mjs';
import { secretEquals } from '../lib/staff.mjs';
import { loadEngine } from '../lib/pool.mjs';
import { LONG_BY_WEEKDAY, HOLES_PER_DAY } from '../lib/chain.mjs';
import {
  MODEL, SYSTEM, SCHEMA, EFFORT, tokensOf, costOf, weekdayOf,
  seedCandidates, seedChainsPrompt, puzzleCandidates, puzzlePrompt, courseCandidates, coursePrompt,
  validatePicks, validateCourse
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

/** Where the job is, for the Backroom's waiting state:
 *  {phase, label, step, steps, done?, total?}. Phases are stable ids; labels are
 *  plain sentences an editor reads. Progress is cosmetic, so failures are ignored. */
async function progress(sql, job, p) {
  const v = { phase: p.phase, label: p.label, step: p.step, steps: p.steps,
              ...(p.done != null ? { done: p.done } : {}), ...(p.total != null ? { total: p.total } : {}) };
  try { await sql`update ai_jobs set progress = ${JSON.stringify(v)}::jsonb where id = ${job.id}::bigint`; }
  catch (e) { /* progress is cosmetic */ }
}
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const effortOf = kind => EFFORT[kind] || 'medium';

// ── handlers: each returns the job's result ────────────────────────────────

async function seedChains(sql, job, input) {
  const steps = 3;
  await progress(sql, job, { phase: 'find', label: `Finding chains for ${input.seed} in the word pool`, step: 1, steps });
  const E = await loadEngine(sql);
  const candidates = seedCandidates(E.graph, E.ctx, input);
  const approvedSeed = E.seedStatus.get(input.seed) === 'approved';
  if (!candidates.length) return { seed: input.seed, approvedSeed, candidates: [], picks: [],
    note: input.includeUsed ? 'No chains for this seed in the approved pairs.' : 'No unused chains for this seed in the approved pairs.' };
  await progress(sql, job, { phase: 'read', label: `Opus is reading ${plural(candidates.length, 'chain')} for ${input.seed}`, step: 2, steps });
  const { data } = await callClaude(sql, job, { kind: 'seed_chains', system: SYSTEM.seed_chains, schema: SCHEMA.seed_chains,
    effort: effortOf('seed_chains'), messages: [{ role: 'user', content: seedChainsPrompt(input, candidates) }] });
  await progress(sql, job, { phase: 'check', label: 'Checking Opus’s picks against the word pool', step: 3, steps });
  const { picks, rejected } = validatePicks(data, candidates);
  if (!picks.length && rejected.length) throw new Friendly('The model did not return any chains from the list. Try again.');
  return { seed: input.seed, approvedSeed, candidates, picks, rejected };
}

async function generatePuzzle(sql, job, input) {
  const steps = 3;
  await progress(sql, job, { phase: 'find', label: 'Finding unused chains in the word pool', step: 1, steps });
  const E = await loadEngine(sql);
  const candidates = puzzleCandidates(E.graph, E.ctx, E.approvedSeeds, { length: input.length, today: todayET() });
  if (!candidates.length) throw new Friendly('There are no unused chains to choose from. Ask the puzzle team to grow the word pool.');
  await progress(sql, job, { phase: 'read', label: `Opus is reading ${plural(candidates.length, 'chain')} and picking the best`, step: 2, steps });
  const { data } = await callClaude(sql, job, { kind: 'generate_puzzle', system: SYSTEM.generate_puzzle, schema: SCHEMA.generate_puzzle,
    effort: effortOf('generate_puzzle'), messages: [{ role: 'user', content: puzzlePrompt(input, candidates) }] });
  await progress(sql, job, { phase: 'check', label: 'Checking Opus’s picks against the word pool', step: 3, steps });
  const { picks, rejected } = validatePicks(data, candidates, { max: input.count, uniqueSeeds: true });
  if (!picks.length) throw new Friendly('The model did not return any chains from the list. Try again.');
  return { candidates, picks, rejected };
}

async function generateCourse(sql, job, input) {
  const { date } = input;
  const steps = 3;
  await progress(sql, job, { phase: 'find', label: 'Finding unused chains for this day', step: 1, steps });
  const E = await loadEngine(sql);
  const quota = LONG_BY_WEEKDAY[weekdayOf(date)];
  const neighbours = await sql`
    select day::text as date, name, holes from schedule_days
    where day between ${addDays(date, -45)}::date and ${addDays(date, 45)}::date and day <> ${date}::date`;
  const candidates = courseCandidates(E.graph, E.ctx, { pool: E.poolChains, seeds: E.approvedSeeds, date });
  const five = candidates.filter(c => c.words.length === 5).length;
  if (five < quota || candidates.length - five < HOLES_PER_DAY - quota)
    throw new Friendly(`Not enough unused chains for this day (it needs ${quota} five-word holes). Ask the puzzle team to grow the word pool.`);
  await progress(sql, job, { phase: 'read', label: `Opus is reading ${plural(candidates.length, 'chain')} and drafting a course`, step: 2, steps });
  const messages = [{ role: 'user', content: coursePrompt(input, candidates, quota) }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, message } = await callClaude(sql, job, { kind: 'generate_course', system: SYSTEM.generate_course,
      schema: SCHEMA.generate_course, effort: effortOf('generate_course'), messages });
    await progress(sql, job, { phase: 'rules', label: 'Checking the course rules', step: 3, steps });
    const res = validateCourse(data, candidates, { date, quota, neighbours });
    if (!res.errors.length) {
      return { date, holes: res.holes.map(h => ({ seed: h.seed, words: h.words, links: h.links, source: h.source,
                 familiarity: h.familiarity, flags: h.flags })),
               names: res.names, why: res.why, warnings: res.warnings, attempts: attempt + 1 };
    }
    if (attempt === 0) {
      await progress(sql, job, { phase: 'retry', label: 'Fixing a clash and trying again', step: 2, steps });
      messages.push({ role: 'assistant', content: (message.content || []).filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text })) });
      messages.push({ role: 'user', content: `That course does not pass the checks:\n- ${res.errors.join('\n- ')}\nChoose again from the same list.` });
    } else {
      throw new Friendly(`The model could not build a valid course: ${res.errors[0]}`);
    }
  }
}

const HANDLERS = { seed_chains: seedChains, generate_puzzle: generatePuzzle, generate_course: generateCourse };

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
