import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackSections, clearNewOnceOpen, forgetUnwatched } from '../src/sectionChanges.js';
import { planAlerts } from '../src/poller.js';
import { sectionRemoved, slotAlert } from '../src/messages.js';

const sec = (key, section, enrolled = 40, capacity = 40) => ({ key, course: 'GERIZAL', section, classNbr: null, capacity, enrolled, remark: '' });
const watch = (userId, section = null, guildId = 'g1') => ({ id: `${guildId}-${userId}-${section}`, guildId, userId, course: 'GERIZAL', section, notified: [] });
const round = (sections) => new Map([['GERIZAL', sections]]);

test('the first list of a course is remembered without announcing anything', () => {
  const known = {};
  const { notices, endedWatches, changed } = trackSections(known, [watch('u1')], round([sec('1', 'S11'), sec('2', 'S12')]));
  assert.deepEqual(notices, []);
  assert.deepEqual(endedWatches, []);
  assert.ok(changed);
  assert.deepEqual(Object.keys(known.GERIZAL).sort(), ['1', '2']);
  assert.equal(known.GERIZAL['1'].isNew, false);
});

test('an added section is marked new, its first alert says so, and the mark clears once it opens', () => {
  const known = {};
  const w = watch('u1');
  trackSections(known, [w], round([sec('1', 'S11')]));

  trackSections(known, [w], round([sec('1', 'S11'), sec('2', 'S12')])); // added full: no alert yet
  assert.equal(known.GERIZAL['2'].isNew, true);
  assert.equal(planAlerts([w], round([sec('1', 'S11'), sec('2', 'S12')]), known).alerts.length, 0);
  assert.equal(clearNewOnceOpen(known, round([sec('1', 'S11'), sec('2', 'S12')])), false);

  const opened = round([sec('1', 'S11'), sec('2', 'S12', 30)]);
  trackSections(known, [w], opened);
  const { alerts } = planAlerts([w], opened, known);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].isNew, true);
  assert.ok(clearNewOnceOpen(known, opened));
  assert.equal(known.GERIZAL['2'].isNew, false);
});

test('a removed section is announced after 3 missing rounds; whole-course watches stay', () => {
  const known = {};
  const any = watch('u1');
  trackSections(known, [any], round([sec('1', 'S11'), sec('2', 'S12')]));

  const after = round([sec('1', 'S11')]);
  assert.deepEqual(trackSections(known, [any], after).notices, []);
  assert.deepEqual(trackSections(known, [any], after).notices, []);
  const { notices, endedWatches } = trackSections(known, [any], after);
  assert.deepEqual(notices, [{ guildId: 'g1', course: 'GERIZAL', sections: ['S12'], stillWatching: ['u1'], ended: [] }]);
  assert.deepEqual(endedWatches, []);
  assert.equal(known.GERIZAL['2'], undefined);
  assert.deepEqual(trackSections(known, [any], after).notices, []); // said once
});

test('a section that comes back before the 3rd round is not announced', () => {
  const known = {};
  const sections = [sec('1', 'S11'), sec('2', 'S12')];
  trackSections(known, [], round(sections));
  trackSections(known, [], round([sections[0]]));
  trackSections(known, [], round([sections[0]]));
  trackSections(known, [], round(sections)); // back
  trackSections(known, [], round([sections[0]]));
  assert.deepEqual(trackSections(known, [watch('u1')], round([sections[0]])).notices, []);
});

test('a watch on just the removed section ends, and its owner is told', () => {
  const known = {};
  const only = watch('u1', 's12');
  const any = watch('u2');
  const other = watch('u3', 'S11');
  const watches = [only, any, other];
  trackSections(known, watches, round([sec('1', 'S11'), sec('2', 'S12')]));
  const after = round([sec('1', 'S11')]);
  trackSections(known, watches, after);
  trackSections(known, watches, after);
  const { notices, endedWatches } = trackSections(known, watches, after);
  assert.deepEqual(endedWatches, [only]);
  assert.deepEqual(notices, [{ guildId: 'g1', course: 'GERIZAL', sections: ['S12'], stillWatching: ['u2'], ended: ['u1'] }]);
  assert.equal(other.missing, undefined);
});

test('an empty list or a failed course changes nothing', () => {
  const known = {};
  const w = watch('u1', 'S12');
  trackSections(known, [w], round([sec('1', 'S11'), sec('2', 'S12')]));
  for (let i = 0; i < 5; i++) {
    assert.equal(trackSections(known, [w], round([])).changed, false);
    assert.equal(trackSections(known, [w], new Map()).changed, false);
  }
  assert.equal(known.GERIZAL['2'].missing, 0);
  assert.equal(w.missing, undefined);
});

test('a list with none of the remembered sections starts over quietly (new term)', () => {
  const known = {};
  const any = watch('u1');
  trackSections(known, [any], round([sec('1', 'S11'), sec('2', 'S12')]));
  const next = round([sec('9', 'S11'), sec('8', 'S20')]);
  for (let i = 0; i < 3; i++) assert.deepEqual(trackSections(known, [any], next).notices, []);
  assert.deepEqual(Object.keys(known.GERIZAL).sort(), ['8', '9']);
  assert.equal(known.GERIZAL['8'].isNew, false);
});

test('notices are per server', () => {
  const known = {};
  const watches = [watch('u1'), watch('u2', null, 'g2')];
  trackSections(known, watches, round([sec('1', 'S11'), sec('2', 'S12')]));
  let notices;
  for (let i = 0; i < 3; i++) ({ notices } = trackSections(known, watches, round([sec('1', 'S11')])));
  assert.deepEqual(notices.map((n) => [n.guildId, n.stillWatching]).sort(), [['g1', ['u1']], ['g2', ['u2']]]);
});

test('courses nobody watches are forgotten', () => {
  const known = { GERIZAL: {}, LCFILIA: {} };
  assert.ok(forgetUnwatched(known, ['GERIZAL']));
  assert.deepEqual(Object.keys(known), ['GERIZAL']);
  assert.equal(forgetUnwatched(known, ['GERIZAL']), false);
});

test('messages: new-section alert and removed-section notice', () => {
  const alert = slotAlert({ section: sec('2', 'S12', 30), userIds: ['u1'], courseFinderUrl: 'https://x', term: null, isNew: true });
  assert.match(alert.content, /^New section · Slot open for <@u1>/);
  assert.match(alert.embeds[0].description, /New section/);
  assert.doesNotMatch(slotAlert({ section: sec('2', 'S12', 30), userIds: ['u1'], courseFinderUrl: 'https://x' }).content, /New/);

  const removed = sectionRemoved({ course: 'GERIZAL', sections: ['S12', 'S13'], ended: ['u1'], stillWatching: ['u2', 'u1'] });
  assert.equal(removed.content, 'Sections removed for <@u1> <@u2>');
  assert.equal(removed.embeds[0].title, '2 sections removed from GERIZAL');
  assert.match(removed.embeds[0].description, /\*\*GERIZAL S12\*\* and \*\*GERIZAL S13\*\* are no longer listed/);
  assert.match(removed.embeds[0].description, /Removed from watch lists: <@u1>/);
  assert.match(removed.embeds[0].description, /Still watching the rest of \*\*GERIZAL\*\*: <@u2> <@u1>/);
});
