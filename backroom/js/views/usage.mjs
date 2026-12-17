// Usage (#/usage): every call the Backroom made to Opus through the Netlify AI
// Gateway, with the credits each one used. Any role can look.
// Server contract: ai_usage {from?, to?, staff? (staff id), kind?, page? (from 0)} → {totals,
// byDay, byKind, byStaff:[{id,name,…}], items, total, perPage, creditsPerUsd, prices}.
// Credits reproduce Netlify's charge: each successful call's tokens × the model's
// published AI Gateway rate × credits per USD. Failed calls are not billed.
import { api } from '../api.mjs';
import { h, mount, pageHeader, section, statGrid, table, badge, select, dialog, descriptionList, copyText, emptyState, errorState, skeleton, iconEl, button, id, fmt } from '../ui.mjs';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
];
const DEFAULT_RANGE = '30';

export const KIND_LABEL = {
  seed_chains: 'Rank seed chains',
  generate_puzzle: 'Generate puzzle',
  generate_course: 'Build course',
  suggest_pairs: 'Suggest pairs',
  rate_pairs: 'Rate pairs',
  scout_seeds: 'Scout seeds',
};
const kindLabel = (k) => KIND_LABEL[k] || (k ? String(k).replace(/_/g, ' ') : 'Unknown');

const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (date, n) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const n0 = (v) => (Number.isFinite(+v) ? +v : 0);
const credNf = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const credSmallNf = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const credits = (v) => (v == null || Number.isNaN(+v) ? '—' : (+v < 10 ? credSmallNf : credNf).format(+v));
const usdNf = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdSmallNf = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 3, maximumFractionDigits: 3 });
const usd = (v) => (v == null || Number.isNaN(+v) ? '—' : (+v > 0 && +v < 0.1 ? usdSmallNf : usdNf).format(+v));
const compactNf = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const tokens = (v) => (v == null || Number.isNaN(+v) ? '—' : +v >= 10000 ? compactNf.format(+v) : fmt.num(+v));
const seconds = (ms) => (ms == null || Number.isNaN(+ms) ? '—' : +ms < 1000 ? `${Math.round(+ms)} ms` : `${(+ms / 1000).toFixed(+ms < 60000 ? 1 : 0)} s`);

// ── Segmented control (native radios), as in analytics ───────────────────────
const segmented = ({ label, options, value, onChange }) => {
  const name = id('seg');
  return h('fieldset', { class: 'min-w-0' },
    h('legend', { class: 'sr-only' }, label),
    h('div', { class: 'inline-flex rounded-lg bg-zinc-950/5 p-0.5 dark:bg-white/5' },
      options.map((o) => h('label', {
        class: 'relative rounded-md px-3 py-1 text-base/6 font-medium text-zinc-600 select-none hover:text-zinc-950 has-checked:bg-white has-checked:text-zinc-950 has-checked:shadow-xs has-checked:ring-1 has-checked:ring-zinc-950/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-brand-600 sm:text-sm/6 dark:text-zinc-400 dark:hover:text-white dark:has-checked:bg-white/10 dark:has-checked:text-white dark:has-checked:shadow-none dark:has-checked:ring-white/10',
      },
        h('input', {
          type: 'radio', name, value: o.value, checked: o.value === value, 'aria-label': o.label,
          class: 'absolute inset-0 size-full cursor-pointer appearance-none rounded-md focus:outline-hidden',
          'on:change': (e) => { if (e.target.checked) onChange(o.value); },
        }),
        o.label))));
};

// ── Bar chart: credits per day (same construction as analytics) ──────────────
const niceMax = (v) => {
  if (v <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(v));
  const step = [1, 2, 2.5, 5, 10].find((x) => x * mag * 4 >= v) * mag;
  return step * 4;
};
const SVG = 'http://www.w3.org/2000/svg';
const s = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const k of kids.flat(Infinity)) if (k != null) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};

const creditsChart = (days) => {
  const n = days.length;
  const total = days.reduce((a, d) => a + n0(d.credits), 0);
  if (!n || !total) return emptyState({ title: 'No AI use in the last 30 days', body: 'Credits show up here once someone uses Author tools, Build with AI or Word pool.' });
  const peak = Math.max(...days.map((d) => n0(d.credits)));
  const top = niceMax(peak);
  const ticks = [top, top / 2, 0];
  const titleId = id('chart-title');
  const descId = id('chart-desc');
  const slot = 100 / n;
  const gap = n > 60 ? 0.2 : 0.25;
  const tip = h('div', { class: 'pointer-events-none absolute bottom-(--tip-y) left-(--tip-x) z-10 -translate-x-1/2 rounded-md bg-zinc-950 px-2 py-1 text-sm/5 whitespace-nowrap text-white tabular-nums dark:bg-white dark:text-zinc-950', hidden: true });
  const bars = [];
  const hits = [];
  days.forEach((d, i) => {
    const pct = (n0(d.credits) / top) * 100;
    const bar = s('rect', {
      x: `${(i + gap / 2) * slot}%`, width: `${slot * (1 - gap)}%`, y: `${100 - pct}%`, height: `${pct}%`, rx: 2,
      class: 'fill-brand-500 data-active:fill-brand-700 dark:fill-brand-500 dark:data-active:fill-brand-300',
    });
    bars.push(bar);
    const hit = s('rect', { x: `${i * slot}%`, width: `${slot}%`, y: '0', height: '100%', class: 'fill-transparent' });
    hit.addEventListener('mouseenter', () => {
      bar.setAttribute('data-active', '');
      tip.textContent = `${fmt.dateShort(d.date)} · ${credits(d.credits)} credits · ${fmt.num(d.calls)} ${n0(d.calls) === 1 ? 'call' : 'calls'}`;
      tip.style.setProperty('--tip-x', `${Math.min(88, Math.max(12, (i + 0.5) * slot))}%`);
      tip.style.setProperty('--tip-y', `calc(${pct}% + 0.5rem)`);
      tip.hidden = false;
    });
    hit.addEventListener('mouseleave', () => { bar.removeAttribute('data-active'); tip.hidden = true; });
    hits.push(hit);
  });
  const svg = s('svg', { class: 'absolute inset-0 size-full overflow-hidden', role: 'img', 'aria-labelledby': titleId, 'aria-describedby': descId },
    s('title', { id: titleId }, 'Credits per day'),
    s('desc', { id: descId }, `${credits(total)} credits from ${fmt.date(days[0].date)} to ${fmt.date(days[n - 1].date)}. Busiest day: ${credits(peak)} credits.`),
    ticks.map((t) => s('line', { x1: '0', x2: '100%', y1: `${100 - (t / top) * 100}%`, y2: `${100 - (t / top) * 100}%`, class: t === 0 ? 'stroke-zinc-950/15 dark:stroke-white/15' : 'stroke-zinc-950/5 dark:stroke-white/10', 'stroke-width': 1, 'shape-rendering': 'crispEdges' })),
    s('g', { transform: 'translate(0 2)' }, bars),
    hits);
  const mid = days[Math.floor((n - 1) / 2)];
  return h('figure', { class: 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-2' },
    h('div', { class: 'relative h-48 w-[5ch] text-right text-sm/5 text-zinc-500 tabular-nums dark:text-zinc-400', 'aria-hidden': 'true' },
      ticks.map((t) => h('span', { class: 'absolute top-(--tick) right-0 -translate-y-1/2', style: { '--tick': `${100 - (t / top) * 100}%` } }, credits(t)))),
    h('div', { class: 'relative h-48' }, svg, tip),
    h('div', { 'aria-hidden': 'true' }),
    h('div', { class: 'flex justify-between gap-x-4 text-sm/5 text-zinc-500 tabular-nums dark:text-zinc-400', 'aria-hidden': 'true' },
      h('span', {}, fmt.dateShort(days[0].date)),
      n > 2 ? h('span', { class: 'max-sm:hidden' }, fmt.dateShort(mid.date)) : null,
      h('span', {}, fmt.dateShort(days[n - 1].date))));
};

// Small breakdown table: label · calls · credits.
const breakdown = (rows, labelOf, empty) => table({
  dense: true,
  empty,
  columns: [
    { key: 'label', label: 'Name', render: (r) => h('span', { class: 'inline-block max-w-48 truncate align-bottom font-medium text-zinc-950 dark:text-white' }, labelOf(r)) },
    { key: 'calls', label: 'Calls', align: 'right', render: (r) => h('span', { class: 'tabular-nums' }, fmt.num(n0(r.calls))) },
    { key: 'credits', label: 'Credits', align: 'right', render: (r) => h('span', { class: 'tabular-nums' }, credits(r.credits)) },
  ],
  rows: rows.slice().sort((a, b) => n0(b.credits) - n0(a.credits)),
});

// The per-model rates the server used (USD per million tokens), in a disclosure.
const RATE_COLS = [['input', 'Input'], ['output', 'Output'], ['cacheWrite', 'Cache write'], ['cacheRead', 'Cache read']];
const ratesDisclosure = (prices, rate) => {
  const rows = Object.entries(prices && typeof prices === 'object' ? prices : {}).filter(([, p]) => p && typeof p === 'object');
  if (!rows.length) return null;
  const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return h('details', { class: 'group mt-1' },
    h('summary', { class: 'inline-flex cursor-pointer items-center gap-x-1 rounded-md text-base/6 font-medium text-zinc-950 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 sm:text-sm/6 dark:text-white [&::-webkit-details-marker]:hidden' },
      iconEl('chevron-right', 'size-4 shrink-0 fill-zinc-500 group-open:rotate-90 dark:fill-zinc-400'), 'Rates used'),
    h('div', { class: 'mt-3 grid gap-y-2' },
      table({
        dense: true,
        columns: [
          { key: 'model', label: 'Model', render: (r) => h('span', { class: 'font-mono text-zinc-950 dark:text-white' }, r.model) },
          ...RATE_COLS.map(([k, label]) => ({ key: k, label, align: 'right', render: (r) => h('span', { class: 'tabular-nums', title: r[k] == null ? null : `${credits(+r[k] * rate)} credits per million tokens` }, r[k] == null ? '—' : money.format(+r[k])) })),
        ],
        rows: rows.map(([model, p]) => ({ model, ...p })),
      }),
      h('p', { class: 'text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, `US dollars per million tokens. Multiply by ${fmt.num(rate)} for credits.`)));
};

const statusBadge = (r) => {
  if (r.stopReason === 'refusal') return badge({ label: 'Refused', tone: 'amber', title: r.error || 'Opus declined this request.' });
  if (r.ok === false) return badge({ label: 'Failed', tone: 'red', title: `Not billed: the request didn’t complete.${r.error ? ` ${r.error}` : ''}` });
  if (r.stopReason === 'max_tokens') return badge({ label: 'Cut off', tone: 'amber', title: 'The answer ran past its length limit.' });
  return badge({ label: 'OK', tone: 'brand' });
};

const idRow = (label, value) => [label, value
  ? h('div', { class: 'flex min-w-0 items-center gap-x-2' },
    h('code', { class: 'min-w-0 truncate font-mono text-sm/6 text-zinc-700 dark:text-zinc-300', title: value }, value),
    button({ icon: 'clipboard-document', variant: 'ghost', size: 'sm', 'aria-label': `Copy ${label}`, title: `Copy ${label}`, onClick: () => copyText(value, `${label} copied.`) }))
  : 'Not recorded'];

const callDialog = (r) => {
  const failed = r.ok === false;
  dialog({
    title: `${kindLabel(r.kind)} call`,
    description: r.at ? fmt.dateTime(r.at) : null,
    size: 'lg',
    body: h('div', { class: 'grid gap-y-4' },
      descriptionList([
        ['Status', h('div', { class: 'flex flex-wrap items-center gap-2' }, statusBadge(r), r.stopReason ? h('span', { class: 'font-mono text-sm/6' }, r.stopReason) : null)],
        r.error ? ['Reason', r.error] : null,
        ['Person', r.staff || 'Unknown'],
        ['Model', r.model ? h('span', { class: 'font-mono' }, r.model) : '—'],
        ['Input tokens', h('span', { class: 'tabular-nums' }, fmt.num(r.inputTokens))],
        ['Output tokens', h('span', { class: 'tabular-nums' }, fmt.num(r.outputTokens))],
        ['Cache read', h('span', { class: 'tabular-nums' }, fmt.num(r.cacheReadTokens ?? 0))],
        ['Cache write', h('span', { class: 'tabular-nums' }, fmt.num(r.cacheWriteTokens ?? 0))],
        ['Duration', h('span', { class: 'tabular-nums' }, seconds(r.ms))],
        ['Credits', h('span', { class: 'tabular-nums' }, failed ? '0 (not billed: the request didn’t complete)' : `${credits(r.credits)} (${usd(r.costUsd)})`)],
        r.priced === false ? ['Rate', 'No published rate for this model, so it is not counted.'] : null,
        r.jobId != null ? ['Job', h('span', { class: 'tabular-nums' }, `#${r.jobId}`)] : null,
        idRow('Request ID', r.requestId),
        idRow('Netlify request ID', r.nfRequestId),
      ]),
      h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' },
        'Share the request IDs with Netlify or Anthropic support if a call needs looking into.')),
    actions: [{ label: 'Close', variant: 'secondary' }],
  });
};

const logColumns = [
  { key: 'at', label: 'Time', render: (r) => (r.at ? h('time', { datetime: r.at, title: fmt.dateTime(r.at), class: 'tabular-nums' }, fmt.dateTime(r.at)) : '—') },
  { key: 'kind', label: 'Feature', render: (r) => h('span', { class: 'font-medium text-zinc-950 dark:text-white' }, kindLabel(r.kind)) },
  { key: 'staff', label: 'Person', render: (r) => (r.staff ? h('span', { class: 'inline-block max-w-40 truncate align-bottom' }, r.staff) : h('span', { class: 'text-zinc-500 dark:text-zinc-400' }, 'Unknown')) },
  { key: 'tokens', label: 'Tokens in / out', align: 'right', render: (r) => h('span', { class: 'tabular-nums', title: [r.cacheReadTokens ? `${fmt.num(r.cacheReadTokens)} read from cache` : null, r.cacheWriteTokens ? `${fmt.num(r.cacheWriteTokens)} written to cache` : null].filter(Boolean).join(' · ') || null }, `${tokens(r.inputTokens)} / ${tokens(r.outputTokens)}`) },
  { key: 'ms', label: 'Duration', align: 'right', render: (r) => h('span', { class: 'tabular-nums' }, seconds(r.ms)) },
  { key: 'status', label: 'Status', render: (r) => h('div', { class: 'flex items-center gap-x-2' }, statusBadge(r),
    r.error && (r.ok === false || r.stopReason === 'refusal') ? h('span', { class: 'inline-block max-w-56 truncate text-zinc-500 dark:text-zinc-400', title: r.error }, r.error) : null) },
  { key: 'credits', label: 'Credits', align: 'right', render: (r) => h('span', { class: 'font-medium text-zinc-950 tabular-nums dark:text-white', title: r.ok === false ? 'Not billed: the request didn’t complete.' : null }, r.ok === false ? '0' : credits(r.credits)) },
];

export default async function view({ query }) {
  const state = {
    range: RANGES.some((r) => r.value === query?.range) ? query.range : DEFAULT_RANGE,
    kind: Object.hasOwn(KIND_LABEL, query?.kind || '') ? query.kind : '',
    staff: /^\d+$/.test(String(query?.staff || '')) ? String(query.staff) : '',
    page: 1,
  };
  const params = () => {
    const to = todayET();
    return {
      from: addDays(to, -(Number(state.range) - 1)), to, page: state.page - 1, // server pages from 0
      ...(state.kind ? { kind: state.kind } : {}), ...(state.staff ? { staff: state.staff } : {}),
    };
  };
  const persist = () => {
    const q = new URLSearchParams();
    if (state.range !== DEFAULT_RANGE) q.set('range', state.range);
    if (state.kind) q.set('kind', state.kind);
    if (state.staff) q.set('staff', state.staff);
    const str = q.toString();
    try { history.replaceState(null, '', `#/usage${str ? `?${str}` : ''}`); } catch { /* */ }
  };

  let data = await api('ai_usage', params());
  const people = new Map(); // id → name, kept across loads so the person filter keeps its options

  const noteEl = h('div');
  const statsEl = h('div');
  const chartEl = h('div');
  const kindTableEl = h('div');
  const staffTableEl = h('div');
  const logEl = h('div', { class: 'grid gap-y-4', 'aria-live': 'polite' });

  const kindSel = select({ name: 'usage-kind', value: state.kind, 'aria-label': 'Filter by feature' },
    [{ value: '', label: 'All features' }, ...Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))]);
  kindSel.control.addEventListener('change', () => { state.kind = kindSel.value; state.page = 1; reload(); });
  const staffSel = select({ name: 'usage-staff', value: state.staff, 'aria-label': 'Filter by person' }, [{ value: '', label: 'Everyone' }]);
  staffSel.control.addEventListener('change', () => { state.staff = staffSel.value; state.page = 1; reload(); });
  const paintStaffOptions = () => {
    for (const p of data?.byStaff || []) if (p?.id != null) people.set(String(p.id), p.name || 'Removed member');
    if (state.staff && !people.has(state.staff)) people.set(state.staff, 'Selected person');
    const opts = [...people].sort((a, b) => a[1].localeCompare(b[1]));
    staffSel.control.replaceChildren(h('option', { value: '' }, 'Everyone'), ...opts.map(([v, n]) => h('option', { value: v }, n)));
    staffSel.value = state.staff;
  };

  const paint = () => {
    persist();
    const t = data?.totals || {};
    const rate = n0(data?.creditsPerUsd) || 180;
    const rangeText = RANGES.find((r) => r.value === state.range)?.label || '';
    mount(noteEl, h('div', { class: 'flex items-start gap-x-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
      h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, iconEl('information-circle', 'size-4 shrink-0 fill-zinc-500 dark:fill-zinc-400')),
      h('div', { class: 'grid min-w-0 flex-1 gap-y-1' },
        h('p', { class: 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, 'How credits are counted'),
        h('p', { class: 'max-w-[75ch] text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' },
          `Credits are calculated from each call’s token counts at Netlify’s published AI Gateway rates ($1 = ${fmt.num(rate)} credits). Calls that fail are not billed. Netlify’s team-wide total is under Usage & billing → Account usage insights.`),
        ratesDisclosure(data?.prices, rate))));
    const inTok = n0(t.inputTokens), outTok = n0(t.outputTokens);
    mount(statsEl, statGrid([
      { label: 'Credits', value: credits(t.credits ?? 0), sub: `Last ${rangeText}` },
      { label: 'In dollars', value: usd(t.costUsd ?? (n0(t.credits) / rate)), sub: `At $1 = ${fmt.num(rate)} credits` },
      { label: 'Calls', value: fmt.num(n0(t.calls)), sub: 'To Opus via the AI Gateway' },
      { label: 'Tokens', value: tokens(inTok + outTok), sub: `${tokens(inTok)} in · ${tokens(outTok)} out` },
    ]));
    mount(chartEl, creditsChart(Array.isArray(data?.byDay) ? data.byDay.filter((d) => d && d.date) : []));
    mount(kindTableEl, breakdown(Array.isArray(data?.byKind) ? data.byKind : [], (r) => kindLabel(r.kind), 'No calls in this range.'));
    mount(staffTableEl, breakdown(Array.isArray(data?.byStaff) ? data.byStaff : [], (r) => r.name || 'Unknown', 'No calls in this range.'));
    paintStaffOptions();
    paintLog();
  };

  const paintLog = () => {
    const items = Array.isArray(data?.items) ? data.items : [];
    const total = data?.total == null ? items.length : n0(data.total);
    if (!items.length) {
      mount(logEl, emptyState({
        title: state.kind || state.staff ? 'No calls match' : 'No calls yet',
        body: state.kind || state.staff ? 'Nothing matches these filters in this range.' : 'Calls show up here as soon as someone asks Opus for help.',
        action: state.kind || state.staff ? button({ label: 'Clear filters', onClick: () => { state.kind = ''; state.staff = ''; kindSel.value = ''; staffSel.value = ''; state.page = 1; reload(); } }) : null,
      }));
      return;
    }
    const size = n0(data?.perPage) || n0(data?.pageSize) || 100;
    const start = (state.page - 1) * size;
    const prev = button({ label: 'Previous', icon: 'chevron-left', size: 'sm', disabled: state.page <= 1, onClick: () => { state.page -= 1; reload({ logOnly: true }); } });
    const next = button({ label: 'Next', size: 'sm', disabled: start + items.length >= total, onClick: () => { state.page += 1; reload({ logOnly: true }); } });
    mount(logEl,
      table({ columns: logColumns, rows: items, dense: true, onRow: callDialog }),
      h('div', { class: 'flex flex-wrap items-center justify-between gap-3' },
        h('p', { class: 'text-base/6 text-zinc-500 tabular-nums sm:text-sm/6 dark:text-zinc-400' },
          total > items.length ? `Showing ${fmt.num(start + 1)}–${fmt.num(start + items.length)} of ${fmt.num(total)} calls.` : `${fmt.num(total)} ${total === 1 ? 'call' : 'calls'}.`),
        total > items.length ? h('nav', { 'aria-label': 'Pages', class: 'flex items-center gap-x-2' }, prev, next) : null));
  };

  let seq = 0;
  const reload = async ({ logOnly = false } = {}) => {
    const mine = ++seq;
    persist();
    logEl.setAttribute('aria-busy', 'true');
    mount(logEl, skeleton(6));
    if (!logOnly) { mount(statsEl, skeleton(2)); }
    try {
      const res = await api('ai_usage', params());
      if (mine !== seq) return;
      data = res;
    } catch (err) {
      if (mine !== seq || err?.status === 401) return;
      logEl.setAttribute('aria-busy', 'false');
      mount(logEl, errorState(err, () => reload({ logOnly })));
      if (!logOnly) mount(statsEl);
      return;
    }
    logEl.setAttribute('aria-busy', 'false');
    paint();
  };

  paint();

  return h('div', { class: 'grid gap-y-10' },
    pageHeader({
      title: 'Usage',
      description: 'Every request the Backroom sent to Opus, Anthropic’s AI model, through the Netlify AI Gateway, and the Netlify credits it used.',
      actions: segmented({ label: 'Date range', options: RANGES, value: state.range, onChange: (v) => { state.range = v; state.page = 1; reload(); } }),
    }),
    noteEl,
    statsEl,
    section({ title: 'Credits per day', description: 'Last 30 days.' }, chartEl),
    h('div', { class: '@container' },
      h('div', { class: 'grid gap-x-12 gap-y-10 @3xl:grid-cols-2' },
        section({ title: 'By feature' }, kindTableEl),
        section({ title: 'By person' }, staffTableEl))),
    section({ title: 'Calls', description: 'Newest first. Failed and refused calls are listed too, with the reason. Select a call for its details and request IDs.' },
      h('div', { class: 'grid gap-y-4' },
        h('div', { class: 'flex flex-wrap items-center gap-3' },
          h('div', { class: 'w-48 shrink-0' }, kindSel),
          h('div', { class: 'w-48 shrink-0' }, staffSel)),
        logEl)));
}
