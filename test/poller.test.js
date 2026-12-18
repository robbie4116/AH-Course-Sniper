import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAlerts, matchesSection } from '../src/poller.js';

const sec = (key, section, enrolled, capacity = 40, remark = '') => ({
  key,
  course: 'GERIZAL',
  section,
  classNbr: null,
  capacity,
  enrolled,
  remark,
});

const watch = (userId, section = null, guildId = 'g1') => ({
  id: `${guildId}-${userId}`,
  guildId,
  userId,
  course: 'GERIZAL',
  section,
  notified: [],
});

test('matchesSection matches the section code (any case), or anything when empty', () => {
  const s = sec('1234', 'S11', 40);
  assert.ok(matchesSection(s, null));
  assert.ok(matchesSection(s, 's11'));
  assert.ok(!matchesSection(s, 'S12'));
});

test('pings once when a full section opens, again only after it refills', () => {
  const w = watch('u1', 'S11');
  const run = (enrolled) => planAlerts([w], new Map([['GERIZAL', [sec('1234', 'S11', enrolled)]]]));

  assert.equal(run(40).alerts.length, 0); // full
  const opened = run(39);
  assert.equal(opened.alerts.length, 1);
  assert.deepEqual(opened.alerts[0].userIds, ['u1']);
  assert.equal(run(38).alerts.length, 0); // still open: no repeat
  assert.equal(run(40).alerts.length, 0); // full again
  assert.equal(run(39).alerts.length, 1); // opened again: ping again
});

test('a section that is already open when watched pings on the next round', () => {
  const { alerts } = planAlerts([watch('u1', 'S11')], new Map([['GERIZAL', [sec('1', 'S11', 10)]]]));
  assert.equal(alerts.length, 1);
});

test('one alert per section per server, listing that server\'s watchers', () => {
  const watches = [watch('u1', 'S11'), watch('u2'), watch('u3', 'S12'), watch('u4', null, 'g2')];
  const { alerts } = planAlerts(watches, new Map([['GERIZAL', [sec('1', 'S11', 39), sec('2', 'S12', 40)]]]));
  assert.equal(alerts.length, 2);
  const g1 = alerts.find((a) => a.guildId === 'g1');
  const g2 = alerts.find((a) => a.guildId === 'g2');
  assert.deepEqual(g1.userIds.sort(), ['u1', 'u2']);
  assert.deepEqual(g2.userIds, ['u4']);
});

test('a course that failed to load leaves watches untouched', () => {
  const w = { ...watch('u1'), notified: ['1'] };
  const { alerts, changed } = planAlerts([w], new Map());
  assert.equal(alerts.length, 0);
  assert.equal(changed, false);
  assert.deepEqual(w.notified, ['1']);
});

test('a restricted section pings any-section watches, marked, and again when the restriction is lifted', () => {
  const w = watch('u1');
  const run = (remark) => planAlerts([w], new Map([['GERIZAL', [sec('7', 'S11', 30, 40, remark)]]]));

  const first = run('RESTRICTED');
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0].lifted, false);
  assert.deepEqual(w.notified, ['7#r']);
  assert.equal(run('RESTRICTED').alerts.length, 0); // no repeat

  const lifted = run('');
  assert.equal(lifted.alerts.length, 1);
  assert.equal(lifted.alerts[0].lifted, true);
  assert.deepEqual(w.notified, ['7']);

  assert.equal(run('RESTRICTED').alerts.length, 0); // restricted again after a ping: no news
});

test('sections noted before remarks were read do not ping again', () => {
  const w = { ...watch('u1'), notified: ['7'] };
  const { alerts } = planAlerts([w], new Map([['GERIZAL', [sec('7', 'S11', 30, 40, 'RESTRICTED')]]]));
  assert.equal(alerts.length, 0);
});

// ---------- Round order: auto-enlist targets first ----------

import { Poller } from '../src/poller.js';

/** Runs one check round with fake Chrome and store; returns what happened, in order. */
async function oneRound({ watched, targets, failing = [] }) {
  const events = [];
  const known = {};
  const watches = watched.map((course, i) => ({ id: `w${i}`, guildId: 'g1', userId: `u${i}`, course, section: null, notified: [] }));
  const store = {
    watchedCourses: () => [...new Set([...watched, ...targets])],
    allWatches: () => watches,
    knownSections: () => known,
    dropWatches: () => {},
    save: () => {},
  };
  const session = {
    ensureLoggedIn: async () => ({ ok: true }),
    ensureOnSite: async () => {},
    getPage: async () => ({}),
    setNeedsHuman: async () => {},
  };
  let finish;
  const done = new Promise((r) => (finish = r));
  const poller = new Poller({
    session,
    store,
    intervalMs: 60_000,
    searchGapMs: 0,
    api: {
      probeSession: async () => true,
      fetchSections: async (_page, course) => {
        events.push(`search ${course}`);
        if (failing.includes(course)) throw new Error('slow');
        return [{ key: `${course}-1`, course, section: 'S11', capacity: 40, enrolled: 10, remark: '' }];
      },
    },
    notify: {
      alerts: async (list) => {
        events.push(`alerts ${list.map((a) => a.section.course).sort().join(',')}`);
        poller.stop();
        finish();
      },
    },
    targetCourses: () => targets,
    afterTargets: async (sectionsByCourse) => {
      events.push(`enlist ${[...sectionsByCourse.keys()].sort().join(',')}`);
    },
  });
  poller.start();
  await done;
  return events;
}

test('a round searches target courses first, runs auto-enlist, then the rest, then alerts', async () => {
  const events = await oneRound({ watched: ['AAA', 'GERIZAL', 'BBB', 'CSSECDV'], targets: ['CSSECDV', 'GERIZAL'] });
  assert.deepEqual(events, [
    'search GERIZAL',
    'search CSSECDV',
    'enlist CSSECDV,GERIZAL',
    'search AAA',
    'search BBB',
    'alerts AAA,BBB,CSSECDV,GERIZAL',
  ]);
});

test('auto-enlist gets only the target courses that loaded', async () => {
  const events = await oneRound({ watched: ['AAA'], targets: ['GERIZAL', 'LCLSTRI'], failing: ['LCLSTRI'] });
  assert.deepEqual(events, ['search GERIZAL', 'search LCLSTRI', 'enlist GERIZAL', 'search AAA', 'alerts AAA']);
});

test('with no targets, auto-enlist is not called and every course is searched', async () => {
  const events = await oneRound({ watched: ['AAA', 'BBB'], targets: [] });
  assert.deepEqual(events, ['search AAA', 'search BBB', 'alerts AAA,BBB']);
});
