// Sponsors (#/sponsors): place a sponsor's logo on the game's home screen for one
// puzzle day or a run of days, and report what each placement delivered.
// Sales and pricing happen outside the Backroom; this page only schedules logos.
// Server contract: sponsors-spec.md (ops sponsors, sponsor_save, sponsor_archive,
// sponsorship_save, sponsorship_delete, sponsorship_report).
import { api } from '../api.mjs';
import { h, mount, pageHeader, section, table, button, badge, field, input, select, dialog, confirmDialog, emptyState, skeleton, iconEl, toast, busy, copyText, id, fmt } from '../ui.mjs';

// ── Dates (all YYYY-MM-DD, calendar days, no time zones) ─────────────────────
const DAY_MS = 86400000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const toUTC = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d, n) => iso(toUTC(d) + n * DAY_MS);
// Inclusive: Nov 3 – Nov 30 is 28 days.
const spanDays = (a, b) => Math.round((toUTC(b) - toUTC(a)) / DAY_MS) + 1;
const daysInMonth = (y, m0) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
// A calendar month: to the same day next month, minus one (Nov 3 → Dec 2).
// When next month is too short for that day, run to its last day (Jan 31 → Feb 28).
const oneMonthEnd = (start) => {
  const y = +start.slice(0, 4), m0 = +start.slice(5, 7) - 1, d = +start.slice(8, 10);
  const ny = m0 === 11 ? y + 1 : y, nm = (m0 + 1) % 12;
  const dim = daysInMonth(ny, nm);
  return d > dim ? iso(Date.UTC(ny, nm, dim)) : addDays(iso(Date.UTC(ny, nm, d)), -1);
};
const validDate = (d) => DATE_RE.test(d || '') && iso(toUTC(d)) === d;
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const MAX_SPAN = 367; // the server allows end_day - start_day <= 366

const PRESETS = [
  { value: '1w', label: '1 week', end: (s) => addDays(s, 6) },
  { value: '4w', label: '4 weeks', end: (s) => addDays(s, 27) },
  { value: '6w', label: '6 weeks', end: (s) => addDays(s, 41) },
  { value: '8w', label: '8 weeks', end: (s) => addDays(s, 55) },
  { value: '1m', label: '1 month', end: oneMonthEnd },
  { value: 'custom', label: 'Custom end date' },
];
const presetFor = (start, end) => PRESETS.find((p) => p.end && p.end(start) === end)?.value || 'custom';

const plural = (n, one, many = `${one}s`) => `${fmt.num(n)} ${n === 1 ? one : many}`;
const lengthLabel = (start, end) => {
  const n = spanDays(start, end);
  if (n === 1) return '1 day';
  if (end === oneMonthEnd(start)) return '1 month';
  if (n % 7 === 0) return plural(n / 7, 'week');
  return plural(n, 'day');
};

const md = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const mdy = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const noon = (d) => new Date(toUTC(d) + DAY_MS / 2);
// "Nov 3, 2026" · "Nov 3 – Dec 1, 2026" · "Dec 15, 2026 – Jan 11, 2027"
const fmtRange = (a, b) => {
  if (!validDate(a) || !validDate(b)) return '—';
  if (a === b) return mdy.format(noon(a));
  if (a.slice(0, 4) === b.slice(0, 4)) return `${md.format(noon(a))} – ${mdy.format(noon(b))}`;
  return `${mdy.format(noon(a))} – ${mdy.format(noon(b))}`;
};

const ctrOf = (clicks, views) => (views ? (clicks || 0) / views : null);
const daysOf = (p) => p.days || spanDays(p.startDay, p.endDay);

// ── Status ───────────────────────────────────────────────────────────────────
const STATUS = {
  active: { label: 'Active', tone: 'brand' },
  upcoming: { label: 'Upcoming', tone: 'blue' },
  ended: { label: 'Ended', tone: 'neutral' },
};
const statusBadge = (s) => { const x = STATUS[s] || { label: s || 'Unknown', tone: 'neutral' }; return badge({ label: x.label, tone: x.tone }); };
const TABS = [
  { key: 'active', label: 'Active' },
  { key: 'upcoming', label: 'Upcoming' },
  { key: 'ended', label: 'Ended' },
  { key: 'all', label: 'All' },
];
const STATUS_ORDER = { active: 0, upcoming: 1, ended: 2 };
const sortPlacements = (list) => list.slice().sort((a, b) =>
  (STATUS_ORDER[a.status] ?? 3) - (STATUS_ORDER[b.status] ?? 3)
  || (a.status === 'ended' ? (b.endDay < a.endDay ? -1 : b.endDay > a.endDay ? 1 : 0) : (a.startDay < b.startDay ? -1 : a.startDay > b.startDay ? 1 : 0))
  || (b.id - a.id));

// Who shows on shared days: the shorter placement; ties go to the newer one.
const winsOver = (a, b) => (daysOf(a) !== daysOf(b) ? daysOf(a) < daysOf(b) : (a.id ?? Infinity) > (b.id ?? Infinity));
const sharedDays = (a, b) => {
  const s = a.startDay > b.startDay ? a.startDay : b.startDay;
  const e = a.endDay < b.endDay ? a.endDay : b.endDay;
  return e >= s ? spanDays(s, e) : 0;
};

// ── Small pieces ─────────────────────────────────────────────────────────────
// Logos sit on a white tile everywhere in the Backroom so any brand mark reads.
const logoThumb = (src, { size = 'md' } = {}) => h('span', {
  class: size === 'sm'
    ? 'flex h-6 w-12 shrink-0 items-center justify-center rounded-md bg-white outline-1 -outline-offset-1 outline-zinc-950/10 dark:outline-white/10'
    : 'flex h-8 w-16 shrink-0 items-center justify-center rounded-md bg-white outline-1 -outline-offset-1 outline-zinc-950/10 dark:outline-white/10',
},
  src ? h('img', { src, alt: '', loading: 'lazy', class: size === 'sm' ? 'max-h-4 max-w-10 object-contain' : 'max-h-6 max-w-14 object-contain' }) : null);

const callout = (tone, title, body) => {
  const amber = tone === 'amber';
  return h('div', { class: amber ? 'flex items-start gap-x-3 rounded-xl bg-amber-50 p-4 ring-1 ring-amber-600/15 ring-inset dark:bg-amber-400/10 dark:ring-amber-400/20' : 'flex items-start gap-x-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
    h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' },
      iconEl(amber ? 'exclamation-triangle' : 'information-circle', amber ? 'size-4 shrink-0 fill-amber-500 dark:fill-amber-400' : 'size-4 shrink-0 fill-zinc-500 dark:fill-zinc-400')),
    h('div', { class: 'grid min-w-0 flex-1 gap-y-1' },
      h('p', { class: amber ? 'text-base/6 font-medium text-amber-900 sm:text-sm/6 dark:text-amber-200' : 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, title),
      body ? (body instanceof Node ? body : h('p', { class: 'text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, body)) : null));
};
const bulletList = (items) => h('ul', { role: 'list', class: 'grid gap-y-1' },
  items.map((t) => h('li', { class: 'text-base/6 text-pretty text-zinc-700 sm:text-sm/6 dark:text-zinc-300' }, t)));
const warningText = (w) => (typeof w === 'string' ? w : w?.msg || w?.message || '');

// Segmented control on native radios (arrow keys work), as in analytics.
const segmented = ({ label, options, value, onChange }) => {
  const name = id('seg');
  return h('fieldset', { class: 'min-w-0' },
    h('legend', { class: 'text-base/6 font-medium text-zinc-950 select-none sm:text-sm/6 dark:text-white' }, label),
    h('div', { class: 'mt-2 inline-flex rounded-lg bg-zinc-950/5 p-0.5 dark:bg-white/5' },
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

const formActions = (...nodes) => h('div', { class: 'flex flex-col-reverse gap-3 sm:flex-row sm:justify-end' }, nodes);
const formError = () => h('p', { role: 'alert', class: 'text-base/6 text-red-600 sm:text-sm/6 dark:text-red-400', hidden: true });
const showFormError = (el, err) => { el.textContent = err ? (err.ref ? `${err.message} Reference: ${err.ref}.` : err.message || String(err)) : ''; el.hidden = !err; };

// ── Sponsor dialog (create / edit) ───────────────────────────────────────────
const LOGO_MAX = 150 * 1024;
const LOGO_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp', 'image/svg+xml': 'svg+xml' };
const EXT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };

const readLogo = (file) => new Promise((resolve, reject) => {
  const type = LOGO_TYPES[file.type] ? file.type : EXT_TYPES[(file.name.split('.').pop() || '').toLowerCase()];
  if (!type) return reject(new Error('Use a PNG, JPEG, WebP or SVG file.'));
  if (file.size > LOGO_MAX) return reject(new Error(`That file is ${Math.ceil(file.size / 1024)} KB. Logos can be up to 150 KB.`));
  const fr = new FileReader();
  fr.onerror = () => reject(new Error('Could not read that file.'));
  fr.onload = () => {
    const raw = String(fr.result || '');
    const comma = raw.indexOf(',');
    if (comma < 0 || !/;base64$/.test(raw.slice(0, comma))) return reject(new Error('Could not read that file.'));
    resolve(`data:${type};base64,${raw.slice(comma + 1)}`);
  };
  fr.readAsDataURL(file);
});

// Resolves to the saved sponsor's id (or true when the server returns no id), or null if cancelled.
const sponsorDialog = (sponsor = null) => new Promise((resolve) => {
  let result = null;
  let logo = null; // new data URL, only when changed
  const isNew = !sponsor;

  const name = input({ name: 'sponsor-name', value: sponsor?.name || '', maxlength: '80', autocomplete: 'off', placeholder: 'Acme Hardware' });
  const url = input({ name: 'sponsor-url', type: 'url', value: sponsor?.url || '', maxlength: '600', autocomplete: 'off', placeholder: 'https://example.com', inputmode: 'url' });
  const fName = field({ label: 'Name', input: name, hint: 'Shown as the logo’s alt text and in delivery reports.' });
  const fUrl = field({ label: 'Link', input: url, hint: 'Optional. Players who tap the logo open this page. Must start with https://.' });

  const fileIn = h('input', { type: 'file', name: 'sponsor-logo', accept: 'image/png,image/jpeg,image/webp,image/svg+xml,.svg', class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true', 'aria-label': 'Logo file' });
  const previewImgs = [];
  const chip = (dark) => {
    const img = h('img', { alt: '', class: 'max-h-[22px] max-w-[120px] object-contain', hidden: true });
    previewImgs.push(img);
    return h('div', { class: 'grid gap-y-1.5' },
      h('div', { class: dark ? 'flex h-14 items-center justify-center rounded-lg bg-zinc-900 px-3 ring-1 ring-white/10' : 'flex h-14 items-center justify-center rounded-lg bg-white px-3 ring-1 ring-zinc-950/10' },
        img,
        h('span', { class: dark ? 'text-sm/5 text-zinc-500' : 'text-sm/5 text-zinc-400', 'data-empty': '' }, 'No logo')),
      h('p', { class: 'text-sm/5 text-zinc-500 dark:text-zinc-400' }, dark ? 'On dark' : 'On light'));
  };
  const chips = h('div', { class: 'grid grid-cols-2 gap-3' }, chip(false), chip(true));
  const setPreview = (src) => {
    previewImgs.forEach((img) => { if (src) img.src = src; img.hidden = !src; });
    chips.querySelectorAll('[data-empty]').forEach((s) => { s.hidden = !!src; });
  };
  setPreview(sponsor?.logoUrl || null);

  const logoHintId = id('logo-hint');
  const logoErrId = id('logo-err');
  const logoErr = h('p', { id: logoErrId, role: 'alert', class: 'text-base/6 text-red-600 sm:text-sm/6 dark:text-red-400', hidden: true });
  const pickBtn = button({ label: sponsor?.logoUrl ? 'Replace logo' : 'Upload logo', icon: 'arrow-up-tray', size: 'sm', onClick: () => fileIn.click() });
  pickBtn.setAttribute('aria-describedby', `${logoHintId} ${logoErrId}`);
  fileIn.addEventListener('change', async () => {
    const file = fileIn.files?.[0];
    fileIn.value = '';
    if (!file) return;
    try {
      logo = await readLogo(file);
      setPreview(logo);
      logoErr.hidden = true;
      pickBtn.querySelector('span.truncate').textContent = 'Replace logo';
    } catch (err) { logoErr.textContent = err.message; logoErr.hidden = false; }
  });

  const logoLabelId = id('logo-label');
  const logoBlock = h('div', { class: 'grid gap-y-3', role: 'group', 'aria-labelledby': logoLabelId },
    h('div', { class: 'flex flex-wrap items-center justify-between gap-3' },
      h('div', { class: 'min-w-0' },
        h('p', { id: logoLabelId, class: 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, 'Logo'),
        h('p', { id: logoHintId, class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, 'PNG, JPEG, WebP or SVG, up to 150 KB. The game shows it about 22px tall.')),
      pickBtn),
    chips, logoErr, fileIn);

  const err = formError();
  const save = button({ label: isNew ? 'Add sponsor' : 'Save sponsor', variant: 'primary', type: 'submit' });
  const cancel = button({ label: 'Cancel', onClick: () => d.close() });

  const form = h('form', { class: 'grid gap-y-6', novalidate: true, 'on:submit': async (e) => {
    e.preventDefault();
    fName.setError(null); fUrl.setError(null); showFormError(err, null); logoErr.hidden = true;
    const n = name.value.trim();
    const u = url.value.trim();
    let bad = false;
    if (!n) { fName.setError('Enter the sponsor’s name.'); bad = true; }
    if (u && !/^https:\/\/\S+\.\S+/.test(u)) { fUrl.setError('Use a full https:// address, like https://example.com.'); bad = true; }
    if (isNew && !logo) { logoErr.textContent = 'Upload a logo.'; logoErr.hidden = false; bad = true; }
    if (bad) return;
    const params = { name: n, url: u || null };
    if (!isNew) params.id = sponsor.id;
    if (logo) params.logo = logo;
    try {
      const res = await busy(save, () => api('sponsor_save', params));
      result = res?.sponsor?.id ?? res?.id ?? sponsor?.id ?? true;
      toast(isNew ? `${n} added.` : `${n} saved.`);
      d.close();
    } catch (ex) { showFormError(err, ex); }
  } },
    fName, fUrl, logoBlock, err, formActions(cancel, save));

  const d = dialog({ title: isNew ? 'New sponsor' : `Edit ${sponsor.name}`, body: form, size: 'lg', onClose: () => resolve(result) });
});

// ── Placement dialog (create / edit) ─────────────────────────────────────────
// Resolves to true when something was saved.
const placementDialog = ({ placement = null, data, reloadData }) => new Promise((resolve) => {
  let saved = false;
  const today = todayET();
  const isNew = !placement;
  const sponsorsById = () => new Map((data.sponsors || []).map((s) => [s.id, s]));

  // Sponsor select, with "New sponsor…" inline.
  const NEW = '__new';
  // Built once so the label, hint and error wiring stay on the same control; repaints swap options only.
  const sponsorSel = select({ name: 'placement-sponsor' }, []);
  let sponsorId = placement?.sponsorId ?? null;
  const paintSponsorSel = () => {
    const live = (data.sponsors || []).filter((s) => !s.archived || s.id === sponsorId).sort((a, b) => a.name.localeCompare(b.name));
    const opts = [
      { value: '', label: live.length ? 'Choose a sponsor' : 'No sponsors yet', disabled: true },
      ...live.map((s) => ({ value: String(s.id), label: s.archived ? `${s.name} (archived)` : s.name })),
      { value: NEW, label: 'New sponsor…' },
    ];
    sponsorSel.control.replaceChildren(...opts.map((o) => h('option', { value: o.value, disabled: !!o.disabled }, o.label)));
    if (sponsorId == null) sponsorSel.selectedIndex = 0;
    else sponsorSel.value = String(sponsorId);
  };
  const onSponsorChange = async () => {
    if (sponsorSel.value !== NEW) { sponsorId = Number(sponsorSel.value); fSponsor.setError(null); paintSummary(); return; }
    const before = new Set((data.sponsors || []).map((s) => s.id));
    const res = await sponsorDialog();
    if (res != null) {
      try { await reloadData(); } catch { /* keep the old list */ }
      const fresh = (data.sponsors || []).filter((s) => !before.has(s.id));
      const newId = typeof res === 'number' || typeof res === 'string' ? Number(res) : null;
      const pick = (newId != null && (data.sponsors || []).find((s) => s.id === newId)) || fresh.sort((a, b) => b.id - a.id)[0];
      if (pick) sponsorId = pick.id;
    }
    paintSponsorSel();
    fSponsor.setError(null);
    sponsorSel.control.focus();
    paintSummary();
  };
  paintSponsorSel();
  sponsorSel.control.addEventListener('change', onSponsorChange);
  const fSponsor = field({ label: 'Sponsor', input: sponsorSel });

  // Mode + dates.
  let mode = placement && placement.startDay !== placement.endDay ? 'package' : (placement ? 'single' : 'package');
  const singleDate = input({ type: 'date', name: 'placement-day', value: placement?.startDay || today });
  const startDate = input({ type: 'date', name: 'placement-start', value: placement?.startDay || today });
  const preset = select({ name: 'placement-length', value: placement && mode === 'package' ? presetFor(placement.startDay, placement.endDay) : '4w' },
    PRESETS.map((p) => ({ value: p.value, label: p.label })));
  const endDate = input({ type: 'date', name: 'placement-end', value: placement?.endDay || addDays(today, 27) });
  const fSingle = field({ label: 'Puzzle day', input: singleDate });
  const fStart = field({ label: 'Starts', input: startDate });
  const fPreset = field({ label: 'Length', input: preset });
  const fEnd = field({ label: 'Ends', input: endDate, hint: 'The last day the logo shows.' });

  const singleBlock = h('div', { class: 'grid gap-y-6' }, fSingle);
  const packageBlock = h('div', { class: 'grid gap-y-6' },
    h('div', { class: 'grid gap-6 sm:grid-cols-2' }, fStart, fPreset),
    fEnd);

  const summary = h('p', { class: 'text-base/6 text-zinc-700 tabular-nums sm:text-sm/6 dark:text-zinc-300', 'aria-live': 'polite' });
  const overlapEl = h('div', { class: 'empty:hidden' });

  const range = () => {
    if (mode === 'single') return { start: singleDate.value, end: singleDate.value };
    const s = startDate.value;
    const p = PRESETS.find((x) => x.value === preset.value);
    const e = p?.end && validDate(s) ? p.end(s) : endDate.value;
    return { start: s, end: e };
  };
  const rangeError = ({ start, end }) => {
    if (!validDate(start)) return { which: mode === 'single' ? 'single' : 'start', msg: 'Pick a date.' };
    if (mode === 'package') {
      if (!validDate(end)) return { which: 'end', msg: 'Pick an end date.' };
      if (end < start) return { which: 'end', msg: 'The end date is before the start date.' };
      if (spanDays(start, end) > MAX_SPAN) return { which: 'end', msg: 'A placement can run up to 367 days. Split longer deals into two.' };
    }
    return null;
  };

  const paintSummary = () => {
    singleBlock.hidden = mode !== 'single';
    packageBlock.hidden = mode !== 'package';
    const custom = preset.value === 'custom';
    fEnd.hidden = !custom;
    const r = range();
    // Keep the end field in step with presets so switching to Custom starts from the computed date.
    if (mode === 'package' && !custom && validDate(r.end)) endDate.value = r.end;
    if (validDate(r.start)) endDate.min = r.start;
    const er = rangeError(r);
    fSingle.setError(null); fStart.setError(null); fEnd.setError(null);
    if (er) {
      summary.textContent = er.which === 'end' && validDate(r.end) ? '' : 'Pick dates to see how long it runs.';
      if (er.which === 'end' && validDate(r.end)) fEnd.setError(er.msg);
      mount(overlapEl);
      return;
    }
    const n = spanDays(r.start, r.end);
    summary.replaceChildren(
      h('span', { class: 'font-medium text-zinc-950 dark:text-white' }, fmtRange(r.start, r.end)),
      ` · ${plural(n, 'day')}${r.start < today ? ' · starts in the past' : ''}`);
    paintOverlaps(r);
  };

  // Preview which placements this one would share days with (the server re-checks on save).
  const paintOverlaps = (r) => {
    const byId = sponsorsById();
    const me = { id: placement?.id, startDay: r.start, endDay: r.end, days: spanDays(r.start, r.end) };
    const hits = (data.sponsorships || []).filter((p) => p.id !== placement?.id && p.status !== 'ended'
      && !byId.get(p.sponsorId)?.archived && sharedDays(me, p) > 0);
    if (!hits.length) { mount(overlapEl); return; }
    mount(overlapEl, callout('amber', hits.length === 1 ? 'Shares days with another placement' : `Shares days with ${hits.length} placements`,
      h('div', { class: 'grid gap-y-2' },
        bulletList(hits.map((p) => {
          const shared = plural(sharedDays(me, p), 'day');
          const mine = isNew ? winsOver({ ...me, id: Infinity }, p) : winsOver(me, p);
          return `${p.sponsorName} (${fmtRange(p.startDay, p.endDay)}): ${mine ? `this placement shows on the ${shared} they share` : `${p.sponsorName} keeps the ${shared} they share`}.`;
        })),
        h('p', { class: 'text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, 'On shared days the shorter placement shows, so a single-puzzle buy beats a package. You can still save.'))));
  };

  const modeCtl = segmented({
    label: 'Placement', value: mode,
    options: [{ value: 'single', label: 'Single puzzle' }, { value: 'package', label: 'Package' }],
    onChange: (v) => {
      // Carry the chosen date across so switching modes doesn't lose it.
      if (v === 'single' && validDate(startDate.value)) singleDate.value = startDate.value;
      if (v === 'package' && validDate(singleDate.value)) startDate.value = singleDate.value;
      mode = v; paintSummary();
    },
  });
  for (const el of [singleDate, startDate, endDate]) el.addEventListener('input', paintSummary);
  preset.control.addEventListener('change', paintSummary);

  const note = input({ name: 'placement-note', value: placement?.note || '', maxlength: '200', autocomplete: 'off', placeholder: 'Invoice 2041, booked by Dana' });
  const fNote = field({ label: 'Note', input: note, hint: 'Optional. Only staff see it.' });

  const err = formError();
  const warnEl = h('div', { class: 'empty:hidden' });
  const save = button({ label: isNew ? 'Add placement' : 'Save placement', variant: 'primary', type: 'submit' });
  const cancel = button({ label: 'Cancel', onClick: () => d.close() });
  const fields = h('div', { class: 'grid gap-y-6' }, fSponsor, modeCtl, singleBlock, packageBlock, summary, overlapEl, fNote);

  const form = h('form', { class: 'grid gap-y-6', novalidate: true, 'on:submit': async (e) => {
    e.preventDefault();
    if (saved) { d.close(); return; }
    showFormError(err, null);
    fSponsor.setError(null);
    const r = range();
    const er = rangeError(r);
    let bad = false;
    if (sponsorId == null || sponsorSel.value === NEW || sponsorSel.value === '') { fSponsor.setError('Choose a sponsor, or add a new one.'); bad = true; }
    if (er) {
      ({ single: fSingle, start: fStart, end: fEnd })[er.which]?.setError(er.msg);
      if (er.which === 'end') fEnd.hidden = false;
      bad = true;
    }
    if (bad) return;
    const params = { sponsorId, startDay: r.start, endDay: r.end, note: note.value.trim() || null };
    if (!isNew) params.id = placement.id;
    try {
      const res = await busy(save, () => api('sponsorship_save', params));
      saved = true;
      const warnings = (res?.warnings || []).map(warningText).filter(Boolean);
      const name = sponsorsById().get(sponsorId)?.name || 'The sponsor';
      if (!warnings.length) {
        toast(`${name} is placed for ${fmtRange(r.start, r.end)}.`);
        d.close();
        return;
      }
      // Saved, but show the server's overlap notes before closing.
      fields.inert = true;
      fields.classList.add('opacity-50');
      mount(warnEl, callout('amber', `Saved, with ${plural(warnings.length, 'note')} about overlaps`, bulletList(warnings)));
      cancel.hidden = true;
      save.querySelector('span.truncate').textContent = 'Done';
      save.focus();
    } catch (ex) { showFormError(err, ex); }
  } },
    fields, warnEl, err, formActions(cancel, save));

  const d = dialog({
    title: isNew ? 'New placement' : 'Edit placement',
    description: 'The logo shows under the daily card on the game’s home screen, with “Sponsored by”.',
    body: form, size: 'lg', onClose: () => resolve(saved),
  });
  paintSummary();
});

// ── Delivery report dialog ───────────────────────────────────────────────────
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

const viewsChart = (days) => {
  const n = days.length;
  const total = days.reduce((a, d) => a + (d.views || 0), 0);
  if (!n || !total) return null;
  const peak = Math.max(...days.map((d) => d.views || 0));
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
    const pct = ((d.views || 0) / top) * 100;
    const bar = s('rect', {
      x: `${(i + gap / 2) * slot}%`, width: `${slot * (1 - gap)}%`, y: `${100 - pct}%`, height: `${pct}%`, rx: 2,
      class: 'fill-brand-500 data-active:fill-brand-700 dark:fill-brand-500 dark:data-active:fill-brand-300',
    });
    bars.push(bar);
    const hit = s('rect', { x: `${i * slot}%`, width: `${slot}%`, y: '0', height: '100%', class: 'fill-transparent' });
    hit.addEventListener('mouseenter', () => {
      bar.setAttribute('data-active', '');
      tip.textContent = `${fmt.dateShort(d.date)} · ${plural(d.views || 0, 'impression')} · ${plural(d.clicks || 0, 'click')}`;
      tip.style.setProperty('--tip-x', `${Math.min(85, Math.max(15, (i + 0.5) * slot))}%`);
      tip.style.setProperty('--tip-y', `calc(${pct}% + 0.5rem)`);
      tip.hidden = false;
    });
    hit.addEventListener('mouseleave', () => { bar.removeAttribute('data-active'); tip.hidden = true; });
    hits.push(hit);
  });
  const svg = s('svg', { class: 'absolute inset-0 size-full overflow-hidden', role: 'img', 'aria-labelledby': titleId, 'aria-describedby': descId },
    s('title', { id: titleId }, 'Impressions per day'),
    s('desc', { id: descId }, `${fmt.num(total)} impressions over ${plural(n, 'day')}. Busiest day: ${fmt.num(peak)}.`),
    ticks.map((t) => s('line', { x1: '0', x2: '100%', y1: `${100 - (t / top) * 100}%`, y2: `${100 - (t / top) * 100}%`, class: t === 0 ? 'stroke-zinc-950/15 dark:stroke-white/15' : 'stroke-zinc-950/5 dark:stroke-white/10', 'stroke-width': 1, 'shape-rendering': 'crispEdges' })),
    s('g', { transform: 'translate(0 2)' }, bars),
    hits);
  return h('figure', { class: 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-2' },
    h('div', { class: 'relative h-36 w-[4ch] text-right text-sm/5 text-zinc-500 tabular-nums dark:text-zinc-400', 'aria-hidden': 'true' },
      ticks.map((t) => h('span', { class: 'absolute right-0 top-(--tick) -translate-y-1/2', style: { '--tick': `${100 - (t / top) * 100}%` } }, fmt.num(t)))),
    h('div', { class: 'relative h-36' }, svg, tip),
    h('div', { 'aria-hidden': 'true' }),
    h('div', { class: 'flex justify-between gap-x-4 text-sm/5 text-zinc-500 tabular-nums dark:text-zinc-400', 'aria-hidden': 'true' },
      h('span', {}, fmt.dateShort(days[0].date)),
      h('span', {}, fmt.dateShort(days[n - 1].date))));
};

const summaryText = (p, totals, today) => {
  const views = totals.views || 0, clicks = totals.clicks || 0;
  const ctr = ctrOf(clicks, views);
  const lines = [
    `${p.sponsorName} — Great Links sponsorship`,
    `${fmtRange(p.startDay, p.endDay)} (${plural(daysOf(p), 'day')})`,
    `Impressions: ${fmt.num(views)} · Clicks: ${fmt.num(clicks)} · CTR ${ctr == null ? '—' : fmt.pct(ctr, 1)}`,
  ];
  if (p.status === 'active') lines.push(`In progress. Figures through ${fmtRange(today, today)}.`);
  if (p.status === 'upcoming') lines.push('Not started yet.');
  return lines.join('\n');
};

const reportDialog = ({ placement: p, canEdit, onEdit, onDelete }) => {
  const today = todayET();
  const body = h('div', { class: 'grid gap-y-6' }, skeleton(4));
  let report = null;

  const copyBtn = button({ label: 'Copy summary', icon: 'clipboard-document', variant: 'primary', disabled: true,
    onClick: () => copyText(summaryText(p, report?.totals || { views: p.views, clicks: p.clicks }, today), 'Summary copied.') });
  const closeBtn = button({ label: 'Close', onClick: () => d.close() });
  const editBtn = canEdit ? button({ label: 'Edit', icon: 'pencil-square', onClick: () => { d.close(); onEdit(p); } }) : null;
  const delBtn = canEdit ? button({ label: 'Delete', icon: 'trash', variant: 'danger', onClick: () => { d.close(); onDelete(p); } }) : null;

  const d = dialog({
    title: p.sponsorName,
    description: `${fmtRange(p.startDay, p.endDay)} · ${lengthLabel(p.startDay, p.endDay)} · ${(STATUS[p.status]?.label || p.status || '').toLowerCase()}.`,
    body, size: 'lg',
    actions: [delBtn, editBtn, closeBtn, copyBtn],
  });

  api('sponsorship_report', { id: p.id }).then((res) => {
    const days = res?.days || [];
    const totals = {
      views: res?.totals?.views ?? days.reduce((a, x) => a + (x.views || 0), 0),
      clicks: res?.totals?.clicks ?? days.reduce((a, x) => a + (x.clicks || 0), 0),
    };
    report = { days, totals };
    copyBtn.disabled = false;
    const chart = viewsChart(days);
    mount(body,
      // Three short numbers always fit side by side, even at dialog width.
      h('dl', { class: 'grid grid-cols-3 gap-x-4 sm:gap-x-6' },
        [['Impressions', fmt.num(totals.views)], ['Clicks', fmt.num(totals.clicks)], ['Click rate', fmt.pct(ctrOf(totals.clicks, totals.views), 1)]].map(([label, value]) =>
          h('div', { class: 'grid min-w-0 content-start gap-y-1 border-t border-zinc-950/10 pt-4 dark:border-white/10' },
            h('dt', { class: 'text-sm/6 font-medium text-zinc-500 dark:text-zinc-400' }, label),
            h('dd', { class: 'text-2xl/8 font-semibold tracking-tight text-zinc-950 tabular-nums dark:text-white' }, value)))),
      chart || emptyState(p.status === 'upcoming'
        ? { title: 'Not started yet', body: `Impressions count from ${fmtRange(p.startDay, p.startDay)}, when the logo first shows.` }
        : p.status === 'ended'
          ? { title: 'No impressions recorded', body: 'The logo had no recorded views during this placement.' }
          : { title: 'No impressions yet', body: 'Each player who sees the logo on the home screen counts once per day.' }),
      p.note ? h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, h('span', { class: 'font-medium text-zinc-950 dark:text-white' }, 'Note: '), p.note) : null,
      (p.overlaps || []).length ? callout('info', 'Shares days with other placements', 'Impressions count only on days this placement actually showed. On shared days the shorter placement shows.') : null,
      h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, 'Impressions count each device once per day. Copy the summary to paste into an email to the sponsor.'));
  }).catch((err) => {
    if (err?.status === 401) return;
    mount(body, emptyState({ title: 'The report could not load', body: err?.message || 'Something went wrong.' }));
    copyBtn.disabled = false; // the list totals still make a usable summary
  });
};

// ── Page ─────────────────────────────────────────────────────────────────────
export default async function view({ query, canEdit }) {
  const data = await api('sponsors');
  const reloadData = async () => {
    const fresh = await api('sponsors');
    data.sponsors = fresh.sponsors || [];
    data.sponsorships = fresh.sponsorships || [];
  };
  data.sponsors ||= [];
  data.sponsorships ||= [];

  const countBy = () => {
    const c = { all: data.sponsorships.length, active: 0, upcoming: 0, ended: 0 };
    for (const p of data.sponsorships) if (c[p.status] != null) c[p.status]++;
    return c;
  };
  const initialTab = () => {
    if (TABS.some((t) => t.key === query?.tab)) return query.tab;
    const c = countBy();
    return c.active ? 'active' : c.upcoming ? 'upcoming' : 'all';
  };
  let tab = initialTab();

  const refresh = async () => {
    try { await reloadData(); } catch (err) { toast(err.message, { tone: 'error' }); }
    paint();
  };

  // Actions
  const newPlacement = async () => { if (await placementDialog({ data, reloadData })) refresh(); };
  const editPlacement = async (p) => { if (await placementDialog({ placement: p, data, reloadData })) refresh(); };
  const deletePlacement = async (p) => {
    const ok = await confirmDialog({
      title: 'Delete this placement?',
      body: `${p.sponsorName} stops showing on ${fmtRange(p.startDay, p.endDay)}, and its delivery report goes with it. This can’t be undone.`,
      confirmLabel: 'Delete placement', danger: true,
    });
    if (!ok) return;
    try { await api('sponsorship_delete', { id: p.id }); toast('Placement deleted.'); refresh(); }
    catch (err) { toast(err.message, { tone: 'error' }); }
  };
  const openReport = (p) => reportDialog({ placement: p, canEdit, onEdit: editPlacement, onDelete: deletePlacement });

  const editSponsor = async (sp) => { if (await sponsorDialog(sp)) refresh(); };
  const newSponsor = async () => { if (await sponsorDialog()) refresh(); };
  const setArchived = async (sp, archived, btn) => {
    if (archived) {
      const live = (sp.activeCount || 0) + (sp.upcomingCount || 0);
      const ok = await confirmDialog({
        title: `Archive ${sp.name}?`,
        body: live
          ? `Its ${plural(live, 'active or upcoming placement')} stop showing in the game. Restore the sponsor to bring them back.`
          : 'It leaves the sponsor list for new placements. You can restore it later.',
        confirmLabel: 'Archive', danger: live > 0,
      });
      if (!ok) return;
    }
    try {
      await busy(btn, () => api('sponsor_archive', { id: sp.id, archived }));
      toast(archived ? `${sp.name} archived.` : `${sp.name} restored.`);
      refresh();
    } catch (err) { toast(err.message, { tone: 'error' }); }
  };

  // Placements section
  const tabsEl = h('div', { class: 'flex gap-x-6 overflow-x-auto border-b border-zinc-950/10 whitespace-nowrap dark:border-white/10', role: 'group', 'aria-label': 'Filter by status' });
  const placementsBody = h('div');
  const paintTabs = () => {
    const c = countBy();
    mount(tabsEl, TABS.map((t) => h('button', {
      type: 'button', 'aria-pressed': String(tab === t.key),
      class: '-mb-px flex shrink-0 items-center gap-x-2 border-b-2 border-transparent py-2.5 text-base/6 font-medium text-zinc-500 hover:border-zinc-950/20 hover:text-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 aria-pressed:border-brand-600 aria-pressed:text-zinc-950 sm:text-sm/6 dark:text-zinc-400 dark:hover:border-white/20 dark:hover:text-zinc-200 dark:aria-pressed:border-brand-500 dark:aria-pressed:text-white',
      'on:click': () => {
        tab = t.key;
        try { history.replaceState(null, '', `#/sponsors?tab=${t.key}`); } catch { /* ignore */ }
        paint();
      },
    }, t.label, h('span', { class: 'text-zinc-400 tabular-nums dark:text-zinc-500' }, fmt.num(c[t.key] || 0)))));
  };

  const placementColumns = [
    { key: 'sponsor', label: 'Sponsor', render: (p) => h('div', { class: 'flex items-center gap-x-3' },
      logoThumb(p.logoUrl, { size: 'sm' }),
      h('span', { class: 'max-w-48 truncate font-medium text-zinc-950 dark:text-white' }, p.sponsorName)) },
    { key: 'dates', label: 'Dates', render: (p) => h('span', { class: 'tabular-nums' }, fmtRange(p.startDay, p.endDay)) },
    { key: 'length', label: 'Length', render: (p) => lengthLabel(p.startDay, p.endDay) },
    { key: 'status', label: 'Status', render: (p) => h('div', { class: 'flex items-center gap-x-1.5' },
      statusBadge(p.status),
      (p.overlaps || []).length && p.status !== 'ended' ? badge({ label: 'Overlap', tone: 'amber', title: 'Shares days with another placement. The shorter one shows on shared days.' }) : null) },
    { key: 'views', label: 'Impressions', align: 'right', render: (p) => h('span', { class: 'tabular-nums' }, fmt.num(p.views || 0)) },
    { key: 'clicks', label: 'Clicks', align: 'right', render: (p) => h('span', { class: 'tabular-nums' }, fmt.num(p.clicks || 0)) },
    { key: 'ctr', label: 'CTR', align: 'right', render: (p) => h('span', { class: 'tabular-nums' }, fmt.pct(ctrOf(p.clicks, p.views), 1)) },
  ];

  const paintPlacements = () => {
    paintTabs();
    if (!data.sponsorships.length) {
      mount(placementsBody, emptyState({
        title: 'No placements yet',
        body: canEdit
          ? 'Add a placement to show a sponsor’s logo for one puzzle or a package of days.'
          : 'When an editor schedules a sponsor, it shows up here with its delivery numbers.',
      }));
      return;
    }
    const rows = sortPlacements(data.sponsorships.filter((p) => tab === 'all' || p.status === tab));
    const emptyMsg = { active: 'No sponsor is showing right now.', upcoming: 'Nothing scheduled ahead.', ended: 'No placements have ended yet.' }[tab] || 'Nothing to show yet.';
    mount(placementsBody, table({ columns: placementColumns, rows, onRow: openReport, empty: emptyMsg }));
  };

  // Sponsors section
  const sponsorsBody = h('div');
  const sponsorColumns = [
    { key: 'name', label: 'Sponsor', render: (sp) => h('div', { class: 'flex items-center gap-x-3' },
      logoThumb(sp.logoUrl),
      h('span', { class: 'max-w-56 truncate font-medium text-zinc-950 dark:text-white' }, sp.name),
      sp.archived ? badge({ label: 'Archived', tone: 'neutral' }) : null) },
    { key: 'url', label: 'Link', render: (sp) => {
      if (!sp.url) return h('span', { class: 'text-zinc-500 dark:text-zinc-400' }, 'No link');
      let host = sp.url;
      try { host = new URL(sp.url).host.replace(/^www\./, ''); } catch { /* show raw */ }
      return h('a', { href: sp.url, target: '_blank', rel: 'noopener noreferrer', class: 'inline-flex max-w-56 items-center gap-x-1 text-zinc-700 underline decoration-zinc-950/20 underline-offset-2 hover:decoration-zinc-950/60 dark:text-zinc-300 dark:decoration-white/30 dark:hover:decoration-white/70' },
        h('span', { class: 'truncate' }, host),
        iconEl('arrow-top-right-on-square', 'size-4 shrink-0 fill-zinc-400 dark:fill-zinc-500'));
    } },
    { key: 'counts', label: 'Placements', render: (sp) => {
      const parts = [sp.activeCount ? `${fmt.num(sp.activeCount)} active` : null, sp.upcomingCount ? `${fmt.num(sp.upcomingCount)} upcoming` : null].filter(Boolean);
      return parts.length ? h('span', { class: 'tabular-nums' }, parts.join(' · ')) : h('span', { class: 'text-zinc-500 dark:text-zinc-400' }, 'None scheduled');
    } },
    canEdit ? { key: 'actions', label: '', align: 'right', render: (sp) => {
      const arch = button({ label: sp.archived ? 'Restore' : 'Archive', variant: 'ghost', size: 'sm', onClick: (e) => setArchived(sp, !sp.archived, e.currentTarget) });
      return h('div', { class: 'flex items-center justify-end gap-x-1' },
        button({ label: 'Edit', variant: 'ghost', size: 'sm', 'aria-label': `Edit ${sp.name}`, onClick: () => editSponsor(sp) }),
        arch);
    } } : null,
  ].filter(Boolean);

  const newSponsorBtn = canEdit ? button({ label: 'New sponsor', icon: 'plus', size: 'sm', onClick: newSponsor }) : null;
  const paintSponsors = () => {
    if (newSponsorBtn) newSponsorBtn.hidden = !data.sponsors.length;
    if (!data.sponsors.length) {
      mount(sponsorsBody, emptyState({
        title: 'No sponsors yet',
        body: canEdit ? 'Add a sponsor’s name, link and logo once, then place them on as many days as they buy.' : 'Sponsors appear here once an editor adds them.',
        action: canEdit ? button({ label: 'New sponsor', icon: 'plus', size: 'sm', onClick: newSponsor }) : null,
      }));
      return;
    }
    const rows = data.sponsors.slice().sort((a, b) => (a.archived - b.archived) || a.name.localeCompare(b.name));
    mount(sponsorsBody, table({ columns: sponsorColumns, rows }));
  };

  const paint = () => { paintPlacements(); paintSponsors(); };
  paint();

  return h('div', { class: 'grid gap-y-10' },
    pageHeader({
      title: 'Sponsors',
      description: 'Show a sponsor’s logo on the game’s home screen for one puzzle or a run of days, and see what each placement delivered. Sales and billing happen outside the Backroom.',
      actions: canEdit ? button({ label: 'New placement', icon: 'plus', variant: 'primary', onClick: newPlacement }) : null,
    }),
    section({ title: 'Placements', description: 'Select a placement to see its delivery report.' },
      h('div', { class: 'grid gap-y-4' }, tabsEl, placementsBody)),
    section({
      title: 'Sponsors',
      description: 'Each sponsor’s name, link and logo, reused across placements.',
      actions: newSponsorBtn,
    }, sponsorsBody));
}
