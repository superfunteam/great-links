#!/usr/bin/env node
// Smoke test for the backroom's pure rules (netlify/lib/chain.mjs) and the
// staff password helpers. Usage: node tools/backroom-smoke.mjs
import assert from 'node:assert/strict';
import {
  checkChain, checkDay, dayWarnings, checkNod, parOf, linksOf, normHole, daysBetween
} from '../netlify/lib/chain.mjs';
import { hashPassword, verifyPassword, secretEquals, hasRole, tempPassword } from '../netlify/lib/staff.mjs';
import {
  pickWinner, winnersByDay, beats, sharedDays, checkLogo, checkSponsorUrl, LOGO_MAX_BYTES
} from '../netlify/lib/sponsors.mjs';
import { TRACKING, AREAS } from '../netlify/lib/tracking.mjs';
import { readFileSync } from 'node:fs';
import { buildGraph, chainsForSeed, nearMisses, fillable, annotate, makeContext, diverse, unlocksWith, hasPhrase, PHRASE_RE } from '../netlify/lib/engine.mjs';
import {
  validatePicks, validateCourse, validateSuggest, validateRatings, validateScout, checkInput, pairContext,
  costOf, tokensOf, PRICES, CREDITS_PER_USD, SCHEMA, KINDS as AI_KINDS
} from '../netlify/lib/ai-author.mjs';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
const msgs = errs => errs.map(e => e.msg).join(' | ');

console.log('chain rules');
t('valid 3-word chain', () => assert.deepEqual(checkChain('mob', ['move', 'on', 'board']), []));
t('seed length', () => { assert.equal(checkChain('AB', ['AX', 'BY']).length, 1); assert.equal(checkChain('ABCDEF', []).length, 1); });
t('seed letters only', () => assert.equal(checkChain('A1B', ['A', 'B', 'C']).length, 1));
t('word count matches seed', () => assert.match(msgs(checkChain('MOB', ['MOVE', 'ON'])), /needs 3 words/));
t('initials follow seed', () => {
  const e = checkChain('MOB', ['MOVE', 'IN', 'BOARD']);
  assert.equal(e.length, 1); assert.equal(e[0].word, 1);
});
t('word length 2..10', () => {
  assert.equal(checkChain('MOB', ['M', 'ON', 'BOARD']).length, 1);
  assert.equal(checkChain('MOB', ['MOVEMENTSXX', 'ON', 'BOARD']).length, 1);
  assert.deepEqual(checkChain('MOB', ['MOVEMENTSX', 'ON', 'BOARD']), []);
});
t('A-Z words only', () => assert.equal(checkChain('MOB', ['MO-VE', 'ON', 'BOARD']).length, 1));
t('no repeated word', () => assert.match(msgs(checkChain('EYE', ['EYE', 'YES', 'EYE'])), /used twice/));
t('links lowercased', () => assert.deepEqual(linksOf(['MOVE', 'ON', 'BOARD']), ['move on', 'on board']));
t('normHole computes links', () => assert.deepEqual(normHole({ seed: 'mob', words: [' move', 'on', 'board '] }),
  { seed: 'MOB', words: ['MOVE', 'ON', 'BOARD'], links: ['move on', 'on board'] }));

console.log('par');
t('3 words -> 3', () => assert.equal(parOf(['A', 'B', 'C']), 3));
t('4 words -> 4', () => assert.equal(parOf(['A', 'B', 'C', 'D']), 4));
t('5 words -> 6', () => assert.equal(parOf(['A', 'B', 'C', 'D', 'E']), 6));

console.log('day rules');
const day = [
  { seed: 'MOB', words: ['MOVE', 'ON', 'BOARD'] },
  { seed: 'EBB', words: ['EYE', 'BALL', 'BOY'] },
  { seed: 'AWE', words: ['ART', 'WORK', 'ETHIC'] },
  { seed: 'SLOP', words: ['SECOND', 'LOOK', 'OUT', 'POST'] },
  { seed: 'PUT', words: ['PIN', 'UP', 'TOWN'] },
];
t('valid day', () => assert.deepEqual(checkDay({ name: 'Left Field', holes: day }), []));
t('needs a name', () => assert.equal(checkDay({ name: '  ', holes: day })[0].hole, null));
t('exactly 5 holes', () => assert.match(msgs(checkDay({ name: 'X', holes: day.slice(0, 4) })), /exactly 5/));
t('repeated seed', () => {
  const e = checkDay({ name: 'X', holes: [...day.slice(0, 4), { seed: 'MOB', words: ['MAKE', 'OVER', 'BOARD'] }] });
  assert.ok(e.some(x => x.hole === 4 && /Seed MOB/.test(x.msg)));
});
t('repeated word across holes', () => {
  const e = checkDay({ name: 'X', holes: [...day.slice(0, 4), { seed: 'PUB', words: ['PIN', 'UP', 'BOARD'] }] });
  assert.ok(e.some(x => x.hole === 4 && x.word === 2 && /BOARD/.test(x.msg)));
});
t('repeated link across holes', () => {
  const e = checkDay({ name: 'X', holes: [...day.slice(0, 4), { seed: 'MOT', words: ['MOVE', 'ON', 'TOP'] }] });
  assert.ok(e.some(x => x.hole === 4 && /move on/.test(x.msg)));
});
t('hole errors carry index', () => {
  const e = checkDay({ name: 'X', holes: [...day.slice(0, 4), { seed: 'PUT', words: ['PIN', 'UP'] }] });
  assert.ok(e.some(x => x.hole === 4));
});

console.log('day warnings');
t('daysBetween', () => { assert.equal(daysBetween('2026-10-01', '2026-10-04'), 3); assert.equal(daysBetween('2026-10-04', '2026-10-01'), -3); });
const others = [
  { date: '2026-11-02', name: 'Back Nine', holes: [{ seed: 'MOT', words: ['MOVE', 'ON', 'TOP'] }] },          // link within 3
  { date: '2026-11-20', name: 'Other', holes: [{ seed: 'EBB', words: ['EGG', 'BEATER', 'BOX'] }] },          // seed within 28
  { date: '2026-11-08', name: 'Echo', holes: [{ seed: 'SLOT', words: ['SECOND', 'LOOK', 'OUT', 'TAKE'] }] }, // 3 shared within 10
  { date: '2026-12-10', name: 'Left Field', holes: [] },                                                       // name within 45
  { date: '2026-11-01', name: 'Self', holes: day },                                                           // same date: ignored
];
const w = dayWarnings('2026-11-01', 'Left Field', day, others);
t('link reuse warned', () => assert.ok(w.some(x => x.hole === 0 && /move on/.test(x.msg))));
t('seed reuse warned', () => assert.ok(w.some(x => x.hole === 1 && /Seed EBB/.test(x.msg))));
t('echo warned', () => assert.ok(w.some(x => x.hole === 3 && /shares 3 words/.test(x.msg))));
t('name reuse warned', () => assert.ok(w.some(x => x.hole === null && /Left Field/.test(x.msg))));
t('same date ignored', () => assert.ok(!w.some(x => /2026-11-01/.test(x.msg))));
t('far days quiet', () => {
  const far = others.map(o => ({ ...o, date: '2027-06-01' }));
  assert.deepEqual(dayWarnings('2026-11-01', 'Left Field', day, far), []);
});

console.log('nods');
const nod = { icon: 'watch', text: 'Pants started as pantaloons.', label: 'Hear the story.', url: 'https://example.org/a?b=1' };
t('valid nod', () => assert.deepEqual(checkNod(nod).errors, []));
t('icon set', () => assert.equal(checkNod({ ...nod, icon: 'video' }).errors.length, 1));
t('https only', () => {
  assert.equal(checkNod({ ...nod, url: 'http://example.org' }).errors.length, 1);
  assert.equal(checkNod({ ...nod, url: 'javascript:alert(1)' }).errors.length, 1);
  assert.equal(checkNod({ ...nod, url: 'https://exa mple.org' }).errors.length, 1);
});
t('url <= 600', () => assert.equal(checkNod({ ...nod, url: 'https://e.org/' + 'a'.repeat(600) }).errors.length, 1));
t('text 1..140', () => {
  assert.equal(checkNod({ ...nod, text: '' }).errors.length, 1);
  assert.equal(checkNod({ ...nod, text: 'x'.repeat(141) }).errors.length, 1);
  assert.deepEqual(checkNod({ ...nod, text: 'x'.repeat(140) }).errors, []);
});
t('label 1..140', () => assert.equal(checkNod({ ...nod, label: '   ' }).errors.length, 1));
t('control chars stripped', () => assert.equal(checkNod({ ...nod, text: 'a\u0000b​c' }).nod.text, 'a bc'));

console.log('staff');
const hash = await hashPassword('correct horse battery');
t('hash format', () => assert.match(hash, /^scrypt\$16384\$8\$1\$/));
const [good, badPw] = await Promise.all([verifyPassword('correct horse battery', hash), verifyPassword('wrong', hash)]);
t('verify', () => { assert.equal(good, true); assert.equal(badPw, false); });
const [h1, h2, junk] = await Promise.all([hashPassword('x'), hashPassword('x'), verifyPassword('x', 'nope')]);
t('salted', () => assert.notEqual(h1, h2));
t('garbage hash rejected', () => assert.equal(junk, false));
t('secretEquals', () => { assert.ok(secretEquals('abc', 'abc')); assert.ok(!secretEquals('abc', 'abd')); assert.ok(!secretEquals('', '')); });
t('roles', () => {
  assert.ok(hasRole({ role: 'owner' }, 'editor')); assert.ok(!hasRole({ role: 'viewer' }, 'editor'));
  assert.ok(hasRole({ role: 'editor' }, 'viewer')); assert.ok(!hasRole(null, 'viewer'));
});
t('temp password', () => assert.match(tempPassword(), /^[a-zA-Z2-9]{14}$/));

console.log('sponsorship resolution');
const month = { id: 1, startDay: '2026-11-01', endDay: '2026-11-30', createdAt: '2026-10-01T00:00:00Z', archived: false };
const single = { id: 2, startDay: '2026-11-10', endDay: '2026-11-10', createdAt: '2026-09-01T00:00:00Z', archived: false };
const weekOld = { id: 3, startDay: '2026-11-15', endDay: '2026-11-21', createdAt: '2026-10-01T00:00:00Z', archived: false };
const weekNew = { id: 4, startDay: '2026-11-16', endDay: '2026-11-22', createdAt: '2026-10-02T00:00:00Z', archived: false };
const archivedDay = { id: 5, startDay: '2026-11-05', endDay: '2026-11-05', createdAt: '2026-10-05T00:00:00Z', archived: true, archivedDay: '2026-11-06' };
const all = [month, single, weekOld, weekNew, archivedDay];
t('range covers its days', () => assert.equal(pickWinner(all, '2026-11-01').id, 1));
t('outside every range -> null', () => assert.equal(pickWinner(all, '2026-12-01'), null));
t('single day beats range', () => { assert.equal(pickWinner(all, '2026-11-10').id, 2); assert.ok(beats(single, month)); });
t('equal span tie -> newest', () => assert.equal(pickWinner(all, '2026-11-18').id, 4));
t('tie on created -> higher id', () => assert.equal(pickWinner([{ ...weekNew, id: 9, createdAt: weekOld.createdAt }, weekOld], '2026-11-18').id, 9));
t('archived ignored', () => assert.equal(pickWinner(all, '2026-11-05').id, 1));
t('archived counted only when asked', () => assert.equal(pickWinner(all, '2026-11-05', { includeArchived: true }).id, 5));
t('reports credit what the game showed, not a sponsor archived before the day', () => {
  const gone = { ...single, id: 6, archived: true, archivedDay: '2026-11-08' };   // archived before its Nov 10 day
  const list = [month, gone];
  assert.equal(pickWinner(list, '2026-11-10', { includeArchived: true }).id, 1);
  assert.equal(winnersByDay(list, '2026-11-01', '2026-11-30', { includeArchived: true }).get('2026-11-10').id, 1);
  const legacy = { ...gone, archivedDay: null };                                     // no archive date -> never credited
  assert.equal(pickWinner([month, legacy], '2026-11-10', { includeArchived: true }).id, 1);
});
t('winnersByDay agrees with pickWinner when reporting', () => {
  const list = [...all, { ...weekOld, id: 7, startDay: '2026-11-03', endDay: '2026-11-09', archived: true, archivedDay: '2026-11-06' }];
  const map = winnersByDay(list, '2026-10-30', '2026-12-02', { includeArchived: true });
  for (let d = '2026-10-30'; d <= '2026-12-02';) {
    assert.equal(map.get(d)?.id ?? null, pickWinner(list, d, { includeArchived: true })?.id ?? null, d);
    const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); d = x.toISOString().slice(0, 10);
  }
});
t('winnersByDay agrees with pickWinner', () => {
  const map = winnersByDay(all, '2026-10-30', '2026-12-02');
  for (let d = '2026-10-30'; d <= '2026-12-02';) {
    assert.equal(map.get(d)?.id ?? null, pickWinner(all, d)?.id ?? null, d);
    const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); d = x.toISOString().slice(0, 10);
  }
});
t('shared days', () => { assert.equal(sharedDays(weekOld, weekNew), 6); assert.equal(sharedDays(single, weekOld), 0); });
t('sponsor link https only', () => {
  assert.equal(checkSponsorUrl(''), null); assert.equal(checkSponsorUrl('https://acme.example/x'), 'https://acme.example/x');
  assert.equal(checkSponsorUrl('http://acme.example'), false); assert.equal(checkSponsorUrl('javascript:alert(1)'), false);
});

console.log('sponsor logos');
const dataUrl = (mime, bytes) => `data:${mime};base64,` + Buffer.from(bytes).toString('base64');
const PNG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
const svg = s => dataUrl('image/svg+xml', s);
const SVG_OK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#22A070"/></svg>';
t('good png passes', () => { const r = checkLogo(dataUrl('image/png', PNG)); assert.ok(r.ok); assert.equal(r.mime, 'image/png'); });
t('good jpeg + webp pass', () => {
  assert.ok(checkLogo(dataUrl('image/jpeg', [0xFF, 0xD8, 0xFF, 0xE0, 0, 16])).ok);
  assert.ok(checkLogo(dataUrl('image/webp', [...Buffer.from('RIFF'), 1, 0, 0, 0, ...Buffer.from('WEBPVP8 ')])).ok);
});
t('good svg passes', () => {
  assert.ok(checkLogo(svg(SVG_OK)).ok);
  assert.ok(checkLogo(svg('<?xml version="1.0"?>\n' + SVG_OK)).ok);
  assert.ok(checkLogo(svg('<svg xmlns="http://www.w3.org/2000/svg"><use href="#a"/></svg>')).ok);
});
t('svg <script> fails', () => assert.ok(!checkLogo(svg('<svg><script>alert(1)</script></svg>')).ok));
t('svg onload= fails', () => assert.ok(!checkLogo(svg('<svg onload="alert(1)"></svg>')).ok));
t('svg javascript: fails', () => {
  assert.ok(!checkLogo(svg('<svg><a href="javascript:alert(1)"><rect/></a></svg>')).ok);
  assert.ok(!checkLogo(svg('<svg><a href="java&#115;cript:alert(1)"><rect/></a></svg>')).ok);
});
t('svg animated handler or link fails', () => {
  assert.ok(!checkLogo(svg('<svg><set attributeName="onclick" to="alert(1)"/></svg>')).ok);
  assert.ok(!checkLogo(svg('<svg><a><animate attributeName="href" to="https://evil.example"/></a></svg>')).ok);
  assert.ok(checkLogo(svg('<svg><rect><animate attributeName="opacity" from="0" to="1"/></rect></svg>')).ok);
});
t('svg foreignObject fails', () => assert.ok(!checkLogo(svg('<svg><foreignObject><div>x</div></foreignObject></svg>')).ok));
t('svg external reference fails', () => assert.ok(!checkLogo(svg('<svg><image href="https://evil.example/x.png"/></svg>')).ok));
t('not-svg text fails', () => assert.ok(!checkLogo(svg('<html><body>hi</body></html>')).ok));
t('wrong magic bytes fail', () => {
  assert.ok(!checkLogo(dataUrl('image/png', [0xFF, 0xD8, 0xFF, 0xE0])).ok);   // a jpeg labelled png
  assert.ok(!checkLogo(dataUrl('image/jpeg', PNG)).ok);
  assert.ok(!checkLogo(dataUrl('image/webp', PNG)).ok);
  assert.ok(!checkLogo(dataUrl('image/png', Buffer.from(SVG_OK))).ok);
});
t('other types + junk fail', () => {
  assert.ok(!checkLogo(dataUrl('image/gif', [0x47, 0x49, 0x46, 0x38])).ok);
  assert.ok(!checkLogo('data:image/png;base64,***').ok);
  assert.ok(!checkLogo('').ok); assert.ok(!checkLogo(null).ok);
});
t('oversize fails', () => {
  const big = Buffer.alloc(LOGO_MAX_BYTES + 1); Buffer.from(PNG).copy(big);
  assert.match(checkLogo(dataUrl('image/png', big)).error, /150 KB/);
});

console.log('tracking registry');
const root = new URL('../', import.meta.url);
const src = {};
const fileText = f => (src[f] ??= readFileSync(new URL(f, root), 'utf8'));
const eventSrc = fileText('netlify/functions/event.mjs');
const KINDS = new Set(eventSrc.match(/const KINDS = new Set\(\[([^\]]*)\]\)/)[1].match(/'([^']+)'/g).map(q => q.slice(1, -1)));
t('KINDS parsed from event.mjs', () => assert.ok(KINDS.size >= 5));
t('ids unique', () => assert.equal(new Set(TRACKING.map(e => e.id)).size, TRACKING.length));
for (const e of TRACKING) {
  t(`${e.id}: fields`, () => {
    for (const k of ['id', 'label', 'when']) assert.ok(typeof e[k] === 'string' && e[k].trim(), `${e.id}.${k}`);
    assert.ok(e.where && typeof e.where.file === 'string' && e.where.file, `${e.id}.where.file`);
    assert.ok(typeof e.where.fn === 'string' && e.where.fn, `${e.id}.where.fn`);
    assert.ok(AREAS.includes(e.area), `${e.id}.area`);
    assert.ok(Array.isArray(e.reports), `${e.id}.reports`);
  });
  t(`${e.id}: ${e.where.fn} is in ${e.where.file}`, () => assert.ok(fileText(e.where.file).includes(e.where.fn), `${e.where.fn} not found in ${e.where.file}`));
  if (e.ga4) t(`${e.id}: ga4 ${e.ga4.name}`, () => {
    assert.match(e.ga4.name, /^[a-z][a-z0-9_]*$/); assert.ok(e.ga4.name.length <= 40);
    assert.ok(Array.isArray(e.ga4.params) && e.ga4.params.every(p => /^[a-z][a-z0-9_]{0,39}$/.test(p)));
  });
  if (e.internal != null && e.internal !== 'rounds table' && !e.internal.startsWith('neterr_'))
    t(`${e.id}: kind ${e.internal} accepted by /api/event`, () => assert.ok(KINDS.has(e.internal), `${e.internal} missing from event.mjs KINDS`));
}

console.log('chain engine');
const pairsText = readFileSync(new URL('../tools/pairs.txt', import.meta.url), 'utf8');
const approved = pairsText.split('\n').map(l => l.trim().toLowerCase()).filter(l => PHRASE_RE.test(l));
const G = buildGraph(approved);
// reference: chain-finder's brute-force walk (every path from every start word, filtered by seed)
const refChains = seed => {
  const next = new Map();
  for (const p of approved) { const [a, b] = p.toUpperCase().split(' '); if (!next.has(a)) next.set(a, new Set()); next.get(a).add(b); }
  const out = new Set();
  for (const s of next.keys()) {
    const walk = path => {
      if (path.length === seed.length) {
        if (path.map(w => w[0]).join('') === seed && new Set(path).size === path.length) out.add(path.join(' '));
        return;
      }
      for (const nx of next.get(path[path.length - 1]) || []) if (!path.includes(nx)) walk([...path, nx]);
    };
    if (s[0] === seed[0]) walk([s]);
  }
  return out;
};
for (const seed of ['SOFT', 'MOB', 'STORM', 'ADDER', 'PUT']) {
  t(`chainsForSeed ${seed} matches the chain-finder walk`, () => {
    const mine = chainsForSeed(G, seed);
    const ref = refChains(seed);
    assert.equal(mine.length, ref.size);
    for (const c of mine) {
      assert.ok(ref.has(c.words.join(' ')), c.words.join(' '));
      assert.deepEqual(checkChain(seed, c.words), []);
      c.links.forEach(l => assert.ok(approved.includes(l), l));
    }
  });
}
{
  const { execFileSync } = await import('node:child_process');
  const emitted = JSON.parse(execFileSync('node', [new URL('./chain-finder.mjs', import.meta.url).pathname, '--emit'], { encoding: 'utf8', maxBuffer: 1 << 26 }));
  const sample = emitted.filter(c => c.words.every(w => w.length >= 2 && w.length <= 10)).slice(0, 60);
  t('chain-finder emitted chains appear in chainsForSeed', () => {
    for (const c of sample) assert.ok(chainsForSeed(G, c.seed).some(x => x.words.join(' ') === c.words.join(' ')), c.words.join(' '));
  });
}
t('fixed pins a position', () => {
  const c = chainsForSeed(G, 'SOFT', { fixed: [null, 'OIL', null, null] });
  assert.ok(c.length > 0 && c.every(x => x.words[1] === 'OIL'));
});
t('bad seed -> no chains', () => { assert.deepEqual(chainsForSeed(G, 'ab'), []); assert.deepEqual(chainsForSeed(G, 'TOOLONG'), []); });
t('cap respected', () => assert.ok(chainsForSeed(G, 'SOFT', { cap: 3 }).length <= 3));
const knownWords = new Set(approved.flatMap(p => p.toUpperCase().split(' ')));
for (const seed of ['SOFT', 'MOB', 'ADDER']) {
  t(`nearMisses ${seed}: unapproved, both words known, and each really completes a chain`, () => {
    const nm = nearMisses(G, seed, { limit: 40 });
    assert.ok(nm.length > 0);
    for (const m of nm) {
      assert.ok(!approved.includes(m.phrase), m.phrase);
      const [a, b] = m.phrase.toUpperCase().split(' ');
      assert.ok(knownWords.has(a) && knownWords.has(b), m.phrase);
      assert.ok(m.unlocks >= 1);
      const g2 = buildGraph([...approved, m.phrase]);
      assert.ok(chainsForSeed(g2, seed).some(c => c.links.includes(m.phrase)), m.phrase + ' unlocks nothing');
    }
  });
}
t('nearMisses honours exclude', () => {
  const first = nearMisses(G, 'SOFT', { limit: 5 })[0].phrase;
  assert.ok(!nearMisses(G, 'SOFT', { limit: 150, exclude: new Set([first]) }).some(m => m.phrase === first));
});
t('unlocksWith counts and leaves the graph alone', () => {
  const m = nearMisses(G, 'SOFT', { limit: 1 })[0];
  const [a, b] = m.phrase.toUpperCase().split(' ');
  assert.ok(unlocksWith(G, m.phrase, ['SOFT']) >= 1);
  assert.ok(!hasPhrase(G, a, b));
  assert.equal(unlocksWith(G, 'snake oil', ['SOFT']), 0);    // already approved
});
t('fillable', () => { assert.equal(fillable(G, 'SOFT'), chainsForSeed(G, 'SOFT').length); assert.equal(fillable(G, 'QQQ'), 0); });
const ctx = makeContext({
  drafts: [{ words: ['SNAKE', 'OIL', 'FIELD', 'TRIP'], status: 'approved' }],
  days: [{ date: '2026-12-01', holes: [{ seed: 'MOB', words: ['MAKE', 'OVER', 'BOARD'] }] }],
  pairs: [{ phrase: 'make over', status: 'approved', familiarity: 5, flags: [] },
          { phrase: 'over board', status: 'approved', familiarity: 4, flags: ['ambiguous'] }],
});
t('annotate', () => {
  const [a] = annotate([{ seed: 'MOB', words: ['MAKE', 'OVER', 'BOARD'] }], ctx);
  assert.equal(a.served, true); assert.equal(a.lastServed, '2026-12-01'); assert.equal(a.seedLastServed, '2026-12-01');
  assert.equal(a.familiarity, 4.5); assert.deepEqual(a.flags, ['ambiguous']); assert.deepEqual(a.pendingLinks, []);
  const [b] = annotate([{ seed: 'SOFT', words: ['SNAKE', 'OIL', 'FIELD', 'TRIP'] }], ctx);
  assert.equal(b.inPool, true); assert.equal(b.served, false); assert.equal(b.familiarity, null);
  assert.deepEqual(b.pendingLinks, ['snake oil', 'oil field', 'field trip']);
});
t('diverse: <= per seed, overlap <= 1 word', () => {
  const d = diverse(annotate(chainsForSeed(G, 'SOFT'), ctx), { per: 3, total: 300 });
  assert.ok(d.length <= 3);
  for (let i = 0; i < d.length; i++) for (let j = i + 1; j < d.length; j++)
    assert.ok(d[i].words.filter(w => d[j].words.includes(w)).length <= 1);
});

console.log('AI result validation');
const cands = annotate(chainsForSeed(G, 'SOFT'), makeContext({}));
const echo = i => cands[i].words.join(' ');
t('valid picks pass', () => {
  const { picks, rejected } = validatePicks({ picks: [{ i: 0, chain: echo(0), score: 8, why: 'Good.' }, { i: 2, chain: echo(2).toLowerCase(), score: 7, why: 'x' }] }, cands);
  assert.equal(picks.length, 2); assert.equal(rejected.length, 0);
});
t('out-of-list indexes rejected', () => {
  const { picks, rejected } = validatePicks({ picks: [{ i: cands.length, chain: 'X', score: 9, why: '' }, { i: -1, chain: 'X', score: 9, why: '' }, { i: 1.5, chain: 'X', score: 9, why: '' }] }, cands);
  assert.equal(picks.length, 0); assert.equal(rejected.length, 3);
});
t('invented or mismatched chains rejected', () => {
  const { picks, rejected } = validatePicks({ picks: [
    { i: 0, chain: 'SNAKE OIL FIELD DAY', score: 9, why: '' },     // invented
    { i: 0, chain: echo(1), score: 9, why: '' },                    // off by one
  ] }, cands);
  assert.equal(picks.length, 0); assert.equal(rejected.length, 2);
});
t('duplicates dropped, score clamped, why trimmed, max', () => {
  const { picks } = validatePicks({ picks: [{ i: 0, chain: echo(0), score: 99, why: 'w'.repeat(500) }, { i: 0, chain: echo(0), score: 5, why: '' },
    { i: 1, chain: echo(1), score: 0, why: '' }, { i: 2, chain: echo(2), score: 5, why: '' }] }, cands, { max: 2 });
  assert.equal(picks.length, 2); assert.equal(picks[0].score, 10); assert.equal(picks[0].why.length, 140); assert.equal(picks[1].score, 1);
});
t('garbage picks -> empty', () => { assert.deepEqual(validatePicks(null, cands).picks, []); assert.deepEqual(validatePicks({ picks: 'x' }, cands).picks, []); });
{
  const mk = (seed, words) => ({ seed, words, links: linksOf(words), source: 'pool', familiarity: null, flags: [], pendingLinks: [] });
  const cc = [mk('MOB', ['MOVE', 'ON', 'BOARD']), mk('EBB', ['EYE', 'BALL', 'BOY']), mk('AWE', ['ART', 'WORK', 'ETHIC']),
    mk('SLOP', ['SECOND', 'LOOK', 'OUT', 'POST']), mk('ADDER', ['AIR', 'DROP', 'DEAD', 'END', 'RESULT']), mk('MOT', ['MOVE', 'ON', 'TOP'])];
  const date = '2026-12-21';                                    // a Monday: one five-word hole
  t('valid course passes and sorts by length', () => {
    const r = validateCourse({ holes: [4, 0, 1, 2, 3], names: ['Back Nine', 'Left Field', 'Baby Steps'], why: 'ok' }, cc, { date, quota: 1 });
    assert.deepEqual(r.errors, []); assert.equal(r.holes[4].seed, 'ADDER'); assert.equal(r.names.length, 3);
  });
  t('course: out-of-list index rejected', () => assert.ok(validateCourse({ holes: [0, 1, 2, 3, 99], names: ['A'], why: '' }, cc, { date, quota: 1 }).errors.length));
  t('course: wrong count, duplicate, quota', () => {
    assert.ok(validateCourse({ holes: [0, 1, 2, 3], names: ['A'] }, cc, { date, quota: 1 }).errors.length);
    assert.ok(validateCourse({ holes: [0, 0, 1, 2, 4], names: ['A'] }, cc, { date, quota: 1 }).errors.length);
    assert.match(validateCourse({ holes: [0, 1, 2, 3, 4], names: ['A'] }, cc, { date, quota: 2 }).errors.join(' '), /exactly 2 five-word/);
  });
  t('course: day rules apply (shared link)', () => assert.ok(validateCourse({ holes: [0, 1, 2, 4, 5], names: ['A'] }, cc, { date, quota: 1 }).errors.some(e => /move on|MOVE/.test(e))));
  t('course: names over 40 rejected', () => assert.ok(validateCourse({ holes: [0, 1, 2, 3, 4], names: ['x'.repeat(41)] }, cc, { date, quota: 1 }).errors.length));
}
t('suggest: choose only from offered, propose only allowed shapes', () => {
  const existing = new Set(approved);
  const pc = pairContext(G, 'SOFT', existing);
  const offered = pc.misses[0].phrase;
  const left = [...pc.lefts.keys()][0].toLowerCase();
  const r = validateSuggest({
    choose: [{ phrase: offered, why: 'yes' }, { phrase: 'made up words', why: '' }, { phrase: 'banana split', why: '' }],
    propose: [{ phrase: `${left} tzzz`, why: 'shape A' }, { phrase: 'zebra crossing', why: 'wrong shape' }, { phrase: 'snake oil', why: 'exists' }],
  }, { seed: 'SOFT' }, pc, { graph: G, existing });
  assert.deepEqual(r.items.map(x => x.phrase), [offered, `${left} tzzz`]);
  assert.ok(r.skipped.some(x => x.phrase === 'banana split' && x.reason === 'not offered'));
  assert.ok(r.skipped.some(x => x.phrase === 'zebra crossing'));
});
t('suggest from a word: WORD x with the letter only', () => {
  const r = validateSuggest({ choose: [], propose: [{ phrase: 'snake pit', why: '' }, { phrase: 'snake eyes', why: '' }, { phrase: 'pit snake', why: '' }] },
    { word: 'SNAKE', letter: 'P' }, null, { graph: buildGraph([]), existing: new Set() });
  assert.deepEqual(r.items.map(x => x.phrase), ['snake pit']);
});
t('suggest: at most 10 proposals', () => {
  const propose = Array.from({ length: 14 }, (_, k) => ({ phrase: 'snake p' + 'abcdefghijklmn'[k] + 'x', why: '' }));
  assert.equal(validateSuggest({ choose: [], propose }, { word: 'SNAKE', letter: 'P' }, null, { graph: buildGraph([]), existing: new Set() }).items.length, 10);
});
t('ratings: in batch, 1-5, known flags only', () => {
  const r = validateRatings({ ratings: [{ phrase: 'hot dog', familiarity: 5, flags: ['brand', 'made_up'] }, { phrase: 'hot dog', familiarity: 1, flags: [] },
    { phrase: 'not asked', familiarity: 3, flags: [] }, { phrase: 'snake oil', familiarity: 9, flags: [] }] }, ['hot dog', 'snake oil']);
  assert.deepEqual(r.ratings, [{ phrase: 'hot dog', familiarity: 5, flags: ['brand'] }]);
  assert.deepEqual(r.missing, ['snake oil']);
});
t('scout: listed words only', () => {
  const r = validateScout({ picks: [{ word: 'cat', why: 'pet' }, { word: 'XYZZY', why: '' }, { word: 'CAT', why: 'dup' }] }, [{ word: 'CAT', chains: 4 }], { limit: 5 });
  assert.deepEqual(r, [{ word: 'CAT', chains: 4, why: 'pet' }]);
});
t('job input checks', () => {
  assert.ok(checkInput('seed_chains', { seed: 'soft' }).input);
  assert.ok(checkInput('seed_chains', { seed: 'so' }).error);
  assert.equal(checkInput('generate_puzzle', {}).input.count, 6);
  assert.ok(checkInput('generate_puzzle', { count: 11 }).error);
  assert.ok(checkInput('generate_course', { date: '2026-02-30' }).error);
  assert.ok(checkInput('suggest_pairs', { word: 'snake', letter: 'p' }).input);
  assert.ok(checkInput('rate_pairs', { limit: 1501 }).error);
  assert.ok(checkInput('nope', {}).error);
});
t('every kind has a strict schema', () => {
  for (const k of AI_KINDS) {
    const walk = s => { if (s.type === 'object') { assert.equal(s.additionalProperties, false); assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort()); Object.values(s.properties).forEach(walk); }
                        if (s.type === 'array') walk(s.items); };
    walk(SCHEMA[k]);
  }
});

console.log('AI cost estimates');
t('prices table', () => {
  assert.deepEqual(PRICES['claude-opus-5-5'], { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.20 });
  assert.deepEqual(PRICES['claude-sonnet-5-5'], { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.10 });
  assert.deepEqual(PRICES['claude-haiku-5-5'], { input: 0.10, output: 0.50, cacheWrite: 0.12, cacheRead: 0.01 });
  assert.equal(CREDITS_PER_USD, 180);
});
t('sonnet and haiku math', () => {
  assert.equal(costOf('claude-sonnet-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }).costUsd, 14.6);
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }).costUsd, 0.73);
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }).credits, 131.4);
});
t('1M of each token type', () => {
  const c = costOf('claude-opus-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 });
  assert.equal(c.costUsd, 29.2); assert.equal(c.credits, 5256); assert.equal(c.priced, true);
});
t('a typical call', () => {
  const c = costOf('claude-opus-5-5', { input_tokens: 5000, output_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  assert.equal(c.costUsd, 0.06); assert.equal(c.credits, 10.8);
});
t('cache read alone', () => assert.equal(costOf('claude-opus-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 10000 }).costUsd, 0.002));
t('unknown model costs 0 and is flagged', () => assert.deepEqual(costOf('mystery-model', { input_tokens: 1e6 }), { costUsd: 0, credits: 0, priced: false }));
t('missing or junk usage -> 0', () => {
  assert.equal(costOf('claude-opus-5-5', null).costUsd, 0);
  assert.deepEqual(tokensOf({ input_tokens: -5, output_tokens: 'x' }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

console.log(`\n${n} checks passed`);
