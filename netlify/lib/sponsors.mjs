// Sponsorships: who is placed on which puzzle day, decided in exactly one place
// for both the backroom and the public game, plus the logo validation every
// upload passes before it is stored. Pure helpers are exported for the smoke test.
import { Buffer } from 'node:buffer';
import { DATE_RE } from './db.mjs';
import { daysBetween } from './chain.mjs';

export const LOGO_MAX_CHARS = 200000;          // the whole data URL, matches the DB check
export const LOGO_MAX_BYTES = 150 * 1024;      // decoded payload, matches the backroom upload limit
export const MAX_SPAN = 366;                   // end_day - start_day, matches the DB check
export const SPONSOR_KINDS = ['sponsor_view', 'sponsor_click'];

export const addDays = (date, n) => {
  const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const validDate = v => DATE_RE.test(String(v || '')) && !Number.isNaN(Date.parse(v + 'T12:00:00Z'))
  && new Date(v + 'T12:00:00Z').toISOString().slice(0, 10) === v;
export const logoUrl = (id, v) => `/api/sponsor-logo?id=${Number(id)}&v=${Number(v) || 1}`;
export const statusOf = (p, today) => p.startDay > today ? 'upcoming' : p.endDay < today ? 'ended' : 'active';

const clean = (v, max) => String(v ?? '').normalize('NFKC').replace(/[\u0000-\u001F\u007F<>]/g, '')
  .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
export const cleanSponsorName = v => clean(v, 80) || null;
export const cleanNote = v => clean(v, 200) || null;

/** null for "no link", false for a bad link, else the link. */
export function checkSponsorUrl(v) {
  if (v == null || String(v).trim() === '') return null;
  const url = String(v).trim();
  let ok = url.startsWith('https://') && url.length <= 600 && !/\s/.test(url);
  if (ok) { try { ok = new URL(url).protocol === 'https:'; } catch { ok = false; } }
  return ok ? url : false;
}

/* ── the resolution rule ───────────────────────────────────────────────────
   For a date, the active sponsorship is the one whose range contains it with
   the SHORTEST span (a single-puzzle buy beats a month package); ties go to the
   most recently created. Archived sponsors never resolve. Reports (includeArchived)
   still credit an archived sponsor for days before its archive date, the days the
   game actually showed it. The order is the same
   on every date, so between two placements the winner is fixed. */

const ms = v => (v instanceof Date ? v.getTime() : v == null ? 0 : typeof v === 'number' ? v : Date.parse(v) || 0);

/** True when placement a outranks placement b. */
export function beats(a, b) {
  const sa = daysBetween(a.startDay, a.endDay), sb = daysBetween(b.startDay, b.endDay);
  if (sa !== sb) return sa < sb;
  const ca = ms(a.createdAt), cb = ms(b.createdAt);
  if (ca !== cb) return ca > cb;
  return Number(a.id) > Number(b.id);
}

/** Whether a placement can resolve on a date: live, or (for reports) archived only after that date. */
const eligible = (p, date, includeArchived) =>
  !p.archived || (includeArchived && !!p.archivedDay && date < p.archivedDay);

/** The winning placement for one date, or null. */
export function pickWinner(placements, date, { includeArchived = false } = {}) {
  let best = null;
  for (const p of placements) {
    if (!eligible(p, date, includeArchived) || p.startDay > date || p.endDay < date) continue;
    if (!best || beats(p, best)) best = p;
  }
  return best;
}

/** Map of date → winning placement over [from, to], walking each placement's own days. */
export function winnersByDay(placements, from, to, { includeArchived = false } = {}) {
  const out = new Map();
  for (const p of placements) {
    if (p.archived && !includeArchived) continue;
    const a = p.startDay > from ? p.startDay : from, b = p.endDay < to ? p.endDay : to;
    for (let d = a; d <= b; d = addDays(d, 1)) {
      if (!eligible(p, d, includeArchived)) break;   // days only grow, so the rest are past the archive
      const cur = out.get(d);
      if (!cur || beats(p, cur)) out.set(d, p);
    }
  }
  return out;
}

/** Days two placements share (0 when they don't touch). */
export function sharedDays(a, b) {
  const s = a.startDay > b.startDay ? a.startDay : b.startDay;
  const e = a.endDay < b.endDay ? a.endDay : b.endDay;
  return s > e ? 0 : daysBetween(s, e) + 1;
}

const rowOf = r => ({
  id: Number(r.id), sponsorId: Number(r.sponsor_id), startDay: r.start_day, endDay: r.end_day,
  createdAt: r.created_at, note: r.note ?? null, archived: !!r.archived, archivedDay: r.archived_day ?? null,
  sponsor: { id: Number(r.sponsor_id), name: r.name, url: r.url ?? null,
             logoUrl: logoUrl(r.sponsor_id, r.logo_v), archived: !!r.archived },
});

/** Every placement touching [from, to], joined with its sponsor (never the logo bytes). */
export async function placementsBetween(sql, from, to, { includeArchived = false } = {}) {
  const rows = await sql`
    select p.id, p.sponsor_id, p.start_day::text as start_day, p.end_day::text as end_day,
           p.created_at, p.note, s.name, s.url, s.logo_v, s.archived,
           (s.archived_at at time zone 'America/New_York')::date::text as archived_day
    from sponsorships p join sponsors s on s.id = p.sponsor_id
    where p.start_day <= ${to}::date and p.end_day >= ${from}::date
      and (${includeArchived}::boolean or not s.archived)`;
  return rows.map(rowOf);
}

/** All placements, newest first (capped), for the backroom list. */
export async function allPlacements(sql, limit = 2000) {
  const rows = await sql`
    select p.id, p.sponsor_id, p.start_day::text as start_day, p.end_day::text as end_day,
           p.created_at, p.note, s.name, s.url, s.logo_v, s.archived,
           (s.archived_at at time zone 'America/New_York')::date::text as archived_day
    from sponsorships p join sponsors s on s.id = p.sponsor_id
    order by p.start_day desc, p.id desc limit ${limit}::int`;
  return rows.map(rowOf);
}

/** The live sponsor for one date, or null. */
export async function sponsorFor(sql, date) {
  const p = pickWinner(await placementsBetween(sql, date, date), date);
  return p ? { ...p.sponsor, sponsorshipId: p.id } : null;
}

/** Impressions and clicks per day over [from, to]: Map date → {views, clicks}. */
export async function sponsorEvents(sql, from, to) {
  const rows = await sql`
    select day::text as date, kind, count(*)::int as n from events
    where kind in ('sponsor_view', 'sponsor_click') and day between ${from}::date and ${to}::date
    group by day, kind`;
  const out = new Map();
  for (const r of rows) {
    const e = out.get(r.date) || { views: 0, clicks: 0 };
    if (r.kind === 'sponsor_view') e.views += r.n; else e.clicks += r.n;
    out.set(r.date, e);
  }
  return out;
}

export const ctrOf = (views, clicks) => views ? +(clicks / views).toFixed(4) : null;

/* ── logos ─────────────────────────────────────────────────────────────────
   Type is checked by the data-URL prefix AND by the decoded payload, so a
   renamed file can't pass as another type. SVG is the risky one: it's served
   with a locked-down CSP and shown through <img>, and on top of that anything
   scriptable is refused at the door. */

const LOGO_RE = /^data:image\/(png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/;
const startsWith = (buf, bytes, at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);
const ascii = s => [...s].map(c => c.charCodeAt(0));

const MAGIC = {
  png: b => startsWith(b, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  jpeg: b => startsWith(b, [0xFF, 0xD8, 0xFF]),
  webp: b => startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8),
};

// Decode numeric character references first so `java&#115;cript:` can't slip past.
const decodeRefs = s => s
  .replace(/&#x([0-9a-f]+);?/gi, (_, h) => { const n = parseInt(h, 16); return n < 0x110000 ? String.fromCodePoint(n) : ''; })
  .replace(/&#(\d+);?/g, (_, d) => { const n = Number(d); return n < 0x110000 ? String.fromCodePoint(n) : ''; });

const SVG_BANNED = [
  [/<\s*script/i, 'scripts'],
  [/(^|[\s"'\/;])on[a-z]+\s*=/i, 'event handlers'],
  [/j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/i, 'javascript: links'],
  [/<\s*foreignObject/i, 'embedded HTML'],
  [/\battributeName\s*=\s*["']?\s*(on|href|xlink:href)/i, 'animated links or handlers'],
  [/<!\s*(entity|doctype)/i, 'DTDs'],
  [/<\s*(iframe|embed|object)\b/i, 'embedded content'],
  // in-document (#id) and inline raster (data:image/) references are fine; anything else is refused
  [/<\s*(use|image|feImage)\b[^>]*\bhref\s*=\s*(?:"(?!#|data:image\/)|'(?!#|data:image\/)|(?![#"']|data:image\/))/i,
   'external references'],
];

/** Validate an uploaded logo data URL → {ok, mime, bytes} or {ok:false, error}. */
export function checkLogo(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl) return { ok: false, error: 'Add a logo.' };
  if (dataUrl.length > LOGO_MAX_CHARS) return { ok: false, error: 'Logos must be 150 KB or smaller.' };
  const m = LOGO_RE.exec(dataUrl);
  if (!m) return { ok: false, error: 'Logos must be a PNG, JPEG, WebP or SVG image.' };
  const type = m[1], bytes = Buffer.from(m[2], 'base64');
  if (!bytes.length) return { ok: false, error: 'That logo file is empty.' };
  if (bytes.length > LOGO_MAX_BYTES) return { ok: false, error: 'Logos must be 150 KB or smaller.' };
  const mime = 'image/' + type;
  if (type !== 'svg+xml') {
    if (!MAGIC[type](bytes)) return { ok: false, error: `That file is not really a ${type.toUpperCase()} image.` };
    return { ok: true, mime, bytes };
  }
  const text = bytes.toString('utf8').replace(/^﻿/, '');
  const head = text.trimStart().slice(0, 5).toLowerCase();
  if (!(head.startsWith('<svg') || head.startsWith('<?xml')) || !/<svg[\s>]/i.test(text))
    return { ok: false, error: 'That file is not really an SVG image.' };
  if (/[\u0000-\u0008\u000E-\u001F]/.test(text)) return { ok: false, error: 'That file is not really an SVG image.' };
  const scan = decodeRefs(text);
  for (const [re, what] of SVG_BANNED)
    if (re.test(scan)) return { ok: false, error: `SVG logos can't contain ${what}. Export a plain SVG or use a PNG.` };
  return { ok: true, mime, bytes };
}
