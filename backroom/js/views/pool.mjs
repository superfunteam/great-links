// Word pool (#/pool): the approved pairs and seeds every puzzle is built from, plus
// anything Opus or an editor proposed that is waiting for review. Any role can look;
// editors and the owner add, approve and reject, and can ask Opus to rate pairs or
// scout new seeds. Server contract: ai-author spec, "Backroom API" (pool, pair_add,
// pair_review, seed_add, seed_review, ai_start/ai_job).
import { api } from '../api.mjs';
import { h, mount, pageHeader, section, statGrid, table, button, badge, field, input, textarea, select, dialog, confirmDialog, emptyState, errorState, skeleton, iconEl, toast, busy, id as uid, fmt } from '../ui.mjs';
import { aiStatus, aiTask, resumable, familiarityDots, FLAGS, SOURCES, plural } from '../ai.mjs';
import { checkbox } from '../editor/author-tools.mjs';
import { debounce, setPairStatus } from '../editor/hole-editor.mjs';

const KINDS = [
  { key: 'pairs', label: 'Pairs' },
  { key: 'seeds', label: 'Seeds' },
];
const STATUSES = [
  { key: 'approved', label: 'Approved' },
  { key: 'pending', label: 'Pending' },
  { key: 'rejected', label: 'Rejected' },
];
const SORTS = {
  pairs: [{ value: 'az', label: 'A to Z' }, { value: 'familiarity', label: 'Most familiar' }, { value: 'recent', label: 'Recently added' }],
  seeds: [{ value: 'az', label: 'A to Z' }, { value: 'recent', label: 'Recently added' }],
};
const PHRASE_RE = /^[a-z]{2,10} [a-z]{2,10}$/;
const SEED_RE = /^[A-Z]{3,5}$/;

const TAB_CLASS = '-mb-px flex shrink-0 items-center gap-x-2 border-b-2 border-transparent py-2.5 text-base/6 font-medium text-zinc-500 hover:border-zinc-950/20 hover:text-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 aria-pressed:border-brand-600 aria-pressed:text-zinc-950 sm:text-sm/6 dark:text-zinc-400 dark:hover:border-white/20 dark:hover:text-zinc-200 dark:aria-pressed:border-brand-500 dark:aria-pressed:text-white';

const muted = (text, extra = '') => h('p', { class: `text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400 ${extra}` }, text);
const n0 = (v) => (Number.isFinite(+v) ? +v : 0);

// Segmented control on native radios (arrow keys work), as in analytics and sponsors.
const segmented = ({ label, options, value, onChange }) => {
  const name = uid('seg');
  const inputs = [];
  const el = h('fieldset', { class: 'min-w-0 max-w-full' },
    h('legend', { class: 'sr-only' }, label),
    h('div', { class: 'inline-flex max-w-full overflow-x-auto rounded-lg bg-zinc-950/5 p-0.5 dark:bg-white/5' },
      options.map((o) => {
        const inp = h('input', {
          type: 'radio', name, value: o.key, checked: o.key === value, 'aria-label': o.label,
          class: 'absolute inset-0 size-full cursor-pointer appearance-none rounded-md focus:outline-hidden',
          'on:change': (e) => { if (e.target.checked) onChange(o.key); },
        });
        inputs.push(inp);
        const count = h('span', { class: 'text-zinc-400 tabular-nums dark:text-zinc-500' });
        o.countEl = count;
        return h('label', {
          class: 'relative flex shrink-0 items-center gap-x-2 rounded-md px-3 py-1 text-base/6 font-medium text-zinc-600 select-none hover:text-zinc-950 has-checked:bg-white has-checked:text-zinc-950 has-checked:shadow-xs has-checked:ring-1 has-checked:ring-zinc-950/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-brand-600 sm:text-sm/6 dark:text-zinc-400 dark:hover:text-white dark:has-checked:bg-white/10 dark:has-checked:text-white dark:has-checked:shadow-none dark:has-checked:ring-white/10',
        }, inp, o.label, count);
      })));
  el.set = (v) => inputs.forEach((i) => { i.checked = i.value === v; });
  el.counts = (c) => options.forEach((o) => { o.countEl.textContent = c[o.key] == null ? '' : fmt.num(c[o.key]); });
  return el;
};

const formError = () => h('p', { role: 'alert', class: 'text-base/6 text-red-600 sm:text-sm/6 dark:text-red-400', hidden: true });
const showFormError = (el, err) => { el.textContent = err ? (err.ref ? `${err.message} Reference: ${err.ref}.` : err.message || String(err)) : ''; el.hidden = !err; };
const formActions = (...nodes) => h('div', { class: 'flex flex-col-reverse gap-3 sm:flex-row sm:justify-end' }, nodes);

// ── Add pair / seed dialogs ──────────────────────────────────────────────────
const addDialog = (kind) => new Promise((resolve) => {
  const pairs = kind === 'pairs';
  let done = false;
  const main = input({
    name: pairs ? 'pair-phrase' : 'seed-word', autocomplete: 'off', spellcheck: 'false',
    maxlength: pairs ? '21' : '5', placeholder: pairs ? 'snake oil' : 'LINK', autocapitalize: pairs ? 'none' : 'characters',
    class: pairs ? 'font-mono' : 'font-mono font-semibold tracking-[0.2em] uppercase',
  });
  const note = textarea({ name: 'pool-note', rows: 2, maxlength: '300', placeholder: pairs ? 'Where it comes from, if it is not obvious' : 'Optional' });
  const fMain = field({
    label: pairs ? 'Phrase' : 'Seed',
    input: main,
    hint: pairs ? 'Two words with a space between, like “snake oil”. Each word is 2 to 10 letters.' : 'Three to five letters, an everyday word.',
  });
  const fNote = field({ label: 'Note', input: note, hint: 'Optional. Up to 300 characters.' });
  const err = formError();
  const save = button({ label: pairs ? 'Add pair' : 'Add seed', variant: 'primary', type: 'submit' });
  const cancel = button({ label: 'Cancel', onClick: () => d.close() });
  const form = h('form', { class: 'grid gap-y-6', novalidate: true, 'on:submit': async (e) => {
    e.preventDefault();
    fMain.setError(null); showFormError(err, null);
    const raw = main.value.trim().replace(/\s+/g, ' ');
    const value = pairs ? raw.toLowerCase() : raw.toUpperCase();
    if (pairs && !PHRASE_RE.test(value)) { fMain.setError('Use two words of 2 to 10 letters each, separated by a space.'); return; }
    if (!pairs && !SEED_RE.test(value)) { fMain.setError('A seed is 3 to 5 letters, A to Z.'); return; }
    const n = note.value.trim();
    try {
      await busy(save, () => api(pairs ? 'pair_add' : 'seed_add', pairs ? { phrase: value, ...(n ? { note: n } : {}) } : { word: value, ...(n ? { note: n } : {}) }));
      if (pairs) setPairStatus(value, 'approved');
      toast(pairs ? `“${value}” is in the word pool.` : `${value} is an approved seed.`);
      done = true;
      d.close();
    } catch (ex) { showFormError(err, ex); }
  } }, fMain, fNote, err, formActions(cancel, save));
  const d = dialog({
    title: pairs ? 'Add a pair' : 'Add a seed',
    description: pairs
      ? 'Pairs you add are approved right away, so puzzles and Opus can use them. Only add phrases most players would know.'
      : 'Seeds you add are approved right away. Auto days and Opus can then build puzzles on them.',
    body: form, onClose: () => resolve(done),
  });
});

// ── View ─────────────────────────────────────────────────────────────────────
export default async function view({ query, canEdit }) {
  const state = {
    kind: query.tab === 'seeds' ? 'seeds' : 'pairs',
    status: STATUSES.some((s) => s.key === query.status) ? query.status : null,
    q: String(query.q || ''),
    flag: Object.hasOwn(FLAGS, query.flag || '') ? query.flag : '',
    sort: 'az',
    page: 1,
  };
  if (query.sort && SORTS[state.kind].some((s) => s.value === query.sort)) state.sort = query.sort;
  let data = null;
  // The server pages at 100 unless it says otherwise.
  const pageSize = () => n0(data?.perPage) || n0(data?.pageSize) || 100;
  const selected = new Set();

  const params = () => ({
    tab: state.kind, status: state.status, page: state.page - 1, // server pages from 0
    ...(state.q.trim() ? { q: state.q.trim() } : {}),
    ...(state.kind === 'pairs' && state.flag ? { flag: state.flag } : {}),
    ...(state.sort ? { sort: state.sort } : {}),
  });

  // First load: open on Pending when something is waiting, else Approved.
  const explicitStatus = !!state.status;
  if (!state.status) state.status = 'pending';
  data = await api('pool', params());
  if (!explicitStatus && !n0(data?.counts?.[state.kind]?.pending)) {
    state.status = 'approved';
    data = await api('pool', params());
  }

  const persist = () => {
    const q = new URLSearchParams();
    if (state.kind !== 'pairs') q.set('tab', state.kind);
    q.set('status', state.status);
    if (state.q.trim()) q.set('q', state.q.trim());
    if (state.kind === 'pairs' && state.flag) q.set('flag', state.flag);
    if (state.sort !== 'az') q.set('sort', state.sort);
    try { history.replaceState(null, '', `#/pool?${q}`); } catch { /* */ }
  };

  // ── stats ──────────────────────────────────────────────────────────────────
  const statsEl = h('div');
  const paintStats = () => {
    const p = data?.counts?.pairs || {}, sd = data?.counts?.seeds || {};
    const approved = n0(p.approved);
    const rated = p.rated == null ? null : n0(p.rated);
    mount(statsEl, statGrid([
      { label: 'Approved pairs', value: fmt.num(approved), sub: 'Puzzles are built only from these' },
      { label: 'Approved seeds', value: fmt.num(n0(sd.approved)), sub: 'Words a puzzle can start from' },
      { label: 'Waiting for review', value: fmt.num(n0(p.pending) + n0(sd.pending)), sub: `${plural(n0(p.pending), 'pair')} · ${plural(n0(sd.pending), 'seed')}` },
      { label: 'Rated by Opus', value: rated == null ? '—' : fmt.pct(approved ? rated / approved : 0), sub: rated == null ? 'Not available' : `${fmt.num(rated)} of ${fmt.num(approved)} approved pairs` },
    ]));
  };

  // ── kind tabs ──────────────────────────────────────────────────────────────
  const kindTabs = h('div', { class: 'flex gap-x-6 border-b border-zinc-950/10 whitespace-nowrap dark:border-white/10', role: 'group', 'aria-label': 'Pairs or seeds' });
  const paintKindTabs = () => {
    mount(kindTabs, KINDS.map((k) => {
      const pend = n0(data?.counts?.[k.key]?.pending);
      return h('button', {
        type: 'button', 'aria-pressed': String(state.kind === k.key), class: TAB_CLASS,
        'on:click': () => { if (state.kind === k.key) return; state.kind = k.key; state.status = n0(data?.counts?.[k.key]?.pending) ? 'pending' : 'approved'; state.page = 1; if (!SORTS[k.key].some((s) => s.value === state.sort)) state.sort = 'az'; sortSel.control.replaceChildren(...SORTS[k.key].map((o) => h('option', { value: o.value }, o.label))); sortSel.value = state.sort; reload(); },
      }, k.label, pend ? badge({ label: `${fmt.num(pend)} pending`, tone: 'amber' }) : null);
    }));
  };

  // ── toolbar ────────────────────────────────────────────────────────────────
  const statusSeg = segmented({ label: 'Status', options: STATUSES.map((s) => ({ ...s })), value: state.status, onChange: (v) => { state.status = v; state.page = 1; reload(); } });

  const search = input({ name: 'pool-search', type: 'search', value: state.q, placeholder: 'Search', 'aria-label': 'Search the word pool', autocomplete: 'off', class: 'pr-3 pl-9 sm:pl-8' });
  const searchWrap = h('div', { class: 'grid min-w-0 flex-1 basis-48 grid-cols-1 sm:max-w-xs' },
    h('div', { class: 'col-start-1 row-start-1' }, search),
    h('div', { class: 'pointer-events-none col-start-1 row-start-1 flex items-center pl-3 sm:pl-2.5' }, iconEl('magnifying-glass', 'size-4 shrink-0 fill-zinc-400 dark:fill-zinc-500')));
  const searchSoon = debounce(() => { state.page = 1; reload(); }, 300);
  search.addEventListener('input', () => { state.q = search.value; searchSoon(); });

  const flagSel = select({ name: 'pool-flag', value: state.flag, 'aria-label': 'Filter by flag' },
    [{ value: '', label: 'Any flag' }, ...Object.entries(FLAGS).map(([value, f]) => ({ value, label: f.label }))]);
  flagSel.control.addEventListener('change', () => { state.flag = flagSel.value; state.page = 1; reload(); });
  const flagWrap = h('div', { class: 'w-40 shrink-0' }, flagSel);

  const sortSel = select({ name: 'pool-sort', value: state.sort, 'aria-label': 'Sort' }, SORTS[state.kind]);
  sortSel.control.addEventListener('change', () => { state.sort = sortSel.value; state.page = 1; reload(); });

  // ── bulk bar ───────────────────────────────────────────────────────────────
  const bulkEl = h('div', { class: 'flex flex-wrap items-center gap-3 rounded-lg bg-zinc-950/2.5 px-3 py-2 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10', hidden: true });
  const bulkCount = h('p', { class: 'min-w-0 flex-1 text-base/6 font-medium text-zinc-950 tabular-nums sm:text-sm/6 dark:text-white' });
  const bulkApprove = button({ label: 'Approve', icon: 'check', size: 'sm' });
  const bulkReject = button({ label: 'Reject', icon: 'x-mark', size: 'sm', variant: 'ghost' });
  const bulkClear = button({ label: 'Clear', size: 'sm', variant: 'ghost', onClick: () => { selected.clear(); paintTable(); } });
  mount(bulkEl, bulkCount, bulkClear, bulkReject, bulkApprove);
  bulkApprove.addEventListener('click', () => review([...selected], 'approved', bulkApprove));
  bulkReject.addEventListener('click', () => review([...selected], 'rejected', bulkReject));

  const keyOf = (r) => (state.kind === 'pairs' ? r.phrase : r.word);

  const review = async (keys, status, btn) => {
    keys = keys.filter(Boolean);
    if (!keys.length) return;
    if (status === 'rejected' && state.status === 'approved') {
      const one = keys.length === 1;
      const ok = await confirmDialog({
        title: state.kind === 'pairs'
          ? (one ? `Remove “${keys[0]}” from the pool?` : `Remove ${plural(keys.length, 'pair')} from the pool?`)
          : (one ? `Remove the seed ${keys[0]}?` : `Remove ${plural(keys.length, 'seed')}?`),
        body: state.kind === 'pairs'
          ? 'New puzzles can’t use it, and Opus stops suggesting chains with it. You can approve it again later from Rejected.'
          : 'Auto days and Opus stop building puzzles on it. You can approve it again later from Rejected.',
        confirmLabel: 'Remove', danger: true,
      });
      if (!ok) return;
    }
    try {
      await busy(btn, () => (state.kind === 'pairs'
        ? api('pair_review', { phrases: keys.slice(0, 200), status })
        : api('seed_review', { words: keys.slice(0, 200), status })));
      if (state.kind === 'pairs') keys.forEach((k) => setPairStatus(k, status));
      const what = state.kind === 'pairs' ? plural(keys.length, 'pair') : plural(keys.length, 'seed');
      toast(status === 'approved' ? `${what} approved.` : `${what} rejected.`);
      keys.forEach((k) => selected.delete(k));
      reload();
    } catch (err) { toast(err.message, { tone: 'error' }); }
  };

  // ── table ──────────────────────────────────────────────────────────────────
  const tableEl = h('div', { class: 'grid gap-y-4', 'aria-live': 'polite' });
  const selectable = () => canEdit && state.status === 'pending';

  const rowActions = (r) => {
    const k = keyOf(r);
    const approve = button({ label: 'Approve', size: 'sm', 'aria-label': `Approve ${k}` });
    const reject = button({ label: state.status === 'approved' ? 'Remove' : 'Reject', size: 'sm', variant: 'ghost', 'aria-label': `${state.status === 'approved' ? 'Remove' : 'Reject'} ${k}` });
    approve.addEventListener('click', () => review([k], 'approved', approve));
    reject.addEventListener('click', () => review([k], 'rejected', reject));
    return h('div', { class: 'flex items-center justify-end gap-x-1' },
      state.status !== 'rejected' ? reject : null,
      state.status !== 'approved' ? approve : null);
  };

  const noteCell = (r) => (r.note ? h('span', { class: 'inline-block max-w-72 truncate align-bottom', title: r.note }, r.note) : h('span', { class: 'text-zinc-400 dark:text-zinc-500' }, '—'));
  const sourceCell = (r) => {
    const label = SOURCES[r.source] || r.source || '—';
    return r.source === 'ai' ? h('span', { class: 'inline-flex items-center gap-x-1.5' }, iconEl('sparkles', 'size-4 shrink-0 fill-brand-600 dark:fill-brand-500'), label) : label;
  };
  const flagsCell = (r) => ((r.flags || []).length
    ? h('div', { class: 'flex gap-1' }, r.flags.map((f) => { const x = FLAGS[f] || { label: f, tone: 'neutral' }; return badge({ label: x.label, tone: x.tone }); }))
    : h('span', { class: 'text-zinc-400 dark:text-zinc-500' }, '—'));

  const columnsFor = (items) => {
    const sel = selectable();
    const keys = items.map(keyOf);
    const allOn = keys.length > 0 && keys.every((k) => selected.has(k));
    const someOn = keys.some((k) => selected.has(k));
    let headBox = null;
    if (sel) {
      headBox = checkbox({ onChange: (v) => { keys.forEach((k) => (v ? selected.add(k) : selected.delete(k))); paintTable(); } });
      headBox.input.checked = allOn;
      headBox.input.indeterminate = someOn && !allOn;
      headBox.input.setAttribute('aria-label', 'Select all on this page');
    }
    const selCol = sel ? {
      key: 'select', label: h('span', { class: 'flex h-lh items-center' }, headBox), class: 'w-8',
      render: (r) => {
        const k = keyOf(r);
        const b = checkbox({ checked: selected.has(k), onChange: (v) => { v ? selected.add(k) : selected.delete(k); paintBulk(); paintHead(); } });
        b.input.setAttribute('aria-label', `Select ${k}`);
        return h('span', { class: 'flex h-lh items-center' }, b);
      },
    } : null;
    const paintHead = () => {
      if (!headBox) return;
      const on = keys.filter((k) => selected.has(k)).length;
      headBox.input.checked = on === keys.length && on > 0;
      headBox.input.indeterminate = on > 0 && on < keys.length;
    };
    const showUnlocks = items.some((r) => r.unlocks != null);
    const showAdded = state.status !== 'approved' || state.sort === 'recent';
    const cols = state.kind === 'pairs' ? [
      selCol,
      { key: 'phrase', label: 'Phrase', render: (r) => h('span', { class: 'font-mono font-medium text-zinc-950 dark:text-white' }, r.phrase) },
      { key: 'familiarity', label: 'Familiarity', render: (r) => familiarityDots(r.familiarity) },
      { key: 'flags', label: 'Flags', render: flagsCell },
      showUnlocks ? { key: 'unlocks', label: 'Unlocks', align: 'right', render: (r) => (r.unlocks == null ? '—' : h('span', { class: 'tabular-nums' }, plural(n0(r.unlocks), 'chain'))) } : null,
      { key: 'source', label: 'Source', render: sourceCell },
      showAdded ? { key: 'added', label: 'Added', render: (r) => (r.createdAt ? h('time', { datetime: r.createdAt, title: fmt.dateTime(r.createdAt) }, fmt.rel(r.createdAt)) : '—') } : null,
      { key: 'note', label: 'Note', render: noteCell },
      canEdit ? { key: 'actions', label: '', align: 'right', render: rowActions } : null,
    ] : [
      selCol,
      { key: 'word', label: 'Seed', render: (r) => h('span', { class: 'font-mono font-semibold tracking-wider text-zinc-950 dark:text-white' }, r.word) },
      { key: 'chains', label: 'Chains', align: 'right', render: (r) => (r.chains == null ? '—' : h('span', { class: 'tabular-nums', title: 'Chains the approved pairs can make for this seed' }, fmt.num(r.chains))) },
      { key: 'source', label: 'Source', render: sourceCell },
      showAdded ? { key: 'added', label: 'Added', render: (r) => (r.createdAt ? h('time', { datetime: r.createdAt, title: fmt.dateTime(r.createdAt) }, fmt.rel(r.createdAt)) : '—') } : null,
      { key: 'note', label: 'Note', render: noteCell },
      canEdit ? { key: 'actions', label: '', align: 'right', render: rowActions } : null,
    ];
    return cols.filter(Boolean);
  };

  const paintBulk = () => {
    const on = selectable() && selected.size > 0;
    bulkEl.hidden = !on;
    bulkCount.textContent = `${fmt.num(selected.size)} selected`;
  };

  const EMPTY = {
    pairs: {
      approved: ['No approved pairs match', 'Try another search or flag.'],
      pending: ['Nothing waiting for review', 'Pairs Opus suggests from the puzzle editor show up here until someone approves them.'],
      rejected: ['No rejected pairs', 'Pairs you reject stay here, so Opus never suggests them again.'],
    },
    seeds: {
      approved: ['No approved seeds match', 'Try another search.'],
      pending: ['No seeds waiting for review', 'Scout new seeds to have Opus find everyday words the pool can build chains for.'],
      rejected: ['No rejected seeds', 'Seeds you reject stay here, so Opus never suggests them again.'],
    },
  };

  const paintTable = () => {
    const items = Array.isArray(data?.items) ? data.items.filter((r) => r && keyOf(r)) : [];
    const total = data?.total == null ? items.length : n0(data.total);
    paintBulk();
    if (!items.length) {
      const [title, body] = state.q.trim() || (state.kind === 'pairs' && state.flag)
        ? ['No matches', 'Nothing here matches this search or flag.']
        : EMPTY[state.kind][state.status];
      mount(tableEl, emptyState({ title, body }));
      return;
    }
    const start = (state.page - 1) * pageSize();
    const prev = button({ label: 'Previous', icon: 'chevron-left', size: 'sm', disabled: state.page <= 1, onClick: () => { state.page -= 1; reload(); } });
    const next = button({ label: 'Next', size: 'sm', disabled: start + items.length >= total, onClick: () => { state.page += 1; reload(); } });
    mount(tableEl,
      table({ columns: columnsFor(items), rows: items, dense: true }),
      h('div', { class: 'flex flex-wrap items-center justify-between gap-3' },
        muted(total > items.length
          ? `Showing ${fmt.num(start + 1)}–${fmt.num(start + items.length)} of ${fmt.num(total)}.`
          : `${plural(total, state.kind === 'pairs' ? 'pair' : 'seed')}.`, 'tabular-nums'),
        total > items.length ? h('nav', { 'aria-label': 'Pages', class: 'flex items-center gap-x-2' }, prev, next) : null));
  };

  // ── AI: rate pairs / scout seeds ───────────────────────────────────────────
  const aiStatusEl = h('div', { class: 'empty:hidden' });
  const ai = aiStatus(aiStatusEl);
  const rateBtn = button({ label: 'Rate pairs with AI', icon: 'sparkles' });
  const scoutBtn = button({ label: 'Scout new seeds', icon: 'sparkles' });
  const aiIntro = h('div');
  let aiKind = null; // which job the status belongs to

  const rate = (resume) => {
    const unrated = Math.max(0, n0(data?.counts?.pairs?.approved) - n0(data?.counts?.pairs?.rated));
    aiKind = 'rate_pairs';
    paintAi();
    aiTask(ai, {
      kind: 'rate_pairs', input: { limit: 600 }, resumeKey: 'rate_pairs', resume,
      label: `Opus is rating ${plural(Math.min(600, unrated || 600), 'pair')}…`,
      hint: 'Rating goes in batches of 150 and can take several minutes. You can leave this page and come back; it keeps going.',
      countLabel: (done, total) => `${fmt.num(done)} of ${fmt.num(total)} rated`,
      buttons: [rateBtn, scoutBtn], retry: () => rate(),
    }).then((res) => {
      if (!res) return;
      const n = res.rated ?? res.count ?? (Array.isArray(res.items) ? res.items.length : null);
      const flagged = res.flagged ?? null;
      ai.finish(`${n != null ? `Opus rated ${plural(n0(n), 'pair')}.` : 'Opus finished rating.'}${flagged ? ` ${plural(n0(flagged), 'pair')} ${n0(flagged) === 1 ? 'was' : 'were'} flagged for a closer look.` : ''}`);
      if (root.isConnected) reload();
    });
  };
  const scout = (resume) => {
    aiKind = 'scout_seeds';
    paintAi();
    aiTask(ai, {
      kind: 'scout_seeds', input: { limit: 30 }, resumeKey: 'scout_seeds', resume,
      label: 'Opus is looking for everyday words the pool can build chains for…',
      buttons: [rateBtn, scoutBtn], retry: () => scout(),
    }).then((res) => {
      if (!res) return;
      const added = Array.isArray(res.added) ? res.added.length : 0;
      ai.finish(added
        ? `Opus suggested ${plural(added, 'seed')}. ${added === 1 ? 'It is' : 'They are'} in Pending until someone approves ${added === 1 ? 'it' : 'them'}.`
        : 'Opus did not find new seeds this time.');
      if (!root.isConnected) return;
      if (added && state.kind === 'seeds') { state.status = 'pending'; state.page = 1; }
      reload();
    });
  };
  rateBtn.addEventListener('click', () => rate());
  scoutBtn.addEventListener('click', () => scout());

  const paintAi = () => {
    const pairs = state.kind === 'pairs';
    rateBtn.hidden = !pairs;
    scoutBtn.hidden = pairs;
    // A finished/failed note from the other tab's job is not relevant here.
    if (!ai.running && aiKind && aiKind !== (pairs ? 'rate_pairs' : 'scout_seeds')) { ai.clear(); aiKind = null; }
    if (pairs) {
      const unrated = Math.max(0, n0(data?.counts?.pairs?.approved) - n0(data?.counts?.pairs?.rated));
      const known = data?.counts?.pairs?.rated != null;
      if (!ai.running) rateBtn.disabled = known && unrated === 0;
      mount(aiIntro, muted(known && unrated === 0
        ? 'Every approved pair has a familiarity rating from Opus.'
        : `Opus scores how familiar each approved pair is, from 1 (few people know it) to 5 (everyone says it), and flags anything obscure, regional or offensive. Ratings help it pick puzzles people can solve.${known ? ` ${plural(unrated, 'pair')} ${unrated === 1 ? 'has' : 'have'} no rating yet.` : ''}`));
    } else {
      mount(aiIntro, muted('Opus looks through the dictionary for everyday words the approved pairs can already build chains for. Seeds it finds wait in Pending until someone approves them.'));
    }
  };

  // ── header ─────────────────────────────────────────────────────────────────
  const addBtn = canEdit ? button({ label: 'Add pair', icon: 'plus', variant: 'primary' }) : null;
  addBtn?.addEventListener('click', async () => {
    const kind = state.kind;
    if (await addDialog(kind)) { if (state.kind === kind) { state.status = 'approved'; state.page = 1; } reload(); }
  });

  // ── paint + reload ─────────────────────────────────────────────────────────
  let seq = 0;
  const paint = () => {
    persist();
    paintStats();
    paintKindTabs();
    statusSeg.set(state.status);
    statusSeg.counts(data?.counts?.[state.kind] || {});
    flagWrap.hidden = state.kind !== 'pairs';
    if (addBtn) addBtn.querySelector('span.truncate').textContent = state.kind === 'pairs' ? 'Add pair' : 'Add seed';
    paintAi();
    paintTable();
  };
  const reload = async () => {
    const mine = ++seq;
    persist();
    paintKindTabs();
    statusSeg.set(state.status);
    tableEl.setAttribute('aria-busy', 'true');
    mount(tableEl, skeleton(6));
    try {
      const res = await api('pool', params());
      if (mine !== seq) return;
      data = res;
      // Drop selections that are no longer on screen.
      const keys = new Set((res?.items || []).map(keyOf));
      for (const k of [...selected]) if (!keys.has(k)) selected.delete(k);
    } catch (err) {
      if (mine !== seq || err?.status === 401) return;
      tableEl.setAttribute('aria-busy', 'false');
      mount(tableEl, errorState(err, reload));
      return;
    }
    tableEl.setAttribute('aria-busy', 'false');
    paint();
  };

  const root = h('div', { class: 'grid gap-y-10' },
    pageHeader({
      title: 'Word pool',
      description: 'The pairs and seeds every puzzle is built from. Opus only ever suggests chains made of approved pairs. Anything it proposes waits here until a person approves it.',
      actions: addBtn,
    }),
    statsEl,
    h('section', { class: 'grid gap-y-6', 'aria-label': 'Pool' },
      h('div', { class: '-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0' }, kindTabs),
      canEdit ? h('div', { class: 'grid gap-y-4' },
        h('div', { class: 'flex flex-wrap items-start justify-between gap-x-6 gap-y-3' },
          h('div', { class: 'min-w-0 flex-1 basis-72 max-w-[65ch]' }, aiIntro),
          h('div', { class: 'flex shrink-0 items-center gap-x-3' }, rateBtn, scoutBtn)),
        aiStatusEl) : null,
      h('div', { class: 'flex min-w-0 flex-wrap items-center gap-3' },
        statusSeg,
        searchWrap,
        flagWrap,
        h('div', { class: 'w-44 shrink-0' }, sortSel)),
      bulkEl,
      tableEl));

  paint();

  // Pick up a rating or scouting job that was still running when the editor left.
  if (canEdit) {
    const r = resumable('rate_pairs');
    const sc = resumable('scout_seeds');
    if (r && state.kind === 'pairs') rate(r);
    else if (sc && state.kind === 'seeds') scout(sc);
    else if (r) rate(r);
    else if (sc) scout(sc);
  }

  return root;
}
