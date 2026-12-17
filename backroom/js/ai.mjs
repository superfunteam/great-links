// AI author helpers shared by the puzzle editor's Author tools and the day editor's
// Build with AI. Contract: ai-author spec, "Backroom API" (ai_start, ai_job).
//
// runJob(kind, input, {onProgress, resumeKey, signal}) → result. Starts a job with
// ai_start, then polls ai_job every 2s until it is done or fails (15 minute cap). With a
// resumeKey the job id is kept in sessionStorage while it runs, so a view can pick the
// job back up after the editor navigates away and returns (resumable()/resumeJob()).
// signal.abort() stops waiting on this side only; the worker may still finish, and
// that result is ignored.
//
// The worker reports progress as {phase, label, step, steps, done?, total?}.
//
// aiStatus(el, {placeholder}) renders one waiting state per panel: the game's green
// letter tiles flipping, what Opus is doing now, step N of M, a running timer, a
// typical-time note, Cancel, and shimmering placeholder cards where results will land.
// aiTask(status, opts) wires a status + buttons around runJob for the common case.
import { api } from './api.mjs';
import { h, mount, iconEl, button, fmt } from './ui.mjs';

const POLL_MS = 2000;
const TIMEOUT_MS = 15 * 60 * 1000;
const MAX_POLL_FAILS = 4;
const STORE = 'br.ai.';

// Seconds a run usually takes, from real runs through the AI Gateway
// (seed ranking 11–16 s, puzzles 10–22 s, a course about 17–35 s).
export const TYPICAL = {
  seed_chains: [10, 20],
  generate_puzzle: [10, 25],
  generate_course: [20, 40],
};

const store = {
  get(key) { try { return JSON.parse(sessionStorage.getItem(STORE + key) || 'null'); } catch { return null; } },
  set(key, v) { try { v ? sessionStorage.setItem(STORE + key, JSON.stringify(v)) : sessionStorage.removeItem(STORE + key); } catch { /* private mode */ } },
};

export class AiError extends Error {
  constructor(message, { ref = null, code = null } = {}) { super(message); this.name = 'AiError'; this.ref = ref; this.code = code; }
}
export class AiCancelled extends Error {
  constructor() { super('Stopped waiting.'); this.name = 'AiCancelled'; }
}

// A tiny AbortController stand-in that also wakes a sleeping poll loop.
export const cancelSignal = () => {
  const wake = new Set();
  return {
    aborted: false,
    abort() { if (this.aborted) return; this.aborted = true; for (const f of wake) f(); wake.clear(); },
    sleep(ms) {
      return new Promise((r) => {
        if (this.aborted) return r();
        const done = () => { clearTimeout(t); wake.delete(done); r(); };
        const t = setTimeout(done, ms);
        wake.add(done);
      });
    },
  };
};
const plainSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A job the caller started earlier under resumeKey that may still be running.
export const resumable = (key) => {
  const v = store.get(key);
  if (!v || !v.id) return null;
  if (Date.now() - (v.startedAt || 0) > TIMEOUT_MS) { store.set(key, null); return null; }
  return v;
};

// Poll an existing job until it finishes. Resolves to job.result.
export const resumeJob = async (jobId, { onProgress, resumeKey, startedAt = Date.now(), signal } = {}) => {
  let fails = 0;
  const sleep = signal ? (ms) => signal.sleep(ms) : plainSleep;
  try {
    for (;;) {
      if (signal?.aborted) throw new AiCancelled();
      if (Date.now() - startedAt > TIMEOUT_MS) throw new AiError('Opus took too long.', { code: 'timeout' });
      let job = null;
      try {
        const res = await api('ai_job', { id: jobId });
        job = res?.job || null;
        fails = 0;
      } catch (err) {
        if (err?.status === 401 || err?.status === 403 || err?.status === 404 || err?.status === 400) throw err;
        if (++fails >= MAX_POLL_FAILS) throw err;
      }
      if (signal?.aborted) throw new AiCancelled();
      if (job) {
        try { onProgress?.(job); } catch { /* a view's paint error must not stop polling */ }
        if (job.status === 'done') return job.result ?? {};
        if (job.status === 'error') throw new AiError(job.error || 'Opus could not finish this job.');
      }
      await sleep(POLL_MS);
    }
  } finally {
    if (resumeKey) store.set(resumeKey, null);
  }
};

export const runJob = async (kind, input = {}, { onProgress, resumeKey, signal } = {}) => {
  const res = await api('ai_start', { kind, input });
  const jobId = res?.jobId ?? res?.id;
  if (jobId == null) throw new AiError('The server did not start the job.');
  const startedAt = Date.now();
  if (resumeKey) store.set(resumeKey, { id: jobId, startedAt, kind, input });
  return resumeJob(jobId, { onProgress, resumeKey, startedAt, signal });
};

// ── Plain-language failures ──────────────────────────────────────────────────
// The worker's messages are already friendly; give the common ones a headline and
// a next step an editor can act on.
export const describeError = (err) => {
  const msg = String(err?.message || '');
  const ref = err?.ref ? ` Reference: ${err.ref}.` : '';
  if (err?.code === 'timeout' || /stopped before finishing|took too long/i.test(msg)) {
    return { title: 'Opus ran out of time', body: `The request took longer than it is allowed to. Try again; a second try usually works.${ref}` };
  }
  if (/declined/i.test(msg)) {
    return { title: 'Opus declined this request', body: `That sometimes happens with an unusual theme. Try a different theme, or leave it blank.${ref}` };
  }
  if (/ran out of room/i.test(msg)) {
    return { title: 'The answer was too long', body: `Opus stopped before it finished. Try again, or ask for fewer puzzles at once.${ref}` };
  }
  if (/not set up/i.test(msg)) {
    return { title: 'AI is not set up on this site', body: `Ask whoever manages the site to turn on the Netlify AI Gateway.${ref}` };
  }
  if (/busy|having trouble|reach the AI service|returned an error/i.test(msg)) {
    return { title: 'The AI service is having a moment', body: `${msg}${ref}` };
  }
  if (/no unused chains|not enough unused chains|grow the word pool/i.test(msg)) {
    return { title: 'Not enough chains to choose from', body: `${msg}${ref}` };
  }
  if (/could not reach the server/i.test(msg)) {
    return { title: 'Could not reach the Backroom', body: `Check your connection, then try again.${ref}` };
  }
  return { title: 'Opus could not finish', body: `${msg || 'Something went wrong.'}${/try again/i.test(msg) ? '' : ' Try again.'}${ref}` };
};

// ── Waiting motion ───────────────────────────────────────────────────────────
const reducedMotion = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const ABC = 'ABCDEFGHIJKLMNOPRSTUW';

// A row of the game's green letter tiles. Every 1.6s each tile flips twice (CSS):
// to a passing letter and straight back to its own, like a split-flap board
// settling. Reduced motion: still tiles showing their own letters.
export const letterTiles = (word = 'LINKS') => {
  const letters = String(word || 'LINKS').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5) || 'LINKS';
  return h('div', { class: 'flex shrink-0 gap-1 [perspective:400px]', 'aria-hidden': 'true' },
    [...letters].map((ch, i) => {
      const tile = h('span', {
        class: 'grid size-7 animate-tile-flip place-items-center rounded-md border-2 border-[#17845A] bg-[#17845A] text-sm font-black text-white sm:size-6 sm:text-xs',
        style: { '--i': String(i) },
      }, ch);
      const flip = () => {
        // Letters swap while the tile is edge-on (45% and 60% of the 1.6s cycle).
        setTimeout(() => { if (tile.isConnected) tile.textContent = ABC[Math.floor(Math.random() * ABC.length)]; }, 720);
        setTimeout(() => { if (tile.isConnected) tile.textContent = ch; }, 960);
      };
      tile.addEventListener('animationstart', flip);
      tile.addEventListener('animationiteration', flip);
      return tile;
    }));
};

// Shimmering placeholder cards where results will land.
export const shimmerCards = (n = 3) => h('ul', { role: 'list', class: 'grid min-w-0', 'aria-hidden': 'true' },
  Array.from({ length: n }, (_, i) => h('li', { class: 'flex items-start gap-x-4 border-b border-zinc-950/5 py-4 first:pt-0 last:border-none dark:border-white/5' },
    h('div', { class: 'grid min-w-0 flex-1 gap-y-2.5' },
      h('div', { class: 'flex items-center gap-x-3' },
        h('div', { class: `h-4 ${['w-3/5', 'w-1/2', 'w-7/12'][i % 3]} animate-shimmer rounded-sm bg-zinc-950/5 [--shimmer:rgb(255_255_255/0.7)] dark:bg-white/5 dark:[--shimmer:rgb(255_255_255/0.06)]` }),
        h('div', { class: 'h-4 w-1/6 animate-shimmer rounded-sm bg-zinc-950/5 [--shimmer:rgb(255_255_255/0.7)] dark:bg-white/5 dark:[--shimmer:rgb(255_255_255/0.06)]' })),
      h('div', { class: 'h-3 w-1/4 animate-shimmer rounded-sm bg-zinc-950/5 [--shimmer:rgb(255_255_255/0.7)] dark:bg-white/5 dark:[--shimmer:rgb(255_255_255/0.06)]' }),
      h('div', { class: `h-3 ${['w-4/5', 'w-3/5', 'w-2/3'][i % 3]} animate-shimmer rounded-sm bg-zinc-950/5 [--shimmer:rgb(255_255_255/0.7)] dark:bg-white/5 dark:[--shimmer:rgb(255_255_255/0.06)]` })),
    h('div', { class: 'h-7 w-12 shrink-0 animate-shimmer rounded-lg bg-zinc-950/5 [--shimmer:rgb(255_255_255/0.7)] dark:bg-white/5 dark:[--shimmer:rgb(255_255_255/0.06)]' }))));

// Results arrive one after another: call on each card with its index.
export const rise = (el, i) => {
  if (!el) return el;
  el.classList.add('animate-rise');
  el.style.setProperty('--i', String(Math.min(i, 12)));
  return el;
};

// Briefly highlight something that just changed, and bring it into view.
export const glow = (el, { scroll = true, block = 'start' } = {}) => {
  if (!el) return;
  if (scroll) el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block });
  el.classList.remove('animate-glow');
  void el.offsetWidth; // restart the animation if it is already running
  el.classList.add('animate-glow', 'rounded-xl');
  clearTimeout(el._glowT);
  el._glowT = setTimeout(() => el.classList.remove('animate-glow'), 1900);
};

// ── Inline working state ─────────────────────────────────────────────────────
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const typicalText = ([lo, hi]) => `Usually takes about ${lo}–${hi} seconds.`;

export const aiStatus = (el, { placeholder = null, placeholderCount = 3 } = {}) => {
  let timer = null;
  let t0 = 0;
  let running = false;
  let typical = null;
  let saved = null; // what the placeholder held before the run
  let cancelFn = null;
  const labelEl = h('p', { class: 'text-base/6 font-medium text-pretty text-zinc-950 sm:text-sm/6 dark:text-white' });
  const stepEl = h('span', { class: 'empty:hidden' });
  const timeEl = h('span', { class: 'tabular-nums' });
  const metaEl = h('p', { class: 'flex flex-wrap items-center gap-x-2 text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400' }, stepEl, timeEl);
  const noteEl = h('p', { class: 'text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400' });

  const slowAfter = () => (typical ? typical[1] * 2 : Infinity);
  const tick = () => {
    const ms = Date.now() - t0;
    timeEl.textContent = clock(ms);
    if (typical) {
      noteEl.textContent = ms / 1000 > slowAfter()
        ? 'Taking longer than usual, still working. You can keep editing.'
        : `${typicalText(typical)} You can keep editing while you wait.`;
    }
  };
  const stopClock = () => { clearInterval(timer); timer = null; };
  const restorePlaceholder = () => {
    if (placeholder && saved) { mount(placeholder, saved); }
    saved = null;
  };

  const ctl = {
    get running() { return running; },
    // start(label, {startedAt, kind, letters, hint, onCancel})
    start(label, { startedAt, kind, letters, hint, onCancel } = {}) {
      running = true;
      t0 = startedAt || Date.now();
      typical = TYPICAL[kind] || null;
      cancelFn = onCancel || null;
      labelEl.textContent = label;
      stepEl.textContent = '';
      noteEl.textContent = hint || '';
      const cancelBtn = onCancel ? button({ label: 'Cancel', variant: 'ghost', size: 'sm', onClick: () => cancelFn?.() }) : null;
      mount(el, h('div', { class: 'grid gap-y-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
        h('div', { class: 'flex flex-wrap items-start gap-x-4 gap-y-3' },
          letterTiles(letters),
          h('div', { class: 'grid min-w-0 flex-1 basis-48 gap-y-0.5', role: 'status', 'aria-live': 'polite' }, labelEl, metaEl)),
        h('div', { class: 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2' },
          h('div', { class: 'min-w-0 flex-1 basis-48' }, noteEl),
          cancelBtn ? h('div', { class: '-my-1 -mr-1 shrink-0' }, cancelBtn) : null)));
      if (placeholder) {
        saved = saved || [...placeholder.childNodes];
        mount(placeholder, shimmerCards(placeholderCount));
        placeholder.setAttribute('aria-busy', 'true');
      }
      tick();
      stopClock();
      timer = setInterval(tick, 1000);
    },
    // progress from the worker: {phase, label, step, steps, done?, total?}
    update(progress) {
      if (!running || !progress) return;
      if (progress.label && labelEl.textContent !== String(progress.label)) labelEl.textContent = String(progress.label);
      const step = Number(progress.step), steps = Number(progress.steps);
      stepEl.textContent = Number.isInteger(step) && Number.isInteger(steps) && steps > 1 ? `Step ${step} of ${steps} ·` : '';
      const done = Number(progress.done), total = Number(progress.total);
      if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
        stepEl.textContent = `${stepEl.textContent ? stepEl.textContent.replace(/ ·$/, ', ') : ''}${fmt.num(done)} of ${fmt.num(total)} ·`;
      }
    },
    finish(message) {
      running = false; stopClock();
      placeholder?.removeAttribute('aria-busy');
      restorePlaceholder(); // the caller mounts the new results right after
      if (!message) { mount(el); return; }
      mount(el, h('p', { role: 'status', class: 'flex animate-rise items-start gap-x-2 text-base/6 text-pretty text-zinc-700 sm:text-sm/6 dark:text-zinc-300' },
        h('span', { class: 'flex h-lh shrink-0 items-center' }, iconEl('check-circle', 'size-4 shrink-0 fill-brand-600 dark:fill-brand-500')),
        h('span', { class: 'min-w-0' }, message)));
    },
    fail(err, retry) {
      running = false; stopClock();
      placeholder?.removeAttribute('aria-busy');
      restorePlaceholder();
      const { title, body } = describeError(err);
      mount(el, h('div', { role: 'alert', class: 'flex animate-rise flex-wrap items-start gap-x-3 gap-y-3 rounded-xl bg-red-50 p-4 ring-1 ring-red-600/15 ring-inset dark:bg-red-500/10 dark:ring-red-400/20' },
        h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, iconEl('x-circle', 'size-4 shrink-0 fill-red-500 dark:fill-red-400')),
        h('div', { class: 'grid min-w-0 flex-1 basis-56 gap-y-1' },
          h('p', { class: 'text-base/6 font-medium text-red-900 sm:text-sm/6 dark:text-red-200' }, title),
          h('p', { class: 'text-base/6 text-pretty text-red-900/80 sm:text-sm/6 dark:text-red-200/80' }, body)),
        retry ? button({ label: 'Try again', icon: 'arrow-path', size: 'sm', onClick: retry }) : null));
    },
    cancelled(retry) {
      running = false; stopClock();
      placeholder?.removeAttribute('aria-busy');
      restorePlaceholder();
      mount(el, h('div', { role: 'status', class: 'flex animate-rise flex-wrap items-start gap-x-3 gap-y-3 rounded-xl bg-zinc-950/2.5 p-4 ring-1 ring-zinc-950/5 ring-inset dark:bg-white/2.5 dark:ring-white/10' },
        h('div', { class: 'flex h-lh shrink-0 items-center text-base/6 sm:text-sm/6' }, iconEl('information-circle', 'size-4 shrink-0 fill-zinc-500 dark:fill-zinc-400')),
        h('div', { class: 'grid min-w-0 flex-1 basis-56 gap-y-1' },
          h('p', { class: 'text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white' }, 'Stopped waiting'),
          h('p', { class: 'text-base/6 text-pretty text-zinc-600 sm:text-sm/6 dark:text-zinc-300' }, 'Opus may still finish in the background, but that result will be ignored. Nothing on this page changed.')),
        retry ? button({ label: 'Start again', icon: 'arrow-path', size: 'sm', onClick: retry }) : null));
    },
    clear() { running = false; stopClock(); restorePlaceholder(); mount(el); },
  };
  return ctl;
};

// Busy state for the button that started a run: disabled, aria-busy, label swapped.
const setBusy = (btn, on) => {
  if (!btn) return;
  const span = btn.querySelector('span.truncate');
  if (on) {
    btn._was = { disabled: btn.disabled, text: span?.textContent };
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    if (span) span.textContent = 'Opus is working…';
  } else {
    btn.disabled = btn._was?.disabled ?? false;
    btn.removeAttribute('aria-busy');
    if (span && btn._was?.text != null) span.textContent = btn._was.text;
  }
};

// aiTask(status, {kind, input, label, letters, hint, buttons, resumeKey, retry, resume}) → result | null.
// The first button shows the busy state; the rest are only disabled. Errors and a
// cancel show in the status with a retry. Returns null unless a result arrived.
export const aiTask = async (status, { kind, input, label, letters, hint, buttons = [], resumeKey, retry, resume } = {}) => {
  if (status.running) return null;
  const btns = [].concat(buttons).filter(Boolean);
  const [main, ...others] = btns;
  setBusy(main, true);
  const was = others.map((b) => b.disabled);
  others.forEach((b) => { b.disabled = true; });
  const signal = cancelSignal();
  status.start(label, { startedAt: resume?.startedAt, kind: kind || resume?.kind, letters, hint, onCancel: () => signal.abort() });
  try {
    const onProgress = (job) => status.update(job.progress);
    const result = resume
      ? await resumeJob(resume.id, { onProgress, resumeKey, startedAt: resume.startedAt, signal })
      : await runJob(kind, input, { onProgress, resumeKey, signal });
    status.finish();
    return result || {};
  } catch (err) {
    if (err instanceof AiCancelled) status.cancelled(retry);
    else status.fail(err, retry);
    return null;
  } finally {
    setBusy(main, false);
    others.forEach((b, i) => { b.disabled = was[i]; });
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
