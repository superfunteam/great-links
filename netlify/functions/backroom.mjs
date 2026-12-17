// The backroom API: named staff with roles, one op switch, every change in the
// audit log. The live schedule comes from schedule_days in the database; the
// baked SCHEDULE is only consulted for the reserve pool (leftovers) and the
// build stamp. Build-machine ops (build_data / freeze / refreeze) sit behind a
// separate x-build-key header and keep their original semantics exactly.
import { db, json, bad, oops, readJson, todayET, courseKey, cleanEmail, overLimit, DATE_RE } from '../lib/db.mjs';
import { SCHEDULE } from '../lib/scheduledata.mjs';
import { ensurePool, pairStatuses, loadEngine } from '../lib/pool.mjs';
import { buildGraph, chainsForSeed, annotate, unlocksWith, PHRASE_RE } from '../lib/engine.mjs';
import { KINDS as AI_KINDS, FLAGS as POOL_FLAGS, PRICES, CREDITS_PER_USD, checkInput as checkAiInput } from '../lib/ai-author.mjs';
import {
  hashPassword, verifyPassword, burnPasswordCheck, secretEquals, tempPassword, settle,
  hasRole, publicMe, createSession, sessionStaff, revokeSession, revokeAllFor, audit, ROLES
} from '../lib/staff.mjs';
import {
  norm, linksOf, parOf, normHole, checkChain, checkDay, dayWarnings, checkNod, daysBetween, LONG_BY_WEEKDAY, SEED_RE
} from '../lib/chain.mjs';
import {
  checkLogo, checkSponsorUrl, cleanSponsorName, cleanNote, logoUrl, statusOf as placementStatus,
  beats, pickWinner, winnersByDay, sharedDays, placementsBetween, allPlacements, sponsorEvents, ctrOf, MAX_SPAN
} from '../lib/sponsors.mjs';

const DEFAULT_ORG = { name: 'Great Links', accent: '#22A070', sponsorLabel: '' };
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const READ_OPS = new Set(['auth_logout', 'me', 'account_password', 'dashboard', 'calendar', 'day', 'day_check',
  'puzzles', 'puzzle_check', 'analytics', 'activity', 'errors', 'sponsors', 'sponsorship_report',
  'pool', 'seed_chains', 'ai_job', 'ai_jobs', 'ai_usage']);
const EDITOR_OPS = new Set(['day_save', 'nod_save', 'puzzle_save', 'puzzle_archive', 'publish',
  'sponsor_save', 'sponsor_archive', 'sponsorship_save', 'sponsorship_delete',
  'pair_add', 'pair_review', 'seed_add', 'seed_review', 'ai_start']);
const OWNER_OPS = new Set(['team', 'team_invite', 'team_update', 'team_remove', 'settings', 'settings_save', 'analytics_save', 'delete_player']);
const BUILD_OPS = new Set(['build_data', 'freeze', 'refreeze']);

const holeStrokes = m => (m || []).reduce((t, x) => t + (x.g || 0) + (x.b || 0), 0);
const addDays = (date, n) => {
  const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const validDate = v => DATE_RE.test(String(v || '')) && !Number.isNaN(Date.parse(v + 'T12:00:00Z'))
  && new Date(v + 'T12:00:00Z').toISOString().slice(0, 10) === v;
const statusOf = (date, today, hasRow) =>
  date < today ? 'past' : date === today ? 'live' : hasRow ? 'scheduled' : 'auto';
const staffName = v => {
  if (typeof v !== 'string') return null;
  const s = v.normalize('NFKC').replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || null;
};
const cleanText = (v, max) => String(v ?? '').normalize('NFKC').replace(/[\u0000-\u001F\u007F<>]/g, '')
  .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const passwordOk = p => typeof p === 'string' && p.length >= 10 && p.length <= 200;

async function getSetting(sql, key) {
  const rows = await sql`select value from org_settings where key = ${key}`;
  return rows.length ? rows[0].value : null;
}
async function setSetting(sql, key, value) {
  await sql`
    insert into org_settings (key, value, updated_at) values (${key}, ${JSON.stringify(value)}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
}
const orgOf = async sql => ({ ...DEFAULT_ORG, ...((await getSetting(sql, 'org')) || {}) });
const GA4_RE = /^G-[A-Z0-9]{4,12}$/;
const analyticsOf = async sql => {
  const a = (await getSetting(sql, 'analytics')) || {};
  return { ga4: GA4_RE.test(String(a.ga4 || '')) ? a.ga4 : null, ga4Debug: !!a.ga4Debug };
};
const lastPublishAt = async sql => (await getSetting(sql, 'last_publish'))?.at || null;

/** Reserve + approved chains never scheduled (past or future), counted by length. */
async function runwayOf(sql) {
  const [approved, scheduled] = await Promise.all([
    sql`select words from drafts where status = 'approved'`,
    sql`select holes from schedule_days`,   // past days too: build.mjs never reuses a served chain
  ]);
  const used = new Set();
  scheduled.forEach(r => (r.holes || []).forEach(h => used.add((h.words || []).join(' '))));
  const pool = new Map();
  for (const h of SCHEDULE.leftovers || []) pool.set(h.words.join(' '), h.words.length);
  for (const d of approved) if (Array.isArray(d.words)) pool.set(d.words.join(' '), d.words.length);
  const byLength = { 3: 0, 4: 0, 5: 0 };
  for (const [key, len] of pool) if (!used.has(key) && byLength[len] != null) byLength[len]++;
  // walk forward from tomorrow, consuming five-word chains at the weekday rate
  let five = byLength[5], days = 0;
  let wd = new Date(todayET() + 'T12:00:00Z').getUTCDay();
  while (days < 3650) {
    wd = (wd + 1) % 7;
    if (five < LONG_BY_WEEKDAY[wd]) break;
    five -= LONG_BY_WEEKDAY[wd]; days++;
  }
  return { byLength, fiveWordWeeks: +(byLength[5] / 21).toFixed(1), fiveWordDays: days };
}

const nodRowsToMap = rows => {
  const out = {};
  rows.forEach(r => { out[r.hole_idx] = { icon: r.icon, text: r.text, label: r.label, url: r.url }; });
  return out;
};

export default async (req) => {
  if (req.method !== 'POST') return bad('POST only', 405);
  const body = (await readJson(req)) || {};
  const op = String(body.op || '');
  const sql = db();
  const today = todayET();

  try {
    // ── build machine ───────────────────────────────────────────────────────
    // Netlify's build environment has no database credentials, but it can
    // reach this very function on the live site — which does.
    if (BUILD_OPS.has(op)) {
      const key = process.env.BACKROOM_KEY;
      if (!key || !secretEquals(req.headers.get('x-build-key') || '', key)) return bad('Not authorised.', 401);
      return await buildOp(sql, op, body);
    }

    // ── signed out ──────────────────────────────────────────────────────────
    if (op === 'auth_status') {
      const [{ n }] = await sql`select count(*)::int as n from staff`;
      return json({ ok: true, needsSetup: n === 0 });
    }

    if (op === 'auth_setup') {
      const key = process.env.BACKROOM_KEY;
      const ip = req.headers.get('x-nf-client-connection-ip') || 'anon';
      if (await overLimit(sql, `brsetup:${ip}`, 20, 60)) return bad('Too many attempts. Try again later.', 429);
      if (!key) return bad('Setup is not available on this site.', 403);
      if (!secretEquals(body.setupKey || '', key)) return bad('That setup key is not right.', 403);
      const email = cleanEmail(body.email), name = staffName(body.name);
      if (!email) return bad('Enter a valid email address.');
      if (!name) return bad('Enter your name.');
      if (!passwordOk(body.password)) return bad('Passwords need at least 10 characters.');
      // Claim a short-lived lock row first: the primary key admits one winner, so two
      // simultaneous setups cannot both pass the "staff is empty" check below.
      const claim = await sql`
        insert into org_settings (key, value, updated_at) values ('setup_lock', '{}'::jsonb, now())
        on conflict (key) do update set updated_at = now()
          where org_settings.updated_at < now() - interval '30 seconds'
        returning key`;
      if (!claim.length) return bad('Setup is already in progress. Try again in a minute.', 409);
      const pw = await hashPassword(body.password);
      const rows = await sql`
        insert into staff (email, name, role, pw_hash)
        select ${email}, ${name}, 'owner', ${pw}
        where not exists (select 1 from staff)
        returning id, email, name, role`;
      if (!rows.length) return bad('This backroom is already set up. Sign in instead.', 409);
      const me = { ...rows[0], id: Number(rows[0].id) };
      const token = await createSession(sql, me.id);
      await audit(sql, me, 'auth.setup', email);
      return json({ ok: true, token, me: publicMe(me) });
    }

    if (op === 'auth_login') {
      const started = Date.now();
      const email = cleanEmail(body.email);
      const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
      const vague = async () => { await settle(started); return bad('That email and password do not match.', 401); };
      if (!email || !password) { await burnPasswordCheck(password); return vague(); }
      // Atomic counters first (one upsert each), so a burst of parallel guesses
      // cannot all slip past the failure count below before any is recorded.
      const ip = req.headers.get('x-nf-client-connection-ip') || 'anon';
      if (await overLimit(sql, `brlogin:${email}`, 8, 15) || await overLimit(sql, `brlogin-ip:${ip}`, 40, 15)) {
        await settle(started); return bad('Too many attempts. Try again in 15 minutes.', 429);
      }
      const [{ fails }] = await sql`
        select count(*)::int as fails from staff_login_attempts
        where email = ${email} and not ok and at > now() - interval '15 minutes'`;
      if (fails >= 8) { await settle(started); return bad('Too many attempts. Try again in 15 minutes.', 429); }
      const rows = await sql`select id, email, name, role, pw_hash, disabled from staff where email = ${email}`;
      const s = rows[0];
      const ok = s ? await verifyPassword(password, s.pw_hash) : await burnPasswordCheck(password);
      await sql`insert into staff_login_attempts (email, ok) values (${email}, ${!!(ok && s && !s.disabled)})`;
      if (!ok || !s || s.disabled) return vague();
      const me = { id: Number(s.id), email: s.email, name: s.name, role: s.role };
      await sql`delete from rate_limits where key = ${'brlogin:' + email}`;   // a success clears the email budget
      const token = await createSession(sql, me.id);
      await sql`update staff set last_seen = now() where id = ${me.id}::bigint`;
      await audit(sql, me, 'auth.login', me.email);
      await settle(started);
      return json({ ok: true, token, me: publicMe(me) });
    }

    // ── signed in ───────────────────────────────────────────────────────────
    const known = READ_OPS.has(op) || EDITOR_OPS.has(op) || OWNER_OPS.has(op);
    if (!known) return bad('Unknown request.');
    const me = await sessionStaff(sql, req);
    if (!me) return bad('Your session has ended. Sign in again.', 401);
    if (EDITOR_OPS.has(op) && !hasRole(me, 'editor')) return bad('Your role can view but not edit.', 403);
    if (OWNER_OPS.has(op) && !hasRole(me, 'owner')) return bad('Only an owner can do that.', 403);

    switch (op) {

      case 'auth_logout': {
        await revokeSession(sql, me.tokenHash);
        await audit(sql, me, 'auth.logout', me.email);
        return json({ ok: true });
      }

      case 'me':
        return json({ ok: true, me: publicMe(me), org: await orgOf(sql) });

      case 'account_password': {
        if (!passwordOk(body.next)) return bad('New passwords need at least 10 characters.');
        const [row] = await sql`select pw_hash from staff where id = ${me.id}::bigint`;
        if (!row || !(await verifyPassword(String(body.current || '').slice(0, 200), row.pw_hash)))
          return bad('Your current password is not right.', 403);
        await sql`update staff set pw_hash = ${await hashPassword(body.next)} where id = ${me.id}::bigint`;
        await revokeAllFor(sql, me.id, me.tokenHash);
        await audit(sql, me, 'account.password', me.email);
        return json({ ok: true });
      }

      case 'dashboard': {
        const since14 = addDays(today, -13), since7 = addDays(today, -6);
        const [[k], plays, upcomingRows, nodCounts, recent, runway, lastPub] = await Promise.all([
          sql`select
                (select count(*)::int from players) as players,
                (select count(*)::int from players where seen_at > now() - interval '7 days') as active7,
                (select count(*)::int from rounds where play_date = ${today}::date) as rounds_today,
                (select count(*)::int from rounds where play_date >= ${since7}::date) as rounds7,
                (select count(*)::int from events where kind = 'round_start' and day >= ${since7}::date) as starts7,
                (select count(*)::int from events where kind = 'nod_click' and created_at > now() - interval '7 days') as nod_clicks7`,
          sql`select g.d::date::text as date, count(r.player_id)::int as rounds
              from generate_series(${since14}::date, ${today}::date, interval '1 day') g(d)
              left join rounds r on r.play_date = g.d::date
              group by g.d order by g.d`,
          sql`select day::text as date, name, holes from schedule_days
              where day between ${today}::date and ${addDays(today, 6)}::date order by day`,
          sql`select day::text as date, count(*)::int as n from hole_nods
              where day between ${today}::date and ${addDays(today, 6)}::date group by day`,
          sql`select id, at, actor, action, target, detail from audit_log order by id desc limit 8`,
          runwayOf(sql),
          lastPublishAt(sql),
        ]);
        await ensurePool(sql);
        const [poolCounts] = await sql`
          select (select count(*)::int from pool_pairs where status = 'pending') as pairs,
                 (select count(*)::int from pool_seeds where status = 'pending') as seeds`;
        const [{ unpublished }] = await sql`
          select count(*)::int as unpublished from schedule_days
          where updated_by is not null and (${lastPub}::timestamptz is null or updated_at > ${lastPub}::timestamptz)`;
        const rowBy = Object.fromEntries(upcomingRows.map(r => [r.date, r]));
        const nodsBy = Object.fromEntries(nodCounts.map(r => [r.date, r.n]));
        const upcoming = [];
        for (let i = 0; i < 7; i++) {
          const date = addDays(today, i), r = rowBy[date];
          upcoming.push({ date, name: r?.name || null, seeds: r ? (r.holes || []).map(h => h.seed) : [],
                          status: statusOf(date, today, !!r), nods: nodsBy[date] || 0 });
        }
        return json({ ok: true,
          kpis: { players: k.players, active7: k.active7, roundsToday: k.rounds_today, rounds7: k.rounds7,
                  completion7: k.starts7 ? Math.min(1, +(k.rounds7 / k.starts7).toFixed(3)) : null,
                  nodClicks7: k.nod_clicks7 },
          plays14: plays, runway, upcoming, recent: recent.map(auditRow),
          pool: { pendingPairs: poolCounts.pairs, pendingSeeds: poolCounts.seeds },
          build: { builtAt: SCHEDULE.builtAt || null, dbStatus: SCHEDULE.dbStatus || 'unknown',
                   lastPublishAt: lastPub, unpublished } });
      }

      case 'calendar': {
        const month = MONTH_RE.test(String(body.month || '')) ? body.month : today.slice(0, 7);
        const first = month + '-01';
        const next = addDays(first, 40).slice(0, 7) + '-01';
        const last = addDays(next, -1);
        const [rows, plays, nods, lastPub, placements] = await Promise.all([
          sql`select day::text as date, name, holes, updated_at, updated_by from schedule_days
              where day between ${first}::date and ${last}::date`,
          sql`select play_date::text as date, count(*)::int as n from rounds
              where play_date between ${first}::date and ${last}::date group by play_date`,
          sql`select day::text as date, count(*)::int as n from hole_nods
              where day between ${first}::date and ${last}::date group by day`,
          lastPublishAt(sql),
          placementsBetween(sql, first, last),
        ]);
        const winners = winnersByDay(placements, first, last);
        const rowBy = Object.fromEntries(rows.map(r => [r.date, r]));
        const playsBy = Object.fromEntries(plays.map(r => [r.date, r.n]));
        const nodsBy = Object.fromEntries(nods.map(r => [r.date, r.n]));
        const pub = lastPub ? Date.parse(lastPub) : null;
        const days = [];
        for (let date = first; date <= last; date = addDays(date, 1)) {
          const r = rowBy[date], holes = r?.holes || [];
          days.push({ date, name: r?.name || null, status: statusOf(date, today, !!r),
            seeds: holes.map(h => h.seed), lengths: holes.map(h => (h.words || []).length),
            nods: nodsBy[date] || 0, plays: playsBy[date] || 0,
            sponsor: winners.has(date) ? { name: winners.get(date).sponsor.name, logoUrl: winners.get(date).sponsor.logoUrl } : null,
            unpublished: !!(r && r.updated_by != null && (pub == null || new Date(r.updated_at).getTime() > pub)) });
        }
        return json({ ok: true, month, today, days });
      }

      case 'day': {
        if (!validDate(body.date)) return bad('That is not a date.');
        const date = body.date;
        const [rows, nodRows, rounds, placements] = await Promise.all([
          sql`select name, holes from schedule_days where day = ${date}::date`,
          sql`select hole_idx, icon, text, label, url from hole_nods where day = ${date}::date order by hole_idx`,
          sql`select strokes, par, marks from rounds where play_date = ${date}::date`,
          placementsBetween(sql, date, date),
        ]);
        const won = pickWinner(placements, date);
        const row = rows[0];
        const nods = nodRowsToMap(nodRows);
        const holes = (row?.holes || []).map((h, i) => ({
          seed: h.seed, words: h.words, links: h.links || linksOf(h.words || []),
          ...(h.alts ? { alts: h.alts } : {}), ...(nods[i] ? { nod: nods[i] } : {}) }));
        const perHole = holes.map((_, i) => {
          const per = rounds.map(r => (r.marks || [])[i]).filter(Boolean).map(holeStrokes);
          return { avg: per.length ? +(per.reduce((a, b) => a + b, 0) / per.length).toFixed(2) : null,
                   worst: per.length ? Math.max(...per) : null };
        });
        const avgVsPar = rounds.length
          ? +(rounds.reduce((t, r) => t + (r.strokes - r.par), 0) / rounds.length).toFixed(2) : null;
        return json({ ok: true, date, name: row?.name || null, status: statusOf(date, today, !!row),
          editable: date > today, holes,
          stats: { plays: rounds.length, avgVsPar, perHole },
          sponsor: won ? { id: won.sponsorId, name: won.sponsor.name, url: won.sponsor.url,
                           logoUrl: won.sponsor.logoUrl, sponsorshipId: won.id } : null,
          courseKey: holes.length ? courseKey(holes) : null });
      }

      case 'day_check': {
        if (!validDate(body.date)) return bad('That is not a date.');
        return json({ ok: true, ...(await checkDayFull(sql, body.date, cleanText(body.name, 40), body.holes)) });
      }

      case 'day_save': {
        if (!validDate(body.date)) return bad('That is not a date.');
        const date = body.date;
        if (!(date > today)) return bad('Only future days can be edited.', 409);
        // validate the cleaned name, so '<>' or zero-width-only names cannot pass and store as ''
        const name = cleanText(body.name, 40);
        const { errors, warnings } = await checkDayFull(sql, date, name, body.holes);
        if (errors.length) return json({ ok: false, error: 'Fix the highlighted problems first.', errors, warnings }, 422);
        const holes = body.holes.map(normHole);
        const loose = await unapprovedLinks(sql, holes.flatMap(h => h.links));
        if (loose.length) {
          const errs = holes.flatMap((h, i) => h.links.filter(l => loose.includes(l)).map(l => ({ hole: i, msg: notApprovedMsg(l) })));
          return json({ ok: false, error: errs[0].msg, errors: errs, warnings }, 422);
        }
        const prev = await sql`select name, holes from schedule_days where day = ${date}::date`;
        await sql`
          insert into schedule_days (day, name, holes, updated_at, updated_by)
          values (${date}::date, ${name}, ${JSON.stringify(holes)}::jsonb, now(), ${me.id}::bigint)
          on conflict (day) do update set name = excluded.name, holes = excluded.holes,
            updated_at = now(), updated_by = excluded.updated_by`;
        await audit(sql, me, 'day.save', date, {
          name, seeds: holes.map(h => h.seed),
          before: prev[0] ? { name: prev[0].name, seeds: (prev[0].holes || []).map(h => h.seed) } : null });
        return json({ ok: true, warnings });
      }

      case 'nod_save': {
        if (!validDate(body.date)) return bad('That is not a date.');
        const hole = Number(body.hole);
        if (!Number.isInteger(hole) || hole < 0 || hole > 11) return bad('That hole does not exist.');
        const [row] = await sql`select holes from schedule_days where day = ${body.date}::date`;
        if (!row) return bad('Save this day\'s course before adding nods.', 409);
        if (hole >= (row.holes || []).length) return bad('That hole does not exist.');
        if (body.nod == null) {
          await sql`delete from hole_nods where day = ${body.date}::date and hole_idx = ${hole}::smallint`;
          await audit(sql, me, 'nod.delete', `${body.date}#${hole + 1}`);
          return json({ ok: true, nod: null });
        }
        const { errors, nod } = checkNod(body.nod);
        if (errors.length) return json({ ok: false, error: errors[0], errors }, 422);
        await sql`
          insert into hole_nods (day, hole_idx, icon, text, label, url, updated_by, updated_at)
          values (${body.date}::date, ${hole}::smallint, ${nod.icon}, ${nod.text}, ${nod.label}, ${nod.url}, ${me.id}::bigint, now())
          on conflict (day, hole_idx) do update set icon = excluded.icon, text = excluded.text,
            label = excluded.label, url = excluded.url, updated_by = excluded.updated_by, updated_at = now()`;
        await audit(sql, me, 'nod.save', `${body.date}#${hole + 1}`, nod);
        return json({ ok: true, nod });
      }

      case 'puzzles': {
        const q = norm(body.q).replace(/[^A-Z ]/g, '').slice(0, 20);
        const len = [3, 4, 5].includes(Number(body.len)) ? Number(body.len) : null;
        const status = ['draft', 'approved', 'archived', 'reserve'].includes(body.status) ? body.status : null;
        const [drafts, scheduled, runway] = await Promise.all([
          sql`select d.id, d.seed, d.words, d.links, d.status, d.updated_at, d.created_at, s.name as created_by
              from drafts d left join staff s on s.id = d.created_by order by d.id desc limit 1000`,
          sql`select holes from schedule_days`,
          runwayOf(sql),
        ]);
        const taken = new Set();
        scheduled.forEach(r => (r.holes || []).forEach(h => taken.add((h.words || []).join(' '))));
        const items = [];
        const inDrafts = new Set();
        for (const d of drafts) {
          inDrafts.add((d.words || []).join(' '));
          items.push({ id: Number(d.id), seed: d.seed, words: d.words, links: d.links, status: d.status,
                       createdBy: d.created_by || null, updatedAt: d.updated_at || d.created_at });
        }
        for (const h of SCHEDULE.leftovers || []) {
          const key = h.words.join(' ');
          if (inDrafts.has(key) || taken.has(key)) continue;
          items.push({ id: null, seed: h.seed, words: h.words, links: h.links || linksOf(h.words),
                       status: 'reserve', createdBy: null, updatedAt: null });
        }
        const filtered = items.filter(it =>
          (!len || it.words.length === len) && (!status || it.status === status) &&
          (!q || it.seed.includes(q) || it.words.join(' ').includes(q)));
        return json({ ok: true, items: filtered.slice(0, 1000), runway });
      }

      case 'puzzle_check': {
        return json({ ok: true, ...(await checkPuzzle(sql, body)) });
      }

      case 'puzzle_save': {
        const status = body.status === 'approved' ? 'approved' : body.status === 'draft' ? 'draft' : null;
        if (!status) return bad('Status must be draft or approved.');
        const res = await checkPuzzle(sql, body);
        if (res.errors.length) return json({ ok: false, error: res.errors[0].msg, ...res }, 422);
        if (status === 'approved') {
          const loose = res.links.filter(l => l.status !== 'approved');
          if (loose.length) {
            const errors = loose.map(l => ({ msg: notApprovedMsg(l.text) }));
            return json({ ok: false, error: errors[0].msg, ...res, errors }, 422);
          }
        }
        const seed = norm(body.seed), words = body.words.map(norm), links = linksOf(words);
        let id = body.id != null ? Number(body.id) : null;
        if (id != null) {
          if (!Number.isSafeInteger(id) || id <= 0) return bad('That puzzle does not exist.', 404);
          const rows = await sql`
            update drafts set seed = ${seed}, words = ${JSON.stringify(words)}::jsonb,
              links = ${JSON.stringify(links)}::jsonb, status = ${status}, updated_at = now()
            where id = ${id}::bigint returning id`;
          if (!rows.length) return bad('That puzzle does not exist.', 404);
        } else {
          const [row] = await sql`
            insert into drafts (seed, words, links, status, created_by, updated_at)
            values (${seed}, ${JSON.stringify(words)}::jsonb, ${JSON.stringify(links)}::jsonb, ${status}, ${me.id}::bigint, now())
            returning id`;
          id = Number(row.id);
        }
        await audit(sql, me, body.id != null ? 'puzzle.update' : 'puzzle.create', `${seed} #${id}`, { words, status });
        return json({ ok: true, id, links: res.links, par: res.par });
      }

      case 'puzzle_archive': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That puzzle does not exist.', 404);
        const rows = await sql`update drafts set status = 'archived', updated_at = now()
                               where id = ${id}::bigint returning seed`;
        if (!rows.length) return bad('That puzzle does not exist.', 404);
        await audit(sql, me, 'puzzle.archive', `${rows[0].seed} #${id}`);
        return json({ ok: true });
      }

      case 'analytics': {
        let to = validDate(body.to) ? body.to : today;
        let from = validDate(body.from) ? body.from : addDays(to, -29);
        if (from > to) [from, to] = [to, from];
        if (daysBetween(from, to) > 365) from = addDays(to, -365);
        const [names, rounds, ev, [players]] = await Promise.all([
          sql`select day::text as date, name from schedule_days where day between ${from}::date and ${to}::date`,
          sql`select play_date::text as date, count(*)::int as plays,
                     round(avg(strokes - par), 2)::float as avg_vs_par,
                     count(*) filter (where strokes < par)::int as under_par,
                     sum(strokes - par)::int as diff_sum
              from rounds where play_date between ${from}::date and ${to}::date group by play_date`,
          sql`select day::text as date,
                     count(*) filter (where kind = 'round_start')::int as starts,
                     count(*) filter (where kind = 'nod_click')::int as nod_clicks
              from events where day between ${from}::date and ${to}::date
                and kind in ('round_start', 'nod_click') group by day`,
          sql`select count(distinct player_id)::int as n from rounds
              where play_date between ${from}::date and ${to}::date`,
        ]);
        const nameBy = Object.fromEntries(names.map(r => [r.date, r.name]));
        const rBy = Object.fromEntries(rounds.map(r => [r.date, r]));
        const eBy = Object.fromEntries(ev.map(r => [r.date, r]));
        const days = [];
        const t = { plays: 0, starts: 0, underPar: 0, nodClicks: 0, diffSum: 0 };
        for (let date = from; date <= to; date = addDays(date, 1)) {
          const r = rBy[date], e = eBy[date];
          const plays = r?.plays || 0, starts = e?.starts || 0;
          days.push({ date, name: nameBy[date] || null, plays, starts,
            completion: starts ? Math.min(1, +(plays / starts).toFixed(3)) : null,
            avgVsPar: r ? r.avg_vs_par : null, underPar: r?.under_par || 0, nodClicks: e?.nod_clicks || 0 });
          t.plays += plays; t.starts += starts; t.underPar += r?.under_par || 0;
          t.nodClicks += e?.nod_clicks || 0; t.diffSum += r?.diff_sum || 0;
        }
        return json({ ok: true, from, to, days, totals: {
          plays: t.plays, starts: t.starts, players: players.n,
          completion: t.starts ? Math.min(1, +(t.plays / t.starts).toFixed(3)) : null,
          avgVsPar: t.plays ? +(t.diffSum / t.plays).toFixed(2) : null,
          underPar: t.underPar, nodClicks: t.nodClicks } });
      }

      case 'activity': {
        const before = Number.isInteger(Number(body.before)) && Number(body.before) > 0 ? Number(body.before) : null;
        const rows = await sql`
          select id, at, actor, action, target, detail from audit_log
          where (${before}::bigint is null or id < ${before}::bigint)
          order by id desc limit 51`;
        const page = rows.slice(0, 50).map(auditRow);
        return json({ ok: true, items: page, next: rows.length > 50 ? page[page.length - 1].id : null });
      }

      case 'errors': {
        const rows = await sql`select ref, op, message, at from error_log order by at desc limit 50`;
        return json({ ok: true, items: rows, errors: rows });
      }

      case 'publish': {
        const hook = process.env.BUILD_HOOK_URL;
        if (!hook) return bad('Publishing is not configured on this site yet.', 503);
        const res = await fetch(hook, { method: 'POST' });
        if (!res.ok) {
          await audit(sql, me, 'publish.failed', null, { status: res.status });
          return bad('The build service did not accept the publish. Try again in a minute.', 502);
        }
        const at = new Date().toISOString();
        await setSetting(sql, 'last_publish', { at, by: me.name });
        await audit(sql, me, 'publish', null, { at });
        return json({ ok: true, lastPublishAt: at });
      }

      // ── sponsorships ──────────────────────────────────────────────────────
      // Sold outside the app; here only placement and delivery reporting.
      case 'sponsors': {
        const [sponsorRows, placements] = await Promise.all([
          sql`select id, name, url, logo_v, archived from sponsors order by archived, lower(name), id`,
          allPlacements(sql),
        ]);
        const stats = await placementStats(sql, placements);
        const counts = new Map();
        for (const p of placements) {
          const c = counts.get(p.sponsorId) || { active: 0, upcoming: 0 };
          const st = placementStatus(p, today);
          if (st === 'active') c.active++; else if (st === 'upcoming') c.upcoming++;
          counts.set(p.sponsorId, c);
        }
        return json({ ok: true, today,
          sponsors: sponsorRows.map(s => ({ ...sponsorRow(s),
            activeCount: counts.get(Number(s.id))?.active || 0, upcomingCount: counts.get(Number(s.id))?.upcoming || 0 })),
          sponsorships: placements.map(p => placementRow(p, today, stats, placements)) });
      }

      case 'sponsorship_report': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That placement does not exist.', 404);
        const [self] = (await allPlacementById(sql, id));
        if (!self) return bad('That placement does not exist.', 404);
        // Reporting resolves with archived sponsors included, so archiving a sponsor
        // after its campaign never erases what it was delivered.
        const all = await placementsBetween(sql, self.startDay, self.endDay, { includeArchived: true });
        const winners = winnersByDay(all, self.startDay, self.endDay, { includeArchived: true });
        const ev = await sponsorEvents(sql, self.startDay, self.endDay);
        const days = [];
        const totals = { views: 0, clicks: 0, ctr: null, days: 0, daysWon: 0 };
        for (let date = self.startDay; date <= self.endDay; date = addDays(date, 1)) {
          const won = winners.get(date)?.id === id, e = won ? ev.get(date) : null;
          const views = e?.views || 0, clicks = e?.clicks || 0;
          days.push({ date, views, clicks, won, future: date > today });
          totals.views += views; totals.clicks += clicks; totals.days++; if (won) totals.daysWon++;
        }
        totals.ctr = ctrOf(totals.views, totals.clicks);
        const live = all.filter(p => !p.archived);
        const stats = new Map([[id, { views: totals.views, clicks: totals.clicks }]]);
        return json({ ok: true, sponsorship: placementRow(self, today, stats, live), days, totals });
      }

      case 'sponsor_save': {
        const name = cleanSponsorName(body.name);
        if (!name) return bad('Enter the sponsor\'s name.');
        const url = checkSponsorUrl(body.url);
        if (url === false) return bad('The link must be a full https:// address, 600 characters at most.');
        const isNew = body.id == null;
        const id = isNew ? null : Number(body.id);
        if (!isNew && (!Number.isSafeInteger(id) || id <= 0)) return bad('That sponsor does not exist.', 404);
        const hasLogo = body.logo != null && body.logo !== '';
        let logo = null;
        if (hasLogo || isNew) {
          const res = checkLogo(body.logo);
          if (!res.ok) return bad(res.error, 422);
          logo = body.logo;
        }
        let row;
        if (isNew) {
          [row] = await sql`
            insert into sponsors (name, url, logo, created_by)
            values (${name}, ${url}, ${logo}, ${me.id}::bigint)
            returning id, name, url, logo_v, archived`;
        } else if (logo) {
          // an unchanged logo keeps its version, so cached copies stay valid
          [row] = await sql`
            update sponsors set name = ${name}, url = ${url}, logo = ${logo},
              logo_v = case when logo = ${logo} then logo_v else logo_v + 1 end, updated_at = now()
            where id = ${id}::bigint returning id, name, url, logo_v, archived`;
        } else {
          [row] = await sql`
            update sponsors set name = ${name}, url = ${url}, updated_at = now()
            where id = ${id}::bigint returning id, name, url, logo_v, archived`;
        }
        if (!row) return bad('That sponsor does not exist.', 404);
        await audit(sql, me, isNew ? 'sponsor.create' : 'sponsor.update', `${name} #${Number(row.id)}`,
          { url, logo: logo ? 'v' + row.logo_v : undefined });
        return json({ ok: true, sponsor: sponsorRow(row) });
      }

      case 'sponsor_archive': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That sponsor does not exist.', 404);
        const archived = !!body.archived;
        const [row] = await sql`update sponsors set archived = ${archived},
                                  archived_at = case when ${archived}::boolean then now() else null end, updated_at = now()
                                where id = ${id}::bigint returning id, name, url, logo_v, archived`;
        if (!row) return bad('That sponsor does not exist.', 404);
        await audit(sql, me, archived ? 'sponsor.archive' : 'sponsor.restore', `${row.name} #${id}`);
        return json({ ok: true, sponsor: sponsorRow(row) });
      }

      case 'sponsorship_save': {
        const sponsorId = Number(body.sponsorId);
        if (!Number.isSafeInteger(sponsorId) || sponsorId <= 0) return bad('Pick a sponsor.');
        if (!validDate(body.startDay)) return bad('Pick a start date.');
        const startDay = body.startDay;
        const endDay = body.endDay == null || body.endDay === '' ? startDay : body.endDay;
        if (!validDate(endDay)) return bad('Pick an end date.');
        if (endDay < startDay) return bad('The end date must be on or after the start date.');
        if (daysBetween(startDay, endDay) > MAX_SPAN) return bad('A placement can run for a year at most.');
        const note = cleanNote(body.note);
        const [sponsor] = await sql`select id, name, archived from sponsors where id = ${sponsorId}::bigint`;
        if (!sponsor) return bad('That sponsor does not exist.', 404);
        if (sponsor.archived) return bad('That sponsor is archived. Restore it before placing it.', 409);
        const isNew = body.id == null;
        let id = isNew ? null : Number(body.id);
        if (!isNew && (!Number.isSafeInteger(id) || id <= 0)) return bad('That placement does not exist.', 404);
        let before = null;
        if (isNew) {
          const [row] = await sql`
            insert into sponsorships (sponsor_id, start_day, end_day, note, created_by)
            values (${sponsorId}::bigint, ${startDay}::date, ${endDay}::date, ${note}, ${me.id}::bigint)
            returning id`;
          id = Number(row.id);
        } else {
          const prev = await sql`select sponsor_id, start_day::text as start_day, end_day::text as end_day
                                 from sponsorships where id = ${id}::bigint`;
          if (!prev.length) return bad('That placement does not exist.', 404);
          before = { sponsorId: Number(prev[0].sponsor_id), startDay: prev[0].start_day, endDay: prev[0].end_day };
          await sql`update sponsorships set sponsor_id = ${sponsorId}::bigint, start_day = ${startDay}::date,
                      end_day = ${endDay}::date, note = ${note} where id = ${id}::bigint`;
        }
        const live = await placementsBetween(sql, startDay, endDay);
        const self = live.find(p => p.id === id);
        const warnings = self ? overlapWarnings(self, live) : [];
        await audit(sql, me, isNew ? 'sponsorship.create' : 'sponsorship.update',
          `${sponsor.name} ${startDay}${endDay !== startDay ? '..' + endDay : ''}`,
          { id, sponsorId, startDay, endDay, note, before: before || undefined, overlaps: warnings.length || undefined });
        return json({ ok: true, id, warnings });
      }

      case 'sponsorship_delete': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That placement does not exist.', 404);
        const [gone] = await sql`
          delete from sponsorships p using sponsors s
          where p.id = ${id}::bigint and s.id = p.sponsor_id
          returning s.name, p.start_day::text as start_day, p.end_day::text as end_day`;
        if (!gone) return bad('That placement does not exist.', 404);
        await audit(sql, me, 'sponsorship.delete', `${gone.name} ${gone.start_day}..${gone.end_day}`, { id });
        return json({ ok: true });
      }

      // ── word pool + AI author ─────────────────────────────────────────────
      case 'pool': {
        await ensurePool(sql);
        const tab = body.tab === 'seeds' ? 'seeds' : 'pairs';
        const status = ['approved', 'pending', 'rejected'].includes(body.status) ? body.status : null;
        const sort = ['az', 'familiarity', 'recent'].includes(body.sort) ? body.sort : 'az';
        const page = Math.max(0, Math.min(1000, Number.isInteger(Number(body.page)) ? Number(body.page) : 0));
        const PER = 100;
        const [counts] = await sql`
          select
            (select count(*)::int from pool_pairs where status = 'approved') as pa,
            (select count(*)::int from pool_pairs where status = 'pending') as pp,
            (select count(*)::int from pool_pairs where status = 'rejected') as pr,
            (select count(*)::int from pool_pairs where familiarity is not null) as prated,
            (select count(*)::int from pool_seeds where status = 'approved') as sa,
            (select count(*)::int from pool_seeds where status = 'pending') as sp,
            (select count(*)::int from pool_seeds where status = 'rejected') as sr`;
        const out = { ok: true, tab, page, perPage: PER,
          counts: { pairs: { approved: counts.pa, pending: counts.pp, rejected: counts.pr, rated: counts.prated },
                    seeds: { approved: counts.sa, pending: counts.sp, rejected: counts.sr } } };
        const approvedPhrases = async () => (await sql`select phrase from pool_pairs where status = 'approved'`).map(r => r.phrase);
        if (tab === 'pairs') {
          const q = String(body.q ?? '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 21);
          const flag = POOL_FLAGS.includes(body.flag) ? body.flag : null;
          const like = q ? '%' + q + '%' : null;
          const [{ total }] = await sql`
            select count(*)::int as total from pool_pairs
            where (${status}::text is null or status = ${status}) and (${like}::text is null or phrase like ${like})
              and (${flag}::text is null or ${flag} = any(flags))`;
          const rows = await sql`
            select p.phrase, p.status, p.source, p.familiarity, p.flags, p.note, p.created_at, s.name as proposed_by
            from pool_pairs p left join staff s on s.id = p.proposed_by
            where (${status}::text is null or p.status = ${status}) and (${like}::text is null or p.phrase like ${like})
              and (${flag}::text is null or ${flag} = any(p.flags))
            order by
              case when ${sort} = 'familiarity' then coalesce(p.familiarity, 0) end desc nulls last,
              case when ${sort} = 'recent' then p.created_at end desc nulls last,
              p.phrase
            limit ${PER}::int offset ${page * PER}::int`;
          let graph = null, seeds = null;
          if (rows.some(r => r.status !== 'approved')) {
            graph = buildGraph(await approvedPhrases());
            seeds = (await sql`select word from pool_seeds where status = 'approved'`).map(r => r.word);
          }
          out.total = total;
          out.items = rows.map(r => ({ phrase: r.phrase, status: r.status, source: r.source, familiarity: r.familiarity ?? null,
            flags: r.flags || [], note: r.note ?? null, proposedBy: r.proposed_by || null, createdAt: r.created_at,
            ...(graph && r.status !== 'approved' ? { unlocks: unlocksWith(graph, r.phrase, seeds) } : {}) }));
        } else {
          const q = norm(body.q).replace(/[^A-Z]/g, '').slice(0, 5);
          const like = q ? '%' + q + '%' : null;
          const [{ total }] = await sql`
            select count(*)::int as total from pool_seeds
            where (${status}::text is null or status = ${status}) and (${like}::text is null or word like ${like})`;
          const rows = await sql`
            select p.word, p.status, p.source, p.note, p.created_at, s.name as proposed_by
            from pool_seeds p left join staff s on s.id = p.proposed_by
            where (${status}::text is null or p.status = ${status}) and (${like}::text is null or p.word like ${like})
            order by case when ${sort} = 'recent' then p.created_at end desc nulls last, p.word
            limit ${PER}::int offset ${page * PER}::int`;
          const graph = buildGraph(await approvedPhrases());
          out.total = total;
          out.items = rows.map(r => ({ word: r.word, status: r.status, source: r.source, note: r.note ?? null,
            proposedBy: r.proposed_by || null, createdAt: r.created_at, chains: chainsForSeed(graph, r.word).length }));
        }
        return json(out);
      }

      case 'seed_chains': {
        const seed = norm(body.seed);
        if (!SEED_RE.test(seed)) return bad('Seeds are 3 to 5 letters, A to Z.');
        const E = await loadEngine(sql);
        const all = annotate(chainsForSeed(E.graph, seed), E.ctx);
        const chains = body.includeUsed ? all : all.filter(c => !c.inPool && !c.served);
        return json({ ok: true, seed, approvedSeed: E.seedStatus.get(seed) === 'approved',
                      seedStatus: E.seedStatus.get(seed) || null, total: all.length, chains });
      }

      case 'pair_add': {
        await ensurePool(sql);
        const phrase = String(body.phrase ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (!PHRASE_RE.test(phrase)) return bad('A pair is two words of 2 to 10 letters, like "snake oil".');
        const note = cleanText(body.note, 300) || null;
        const [row] = await sql`
          insert into pool_pairs (phrase, status, source, note, proposed_by, reviewed_by, reviewed_at)
          values (${phrase}, 'approved', 'editor', ${note}, ${me.id}::bigint, ${me.id}::bigint, now())
          on conflict (phrase) do update set status = 'approved', note = coalesce(excluded.note, pool_pairs.note),
            reviewed_by = excluded.reviewed_by, reviewed_at = now()
          returning phrase, status, source, familiarity, flags, note, created_at, (xmax = 0) as inserted`;
        await audit(sql, me, 'pool.pair_add', phrase, { note, existing: !row.inserted || undefined });
        return json({ ok: true, pair: { phrase: row.phrase, status: row.status, source: row.source,
          familiarity: row.familiarity ?? null, flags: row.flags || [], note: row.note ?? null, createdAt: row.created_at } });
      }

      case 'pair_review': {
        await ensurePool(sql);
        const status = ['approved', 'rejected'].includes(body.status) ? body.status : null;
        if (!status) return bad('Status must be approved or rejected.');
        const list = [...new Set((Array.isArray(body.phrases) ? body.phrases : []).map(p => String(p ?? '').trim().toLowerCase()))]
          .filter(p => PHRASE_RE.test(p));
        if (!list.length) return bad('Pick at least one pair.');
        if (list.length > 200) return bad('Review 200 pairs at a time at most.');
        const rows = await sql`
          update pool_pairs set status = ${status}, reviewed_by = ${me.id}::bigint, reviewed_at = now()
          where phrase in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb)) returning phrase`;
        await audit(sql, me, 'pool.pair_review', `${rows.length} pair${rows.length === 1 ? '' : 's'}`,
          { status, phrases: rows.map(r => r.phrase).slice(0, 200) });
        return json({ ok: true, status, updated: rows.length, phrases: rows.map(r => r.phrase) });
      }

      case 'seed_add': {
        await ensurePool(sql);
        const word = norm(body.word);
        if (!SEED_RE.test(word)) return bad('Seeds are 3 to 5 letters, A to Z.');
        const note = cleanText(body.note, 300) || null;
        const [row] = await sql`
          insert into pool_seeds (word, status, source, note, proposed_by, reviewed_by, reviewed_at)
          values (${word}, 'approved', 'editor', ${note}, ${me.id}::bigint, ${me.id}::bigint, now())
          on conflict (word) do update set status = 'approved', note = coalesce(excluded.note, pool_seeds.note),
            reviewed_by = excluded.reviewed_by, reviewed_at = now()
          returning word, status, source, note, created_at, (xmax = 0) as inserted`;
        await audit(sql, me, 'pool.seed_add', word, { note, existing: !row.inserted || undefined });
        const graph = buildGraph((await sql`select phrase from pool_pairs where status = 'approved'`).map(r => r.phrase));
        return json({ ok: true, seed: { word: row.word, status: row.status, source: row.source, note: row.note ?? null,
          createdAt: row.created_at, chains: chainsForSeed(graph, row.word).length } });
      }

      case 'seed_review': {
        await ensurePool(sql);
        const status = ['approved', 'rejected'].includes(body.status) ? body.status : null;
        if (!status) return bad('Status must be approved or rejected.');
        const list = [...new Set((Array.isArray(body.words) ? body.words : []).map(norm))].filter(w => SEED_RE.test(w));
        if (!list.length) return bad('Pick at least one seed.');
        if (list.length > 200) return bad('Review 200 seeds at a time at most.');
        const rows = await sql`
          update pool_seeds set status = ${status}, reviewed_by = ${me.id}::bigint, reviewed_at = now()
          where word in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb)) returning word`;
        await audit(sql, me, 'pool.seed_review', `${rows.length} seed${rows.length === 1 ? '' : 's'}`,
          { status, words: rows.map(r => r.word) });
        return json({ ok: true, status, updated: rows.length, words: rows.map(r => r.word) });
      }

      case 'ai_start': {
        const kind = String(body.kind || '');
        if (!AI_KINDS.includes(kind)) return bad('Unknown AI job.');
        const { input, error } = checkAiInput(kind, body.input);
        if (error) return bad(error);
        if (kind === 'generate_course' && !(input.date > today)) return bad('Only future days can be built.', 409);
        const key = process.env.BACKROOM_KEY;
        if (!key) return bad('AI tools are not set up on this site.', 503);
        await sweepAiJobs(sql);
        const [{ open, hour }] = await sql`
          select count(*) filter (where status in ('queued', 'running'))::int as open,
                 count(*) filter (where created_at > now() - interval '1 hour')::int as hour
          from ai_jobs where created_by = ${me.id}::bigint`;
        if (open >= 2) return bad('You already have two AI jobs running. Wait for one to finish.', 429);
        if (hour >= 40) return bad('That is the limit of 40 AI jobs an hour. Try again later.', 429);
        const [job] = await sql`
          insert into ai_jobs (kind, input, created_by) values (${kind}, ${JSON.stringify(input)}::jsonb, ${me.id}::bigint)
          returning id`;
        const jobId = Number(job.id);
        await audit(sql, me, 'ai.start', `${kind} #${jobId}`, input);
        let started = false;
        try {
          const res = await fetch(new URL('/.netlify/functions/ai-worker-background', new URL(req.url).origin), {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-key': key },
            body: JSON.stringify({ jobId }), signal: AbortSignal.timeout(10000) });
          started = res.ok;   // background functions answer 202 straight away
        } catch (e) { started = false; }
        if (!started) {
          await sql`update ai_jobs set status = 'error', error = 'The AI worker could not be started. Try again.', finished_at = now()
                    where id = ${jobId}::bigint and status = 'queued'`;
          return bad('The AI worker could not be started. Try again.', 502);
        }
        return json({ ok: true, jobId });
      }

      case 'ai_job': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That job does not exist.', 404);
        await sweepAiJobs(sql);
        const [j] = await sql`select id, kind, status, input, progress, result, error, usage, created_by,
                                     created_at, started_at, finished_at from ai_jobs where id = ${id}::bigint`;
        if (!j || (!hasRole(me, 'owner') && Number(j.created_by) !== me.id)) return bad('That job does not exist.', 404);
        return json({ ok: true, job: { ...aiJobRow(j), result: j.result ?? null } });
      }

      case 'ai_jobs': {
        await sweepAiJobs(sql);
        const all = hasRole(me, 'owner');
        const rows = await sql`
          select j.id, j.kind, j.status, j.input, j.progress, j.error, j.usage, j.created_by, j.created_at,
                 j.started_at, j.finished_at, s.name as created_by_name
          from ai_jobs j left join staff s on s.id = j.created_by
          where ${all}::boolean or j.created_by = ${me.id}::bigint
          order by j.id desc limit 20`;
        return json({ ok: true, jobs: rows.map(r => ({ ...aiJobRow(r), createdBy: r.created_by_name || null })) });
      }

      case 'ai_usage': {
        const from = validDate(body.from) ? body.from : null, to = validDate(body.to) ? body.to : null;
        const staffId = Number.isSafeInteger(Number(body.staff)) && Number(body.staff) > 0 ? Number(body.staff) : null;
        const kind = AI_KINDS.includes(body.kind) ? body.kind : null;
        const page = Math.max(0, Math.min(10000, Number.isInteger(Number(body.page)) ? Number(body.page) : 0));
        const PER = 100;
        const et = sql`(c.created_at at time zone 'America/New_York')::date`;
        const where = sql`(${from}::date is null or ${et} >= ${from}::date) and (${to}::date is null or ${et} <= ${to}::date)
          and (${staffId}::bigint is null or c.staff_id = ${staffId}::bigint) and (${kind}::text is null or c.kind = ${kind})`;
        const since = addDays(today, -29);
        const [[tot], days, kinds, people, items] = await Promise.all([
          sql`select count(*)::int as calls, coalesce(sum(credits), 0)::float as credits, coalesce(sum(cost_usd), 0)::float as cost,
                     coalesce(sum(input_tokens), 0)::bigint as inp, coalesce(sum(output_tokens), 0)::bigint as outp
              from ai_calls c where ${where}`,
          sql`select g.d::date::text as date, count(c.id)::int as calls, coalesce(sum(c.credits), 0)::float as credits
              from generate_series(${since}::date, ${today}::date, interval '1 day') g(d)
              left join ai_calls c on ${et} = g.d::date
                and (${staffId}::bigint is null or c.staff_id = ${staffId}::bigint) and (${kind}::text is null or c.kind = ${kind})
              group by g.d order by g.d`,
          sql`select c.kind, count(*)::int as calls, coalesce(sum(c.credits), 0)::float as credits
              from ai_calls c where ${where} group by c.kind order by credits desc`,
          sql`select c.staff_id, s.name, count(*)::int as calls, coalesce(sum(c.credits), 0)::float as credits
              from ai_calls c left join staff s on s.id = c.staff_id where ${where}
              group by c.staff_id, s.name order by credits desc`,
          sql`select c.*, s.name as staff_name from ai_calls c left join staff s on s.id = c.staff_id
              where ${where} order by c.id desc limit ${PER}::int offset ${page * PER}::int`,
        ]);
        const round4 = v => Math.round(Number(v) * 1e4) / 1e4;
        return json({ ok: true,
          totals: { calls: tot.calls, credits: round4(tot.credits), costUsd: Math.round(tot.cost * 1e6) / 1e6,
                    inputTokens: Number(tot.inp), outputTokens: Number(tot.outp) },
          byDay: days.map(d => ({ date: d.date, calls: d.calls, credits: round4(d.credits) })),
          byKind: kinds.map(k => ({ kind: k.kind, calls: k.calls, credits: round4(k.credits) })),
          byStaff: people.map(p => ({ id: p.staff_id == null ? null : Number(p.staff_id), name: p.name || 'Removed member',
                                      calls: p.calls, credits: round4(p.credits) })),
          items: items.map(c => ({ id: Number(c.id), at: c.created_at, kind: c.kind, model: c.model, staff: c.staff_name || null,
            jobId: c.job_id == null ? null : Number(c.job_id), inputTokens: c.input_tokens, outputTokens: c.output_tokens,
            cacheReadTokens: c.cache_read_tokens, cacheWriteTokens: c.cache_write_tokens, ms: c.ms, stopReason: c.stop_reason,
            ok: c.ok, error: c.error, requestId: c.request_id ?? null, nfRequestId: c.nf_request_id ?? null, costUsd: Number(c.cost_usd), credits: Number(c.credits), priced: !!PRICES[c.model] })),
          total: tot.calls, page, perPage: PER, creditsPerUsd: CREDITS_PER_USD, prices: PRICES,
          estimate: true });
      }

      // ── owner ─────────────────────────────────────────────────────────────
      case 'team': {
        const rows = await sql`select id, email, name, role, last_seen, created_at, disabled from staff order by created_at, id`;
        return json({ ok: true, members: rows.map(memberRow) });
      }

      case 'team_invite': {
        const email = cleanEmail(body.email), name = staffName(body.name);
        if (!email) return bad('Enter a valid email address.');
        if (!name) return bad('Enter their name.');
        if (!ROLES.includes(body.role)) return bad('Pick a role.');
        const temp = tempPassword();
        const rows = await sql`
          insert into staff (email, name, role, pw_hash)
          values (${email}, ${name}, ${body.role}, ${await hashPassword(temp)})
          on conflict (email) do nothing
          returning id, email, name, role, last_seen, created_at, disabled`;
        if (!rows.length) return bad('That email is already on the team.', 409);
        await audit(sql, me, 'team.invite', email, { role: body.role });
        return json({ ok: true, member: memberRow(rows[0]), tempPassword: temp });
      }

      case 'team_update': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That member does not exist.', 404);
        const [target] = await sql`select id, email, role, disabled from staff where id = ${id}::bigint`;
        if (!target) return bad('That member does not exist.', 404);
        const role = body.role !== undefined ? body.role : target.role;
        const disabled = body.disabled !== undefined ? !!body.disabled : target.disabled;
        if (!ROLES.includes(role)) return bad('Pick a role.');
        if (id === me.id && (role !== target.role || disabled !== target.disabled))
          return bad('You cannot change your own role or access.', 409);
        // Demoting or disabling an active owner: lock every active owner row (in id
        // order) inside the same statement and require another one to remain, so two
        // owners demoting each other at once cannot leave zero.
        const demotesOwner = target.role === 'owner' && !target.disabled && (role !== 'owner' || disabled);
        const [row] = demotesOwner
          ? await sql`
              with owners as (select id from staff where role = 'owner' and not disabled order by id for update)
              update staff set role = ${role}, disabled = ${disabled}
              where id = ${id}::bigint and (select count(*) from owners where id <> ${id}::bigint) >= 1
              returning id, email, name, role, last_seen, created_at, disabled`
          : await sql`
              update staff set role = ${role}, disabled = ${disabled} where id = ${id}::bigint
              returning id, email, name, role, last_seen, created_at, disabled`;
        if (!row && demotesOwner) return bad('A backroom needs at least one active owner.', 409);
        if (!row) return bad('That member does not exist.', 404);
        if (disabled || role !== target.role) await revokeAllFor(sql, id);
        await audit(sql, me, 'team.update', target.email,
          { role: role !== target.role ? { from: target.role, to: role } : undefined,
            disabled: disabled !== target.disabled ? disabled : undefined });
        return json({ ok: true, member: memberRow(row) });
      }

      case 'team_remove': {
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id <= 0) return bad('That member does not exist.', 404);
        if (id === me.id) return bad('You cannot remove yourself.', 409);
        const [target] = await sql`select id, email, role, disabled from staff where id = ${id}::bigint`;
        if (!target) return bad('That member does not exist.', 404);
        const activeOwner = target.role === 'owner' && !target.disabled;
        const gone = activeOwner
          ? await sql`
              with owners as (select id from staff where role = 'owner' and not disabled order by id for update)
              delete from staff
              where id = ${id}::bigint and (select count(*) from owners where id <> ${id}::bigint) >= 1
              returning id`
          : await sql`delete from staff where id = ${id}::bigint returning id`;
        if (!gone.length) return activeOwner ? bad('A backroom needs at least one active owner.', 409)
                                             : bad('That member does not exist.', 404);
        await audit(sql, me, 'team.remove', target.email, { role: target.role });
        return json({ ok: true });
      }

      case 'settings': {
        const [org, analytics] = await Promise.all([orgOf(sql), analyticsOf(sql)]);
        return json({ ok: true, org, analytics });
      }

      case 'analytics_save': {
        // An empty ID disconnects GA4; anything else must be a GA4 Measurement ID.
        const ga4 = String(body.ga4 ?? '').trim().toUpperCase();
        if (ga4 && !GA4_RE.test(ga4)) return bad('Measurement ID looks like G-XXXXXXXXXX.');
        const analytics = { ga4: ga4 || null, ga4Debug: !!body.ga4Debug };
        await setSetting(sql, 'analytics', analytics);
        await audit(sql, me, ga4 ? 'analytics.save' : 'analytics.disconnect', ga4 || null, analytics);
        return json({ ok: true, analytics });
      }

      case 'settings_save': {
        const name = cleanText(body.name, 60);
        const accent = String(body.accent || '').trim();
        const sponsorLabel = cleanText(body.sponsorLabel, 60);
        if (!name) return bad('Enter an organisation name.');
        if (!/^#[0-9a-fA-F]{6}$/.test(accent)) return bad('Accent must be a hex colour like #22A070.');
        const org = { name, accent: accent.toUpperCase(), sponsorLabel };
        await setSetting(sql, 'org', org);
        await audit(sql, me, 'settings.save', null, org);
        return json({ ok: true, org });
      }

      case 'delete_player': {
        // Remove one player outright — a throwaway test account, usually.
        // Every FK cascades, so rounds, devices and friendships go with them.
        const code = String(body.code || '').toUpperCase().replace(/[\s-]/g, '');
        if (!/^[A-HJ-NP-Z2-9]{4}$/.test(code)) return bad('That is not a player code.');
        const who = await sql`
          select p.id, p.name, p.email,
                 (select count(*)::int from rounds r where r.player_id = p.id) as rounds,
                 (select count(*)::int from friendships f where f.low_id = p.id or f.high_id = p.id) as friends
          from players p where p.code = ${code}`;
        if (!who.length) return bad('No player has that code.', 404);
        const w = who[0];
        if (w.email) await sql`delete from signin_attempts where email = ${w.email}`;
        await sql`delete from players where id = ${w.id}`;
        const removed = { code, name: w.name, claimed: !!w.email, rounds: w.rounds, friendships: w.friends };
        await audit(sql, me, 'player.delete', code, removed);
        return json({ ok: true, removed });
      }

      default: return bad('Unknown request.');
    }
  } catch (err) {
    return oops(sql, 'backroom:' + op.slice(0, 30), err);
  }
};

const notApprovedMsg = l => `“${l}” isn't an approved pair yet. Approve it in Word pool first.`;
/** Links (of those given) that are not approved pairs in the pool. */
async function unapprovedLinks(sql, links) {
  await ensurePool(sql);
  const st = await pairStatuses(sql, links);
  return [...new Set(links)].filter(l => st.get(l) !== 'approved');
}

/** A job whose worker died never reports back: end it so it stops holding a slot. */
async function sweepAiJobs(sql) {
  await sql`
    update ai_jobs set status = 'error', error = 'The AI worker stopped before finishing. Try again.', finished_at = now()
    where (status = 'running' and started_at < now() - interval '16 minutes')
       or (status = 'queued' and created_at < now() - interval '5 minutes')`;
}

function aiJobRow(j) {
  return { id: Number(j.id), kind: j.kind, status: j.status, input: j.input, progress: j.progress ?? null,
           error: j.error ?? null, usage: j.usage ?? null, createdAt: j.created_at, startedAt: j.started_at ?? null,
           finishedAt: j.finished_at ?? null };
}

function auditRow(r) {
  return { id: Number(r.id), at: r.at, actor: r.actor, action: r.action, target: r.target, detail: r.detail };
}
function sponsorRow(r) {
  return { id: Number(r.id), name: r.name, url: r.url ?? null, logoUrl: logoUrl(r.id, r.logo_v), archived: !!r.archived };
}

async function allPlacementById(sql, id) {
  const rows = await sql`select start_day::text as s, end_day::text as e from sponsorships where id = ${id}::bigint`;
  if (!rows.length) return [];
  const list = await placementsBetween(sql, rows[0].s, rows[0].e, { includeArchived: true });
  return list.filter(p => p.id === id);
}

/** Delivered impressions and clicks per placement: each day's events go to that day's winner. */
async function placementStats(sql, placements) {
  const out = new Map();
  if (!placements.length) return out;
  let from = placements[0].startDay, to = placements[0].endDay;
  for (const p of placements) { if (p.startDay < from) from = p.startDay; if (p.endDay > to) to = p.endDay; }
  const ev = await sponsorEvents(sql, from, to);
  const winners = winnersByDay(placements, from, to, { includeArchived: true });
  for (const [date, e] of ev) {
    const w = winners.get(date); if (!w) continue;
    const s = out.get(w.id) || { views: 0, clicks: 0 };
    s.views += e.views; s.clicks += e.clicks; out.set(w.id, s);
  }
  return out;
}

function placementRow(p, today, stats, others) {
  const s = stats.get(p.id) || { views: 0, clicks: 0 };
  const overlaps = p.archived ? [] : others
    .filter(o => o.id !== p.id && !o.archived && sharedDays(p, o) > 0).map(o => o.id);
  return { id: p.id, sponsorId: p.sponsorId, sponsorName: p.sponsor.name, logoUrl: p.sponsor.logoUrl,
           archived: p.archived, startDay: p.startDay, endDay: p.endDay, days: daysBetween(p.startDay, p.endDay) + 1,
           note: p.note, status: placementStatus(p, today), views: s.views, clicks: s.clicks,
           ctr: ctrOf(s.views, s.clicks), overlaps };
}

/** Soft warnings for a just-saved placement: who it overlaps and who wins the shared days. */
function overlapWarnings(self, live) {
  return live.filter(o => o.id !== self.id && sharedDays(self, o) > 0).map(o => {
    const shared = sharedDays(self, o), wins = beats(self, o);
    const range = o.startDay === o.endDay ? o.startDay : `${o.startDay} to ${o.endDay}`;
    return { id: o.id, sponsorName: o.sponsor.name, startDay: o.startDay, endDay: o.endDay, sharedDays: shared,
             winner: wins ? 'this' : 'other',
             msg: `Overlaps ${o.sponsor.name} (${range}) on ${shared} day${shared === 1 ? '' : 's'}. ` +
                  (wins ? 'This placement shows on those days.' : `${o.sponsor.name} shows on those days.`) };
  });
}

function memberRow(r) {
  return { id: Number(r.id), email: r.email, name: r.name, role: r.role,
           lastSeen: r.last_seen, createdAt: r.created_at, disabled: !!r.disabled };
}

/** Structural errors plus soft warnings against neighbouring schedule_days. */
async function checkDayFull(sql, date, name, holes) {
  const errors = checkDay({ name, holes });
  const list = Array.isArray(holes) ? holes.slice(0, 12) : [];
  const neighbours = await sql`
    select day::text as date, name, holes from schedule_days
    where day between ${addDays(date, -45)}::date and ${addDays(date, 45)}::date and day <> ${date}::date`;
  const warnings = dayWarnings(date, name, list, neighbours);
  return { errors, warnings };
}

/** One chain: structure, link familiarity, par, and pool duplicates. */
async function checkPuzzle(sql, body) {
  const seed = norm(body.seed);
  const words = Array.isArray(body.words) ? body.words.slice(0, 12).map(norm) : [];
  const errors = checkChain(seed, words);
  await ensurePool(sql);
  const st = await pairStatuses(sql, linksOf(words));
  const links = linksOf(words).map(text => ({ text, known: st.get(text) === 'approved', status: st.get(text) ?? null }));
  if (!errors.length) {
    const key = words.join(' ');
    const selfId = body.id != null ? Number(body.id) || 0 : 0;
    // An existing draft whose chain is unchanged is never its own duplicate — even
    // after a publish froze it into schedule_days (else it could never be re-saved).
    if (selfId > 0 && Number.isInteger(selfId)) {
      const [self] = await sql`select words from drafts where id = ${selfId}::bigint`;
      if (self && JSON.stringify(self.words) === JSON.stringify(words))
        return { errors, links, par: parOf(words) };
    }
    const [{ n }] = await sql`
      select count(*)::int as n from drafts
      where words = ${JSON.stringify(words)}::jsonb and id <> ${selfId}::bigint and status <> 'archived'`;
    const reserve = (SCHEDULE.leftovers || []).some(h => h.words.join(' ') === key);
    const [{ s }] = await sql`
      select count(*)::int as s from schedule_days, jsonb_array_elements(holes) h
      where h->'words' = ${JSON.stringify(words)}::jsonb`;
    if (n || s || (reserve && !selfId)) errors.push({ msg: 'That exact chain is already in the pool.' });
  }
  return { errors, links, par: words.length >= 2 ? parOf(words) : null };
}

/** Build-machine ops: identical semantics to the original backroom. */
async function buildOp(sql, op, body) {
  if (op === 'build_data') {
    const frozenDays = await sql`select day::text as day, name, holes from schedule_days order by day`;
    const drafts = await sql`select seed, words, links from drafts where status = 'approved'`;
    return json({ ok: true, frozenDays, drafts });
  }
  const list = Array.isArray(body.days) ? body.days.slice(0, 100) : [];
  if (op === 'refreeze') {
    // Replace the frozen schedule outright with a supplied ground truth.
    // Exists for exactly one situation: the frozen record is wrong.
    if (!list.length) return bad('no days supplied');
    await sql`delete from schedule_days`;
  }
  let saved = 0;
  for (const d of list) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date || ''))) continue;
    if (!Array.isArray(d.holes) || !d.holes.length || d.holes.length > 8) continue;
    const res = await sql`
      insert into schedule_days (day, name, holes)
      values (${d.date}::date, ${String(d.name || '').slice(0, 40)}, ${JSON.stringify(d.holes)}::jsonb)
      on conflict (day) do nothing returning day`;
    if (res.length) saved++;
  }
  return json({ ok: true, saved });
}

export const config = { path: '/api/backroom' };
