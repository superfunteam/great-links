// Word pool (#/pool): the approved pairs and seeds every puzzle is built from. Read-only
// for every role. The pool is curated by the puzzle team in the repo (tools/POOL.md) and
// changes ship with the site, which mirrors them into the database. Server contract:
// the `pool` op in netlify/functions/backroom.mjs.
import { api } from '../api.mjs';
import { h, mount, pageHeader, statGrid, table, badge, input, select, emptyState, errorState, skeleton, iconEl, button, id as uid, fmt } from '../ui.mjs';
import { familiarityDots, FLAGS, plural } from '../ai.mjs';
import { debounce } from '../editor/hole-editor.mjs';

const KINDS = [
  { key: 'pairs', label: 'Pairs' },
  { key: 'seeds', label: 'Seeds' },
];
const SORTS = {
  pairs: [{ value: 'az', label: 'A to Z' }, { value: 'familiarity', label: 'Most familiar' }, { value: 'least', label: 'Least familiar' }],
  seeds: [{ value: 'az', label: 'A to Z' }, { value: 'chains', label: 'Most chains' }, { value: 'fewest', label: 'Fewest chains' }],
};
const FAMS = [
  { value: '', label: 'Any familiarity' },
  ...[5, 4, 3, 2, 1].map((n) => ({ value: String(n), label: `Familiarity ${n}` })),
  { value: 'unrated', label: 'Unrated' },
];
const LENGTHS = [
  { value: '', label: 'Any length' },
  { value: '3', label: '3 letters' }, { value: '4', label: '4 letters' }, { value: '5', label: '5 letters' },
];

const TAB_CLASS = '-mb-px flex shrink-0 items-center gap-x-2 border-b-2 border-transparent py-2.5 text-base/6 font-medium text-zinc-500 hover:border-zinc-950/20 hover:text-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 aria-pressed:border-brand-600 aria-pressed:text-zinc-950 sm:text-sm/6 dark:text-zinc-400 dark:hover:border-white/20 dark:hover:text-zinc-200 dark:aria-pressed:border-brand-500 dark:aria-pressed:text-white';

const muted = (text, extra = '') => h('p', { class: `text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400 ${extra}` }, text);
const n0 = (v) => (Number.isFinite(+v) ? +v : 0);
const pick = (list, v) => (list.some((o) => o.value === v) ? v : '');

export default async function view({ query }) {
  const state = {
    kind: query.tab === 'seeds' ? 'seeds' : 'pairs',
    q: String(query.q || ''),
    flag: Object.hasOwn(FLAGS, query.flag || '') || query.flag === 'none' ? query.flag : '',
    fam: pick(FAMS, String(query.fam || '')),
    length: pick(LENGTHS, String(query.length || '')),
    sort: 'az',
    page: 1,
  };
  if (query.sort && SORTS[state.kind].some((s) => s.value === query.sort)) state.sort = query.sort;

  const params = () => ({
    tab: state.kind, page: state.page - 1, sort: state.sort, // server pages from 0
    ...(state.q.trim() ? { q: state.q.trim() } : {}),
    ...(state.kind === 'pairs' && state.flag ? { flag: state.flag } : {}),
    ...(state.kind === 'pairs' && state.fam ? { fam: state.fam } : {}),
    ...(state.kind === 'seeds' && state.length ? { length: state.length } : {}),
  });
  let data = await api('pool', params());
  const pageSize = () => n0(data?.perPage) || 100;

  const persist = () => {
    const q = new URLSearchParams();
    if (state.kind !== 'pairs') q.set('tab', state.kind);
    if (state.q.trim()) q.set('q', state.q.trim());
    if (state.kind === 'pairs' && state.flag) q.set('flag', state.flag);
    if (state.kind === 'pairs' && state.fam) q.set('fam', state.fam);
    if (state.kind === 'seeds' && state.length) q.set('length', state.length);
    if (state.sort !== 'az') q.set('sort', state.sort);
    const s = q.toString();
    try { history.replaceState(null, '', `#/pool${s ? `?${s}` : ''}`); } catch { /* */ }
  };

  // ── stats ──────────────────────────────────────────────────────────────────
  const statsEl = h('div');
  const paintStats = () => {
    const p = data?.counts?.pairs || {}, sd = data?.counts?.seeds || {};
    const approved = n0(p.approved), rated = n0(p.rated);
    mount(statsEl, statGrid([
      { label: 'Pairs', value: fmt.num(approved), sub: 'Puzzles are built only from these' },
      { label: 'Seeds', value: fmt.num(n0(sd.approved)), sub: 'Words a puzzle can start from' },
      { label: 'Rated', value: approved ? fmt.pct(rated / approved) : '—', sub: `${fmt.num(rated)} of ${fmt.num(approved)} pairs have a familiarity rating` },
      { label: 'Flagged', value: fmt.num(n0(p.flagged)), sub: 'Pairs with a flag, such as obscure or regional' },
    ]));
  };

  // ── kind tabs ──────────────────────────────────────────────────────────────
  const kindTabs = h('div', { class: 'flex gap-x-6 border-b border-zinc-950/10 whitespace-nowrap dark:border-white/10', role: 'group', 'aria-label': 'Pairs or seeds' });
  const paintKindTabs = () => {
    mount(kindTabs, KINDS.map((k) => h('button', {
      type: 'button', 'aria-pressed': String(state.kind === k.key), class: TAB_CLASS,
      'on:click': () => {
        if (state.kind === k.key) return;
        state.kind = k.key; state.page = 1;
        if (!SORTS[k.key].some((s) => s.value === state.sort)) state.sort = 'az';
        sortSel.control.replaceChildren(...SORTS[k.key].map((o) => h('option', { value: o.value }, o.label)));
        sortSel.value = state.sort;
        reload();
      },
    }, k.label)));
  };

  // ── toolbar ────────────────────────────────────────────────────────────────
  const search = input({ name: 'pool-search', type: 'search', value: state.q, placeholder: 'Search', 'aria-label': 'Search the word pool', autocomplete: 'off', class: 'pr-3 pl-9 sm:pl-8' });
  const searchWrap = h('div', { class: 'grid min-w-0 flex-1 basis-48 grid-cols-1 sm:max-w-xs' },
    h('div', { class: 'col-start-1 row-start-1' }, search),
    h('div', { class: 'pointer-events-none col-start-1 row-start-1 flex items-center pl-3 sm:pl-2.5' }, iconEl('magnifying-glass', 'size-4 shrink-0 fill-zinc-400 dark:fill-zinc-500')));
  const searchSoon = debounce(() => { state.page = 1; reload(); }, 300);
  search.addEventListener('input', () => { state.q = search.value; searchSoon(); });

  const control = (sel, key, cls) => {
    sel.control.addEventListener('change', () => { state[key] = sel.value; state.page = 1; reload(); });
    return h('div', { class: cls }, sel);
  };
  const flagWrap = control(select({ name: 'pool-flag', value: state.flag, 'aria-label': 'Filter by flag' },
    [{ value: '', label: 'Any flag' }, { value: 'none', label: 'No flags' }, ...Object.entries(FLAGS).map(([value, f]) => ({ value, label: f.label }))]), 'flag', 'w-40 shrink-0');
  const famWrap = control(select({ name: 'pool-fam', value: state.fam, 'aria-label': 'Filter by familiarity' }, FAMS), 'fam', 'w-44 shrink-0');
  const lengthWrap = control(select({ name: 'pool-length', value: state.length, 'aria-label': 'Filter by length' }, LENGTHS), 'length', 'w-36 shrink-0');
  const sortSel = select({ name: 'pool-sort', value: state.sort, 'aria-label': 'Sort' }, SORTS[state.kind]);
  sortSel.control.addEventListener('change', () => { state.sort = sortSel.value; state.page = 1; reload(); });

  // ── table ──────────────────────────────────────────────────────────────────
  const tableEl = h('div', { class: 'grid gap-y-4', 'aria-live': 'polite' });
  const none = () => h('span', { class: 'text-zinc-400 dark:text-zinc-500' }, '—');
  const flagsCell = (r) => ((r.flags || []).length
    ? h('div', { class: 'flex flex-wrap gap-1' }, r.flags.map((f) => { const x = FLAGS[f] || { label: f, tone: 'neutral' }; return badge({ label: x.label, tone: x.tone }); }))
    : none());

  const columns = () => (state.kind === 'pairs' ? [
    { key: 'phrase', label: 'Phrase', render: (r) => h('span', { class: 'font-mono font-medium text-zinc-950 dark:text-white' }, r.phrase) },
    { key: 'familiarity', label: 'Familiarity', render: (r) => familiarityDots(r.familiarity) },
    { key: 'flags', label: 'Flags', render: flagsCell },
    { key: 'rated', label: 'Rated', render: (r) => (r.ratedAt ? h('time', { datetime: r.ratedAt }, fmt.date(r.ratedAt)) : none()) },
  ] : [
    { key: 'word', label: 'Seed', render: (r) => h('span', { class: 'font-mono font-semibold tracking-wider text-zinc-950 dark:text-white' }, r.word) },
    { key: 'length', label: 'Letters', align: 'right', render: (r) => h('span', { class: 'tabular-nums' }, String(r.word.length)) },
    { key: 'chains', label: 'Chains', align: 'right', render: (r) => (r.chains == null ? none() : h('span', { class: 'tabular-nums', title: 'Chains the word pool can make for this seed' }, fmt.num(r.chains))) },
  ]);

  const filtered = () => !!(state.q.trim() || (state.kind === 'pairs' ? state.flag || state.fam : state.length));
  const paintTable = () => {
    const keyOf = (r) => (state.kind === 'pairs' ? r.phrase : r.word);
    const items = Array.isArray(data?.items) ? data.items.filter((r) => r && keyOf(r)) : [];
    const total = data?.total == null ? items.length : n0(data.total);
    if (!items.length) {
      mount(tableEl, emptyState(filtered()
        ? { title: 'No matches', body: 'Nothing in the word pool matches this search or filter.' }
        : { title: state.kind === 'pairs' ? 'No pairs yet' : 'No seeds yet', body: 'The word pool fills in after the next deploy.' }));
      return;
    }
    const start = (state.page - 1) * pageSize();
    const prev = button({ label: 'Previous', icon: 'chevron-left', size: 'sm', disabled: state.page <= 1, onClick: () => { state.page -= 1; reload(); } });
    const next = button({ label: 'Next', size: 'sm', disabled: start + items.length >= total, onClick: () => { state.page += 1; reload(); } });
    mount(tableEl,
      table({ columns: columns(), rows: items, dense: true }),
      h('div', { class: 'flex flex-wrap items-center justify-between gap-3' },
        muted(total > items.length
          ? `Showing ${fmt.num(start + 1)}–${fmt.num(start + items.length)} of ${fmt.num(total)}.`
          : `${plural(total, state.kind === 'pairs' ? 'pair' : 'seed')}.`, 'tabular-nums'),
        total > items.length ? h('nav', { 'aria-label': 'Pages', class: 'flex items-center gap-x-2' }, prev, next) : null));
  };

  // ── paint + reload ─────────────────────────────────────────────────────────
  let seq = 0;
  const paint = () => {
    persist();
    paintStats();
    paintKindTabs();
    flagWrap.hidden = state.kind !== 'pairs';
    famWrap.hidden = state.kind !== 'pairs';
    lengthWrap.hidden = state.kind !== 'seeds';
    paintTable();
  };
  const reload = async () => {
    const mine = ++seq;
    persist();
    paintKindTabs();
    tableEl.setAttribute('aria-busy', 'true');
    mount(tableEl, skeleton(6));
    try {
      const res = await api('pool', params());
      if (mine !== seq) return;
      data = res;
    } catch (err) {
      if (mine !== seq || err?.status === 401) return;
      tableEl.setAttribute('aria-busy', 'false');
      mount(tableEl, errorState(err, reload));
      return;
    }
    tableEl.setAttribute('aria-busy', 'false');
    paint();
  };

  const noteId = uid('pool-note');
  const root = h('div', { class: 'grid gap-y-10' },
    pageHeader({
      title: 'Word pool',
      description: 'The pairs and seeds every puzzle is built from. Opus only ever suggests chains made of these pairs.',
    }),
    h('div', { id: noteId, class: 'flex items-start gap-x-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
      h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, iconEl('information-circle', 'size-4 shrink-0 fill-zinc-500 dark:fill-zinc-400')),
      h('p', { class: 'min-w-0 max-w-[65ch] text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' },
        'The puzzle team curates the word pool, and changes ship with the site. To suggest a pair or a seed, ask the puzzle team.',
        data?.syncedAt ? ` Last updated ${fmt.date(data.syncedAt)}.` : '')),
    statsEl,
    h('section', { class: 'grid gap-y-6', 'aria-label': 'Pool' },
      h('div', { class: '-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0' }, kindTabs),
      h('div', { class: 'flex min-w-0 flex-wrap items-center gap-3' },
        searchWrap, flagWrap, famWrap, lengthWrap,
        h('div', { class: 'w-44 shrink-0' }, sortSel)),
      tableEl));

  paint();
  return root;
}
