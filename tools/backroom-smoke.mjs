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

console.log(`\n${n} checks passed`);
