// AI author helpers shared by the puzzle editor, day editor and Word pool page.
// Contract: ai-author spec, "Backroom API" (ai_start, ai_job) and "Backroom UI".
//
// runJob(kind, input, {onProgress, resumeKey}) → result. Starts a job with ai_start,
// then polls ai_job every 2s until it is done or fails (15 minute cap). With a
// resumeKey the job id is kept in sessionStorage while it runs, so a view can pick
// the job back up after the editor navigates away and returns (resumable()/resumeJob()).
//
// aiStatus(el) renders one inline working state per panel: a spinner, what Opus is
// doing, elapsed time, and a progress bar when the server reports one.
// aiTask(status, opts) wires a status + buttons around runJob for the common case.
import { api } from './api.mjs';
import { h, mount, iconEl, button, fmt } from './ui.mjs';

const POLL_MS = 2000;
const TIMEOUT_MS = 15 * 60 * 1000;
const MAX_POLL_FAILS = 4;
const STORE = 'br.ai.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = {
  get(key) { try { return JSON.parse(sessionStorage.getItem(STORE + key) || 'null'); } catch { return null; } },
  set(key, v) { try { v ? sessionStorage.setItem(STORE + key, JSON.stringify(v)) : sessionStorage.removeItem(STORE + key); } catch { /* private mode */ } },
};

export class AiError extends Error {
  constructor(message, ref = null) { super(message); this.name = 'AiError'; this.ref = ref; }
}

// A job the caller started earlier under resumeKey that may still be running.
export const resumable = (key) => {
  const v = store.get(key);
  if (!v || !v.id) return null;
  if (Date.now() - (v.startedAt || 0) > TIMEOUT_MS) { store.set(key, null); return null; }
  return v;
};

// Poll an existing job until it finishes. Resolves to job.result.
export const resumeJob = async (jobId, { onProgress, resumeKey, startedAt = Date.now() } = {}) => {
  let fails = 0;
  try {
    for (;;) {
      if (Date.now() - startedAt > TIMEOUT_MS) throw new AiError('Opus took too long, so this job was stopped. Try again, or ask for less at once.');
      let job = null;
      try {
        const res = await api('ai_job', { id: jobId });
        job = res?.job || null;
        fails = 0;
      } catch (err) {
        if (err?.status === 401 || err?.status === 403 || err?.status === 404 || err?.status === 400) throw err;
        if (++fails >= MAX_POLL_FAILS) throw err;
      }
      if (job) {
        try { onProgress?.(job); } catch { /* a view's paint error must not stop polling */ }
        if (job.status === 'done') return job.result ?? {};
        if (job.status === 'error') throw new AiError(job.error || 'Opus could not finish this job. Try again.');
      }
      await sleep(POLL_MS);
    }
  } finally {
    if (resumeKey) store.set(resumeKey, null);
  }
};

export const runJob = async (kind, input = {}, { onProgress, resumeKey } = {}) => {
  const res = await api('ai_start', { kind, input });
  const jobId = res?.jobId ?? res?.id;
  if (jobId == null) throw new AiError('The server did not start the job. Try again.');
  const startedAt = Date.now();
  if (resumeKey) store.set(resumeKey, { id: jobId, startedAt, kind, input });
  return resumeJob(jobId, { onProgress, resumeKey, startedAt });
};

// ── Inline working state ─────────────────────────────────────────────────────
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export const aiStatus = (el) => {
  let timer = null;
  let t0 = 0;
  let running = false;
  const labelEl = h('p', { class: 'min-w-0 flex-1 text-base/6 font-medium text-pretty text-zinc-950 sm:text-sm/6 dark:text-white' });
  const timeEl = h('p', { class: 'shrink-0 text-base/6 text-zinc-500 tabular-nums sm:text-sm/6 dark:text-zinc-400', 'aria-hidden': 'true' });
  const bar = h('div', { class: 'h-full w-(--done) rounded-full bg-brand-600 dark:bg-brand-500', style: { '--done': '0%' } });
  const barWrap = h('div', { class: 'h-1.5 overflow-hidden rounded-full bg-zinc-950/5 dark:bg-white/10', role: 'progressbar', 'aria-valuemin': '0', hidden: true }, bar);
  const countEl = h('p', { class: 'text-base/6 text-zinc-500 tabular-nums sm:text-sm/6 dark:text-zinc-400', hidden: true });
  const hintEl = h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' });

  const tick = () => { timeEl.textContent = clock(Date.now() - t0); };
  const stopClock = () => { clearInterval(timer); timer = null; };

  const ctl = {
    get running() { return running; },
    start(label, { startedAt, hint = 'You can keep working on this page while Opus thinks.' } = {}) {
      running = true;
      t0 = startedAt || Date.now();
      labelEl.textContent = label;
      hintEl.textContent = hint || '';
      hintEl.hidden = !hint;
      barWrap.hidden = true; countEl.hidden = true;
      mount(el, h('div', { class: 'grid gap-y-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10', role: 'status', 'aria-live': 'polite' },
        h('div', { class: 'flex items-start gap-x-3' },
          h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' },
            iconEl('arrow-path', 'size-4 shrink-0 animate-spin fill-brand-600 motion-reduce:animate-none dark:fill-brand-500')),
          labelEl, timeEl),
        barWrap, countEl, hintEl));
      tick();
      stopClock();
      timer = setInterval(() => { if (!el.isConnected && !running) stopClock(); else tick(); }, 1000);
    },
    // progress: {done, total, label} from the job; countLabel(done,total) words the count.
    update(progress, countLabel) {
      if (!running || !progress) return;
      if (progress.label) labelEl.textContent = String(progress.label);
      const done = Number(progress.done), total = Number(progress.total);
      if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
        bar.style.setProperty('--done', `${pct}%`);
        barWrap.setAttribute('aria-valuemax', String(total));
        barWrap.setAttribute('aria-valuenow', String(done));
        barWrap.hidden = false;
        countEl.textContent = countLabel ? countLabel(done, total) : `${fmt.num(done)} of ${fmt.num(total)} done`;
        countEl.hidden = false;
      }
    },
    finish(message) {
      running = false; stopClock();
      if (!message) { mount(el); return; }
      mount(el, h('p', { role: 'status', class: 'flex items-start gap-x-2 text-base/6 text-pretty text-zinc-700 sm:text-sm/6 dark:text-zinc-300' },
        h('span', { class: 'flex h-lh shrink-0 items-center' }, iconEl('check-circle', 'size-4 shrink-0 fill-brand-600 dark:fill-brand-500')),
        h('span', { class: 'min-w-0' }, message)));
    },
    fail(err, retry) {
      running = false; stopClock();
      const msg = `${err?.message || 'Something went wrong.'}${err?.ref ? ` Reference: ${err.ref}.` : ''}`;
      mount(el, h('div', { role: 'alert', class: 'flex flex-wrap items-start gap-x-3 gap-y-2 rounded-xl bg-red-50 p-4 ring-1 ring-red-600/15 ring-inset dark:bg-red-500/10 dark:ring-red-400/20' },
        h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, iconEl('x-circle', 'size-4 shrink-0 fill-red-500 dark:fill-red-400')),
        h('p', { class: 'min-w-0 flex-1 text-base/6 text-pretty text-red-900 sm:text-sm/6 dark:text-red-200' }, msg),
        retry ? button({ label: 'Try again', icon: 'arrow-path', size: 'sm', onClick: retry }) : null));
    },
    clear() { running = false; stopClock(); mount(el); },
  };
  return ctl;
};

// aiTask(status, {kind, input, label, hint, buttons, resumeKey, countLabel, retry}) → result | null.
// Disables the buttons while it runs; shows errors in the status with a retry.
export const aiTask = async (status, { kind, input, label, hint, buttons = [], resumeKey, countLabel, retry, resume } = {}) => {
  if (status.running) return null;
  const btns = [].concat(buttons).filter(Boolean);
  const was = btns.map((b) => b.disabled);
  btns.forEach((b) => { b.disabled = true; b.setAttribute('aria-busy', 'true'); });
  status.start(label, { startedAt: resume?.startedAt, hint });
  try {
    const onProgress = (job) => status.update(job.progress, countLabel);
    const result = resume
      ? await resumeJob(resume.id, { onProgress, resumeKey, startedAt: resume.startedAt })
      : await runJob(kind, input, { onProgress, resumeKey });
    status.finish();
    return result || {};
  } catch (err) {
    status.fail(err, retry);
    return null;
  } finally {
    btns.forEach((b, i) => { b.disabled = was[i]; b.removeAttribute('aria-busy'); });
  }
};

// ── Small shared pieces ──────────────────────────────────────────────────────
// Familiarity 1–5 as five dots. null → "Unrated".
export const familiarityDots = (v) => {
  const n = v == null || Number.isNaN(+v) ? null : Math.max(1, Math.min(5, Math.round(+v)));
  if (n == null) return h('span', { class: 'text-zinc-500 dark:text-zinc-400' }, 'Unrated');
  const exact = Number.isInteger(+v) ? String(n) : (+v).toFixed(1);
  return h('span', { class: 'inline-flex items-center gap-x-0.5', role: 'img', 'aria-label': `Familiarity ${exact} of 5`, title: `Familiarity ${exact} of 5` },
    Array.from({ length: 5 }, (_, i) => h('span', { class: i < n ? 'size-1.5 rounded-full bg-brand-600 dark:bg-brand-500' : 'size-1.5 rounded-full bg-zinc-950/10 dark:bg-white/15' })));
};

export const FLAGS = {
  obscure: { label: 'Obscure', tone: 'amber' },
  regional: { label: 'Regional', tone: 'amber' },
  offensive: { label: 'Offensive', tone: 'red' },
  ambiguous: { label: 'Ambiguous', tone: 'amber' },
  brand: { label: 'Brand name', tone: 'amber' },
  not_a_phrase: { label: 'Not a phrase', tone: 'red' },
};

export const SOURCES = { repo: 'Built-in', ai: 'Opus', editor: 'Editor' };

// The words of a chain, shown the way the puzzle library shows them.
export const chainText = (words = []) => (words || []).map((w) => String(w).toUpperCase()).join(' · ');

export const plural = (n, one, many = `${one}s`) => `${fmt.num(n)} ${n === 1 ? one : many}`;
