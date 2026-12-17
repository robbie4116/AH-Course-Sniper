import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as msg from '../src/messages.js';
import { buildPreviews, SAMPLE_SECTIONS } from '../src/previews.js';

const s = (key, section, enrolled, capacity = 20) => ({ key, course: 'LCFILIA', section, capacity, enrolled, meetings: [] });
const person = { name: 'Robbie' };
const watchAny = { userId: '1', course: 'LCFILIA', section: null, notified: [] };

// Discord rejects a message whose embeds break these limits.
function assertWithinLimits(payload) {
  assert.ok(payload.embeds?.length >= 1, 'has an embed');
  for (const e of payload.embeds) {
    let total = 0;
    const add = (text, max, what) => {
      if (text === undefined) return;
      assert.ok(text.length <= max, `${what} too long (${text.length} > ${max})`);
      assert.ok(what.startsWith('field') ? text.length > 0 : true, `${what} is empty`);
      total += text.length;
    };
    add(e.title, 256, 'title');
    add(e.description, 4096, 'description');
    add(e.author?.name, 256, 'author');
    add(e.footer?.text, 2048, 'footer');
    assert.ok((e.fields ?? []).length <= 25, 'at most 25 fields');
    for (const f of e.fields ?? []) {
      add(f.name, 256, 'field name');
      add(f.value, 1024, 'field value');
    }
    assert.ok(total <= 6000, `embed total ${total} > 6000`);
  }
  if (payload.content) assert.ok(payload.content.length <= 2000);
}

test('every preview message stays inside Discord limits', () => {
  const previews = buildPreviews({
    sections: SAMPLE_SECTIONS,
    term: 'AY 2026-2027 Term 2',
    person: { id: '1', name: 'Robbie' },
    channelId: '9',
    max: 5,
    intervalSeconds: 90,
    courseFinderUrl: 'https://example.test',
  });
  assert.equal(previews.length, 41); // 21 general + 20 auto-enlist
  for (const p of previews) assertWithinLimits(p.payload);
});

test('a course with hundreds of sections still fits', () => {
  const many = Array.from({ length: 300 }, (_, i) => s(String(i), `S${i}`, i % 2 ? 20 : 5));
  assertWithinLimits(msg.sectionList({ course: 'LCFILIA', sections: many, term: null }));
  assertWithinLimits(msg.watchAdded({ watch: watchAny, person, sections: many, used: 1, max: 5 }));
});

const meet = (day, room) => ({ day, start: '02:30 PM', end: '04:00 PM', room });
const sec = (key, section, enrolled, extra = {}) => ({ ...s(key, section, enrolled), ...extra });

test('alert pings in the text line, and shows teacher and mode when known', () => {
  const section = sec('1', 'Z14', 19, { teacher: 'Juan Dela Cruz', meetings: [meet('Mon', 'Online'), meet('Thu', 'L226')] });
  const payload = msg.slotAlert({ section, userIds: ['1', '2'], courseFinderUrl: 'https://example.test', term: null });
  assert.equal(payload.content, 'Slot open for <@1> <@2>');
  const e = payload.embeds[0];
  assert.equal(e.title, 'LCFILIA Z14');
  assert.equal(e.description, '🟢 **1** of **20** seats open');
  assert.deepEqual(e.fields.map((f) => [f.name, f.value]).slice(0, 2), [['Teacher', 'Juan Dela Cruz'], ['Mode', 'Hybrid']]);
});

test('no teacher listed means no teacher box', () => {
  const e = msg.slotAlert({ section: sec('1', 'Z14', 19), userIds: ['1'], courseFinderUrl: 'https://example.test', term: null }).embeds[0];
  assert.ok(!e.fields.some((f) => f.name === 'Teacher'));
});

test('/watch on one section: color-coded status, no watch count', () => {
  const full = msg.watchAdded({ watch: { ...watchAny, section: 'Z14' }, person, sections: [sec('1', 'Z14', 20)] }).embeds[0];
  assert.deepEqual(full.fields.slice(0, 2).map((f) => f.value), ['🔴 Full', '20 / 20']);
  const open = msg.watchAdded({ watch: { ...watchAny, section: 'N90A' }, person, sections: [sec('1', 'N90A', 3, { capacity: 45 })] }).embeds[0];
  assert.deepEqual(open.fields.slice(0, 2).map((f) => f.value), ['🟢 Open', '42 of 45']);
  assert.ok(!JSON.stringify([full, open]).includes('watches used'));
});

test('/watch on a whole course: one block per open section, in name order', () => {
  const e = msg.watchAdded({ watch: watchAny, person, sections: [sec('1', 'N90B', 3), sec('2', 'N90A', 3, { teacher: 'Ana Lim' }), sec('3', 'Z14', 20)] }).embeds[0];
  assert.equal(e.description, '🟢 2 open  ·  🔴 1 full');
  assert.deepEqual(e.fields.map((f) => f.name), ['🟢 N90A · 17 of 20 open', '🟢 N90B · 17 of 20 open']);
  assert.match(e.fields[0].value, /^Ana Lim/);
  assert.match(e.footer.text, /only if they fill up and open again/);
});

test('/watch shows at most 5 open blocks, then points to /sections', () => {
  const many = Array.from({ length: 8 }, (_, i) => sec(String(i), `S${i}`, 1));
  const e = msg.watchAdded({ watch: watchAny, person, sections: many }).embeds[0];
  assert.equal(e.fields.length, 6);
  assert.equal(e.fields[5].name, '…and 3 more open');
  assert.match(e.fields[5].value, /\/sections LCFILIA/);
});

test('/watch when Archers Hub is unreachable has no status box or count', () => {
  const e = msg.watchAdded({ watch: watchAny, person, sections: null }).embeds[0];
  assert.match(e.description, /^⚪ Couldn't reach Archers Hub/);
  assert.equal(e.fields, undefined);
});

test('/sections: open sections as blocks with mode, full ones in name order', () => {
  const sections = [sec('1', 'Z14', 20), sec('2', 'M02', 20), sec('3', 'N90A', 3, { teacher: 'Ana Lim', meetings: [meet('Mon', 'L110'), meet('Thu', 'L110')] })];
  const e = msg.sectionList({ course: 'LCFILIA', sections, term: null }).embeds[0];
  assert.equal(e.fields[0].name, '🟢 N90A · 17 of 20 open');
  assert.match(e.fields[0].value, /^Ana Lim · F2F\n`Mon` 2:30–4:00 PM · L110/);
  assert.deepEqual([e.fields[1].name, e.fields[1].value], ['🔴 Full (2)', '`M02` `Z14`']);
});

test('/sections names who asked, with the term in the footer', () => {
  const e = msg.sectionList({ course: 'LCFILIA', sections: [sec('1', 'Z14', 20)], term: 'AY 2026-2027 Term 2', person }).embeds[0];
  assert.equal(e.author.name, 'Robbie');
  assert.equal(e.footer.text, 'AH Slot Watcher · AY 2026-2027 Term 2');
});

test('/mywatches marks each watch open or full', () => {
  const watches = [
    { ...watchAny, section: 'Z14', notified: [] },
    { ...watchAny, notified: ['1', '2'] },
  ];
  const e = msg.watchList({ person, watches, total: 2, max: 7 }).embeds[0];
  assert.equal(e.description, '🔴 **LCFILIA Z14** · Full\n🟢 **LCFILIA** (any section) · 2 open');
  assert.match(e.footer.text, /2 of 7 used/);
});

test('restricted sections: own mark, honest counts, hint for a bare RESTRICTED', () => {
  const sections = [s('1', 'N90A', 3), { ...s('2', 'N91', 5), remark: 'RESTRICTED' }, s('3', 'Z14', 20)];
  const e = msg.sectionList({ course: 'LCFILIA', sections, term: null }).embeds[0];
  assert.equal(e.title, 'LCFILIA · 1 of 3 sections open · 1 restricted');
  assert.equal(e.fields[0].name, '🟢 N90A · 17 of 20 open');
  assert.equal(e.fields[1].name, '🔒 N91 · 15 of 20 open · Restricted');
  assert.doesNotMatch(e.fields[1].value, /🔒|Restricted|Check who/); // said once, not per section
  assert.equal(e.footer.text, 'AH Slot Watcher · Check who restricted sections are open to on Archers Hub.');

  const onlyRestricted = msg.sectionList({ course: 'LCFILIA', sections: sections.slice(1), term: null }).embeds[0];
  assert.equal(onlyRestricted.color, msg.COLORS.blurple);
  assert.equal(onlyRestricted.description, "Only restricted sections have open seats. Check who they're open to on Archers Hub.");

  const named = { ...sections[1], remark: 'RESTRICTED TO BS-PSY' };
  const n = msg.sectionList({ course: 'LCFILIA', sections: [named], term: null }).embeds[0];
  assert.match(n.fields[0].value, /^RESTRICTED TO BS-PSY$/m); // a remark that says more is kept, without a lock
  assert.equal(n.description, 'Only restricted sections have open seats.');

  const alert = msg.slotAlert({ section: sections[1], userIds: ['9'] });
  assert.match(alert.content, /^Restricted slot open for <@9>/);
  assert.equal(alert.embeds[0].description, "🔒 **15** of **20** seats open · **Restricted**\nCheck who it's open to on Archers Hub.");
  const lifted = msg.slotAlert({ section: sections[0], userIds: ['9'], lifted: true });
  assert.match(lifted.content, /^Restriction lifted for/);
});

test('other remarks show as a note under the section', () => {
  const e = msg.sectionList({ course: 'LCFILIA', sections: [{ ...s('1', 'N90A', 3), remark: 'English section.' }], term: null }).embeds[0];
  assert.match(e.fields[0].value, /\*English section\.\*/);
});

import { autoEnlistList, autoEnlistReport } from '../src/messages.js';

test('auto-enlist report pings only when something was saved or went wrong', () => {
  const base = { dryRun: true, trigger: ['GERIZAL S11'], saves: [], satisfied: [], waiting: [], problems: [], paused: null, danger: false };
  const dry = autoEnlistReport({ result: { ...base, saves: [{ changes: ['GERIZAL S12 → S11'], outcome: 'x', diff: [], result: 'dry-ok' }] }, ownerId: '1', mode: 'dry' });
  assert.equal(dry.content, undefined);
  assert.match(dry.embeds[0].title, /dry run/i);
  const saved = autoEnlistReport({ result: { ...base, dryRun: false, saves: [{ changes: ['a'], outcome: 'x', diff: ['GERIZAL: section 12 -> 11'], result: 'done' }] }, ownerId: '1', mode: 'live' });
  assert.match(saved.content, /<@1>/);
  const danger = autoEnlistReport({ result: { ...base, dryRun: false, danger: true, paused: 'p' }, ownerId: '1', mode: 'live' });
  assert.match(danger.embeds[0].title, /NOW/);
  assert.ok(autoEnlistList({ settings: { mode: 'dry', paused: null, targets: [{ course: 'GERIZAL', sections: ['S11'] }] } }).embeds[0].description.includes('GERIZAL'));
});
