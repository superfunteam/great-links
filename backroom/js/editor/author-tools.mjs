// Author tools for the puzzle editor: three tabs that help an editor find a chain.
//   From a seed   — every legal chain for a seed, built from approved pairs (seed_chains,
//                   instant), optionally ranked by Opus (seed_chains job).
//   Generate      — Opus picks fresh puzzles from unused chains (generate_puzzle job).
//   Grow the pool — Opus proposes new pairs for a seed (suggest_pairs job); they wait
//                   as pending until an editor approves them here or in Word pool.
// Opus never writes a chain: every candidate comes from the server's own list.
//
// authorTools({editor, seed}) → {el, syncSeed(seed)}
import { api } from '../api.mjs';
import { h, mount, button, badge, input, select, field, emptyState, skeleton, iconEl, toast, id as uid, fmt } from '../ui.mjs';
import { aiStatus, aiTask, familiarityDots, FLAGS, chainText, plural } from '../ai.mjs';
import { setPairStatus, debounce } from './hole-editor.mjs';

const cleanSeed = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5);
const SEED_OK = /^[A-Z]{3,5}$/;
const SHOW = 40;

const muted = (text, extra = '') => h('p', { class: `text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400 ${extra}` }, text);

const callout = (tone, title, body, action) => {
  const amber = tone === 'amber';
  return h('div', { class: amber ? 'flex flex-wrap items-start gap-x-3 gap-y-3 rounded-xl bg-amber-50 p-4 ring-1 ring-amber-600/15 ring-inset dark:bg-amber-400/10 dark:ring-amber-400/20' : 'flex flex-wrap items-start gap-x-3 gap-y-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
    h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' },
      iconEl(amber ? 'exclamation-triangle' : 'information-circle', amber ? 'size-4 shrink-0 fill-amber-500 dark:fill-amber-400' : 'size-4 shrink-0 fill-zinc-500 dark:fill-zinc-400')),
    h('div', { class: 'grid min-w-0 flex-1 basis-60 gap-y-1' },
      h('p', { class: amber ? 'text-base/6 font-medium text-amber-900 sm:text-sm/6 dark:text-amber-200' : 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, title),
      body ? h('p', { class: 'text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, body) : null),
    action || null);
};

// Native checkbox, styled per the Backroom's form rules.
export const checkbox = ({ label, checked = false, onChange, name } = {}) => {
  const cbId = uid('cb');
  const cb = h('input', {
    type: 'checkbox', id: cbId, name: name || cbId, checked,
    class: 'col-start-1 row-start-1 appearance-none rounded-sm border border-zinc-300 bg-white checked:border-brand-600 checked:bg-brand-600 indeterminate:border-brand-600 indeterminate:bg-brand-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 disabled:border-zinc-300 disabled:bg-zinc-100 disabled:checked:bg-zinc-100 dark:border-white/10 dark:bg-white/5 dark:checked:border-brand-500 dark:checked:bg-brand-500 dark:indeterminate:border-brand-500 dark:indeterminate:bg-brand-500 dark:focus-visible:outline-brand-500 dark:disabled:border-white/5 dark:disabled:bg-white/10 dark:disabled:checked:bg-white/10 forced-colors:appearance-auto',
    'on:change': (e) => onChange?.(e.target.checked),
  });
  const box = h('span', { class: 'group inline-grid size-5 grid-cols-1 sm:size-4' }, cb,
    h('span', {
      class: 'pointer-events-none col-start-1 row-start-1 grid place-items-center',
      html: '<svg viewBox="0 0 14 14" fill="none" class="size-3.5 stroke-white group-has-disabled:stroke-zinc-950/25 sm:size-3 dark:group-has-disabled:stroke-white/25"><path d="M3 8L6 11L11 3.5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="group-not-has-checked:opacity-0" /><path d="M3 7H11" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="group-not-has-indeterminate:opacity-0" /></svg>',
    }));
  const wrap = label
    ? h('div', { class: 'flex items-start gap-x-3' },
      h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, box),
      h('label', { for: cbId, class: 'text-base/6 text-zinc-950 select-none sm:text-sm/6 dark:text-white' }, label))
    : box;
  wrap.input = cb;
  return wrap;
};

// Badges describing where a chain stands.
const chainBadges = (c, { showSeedNote = false } = {}) => {
  const out = [];
  if (c.source === 'pool') out.push(badge({ label: 'From the pool', tone: 'blue', title: 'An approved chain nobody has played yet.' }));
  else if (c.source === 'new') out.push(badge({ label: 'New chain', tone: 'brand', title: 'Built from approved pairs. Not saved as a puzzle yet.' }));
  if (c.inPool) out.push(badge({ label: 'In pool', tone: 'blue', title: 'Already saved as a puzzle.' }));
  if (c.served || c.lastServed) out.push(badge({ label: c.lastServed ? `Served ${fmt.dateShort(c.lastServed)}` : 'Served', tone: 'neutral', title: c.lastServed ? `Players saw this chain on ${fmt.date(c.lastServed)}.` : 'Players have seen this chain.' }));
  if (showSeedNote && c.seedLastServed) out.push(badge({ label: `Seed used ${fmt.dateShort(c.seedLastServed)}`, tone: 'neutral' }));
  if ((c.pendingLinks || []).length) out.push(badge({ label: c.pendingLinks.length === 1 ? 'Has a pending pair' : `${c.pendingLinks.length} pending pairs`, tone: 'amber', title: (c.pendingLinks || []).join(', ') }));
  for (const f of c.flags || []) { const x = FLAGS[f]; if (x) out.push(badge({ label: x.label, tone: x.tone })); }
  return out;
};

// One chain in a result list.
const chainRow = (c, { onUse, showSeed = false } = {}) => {
  const words = Array.isArray(c.words) ? c.words : [];
  const seed = c.seed || words.map((w) => String(w)[0] || '').join('');
  return h('li', { class: 'flex items-start gap-x-4 border-b border-zinc-950/5 py-4 first:pt-0 last:border-none dark:border-white/5' },
    h('div', { class: 'grid min-w-0 flex-1 gap-y-2' },
      h('div', { class: 'flex flex-wrap items-baseline gap-x-3 gap-y-1' },
        showSeed ? h('p', { class: 'font-mono text-base/6 font-semibold tracking-wider text-brand-700 sm:text-sm/6 dark:text-brand-300' }, seed.toUpperCase()) : null,
        h('p', { class: 'min-w-0 font-mono text-base/6 font-semibold break-words text-zinc-950 sm:text-sm/6 dark:text-white' }, chainText(words) || '—'),
        c.score != null ? badge({ label: `Opus ${c.score}/10`, tone: 'brand', title: 'How well Opus thinks this chain works as a puzzle.' }) : null),
      h('div', { class: 'flex flex-wrap items-center gap-x-3 gap-y-1.5 text-base/6 sm:text-sm/6' },
        familiarityDots(c.familiarity), chainBadges(c)),
      c.why ? h('p', { class: 'max-w-[65ch] text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, c.why) : null),
    onUse && words.length ? button({ label: 'Use', size: 'sm', 'aria-label': `Use ${chainText(words)}`, onClick: () => onUse({ seed, words }) }) : null);
};

const chainList = (items, opts) => h('ul', { role: 'list', class: 'grid' }, items.map((c) => chainRow(c, opts)));

// picks [{i, score, why}] → candidates with score/why, skipping anything out of range.
const pickedFrom = (result) => {
  const cands = Array.isArray(result?.candidates) ? result.candidates : [];
  const picks = Array.isArray(result?.picks) ? result.picks : [];
  return picks
    .map((p) => (Number.isInteger(p?.i) && cands[p.i] ? { ...cands[p.i], score: p.score ?? null, why: p.why || '' } : null))
    .filter(Boolean)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
};
const keyOf = (c) => (c.words || []).join(' ').toUpperCase();

const TAB_CLASS = '-mb-px flex shrink-0 items-center gap-x-2 border-b-2 border-transparent py-2.5 text-base/6 font-medium text-zinc-500 hover:border-zinc-950/20 hover:text-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 aria-selected:border-brand-600 aria-selected:text-zinc-950 sm:text-sm/6 dark:text-zinc-400 dark:hover:border-white/20 dark:hover:text-zinc-200 dark:aria-selected:border-brand-500 dark:aria-selected:text-white';

export function authorTools({ editor, seed: initialSeed = '' } = {}) {
  let seed = cleanSeed(initialSeed);
  let seedTyped = false; // the editor typed a seed here, so stop following the hole editor

  const use = ({ seed: s, words }) => {
    if (!editor?.setHole?.({ seed: s, words })) return;
    editor.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    toast(`${s} is in the editor. Check the links, then approve it.`);
  };

  // ── From a seed ────────────────────────────────────────────────────────────
  const seedInputs = [];
  const seedBox = (name) => {
    const el = input({ name, value: seed, maxlength: '5', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'LINK', class: 'font-mono font-semibold tracking-[0.2em] uppercase' });
    el.addEventListener('input', () => {
      const v = cleanSeed(el.value);
      if (v !== el.value) el.value = v;
      seedTyped = true;
      setSeed(v, el);
    });
    seedInputs.push(el);
    return el;
  };

  let includeUsed = false;
  let instant = null;        // last seed_chains response
  let ranked = null;         // last ranking result for `instant.seed`
  let shown = SHOW;
  const listEl = h('div', { class: 'grid gap-y-4' });
  const seedNote = h('div', { class: 'empty:hidden' });
  const rankStatusEl = h('div', { class: 'empty:hidden' });
  const rankStatus = aiStatus(rankStatusEl);

  const themeIn = input({ name: 'author-theme', maxlength: '60', placeholder: 'Winter, sports, food', autocomplete: 'off' });
  const rankBtn = button({ label: 'Rank with AI', icon: 'sparkles' });
  const usedBox = checkbox({ label: 'Include chains players have seen', onChange: (v) => { includeUsed = v; loadSeed(); } });

  const paintSeedList = () => {
    const data = instant;
    rankBtn.disabled = rankStatus.running || !data || !(data.chains || []).length;
    if (!SEED_OK.test(seed)) {
      mount(seedNote);
      mount(listEl, muted(seed ? 'A seed is 3 to 5 letters.' : 'Type a seed to see every chain the approved pairs can make for it.'));
      return;
    }
    if (!data) { mount(listEl, skeleton(4)); return; }
    if (data.failed) { mount(listEl, callout('amber', 'Could not load chains', data.failed)); return; }
    mount(seedNote, data.approvedSeed === false
      ? callout('amber', `${seed} is not an approved seed yet`,
        'You can still use one of these chains, but the seed will not be picked for auto days until someone approves it in Word pool.',
        button({ label: 'Approve seed', size: 'sm', icon: 'check', onClick: (e) => approveSeed(e.currentTarget) }))
      : null);
    const chains = Array.isArray(data.chains) ? data.chains : [];
    if (!chains.length) {
      mount(listEl, emptyState({
        title: `No chains for ${seed} yet`,
        body: includeUsed
          ? 'The approved pairs cannot make a chain for this seed. Try Grow the pool to ask Opus for pairs that would.'
          : 'Every chain for this seed is used, or the approved pairs cannot make one. Include used chains, or try Grow the pool.',
        action: button({ label: 'Grow the pool', size: 'sm', onClick: () => selectTab('grow') }),
      }));
      return;
    }
    const picks = ranked && ranked.seed === seed ? ranked.items : null;
    if (picks && picks.length) {
      const pickedKeys = new Set(picks.map(keyOf));
      const rest = chains.filter((c) => !pickedKeys.has(keyOf(c)));
      mount(listEl,
        h('div', { class: 'grid gap-y-3' },
          h('h4', { class: 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, `Opus’s picks for ${seed}`),
          chainList(picks, { onUse: use })),
        rest.length ? h('div', { class: 'grid gap-y-3 border-t border-zinc-950/10 pt-6 dark:border-white/10' },
          h('h4', { class: 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, `Other chains (${fmt.num(rest.length)})`),
          chainList(rest.slice(0, shown), { onUse: use }),
          moreBtn(rest.length)) : null);
      return;
    }
    mount(listEl,
      muted(`${plural(chains.length, 'chain')} for ${seed}, built from approved pairs.${chains.length >= 2000 ? ' Showing the first 2,000.' : ''}`),
      chainList(chains.slice(0, shown), { onUse: use }),
      moreBtn(chains.length));
  };
  const moreBtn = (total) => (total > shown
    ? h('div', { class: 'flex items-center justify-between gap-x-4' },
      muted(`Showing ${fmt.num(shown)} of ${fmt.num(total)}.`, 'tabular-nums'),
      button({ label: 'Show more', size: 'sm', onClick: () => { shown += SHOW; paintSeedList(); } }))
    : null);

  let loadSeq = 0;
  const loadSeed = async () => {
    const s = seed;
    shown = SHOW;
    if (!SEED_OK.test(s)) { instant = null; paintSeedList(); paintGrow(); return; }
    const seq = ++loadSeq;
    instant = null; paintSeedList();
    try {
      const res = await api('seed_chains', { seed: s, includeUsed });
      if (seq !== loadSeq) return;
      instant = { seed: s, approvedSeed: res?.approvedSeed, chains: Array.isArray(res?.chains) ? res.chains : [] };
    } catch (err) {
      if (seq !== loadSeq) return;
      instant = { seed: s, failed: `${err.message}${err.ref ? ` Reference: ${err.ref}.` : ''}`, chains: [] };
    }
    paintSeedList();
  };
  const loadSeedSoon = debounce(loadSeed, 350);

  const approveSeed = async (btn) => {
    btn.disabled = true;
    try {
      await api('seed_add', { word: seed });
      toast(`${seed} is an approved seed.`);
      if (instant) instant.approvedSeed = true;
      paintSeedList();
    } catch (err) { btn.disabled = false; toast(err.message, { tone: 'error' }); }
  };

  const rank = () => {
    if (!SEED_OK.test(seed) || !instant) return;
    const s = seed;
    const n = (instant.chains || []).length;
    const theme = themeIn.value.trim();
    aiTask(rankStatus, {
      kind: 'seed_chains', input: { seed: s, ...(theme ? { theme } : {}), ...(includeUsed ? { includeUsed: true } : {}) },
      label: `Opus is reading ${plural(Math.min(n, 200), 'chain')} for ${s}…`,
      buttons: [rankBtn], retry: rank,
    }).then((res) => {
      if (!res) return;
      const items = pickedFrom(res);
      ranked = { seed: s, items };
      if (!items.length) rankStatus.finish('Opus did not find a chain it would recommend. Try another seed or a different theme.');
      else rankStatus.finish(`Opus picked ${plural(items.length, 'chain')}. They are at the top of the list.`);
      if (seed === s) paintSeedList();
    });
  };
  rankBtn.addEventListener('click', rank);

  const seedPanel = h('div', { class: 'grid gap-y-6' },
    h('div', { class: '@container' },
      h('div', { class: 'grid gap-x-6 gap-y-5 @xl:grid-cols-[--spacing(40)_1fr_auto] @xl:items-start' },
        field({ label: 'Seed', input: seedBox('author-seed') }),
        field({ label: 'Theme', input: themeIn, hint: 'Optional. Opus favours chains that fit it.' }),
        h('div', { class: 'grid gap-y-2 @xl:pt-8' }, h('div', {}, rankBtn)))),
    usedBox,
    rankStatusEl,
    seedNote,
    listEl);

  // ── Generate ───────────────────────────────────────────────────────────────
  const lenSel = select({ name: 'gen-length', value: '' }, [
    { value: '', label: 'Any length' }, { value: '3', label: '3 words' }, { value: '4', label: '4 words' }, { value: '5', label: '5 words' },
  ]);
  const countSel = select({ name: 'gen-count', value: '6' }, ['3', '6', '10'].map((v) => ({ value: v, label: `${v} puzzles` })));
  const genTheme = input({ name: 'gen-theme', maxlength: '60', placeholder: 'Winter, sports, food', autocomplete: 'off' });
  const genBtn = button({ label: 'Generate puzzles', icon: 'sparkles' });
  const genStatusEl = h('div', { class: 'empty:hidden' });
  const genStatus = aiStatus(genStatusEl);
  const genList = h('div', { class: 'grid gap-y-4' },
    muted('Opus looks through chains nobody has played and that use seeds not seen lately, then picks the ones it thinks make the best puzzles.'));

  const generate = () => {
    const theme = genTheme.value.trim();
    const len = lenSel.value ? Number(lenSel.value) : null;
    aiTask(genStatus, {
      kind: 'generate_puzzle', input: { length: len, count: Number(countSel.value) || 6, ...(theme ? { theme } : {}) },
      label: 'Opus is choosing from unused chains…',
      buttons: [genBtn], retry: generate,
    }).then((res) => {
      if (!res) return;
      const items = pickedFrom(res);
      if (!items.length) {
        mount(genList, emptyState({ title: 'No puzzles this time', body: 'Opus did not find unused chains it would recommend. Try another length, or grow the pool.' }));
        return;
      }
      genStatus.finish(`Opus picked ${plural(items.length, 'puzzle')}${theme ? ` for “${theme}”` : ''}. Use one to load it into the editor.`);
      mount(genList, chainList(items, { onUse: use, showSeed: true }));
    });
  };
  genBtn.addEventListener('click', generate);

  const genPanel = h('div', { class: 'grid gap-y-6' },
    h('div', { class: '@container' },
      h('div', { class: 'grid gap-x-6 gap-y-5 @lg:grid-cols-2 @3xl:grid-cols-[--spacing(36)_--spacing(36)_1fr_auto] @3xl:items-start' },
        field({ label: 'Length', input: lenSel }),
        field({ label: 'How many', input: countSel }),
        field({ label: 'Theme', input: genTheme, hint: 'Optional.' }),
        h('div', { class: 'grid gap-y-2 @3xl:pt-8' }, h('div', {}, genBtn)))),
    genStatusEl,
    genList);

  // ── Grow the pool ──────────────────────────────────────────────────────────
  const growBtn = button({ label: 'Suggest new pairs', icon: 'sparkles' });
  const growStatusEl = h('div', { class: 'empty:hidden' });
  const growStatus = aiStatus(growStatusEl);
  const growIntro = h('div');
  const growList = h('div', { class: 'grid gap-y-4 empty:hidden' });

  const paintGrow = () => {
    growBtn.disabled = growStatus.running || !SEED_OK.test(seed);
  };

  const review = async (row, phrase, status, btns) => {
    btns.forEach((b) => { b.disabled = true; });
    try {
      await api('pair_review', { phrases: [phrase], status });
      setPairStatus(phrase, status);
      mount(row.actions, badge({ label: status === 'approved' ? 'Approved' : 'Rejected', tone: status === 'approved' ? 'brand' : 'neutral' }));
      if (status === 'approved') { toast(`“${phrase}” is approved.`); ranked = null; loadSeed(); editor?.refreshLinks?.(); }
    } catch (err) {
      btns.forEach((b) => { b.disabled = false; });
      toast(err.message, { tone: 'error' });
    }
  };

  const suggest = () => {
    if (!SEED_OK.test(seed)) return;
    const s = seed;
    aiTask(growStatus, {
      kind: 'suggest_pairs', input: { seed: s },
      label: `Opus is looking for pairs that would complete chains for ${s}…`,
      buttons: [growBtn], retry: suggest,
    }).then((res) => {
      paintGrow();
      if (!res) return;
      const added = Array.isArray(res.added) ? res.added.filter((a) => a && a.phrase) : [];
      const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0;
      if (!added.length) {
        growStatus.finish(null);
        mount(growList, emptyState({ title: 'No new pairs', body: `Opus did not find common phrases that would help ${s}${skipped ? `, apart from ${plural(skipped, 'phrase')} already in the word pool` : ''}.` }));
        return;
      }
      growStatus.finish(`Opus suggested ${plural(added.length, 'pair')} for ${s}. ${added.length === 1 ? 'It is' : 'They are'} pending until you approve ${added.length === 1 ? 'it' : 'them'}.${skipped ? ` ${plural(skipped, 'other suggestion')} ${skipped === 1 ? 'was' : 'were'} already in the pool.` : ''}`);
      mount(growList, h('ul', { role: 'list', class: 'grid' }, added.map((a) => {
        const row = { actions: h('div', { class: 'flex shrink-0 items-center gap-x-2' }) };
        const ok = button({ label: 'Approve', icon: 'check', size: 'sm', 'aria-label': `Approve “${a.phrase}”` });
        const no = button({ label: 'Reject', variant: 'ghost', size: 'sm', 'aria-label': `Reject “${a.phrase}”` });
        ok.addEventListener('click', () => review(row, a.phrase, 'approved', [ok, no]));
        no.addEventListener('click', () => review(row, a.phrase, 'rejected', [ok, no]));
        mount(row.actions, no, ok);
        const unlocks = Number(a.unlocks);
        return h('li', { class: 'flex flex-wrap items-start justify-between gap-x-4 gap-y-3 border-b border-zinc-950/5 py-4 first:pt-0 last:border-none dark:border-white/5' },
          h('div', { class: 'grid min-w-0 flex-1 basis-60 gap-y-1' },
            h('div', { class: 'flex flex-wrap items-baseline gap-x-3 gap-y-1' },
              h('p', { class: 'font-mono text-base/6 font-semibold text-zinc-950 sm:text-sm/6 dark:text-white' }, a.phrase),
              Number.isFinite(unlocks) && unlocks > 0 ? h('p', { class: 'text-base/6 text-zinc-500 tabular-nums sm:text-sm/6 dark:text-zinc-400' }, `Unlocks ${plural(unlocks, 'chain')}`) : null),
            a.why ? h('p', { class: 'max-w-[65ch] text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, a.why) : null),
          row.actions);
      })),
      h('p', { class: 'text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400' },
        'Leave any you are unsure about. They wait in ',
        h('a', { href: '#/pool?status=pending', class: 'font-medium text-zinc-950 underline decoration-zinc-950/20 underline-offset-2 hover:decoration-zinc-950/60 dark:text-white dark:decoration-white/30 dark:hover:decoration-white/70' }, 'Word pool'),
        ' for anyone on the team to review.'));
    });
  };
  growBtn.addEventListener('click', suggest);

  mount(growIntro, muted('Opus proposes common phrases that would complete more chains for this seed. New pairs go to the word pool as pending and are never used until a person approves them.'));
  const growPanel = h('div', { class: 'grid gap-y-6' },
    growIntro,
    h('div', { class: 'flex flex-wrap items-end gap-x-6 gap-y-5' },
      field({ label: 'Seed', input: seedBox('grow-seed'), class: 'w-40' }),
      growBtn),
    growStatusEl,
    growList);

  // ── tabs ───────────────────────────────────────────────────────────────────
  const TABS = [
    { key: 'seed', label: 'From a seed', panel: seedPanel },
    { key: 'generate', label: 'Generate', panel: genPanel },
    { key: 'grow', label: 'Grow the pool', panel: growPanel },
  ];
  let tab = 'seed';
  const tabButtons = TABS.map((t) => {
    const tid = uid('tab'), pid = uid('panel');
    t.panelWrap = h('div', { id: pid, role: 'tabpanel', 'aria-labelledby': tid, tabindex: '0', class: 'focus-visible:outline-hidden' }, t.panel);
    return h('button', {
      type: 'button', role: 'tab', id: tid, 'aria-controls': pid, class: TAB_CLASS,
      'on:click': () => selectTab(t.key),
      'on:keydown': (e) => {
        const i = TABS.findIndex((x) => x.key === t.key);
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const n = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
          selectTab(n.key); tabButtons[TABS.indexOf(n)].focus();
        }
      },
    }, t.label);
  });
  function selectTab(key) {
    tab = key;
    TABS.forEach((t, i) => {
      const on = t.key === key;
      tabButtons[i].setAttribute('aria-selected', String(on));
      tabButtons[i].tabIndex = on ? 0 : -1;
      t.panelWrap.hidden = !on;
    });
  }
  selectTab(tab);

  function setSeed(v, from) {
    if (v === seed) return;
    seed = v;
    for (const el of seedInputs) if (el !== from) el.value = v;
    ranked = null;
    loadSeedSoon();
    paintGrow();
  }

  const el = h('section', { class: 'grid gap-y-6 border-t border-zinc-950/10 pt-8 dark:border-white/10', 'aria-labelledby': 'author-tools-title' },
    h('div', { class: 'grid gap-y-1' },
      h('h2', { id: 'author-tools-title', class: 'flex items-center gap-x-2 text-lg font-semibold text-balance text-zinc-950 sm:text-base dark:text-white' },
        iconEl('sparkles', 'size-4 shrink-0 fill-brand-600 dark:fill-brand-500'), 'Author tools'),
      muted('Find a chain with help from Opus, Anthropic’s AI model. Every suggestion is built only from approved pairs in the word pool. Opus can propose new pairs, but they wait for a person to approve them.', 'max-w-[65ch]')),
    h('div', { class: '-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0' },
      h('div', { role: 'tablist', 'aria-label': 'Author tools', class: 'flex gap-x-6 border-b border-zinc-950/10 whitespace-nowrap dark:border-white/10' }, tabButtons)),
    TABS.map((t) => t.panelWrap));

  paintSeedList();
  paintGrow();
  if (SEED_OK.test(seed)) loadSeed();

  return {
    el,
    // Follow the hole editor's seed until the editor types one here.
    syncSeed(s) {
      const v = cleanSeed(s);
      if (seedTyped || v === seed) return;
      setSeed(v, null);
    },
  };
}

export default authorTools;
