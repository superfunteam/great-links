// One address an uptime monitor can watch. 200 means the database answers and
// the calendar is safe: today and tomorrow have courses, the schedule reaches a
// week ahead, and the site has built in the last day and a half. Anything else
// is a 503 with the reasons, so the monitor alerts before players notice.
import { getDatabase } from '@netlify/database';
import { todayET } from '../lib/db.mjs';
import { autopilotOf } from '../lib/autopilot.mjs';

export default async () => {
  const headers = { 'cache-control': 'no-store' };
  try {
    const { sql } = getDatabase();
    const a = await autopilotOf(sql, todayET());
    return Response.json({ ok: a.ok, problems: a.problems, today: a.hasToday, tomorrow: a.hasTomorrow,
      daysAhead: a.daysAhead, draftsHeld: a.draftsHeld, builtAt: a.builtAt }, { status: a.ok ? 200 : 503, headers });
  } catch (err) {
    return Response.json({ ok: false, problems: ['The database did not answer.'] }, { status: 503, headers });
  }
};

export const config = { path: '/api/health' };
