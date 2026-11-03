// Public: the game's runtime config, read once per boot. Today that's only the
// GA4 Measurement ID the Backroom sets (Settings → Analytics) — no deploy needed.
// Cached five minutes at the edge; any failure means "no analytics".
import { db } from '../lib/db.mjs';

const GA4_RE = /^G-[A-Z0-9]{4,12}$/;
const reply = (body, status = 200, cache = 'public, max-age=300') =>
  Response.json(body, { status, headers: { 'cache-control': cache } });
const OFF = { ga4: null, ga4Debug: false };

export default async (req) => {
  if (req.method !== 'GET') return reply(OFF, 405, 'no-store');
  try {
    const rows = await db()`select value from org_settings where key = 'analytics'`;
    const a = (rows.length && rows[0].value) || {};
    const ga4 = GA4_RE.test(String(a.ga4 || '')) ? a.ga4 : null;
    return reply({ ga4, ga4Debug: !!(ga4 && a.ga4Debug) });
  } catch (err) {
    return reply(OFF, 200, 'no-store');   // the game treats this as "analytics off"
  }
};

export const config = { path: '/api/config' };
