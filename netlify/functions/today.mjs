// The safety net under the daily build. The game normally reads its courses
// from the page itself; if the page has none for today (a failed build, a tab
// left open across midnight, a draft that was never released), it asks here.
// Today's course is served from the schedule, and made on the spot from the
// rated word pool if it does not exist. Only ever today: never a future day.
import { db, json, oops, todayET } from '../lib/db.mjs';
import { dayOrMake } from '../lib/autopilot.mjs';

export default async (req) => {
  if (req.method !== 'GET') return json({ ok: false, error: 'GET only.' }, 405);
  const sql = db();
  try {
    const date = todayET();
    const day = await dayOrMake(sql, date);
    if (!day) return json({ ok: false, error: 'No course today.' }, 503);
    if (day.made) {
      try { await sql`insert into error_log (ref, op, message)
                      values (${'AUTO-' + date}, 'today:made', ${'No course was scheduled for ' + date + '; one was made from the word pool.'})`; }
      catch (e) { /* the log must never be the second failure */ }
    }
    return json({ ok: true, day: { date: day.date, name: day.name, holes: day.holes } });
  } catch (err) {
    return oops(sql, 'today', err);
  }
};

export const config = { path: '/api/today' };
