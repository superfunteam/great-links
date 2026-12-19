// Autopilot's two jobs outside the build: reporting whether the calendar is
// safe (the dashboard card and /api/health), and making today's course on the
// spot if every other step failed to schedule one (/api/today).
import { SCHEDULE } from './scheduledata.mjs';
import { PAIRS_TEXT, SEEDS_TEXT, RATINGS_TEXT } from './pairsdata.mjs';
import { parsePairs, parseSeeds, parseRatings } from './pool-files.mjs';
import { autoSupply, emergencyDay } from './autofill.mjs';
import { NAME_COOLDOWN } from './chain.mjs';

const addDays = (date, n) => {
  const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Is the calendar safe? Today and tomorrow exist, how far ahead the schedule
 *  runs, how many drafts wait for review, and when the site last built. */
export async function autopilotOf(sql, today) {
  let row;
  try {
    [row] = await sql`
      select count(*) filter (where day = ${today}::date)::int as has_today,
             count(*) filter (where day = ${addDays(today, 1)}::date)::int as has_tomorrow,
             (max(day) - ${today}::date)::int as days_ahead,
             count(*) filter (where draft and day > ${addDays(today, 1)}::date)::int as drafts_held,
             min(day) filter (where draft and day > ${addDays(today, 1)}::date)::text as next_draft
      from schedule_days where day >= ${today}::date`;
  } catch (e) {
    // the draft column arrives with a migration; until it has run, report without it
    [row] = await sql`
      select count(*) filter (where day = ${today}::date)::int as has_today,
             count(*) filter (where day = ${addDays(today, 1)}::date)::int as has_tomorrow,
             (max(day) - ${today}::date)::int as days_ahead, 0 as drafts_held, null as next_draft
      from schedule_days where day >= ${today}::date`;
  }
  const builtAt = SCHEDULE.builtAt || null;
  const buildAgeHours = builtAt ? +((Date.now() - Date.parse(builtAt)) / 3600000).toFixed(1) : null;
  const problems = [];
  if (!row.has_today) problems.push('There is no course scheduled for today.');
  if (!row.has_tomorrow) problems.push('There is no course scheduled for tomorrow.');
  if ((row.days_ahead ?? 0) < 7) problems.push(`The schedule only reaches ${row.days_ahead ?? 0} day(s) ahead.`);
  if (buildAgeHours != null && buildAgeHours > 36)
    problems.push(`The site last built ${Math.round(buildAgeHours)} hours ago; the daily build may be failing.`);
  return { ok: !problems.length, problems, hasToday: !!row.has_today, hasTomorrow: !!row.has_tomorrow,
           daysAhead: row.days_ahead ?? 0, draftsHeld: row.drafts_held, nextDraft: row.next_draft,
           builtAt, buildAgeHours };
}

const publicDay = (date, row) => ({ date, name: row.name,
  holes: (row.holes || []).map(h => ({ seed: h.seed, words: h.words, links: h.links, ...(h.alts ? { alts: h.alts } : {}) })) });

/** The course for `date` (today), whatever state it is in. If no row exists,
 *  one is made from the rated word pool and saved, so every player who asks
 *  gets the same course and later builds keep it. Returns {date, name, holes,
 *  made} or null if even that failed. */
export async function dayOrMake(sql, date) {
  const find = () => sql`select name, holes from schedule_days where day = ${date}::date`;
  let rows = await find();
  if (rows.length) return { ...publicDay(date, rows[0]), made: false };
  const [all, near] = await Promise.all([
    sql`select holes from schedule_days`,
    sql`select day::text as date, name, holes from schedule_days
        where day between ${addDays(date, -NAME_COOLDOWN)}::date and ${addDays(date, NAME_COOLDOWN)}::date`,
  ]);
  const used = new Set();
  all.forEach(r => (r.holes || []).forEach(h => used.add((h.words || []).join(' '))));
  (SCHEDULE.leftovers || []).forEach(h => used.add(h.words.join(' ')));
  const supply = autoSupply({ pairs: parsePairs(PAIRS_TEXT), seeds: parseSeeds(SEEDS_TEXT),
    ratings: parseRatings(RATINGS_TEXT ?? '').ratings, used });
  const day = emergencyDay({ date, supply, others: near, names: SCHEDULE.courseNames || [] });
  if (!day) return null;
  await sql`
    insert into schedule_days (day, name, holes)
    values (${date}::date, ${day.name}, ${JSON.stringify(day.holes)}::jsonb)
    on conflict (day) do nothing`;
  rows = await find();                       // whoever won the race, everyone reads the same row
  return rows.length ? { ...publicDay(date, rows[0]), made: true } : null;
}
