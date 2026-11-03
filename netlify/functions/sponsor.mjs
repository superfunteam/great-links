// Public: who sponsors a day's puzzle, read by the game's home screen. Future
// days stay hidden, like nods. Any failure is simply "no sponsor".
import { db, todayET } from '../lib/db.mjs';
import { validDate, sponsorFor } from '../lib/sponsors.mjs';

const reply = (body, status = 200, cache = 'public, max-age=300') =>
  Response.json(body, { status, headers: { 'cache-control': cache } });

export default async (req) => {
  if (req.method !== 'GET') return reply({ sponsor: null }, 405, 'no-store');
  const day = new URL(req.url).searchParams.get('day') || '';
  if (!validDate(day)) return reply({ sponsor: null }, 400, 'no-store');
  if (day > todayET()) return reply({ sponsor: null }, 200, 'no-store');
  try {
    const s = await sponsorFor(db(), day);
    return reply({ sponsor: s ? { id: s.id, name: s.name, url: s.url, logoUrl: s.logoUrl } : null });
  } catch (err) {
    return reply({ sponsor: null }, 200, 'no-store');
  }
};

export const config = { path: '/api/sponsor' };
