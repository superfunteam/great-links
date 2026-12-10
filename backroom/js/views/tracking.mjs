// Tracking (#/tracking, all roles): how the game is measured. Built from the one
// tracking registry (netlify/lib/tracking.mjs, staged verbatim to /backroom/js/tracking.mjs)
// so this page cannot drift from the code. Contract: ga4-spec.md.
import { api } from '../api.mjs';
import { h, mount, pageHeader, section, table, input, badge, emptyState, iconEl, descriptionList } from '../ui.mjs';

// ── Registry loading ─────────────────────────────────────────────────────────
// Imported lazily so a missing or broken registry only blanks the reference
// table, never the whole Backroom.
const loadRegistry = async () => {
  try {
    const mod = await import('../tracking.mjs');
    const list = mod.TRACKING || mod.default || [];
    return {
      list: Array.isArray(list) ? list.filter((e) => e && typeof e === 'object') : [],
      reports: Array.isArray(mod.REPORTS) ? mod.REPORTS : null,
      error: null,
    };
  } catch (error) {
    console.error('[tracking] registry failed to load', error);
    return { list: [], reports: null, error };
  }
};

// ── Normalisers (the registry shape is documented, but render whatever exists) ─
const arr = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const str = (v) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

const whereOf = (e) => arr(e.where).flatMap((w) => {
  if (typeof w === 'string') return [{ file: '', fn: w }];
  if (!w || typeof w !== 'object') return [];
  const fns = arr(w.fn ?? w.fns ?? w.function).map(str).filter(Boolean);
  const file = str(w.file);
  return fns.length ? fns.map((fn) => ({ file, fn })) : file ? [{ file, fn: '' }] : [];
});

const paramName = (p) => (typeof p === 'string' ? p : p && typeof p === 'object' ? str(p.name ?? p.key ?? p.param) : '');
const paramNote = (p) => (p && typeof p === 'object' ? str(p.desc ?? p.description ?? p.values ?? p.example) : '');

const ga4Of = (e) => arr(e.ga4).flatMap((g) => {
  if (typeof g === 'string') return g.split(/\s*[,+]\s*/).filter(Boolean).map((name) => ({ name, params: [], auto: false }));
  if (!g || typeof g !== 'object') return [];
  const names = arr(g.name ?? g.event).map(str).filter(Boolean);
  const params = arr(g.params).filter((p) => paramName(p));
  return (names.length ? names : ['']).map((name) => ({ name, params, auto: !!(g.auto ?? g.automatic), note: str(g.note ?? g.notes) }));
});

const reportOf = (r) => {
  if (typeof r === 'string') return { label: r, href: routeFor(r) };
  if (!r || typeof r !== 'object') return null;
  const label = str(r.label ?? r.name ?? r.title);
  if (!label) return null;
  const href = str(r.href ?? r.route);
  return { label, href: href ? (href.startsWith('#') ? href : `#${href}`) : routeFor(label) };
};

// Backroom report names link to their page; GA4 and other outside reports stay plain text.
const ROUTES = [
  [/^dashboard\b/i, '#/'],
  [/^analytics\b/i, '#/analytics'],
  [/^sponsor/i, '#/sponsors'],
  [/^(day|calendar)\b/i, '#/calendar'],
  [/^activity\b/i, '#/activity'],
];
const routeFor = (label) => ROUTES.find(([re]) => re.test(label))?.[1] || null;

// ── Areas ────────────────────────────────────────────────────────────────────
const AREAS = [
  { key: 'play', title: 'Play', description: 'Opening the game, moving between tabs, and playing a round.' },
  { key: 'social', title: 'Social', description: 'Sharing, friends, the club and player accounts.' },
  { key: 'content', title: 'Content & sponsors', description: 'Nods and sponsor placements on the home screen.' },
  { key: 'reliability', title: 'Reliability', description: 'Network failures the game reports about itself.' },
];
const AREA_ALIASES = { play: 'play', game: 'play', gameplay: 'play', social: 'social', club: 'social', account: 'social',
  content: 'content', sponsors: 'content', 'content & sponsors': 'content', 'content and sponsors': 'content',
  reliability: 'reliability', errors: 'reliability' };

const areaOf = (e) => {
  const named = AREA_ALIASES[str(e.area).trim().toLowerCase()];
  if (named) return named;
  const hay = [str(e.id), str(e.internal), ...ga4Of(e).map((g) => g.name)].join(' ').toLowerCase();
  if (/err|exception/.test(hay)) return 'reliability';
  if (/nod|sponsor|promotion/.test(hay)) return 'content';
  if (/share|friend|nudge|club|drill|join|invite|sign|login|claim|notif|remind/.test(hay)) return 'social';
  return 'play';
};

const searchText = (e) => [
  e.id, e.label, e.when, e.notes, e.internal,
  ...whereOf(e).flatMap((w) => [w.file, w.fn]),
  ...ga4Of(e).flatMap((g) => [g.name, g.note, g.auto ? 'automatic' : '', ...g.params.map((p) => `${paramName(p)} ${paramNote(p)}`)]),
  ...arr(e.reports).map((r) => reportOf(r)?.label),
  e.area, AREAS.find((a) => a.key === areaOf(e))?.title,
].map(str).join(' ').toLowerCase();

// ── Small pieces ─────────────────────────────────────────────────────────────
const LINK = 'font-medium text-zinc-950 underline decoration-zinc-950/20 underline-offset-4 hover:decoration-zinc-950 dark:text-white dark:decoration-white/20 dark:hover:decoration-white';
const MUTED = 'text-zinc-500 dark:text-zinc-400';
const code = (text) => h('code', { class: 'font-mono text-zinc-950 dark:text-white' }, text);
const none = (label = 'None') => h('span', { class: MUTED }, label);

const whereCell = (e) => {
  const ws = whereOf(e);
  if (!ws.length) return none('—');
  return h('ul', { role: 'list', class: 'grid gap-y-1' }, ws.map((w) => h('li', { class: 'font-mono break-words' },
    w.file ? h('span', { class: MUTED }, w.file) : null,
    w.file && w.fn ? [h('span', { class: MUTED, 'aria-hidden': 'true' }, ' → '), h('span', { class: 'sr-only' }, ', function ')] : null,
    w.fn ? h('span', { class: 'text-zinc-950 dark:text-white' }, w.fn) : null)));
};

const internalCell = (e) => {
  const items = arr(e.internal).map(str).filter(Boolean);
  if (!items.length) return none();
  return h('ul', { role: 'list', class: 'grid gap-y-1' }, items.map((k) =>
    h('li', {}, /^[a-z0-9_.*|]+$/i.test(k) ? code(k) : k)));
};

const ga4Cell = (e) => {
  const gs = ga4Of(e);
  if (!gs.length) return none();
  return h('ul', { role: 'list', class: 'grid gap-y-2' }, gs.map((g) => h('li', { class: 'grid gap-y-0.5' },
    h('div', { class: 'flex flex-wrap items-center gap-x-2 gap-y-1' },
      g.name ? h('code', { class: 'font-mono font-medium text-zinc-950 dark:text-white' }, g.name) : null,
      g.auto ? badge({ label: 'Automatic', tone: 'blue' }) : null),
    g.params.length
      ? h('p', { class: 'font-mono break-words text-zinc-500 dark:text-zinc-400' },
        g.params.map((p, i) => [i ? ', ' : '', paramName(p), paramNote(p) ? ` (${paramNote(p)})` : '']))
      : null,
    g.note ? h('p', { class: 'text-pretty text-zinc-500 dark:text-zinc-400' }, g.note) : null)));
};

const reportsCell = (e) => {
  const rs = arr(e.reports).map(reportOf).filter(Boolean);
  if (!rs.length) return none();
  return h('ul', { role: 'list', class: 'grid gap-y-1' }, rs.map((r) =>
    h('li', {}, r.href ? h('a', { href: r.href, class: LINK }, r.label) : r.label)));
};

const signalCell = (e) => h('div', { class: 'grid gap-y-0.5' },
  h('p', { class: 'font-medium text-zinc-950 dark:text-white' }, str(e.label) || str(e.id) || 'Untitled'),
  e.notes ? h('p', { class: 'text-pretty text-zinc-500 dark:text-zinc-400' }, str(e.notes)) : null);

const COLUMNS = [
  { key: 'label', label: 'Signal', class: 'min-w-44 align-top whitespace-normal', render: signalCell },
  { key: 'when', label: 'When it fires', class: 'min-w-56 align-top whitespace-normal text-pretty', render: (e) => str(e.when) || none('—') },
  { key: 'where', label: 'Where in code', class: 'min-w-52 align-top whitespace-normal', render: whereCell },
  { key: 'internal', label: 'Internal event', class: 'align-top', render: internalCell },
  { key: 'ga4', label: 'GA4 event and params', class: 'min-w-60 align-top whitespace-normal', render: ga4Cell },
  { key: 'reports', label: 'Used in', class: 'min-w-40 align-top whitespace-normal', render: reportsCell },
];

// Below md the six columns do not fit; each signal becomes a stacked description list.
const stacked = (rows) => h('ul', { role: 'list', class: 'divide-y divide-zinc-950/5 border-t border-zinc-950/10 dark:divide-white/5 dark:border-white/10' },
  rows.map((e) => h('li', { class: 'grid gap-y-2 py-5' },
    h('div', { class: 'grid gap-y-1 text-base/6' },
      h('h4', { class: 'font-medium text-balance text-zinc-950 dark:text-white' }, str(e.label) || str(e.id) || 'Untitled'),
      e.when ? h('p', { class: 'text-pretty text-zinc-700 dark:text-zinc-300' }, str(e.when)) : null,
      e.notes ? h('p', { class: 'text-pretty text-zinc-500 dark:text-zinc-400' }, str(e.notes)) : null),
    descriptionList([
      ['Where in code', whereCell(e)],
      ['Internal event', internalCell(e)],
      ['GA4 event', ga4Cell(e)],
      ['Used in', reportsCell(e)],
    ]))));

// ── Static content ───────────────────────────────────────────────────────────
const DIMENSIONS = ['day', 'hole_number', 'mode', 'result', 'nod_type', 'content_type'];
const USER_PROPS = ['master_mode', 'has_club', 'streak_bucket'];
const KEY_EVENTS = ['level_end', 'share', 'join_group', 'select_promotion'];

const codeList = (items) => h('span', {}, items.map((x, i) => [i ? ', ' : '', code(x)]));

const STEPS = [
  { title: 'Create a GA4 property', body: ['In Google Analytics, create a property for the game, then add a Web data stream for ', code('great-links.superfun.games'), '.'] },
  { title: 'Copy the Measurement ID', body: ['Open the stream and copy its Measurement ID. It looks like ', code('G-XXXXXXXXXX'), '.'] },
  { title: 'Paste it into the Backroom', body: ['The owner pastes it in ', h('a', { href: '#/settings', class: LINK }, 'Settings'), ', under Analytics, and saves. Players pick it up within five minutes. No publish is needed.'] },
  { title: 'Watch events arrive', body: ['Turn on Debug mode in the same section, then open Admin, then DebugView in GA4. Play a hole in the game and the events show up within a few seconds.'] },
  { title: 'Register custom dimensions', body: ['In Admin, then Custom definitions, add event-scoped dimensions for ', codeList(DIMENSIONS), ', and user-scoped dimensions for ', codeList(USER_PROPS), '. GA4 only reports on parameters you register.'] },
  { title: 'Mark key events', body: ['In Admin, then Events, mark ', codeList(KEY_EVENTS), ' as key events. Turn Debug mode off when you are done testing.'] },
];

const steps = () => h('ol', { role: 'list', class: 'grid max-w-[65ch] gap-y-5' },
  STEPS.map((s, i) => h('li', { class: 'flex gap-x-4' },
    h('div', { class: 'flex h-7 shrink-0 items-center sm:h-6' },
      h('span', { class: 'flex size-7 items-center justify-center rounded-full bg-zinc-950/5 text-sm/5 font-medium text-zinc-950 tabular-nums sm:size-6 sm:text-xs/5 dark:bg-white/10 dark:text-white', 'aria-hidden': 'true' }, String(i + 1))),
    h('div', { class: 'grid min-w-0 gap-y-1 text-base/7 sm:text-sm/6' },
      h('h3', { class: 'font-medium text-balance text-zinc-950 dark:text-white' }, s.title),
      h('p', { class: 'text-pretty text-zinc-600 dark:text-zinc-400' }, s.body)))));

// Every internal report, what feeds it, and exactly how each number is computed.
// The registry's REPORTS list wins when it has one; this copy is the fallback.
const FALLBACK_REPORTS = [
  { title: 'Dashboard', href: '#/', sources: ['players', 'rounds', 'events'], metrics: [
    ['Players', 'Every player profile ever created.', 'players'],
    ['Active players', 'Players seen in the last 7 days.', 'players.seen_at'],
    ['Rounds today', 'Finished rounds for today’s puzzle (Eastern time).', 'rounds'],
    ['Rounds', 'Finished rounds for the last 7 puzzle days.', 'rounds'],
    ['Completion', 'Finished rounds ÷ round_start events, last 7 puzzle days, capped at 100%. Resumes and practice rounds do not count as starts.', 'rounds, events'],
    ['Nod clicks', 'nod_click events in the last 7 days.', 'events'],
    ['Rounds played chart', 'Finished rounds per puzzle day, last 14 days.', 'rounds'],
  ] },
  { title: 'Analytics', href: '#/analytics', sources: ['rounds', 'events'], metrics: [
    ['Plays', 'Finished rounds per puzzle day in the range.', 'rounds'],
    ['Players', 'Distinct players with a finished round in the range.', 'rounds.player_id'],
    ['Completion rate', 'Plays ÷ round_start events for the same days, capped at 100%.', 'rounds, events'],
    ['Average vs par', 'Mean of strokes − par across finished rounds.', 'rounds'],
    ['Under par', 'Finished rounds where strokes < par.', 'rounds'],
    ['Nod clicks', 'nod_click events, counted by puzzle day.', 'events'],
    ['Nod click rate', 'Nod clicks ÷ plays.', 'events, rounds'],
  ] },
  { title: 'Sponsors report', href: '#/sponsors', sources: ['events', 'sponsorships'], metrics: [
    ['Views', 'sponsor_view events on days this placement won the home slot. The game sends one per device per day.', 'events'],
    ['Clicks', 'sponsor_click events on those same days.', 'events'],
    ['CTR', 'Clicks ÷ views.', 'events'],
    ['Days won', 'Days in the run where this placement was the one shown.', 'sponsorships'],
  ] },
  { title: 'Day stats', href: '#/calendar', sources: ['rounds'], metrics: [
    ['Plays', 'Finished rounds for that puzzle day.', 'rounds'],
    ['Average vs par', 'Mean of strokes − par for that day.', 'rounds'],
    ['Per-hole average and worst', 'Strokes per hole, read from each round’s marks.', 'rounds.marks'],
  ] },
];

const normReport = (r) => {
  if (!r || typeof r !== 'object') return null;
  const title = str(r.title ?? r.name ?? r.label);
  if (!title) return null;
  const href = str(r.href ?? r.route);
  const metrics = arr(r.metrics).map((m) => (Array.isArray(m)
    ? [str(m[0]), str(m[1]), str(m[2])]
    : m && typeof m === 'object' ? [str(m.name ?? m.label), str(m.def ?? m.definition ?? m.desc), str(m.src ?? m.source)] : null))
    .filter((m) => m && m[0]);
  return { title, href: href ? (href.startsWith('#') ? href : `#${href}`) : routeFor(title), sources: arr(r.sources).map(str).filter(Boolean), metrics };
};

const reportBlock = (r) => h('div', { class: 'grid content-start gap-y-3' },
  h('div', { class: 'grid gap-y-1' },
    h('h3', { class: 'text-base font-semibold text-balance text-zinc-950 sm:text-sm dark:text-white' },
      r.href ? h('a', { href: r.href, class: LINK }, r.title) : r.title),
    r.sources.length ? h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, 'Reads ', codeList(r.sources), '.') : null),
  r.metrics.length ? descriptionList(r.metrics.map(([name, def, src]) => [name, h('div', { class: 'grid gap-y-1' },
    def ? h('p', { class: 'text-pretty' }, def) : null,
    src ? h('p', { class: 'font-mono text-zinc-400 dark:text-zinc-500' }, src) : null)])) : null);

const privacy = () => h('div', { class: 'flex max-w-[65ch] gap-x-3' },
  h('div', { class: 'flex h-7 shrink-0 items-center sm:h-6' }, iconEl('shield-check', 'size-5 shrink-0 fill-brand-600 sm:size-4 dark:fill-brand-500')),
  h('div', { class: 'grid gap-y-3 text-base/7 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-400' },
    h('p', {}, h('strong', { class: 'font-medium text-zinc-950 dark:text-white' }, 'Opt-outs are honoured. '),
      'If a browser sends Global Privacy Control or Do Not Track, the game never loads Google Analytics for that visitor. Our own internal events still count plays, anonymously.'),
    h('p', {}, h('strong', { class: 'font-medium text-zinc-950 dark:text-white' }, 'No personal data goes to Google. '),
      'GA4 receives puzzle days, hole numbers, scores and fixed labels only. Never names, emails, friend codes, guesses or answers.'),
    h('p', {}, h('strong', { class: 'font-medium text-zinc-950 dark:text-white' }, 'Internal events stay minimal. '),
      'Each row in ', code('events'), ' keeps the event kind, the puzzle day, a timestamp and, when known, the player’s id. Nothing else.')));

// GA4 connection status, for the owner only (the settings op is owner-only).
const connection = async (isOwner) => {
  if (!isOwner) return null;
  let a = null;
  try { a = (await api('settings'))?.analytics || null; } catch { return null; }
  const on = !!a?.ga4;
  return h('div', { class: 'flex items-start gap-x-2 text-base/6 sm:text-sm/6' },
    h('div', { class: 'flex h-lh shrink-0 items-center' },
      on ? iconEl('check-circle', 'size-5 shrink-0 fill-brand-600 sm:size-4 dark:fill-brand-500') : iconEl('information-circle', 'size-5 shrink-0 fill-zinc-400 sm:size-4 dark:fill-zinc-500')),
    h('p', { class: 'min-w-0 text-pretty text-zinc-500 dark:text-zinc-400' },
      on
        ? [h('span', { class: 'font-medium text-zinc-950 dark:text-white' }, 'Sending to ', h('span', { class: 'font-mono' }, a.ga4)), a.ga4Debug ? ', with debug mode on.' : '.']
        : [h('span', { class: 'font-medium text-zinc-950 dark:text-white' }, 'Not connected yet.'), ' Follow the steps below.']));
};

// ── View ─────────────────────────────────────────────────────────────────────
export default async function view({ isOwner } = {}) {
  const [{ list, reports: regReports, error }, status] = await Promise.all([loadRegistry(), connection(isOwner)]);
  const reportList = ((regReports?.length ? regReports : FALLBACK_REPORTS).map(normReport).filter(Boolean));
  const entries = list.map((e) => ({ e, area: areaOf(e), text: searchText(e) }));
  const ga4Count = new Set(entries.flatMap(({ e }) => ga4Of(e).map((g) => g.name).filter(Boolean))).size;

  // ── Event reference ────────────────────────────────────────────────────────
  const results = h('div', { class: 'grid gap-y-10' });
  const count = h('p', { class: 'text-base/6 text-zinc-500 tabular-nums sm:text-sm/6 dark:text-zinc-400', 'aria-live': 'polite' });
  const search = input({ type: 'search', name: 'tracking-search', 'aria-label': 'Search signals', placeholder: 'Search events, params, files…', autocomplete: 'off', spellcheck: 'false', class: 'pr-3 pl-10 sm:pl-9' });

  const render = () => {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = entries.filter(({ text }) => terms.every((t) => text.includes(t)));
    count.textContent = terms.length
      ? `${hits.length} of ${entries.length} ${entries.length === 1 ? 'signal' : 'signals'}`
      : `${entries.length} ${entries.length === 1 ? 'signal' : 'signals'}, ${ga4Count} GA4 ${ga4Count === 1 ? 'event' : 'events'}`;
    if (!hits.length) {
      mount(results, emptyState({ title: 'No signals match', body: 'Try an event name like level_end, a parameter like hole_number, or a file name.' }));
      return;
    }
    mount(results, AREAS.map((a) => {
      const rows = hits.filter((x) => x.area === a.key).map((x) => x.e);
      if (!rows.length) return null;
      return h('section', { class: 'grid gap-y-4', 'aria-label': a.title },
        h('div', { class: 'grid gap-y-1' },
          h('h3', { class: 'text-base font-semibold text-balance text-zinc-950 sm:text-sm dark:text-white' }, a.title),
          h('p', { class: 'max-w-[65ch] text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, a.description)),
        h('div', { class: 'max-md:hidden' }, table({ columns: COLUMNS, rows })),
        h('div', { class: 'md:hidden' }, stacked(rows)));
    }));
  };
  search.addEventListener('input', render);

  const reference = error || !entries.length
    ? emptyState({
      title: error ? 'The event list could not load' : 'No signals are registered yet',
      body: error ? 'The tracking registry is missing from this build. Publish again, then reload this page.' : 'Signals appear here once they are added to the tracking registry.',
    })
    : (render(), h('div', { class: 'grid gap-y-8' },
      h('div', { class: 'flex flex-wrap items-center justify-between gap-x-6 gap-y-3' },
        h('div', { class: 'relative w-full sm:max-w-xs' },
          search,
          h('div', { class: 'pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3' },
            iconEl('magnifying-glass', 'size-5 shrink-0 fill-zinc-400 sm:size-4 dark:fill-zinc-500'))),
        count),
      results));

  return h('div', { class: 'grid gap-y-12' },
    pageHeader({
      title: 'Tracking',
      description: 'Every signal the game records: when it fires, where it lives in the code, what it sends, and which report uses it. This page is generated from the same list the game uses, so it cannot fall out of date.',
    }),
    section({ title: 'What we collect' },
      h('div', { class: 'grid max-w-[65ch] gap-y-3 text-base/7 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-400' },
        h('p', {}, 'The game records two kinds of signal. Internal events and finished rounds land in our own database and power the Backroom reports. When a GA4 Measurement ID is set, the same moments are also sent to Google Analytics 4 for deeper analysis.'),
        h('p', {}, 'We collect puzzle days, hole numbers, scores, game modes and fixed labels. We never collect names, emails, friend codes, guesses or answers.'))),
    section({ title: 'Connect GA4', description: 'About ten minutes, once. After that the game sends events on its own.' },
      status, steps()),
    section({ title: 'Event reference', description: 'Grouped by area. Select a report name to open it in the Backroom.' }, reference),
    section({ title: 'Internal reports', description: 'Which tables and events feed each Backroom report, and exactly how each number is computed.' },
      h('div', { class: 'grid gap-x-12 gap-y-10 lg:grid-cols-2' }, reportList.map(reportBlock))),
    section({ title: 'Privacy' }, privacy()));
}
