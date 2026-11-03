// Public: a sponsor's logo as real image bytes. The URL carries the logo's
// version, so a matching request is cached forever; a stale or guessed version
// still gets the current image, but only briefly cached. SVGs go out under a
// CSP that forbids everything but inline styles, on top of upload validation.
import { Buffer } from 'node:buffer';
import { db } from '../lib/db.mjs';
import { checkLogo } from '../lib/sponsors.mjs';

const notFound = () => new Response('Not found', {
  status: 404, headers: { 'cache-control': 'public, max-age=60', 'content-type': 'text/plain; charset=utf-8' } });

export default async (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405 });
  const q = new URL(req.url).searchParams;
  const id = Number(q.get('id')), v = Number(q.get('v'));
  if (!Number.isSafeInteger(id) || id <= 0) return notFound();
  try {
    const rows = await db()`select logo, logo_v from sponsors where id = ${id}::bigint`;
    if (!rows.length) return notFound();
    const res = checkLogo(rows[0].logo);          // never serve anything that wouldn't pass today
    if (!res.ok) return notFound();
    const headers = {
      'content-type': res.mime,
      'cache-control': v === Number(rows[0].logo_v) ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
      'x-content-type-options': 'nosniff',
    };
    if (res.mime === 'image/svg+xml') headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'";
    return new Response(req.method === 'HEAD' ? null : new Uint8Array(Buffer.from(res.bytes)), { status: 200, headers });
  } catch (err) {
    return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
};

export const config = { path: '/api/sponsor-logo' };
