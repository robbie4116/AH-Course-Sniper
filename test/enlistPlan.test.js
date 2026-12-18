import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSaveBody,
  checkState,
  describeDiff,
  parseMeetings,
  parseOption,
  planSave,
  readRegistered,
  readSchedules,
} from '../src/enlist/plan.js';

// A small world: GERIZAL in S12 (Mon/Thu 7:30), CSSECDV in S30E (Mon/Thu 9:15),
// NSCOM01 not enlisted.
const opt = (id, name, slots) => ({ id, name, slots });
const row = (code, courseId, { checked = false, selected = '0', options = [] } = {}) => ({
  code,
  courseId,
  chkId: `chk${courseId}`,
  selId: `ddl${courseId}`,
  checked,
  selected,
  options,
});

function world({ gerizalSlots = { S11: 3, S13: 2 }, cssecdvSlots = { S30C: 4 } } = {}) {
  const grid = [
    row('GERIZAL', '524', {
      checked: true,
      selected: '12',
      options: [opt('11', 'S11', gerizalSlots.S11), opt('12', 'S12', 0), opt('13', 'S13', gerizalSlots.S13)],
    }),
    row('CSSECDV', '4041', {
      checked: true,
      selected: '305',
      options: [opt('303', 'S30C', cssecdvSlots.S30C), opt('305', 'S30E', 0)],
    }),
    row('NSCOM01', '3715', { options: [opt('1400', 'S40B', 28)] }),
  ];
  const registered = new Map([
    ['524', '12'],
    ['4041', '305'],
  ]);
  const mt = (day, s, e) => ({ day, start: s, end: e });
  const schedules = new Map([
    ['524:11', [mt(2, 540, 630)]], // GERIZAL S11 Tue 9:00-10:30
    ['524:12', [mt(1, 450, 540)]], // S12 Mon 7:30-9:00
    ['524:13', [mt(2, 540, 630)]], // S13 same as S11
    ['4041:303', [mt(3, 600, 690)]], // CSSECDV S30C Wed 10:00
    ['4041:305', [mt(2, 600, 690)]], // S30E Tue 10:00-11:30  (clashes with GERIZAL S11/S13)
    ['3715:1400', [mt(5, 600, 690)]],
  ]);
  return { grid, registered, schedules };
}

const target = (course, sections, id = course) => ({ id, course, sections });

test('parseOption reads the section name and slots', () => {
  assert.deepEqual(parseOption('S11 {Avail. Slots: 10}'), { name: 'S11', slots: 10 });
  assert.deepEqual(parseOption('M02 {Avail. Slots: 0}'), { name: 'M02', slots: 0 });
  assert.deepEqual(parseOption('Please Select'), { name: 'PLEASE SELECT', slots: null });
});

test('parseMeetings reads the page schedule text, null when unreadable', () => {
  assert.deepEqual(parseMeetings('[ MONDAY - 07:30 AM - 09:00 AM -  ] | [ THURSDAY - 12:45 PM - 02:15 PM -  ]'), [
    { day: 1, start: 450, end: 540 },
    { day: 4, start: 765, end: 855 },
  ]);
  assert.equal(parseMeetings('[ TBA ]'), null);
});

test('readSchedules joins rows of one section; readRegistered keeps only enlisted courses', () => {
  const s = readSchedules([
    { COURSE_CREATION_ID: 1, CAMPUS_ROOM_ID: 9, COURSE_NAME: '[ MONDAY - 07:30 AM - 09:00 AM - ]' },
    { COURSE_CREATION_ID: 1, CAMPUS_ROOM_ID: 9, COURSE_NAME: '[ FRIDAY - 07:30 AM - 09:00 AM - ]' },
  ]);
  assert.equal(s.get('1:9').length, 2);
  const r = readRegistered({
    CourseDetails: [
      { COURSE_CREATION_ID: 524, SECTION_CREATION_ID: 12, IS_REGISTERED: 1 },
      { COURSE_CREATION_ID: 3715, SECTION_CREATION_ID: 0, IS_REGISTERED: 0 },
    ],
    ElectiveCourseDetails: [{ COURSE_CREATION_ID: 1174, SECTION_CREATION_ID: 552, IS_REGISTERED: 1 }],
    IS_CROSS_CAMPUS: 0,
  });
  assert.deepEqual([...r], [['524', '12'], ['1174', '552']]);
});

test('a swap that would clash with an untouched course waits instead of saving', () => {
  const plan = planSave([target('GERIZAL', ['S11'])], world({ cssecdvSlots: { S30C: 4 } , gerizalSlots: { S11: 3, S13: 0 } }), new Map());
  // S11 clashes with CSSECDV S30E (Tue 10:00) -> must wait.
  assert.equal(plan.changes.length, 0);
  assert.match(plan.waiting[0].reason, /clash/);
});

test('a swap with no clash plans exactly one change and keeps the rest', () => {
  const w = world();
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]); // move CSSECDV out of the way
  const plan = planSave([target('GERIZAL', ['S11'])], w);
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].toName, 'S11');
  assert.equal(plan.changes[0].fromName, 'S12');
  assert.deepEqual([...plan.expected], [['524', '11'], ['4041', '305']]);
});

test('already in the first choice: satisfied, nothing changes', () => {
  const plan = planSave([target('GERIZAL', ['S12', 'S13'])], world());
  assert.equal(plan.satisfied.length, 1);
  assert.equal(plan.satisfied[0].section, 'S12');
  assert.equal(plan.changes.length, 0);
});

test('any-of list: picks the first listed section that has a slot', () => {
  const w = world({ gerizalSlots: { S11: 0, S13: 5 } });
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]);
  const plan = planSave([target('GERIZAL', ['S11', 'S13'])], w);
  assert.equal(plan.changes[0].toName, 'S13');
});

test('a section the Course Finder did not show as open (e.g. restricted) is not used', () => {
  const w = world();
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]);
  const plan = planSave([target('GERIZAL', ['S11', 'S13'])], w, new Map([['GERIZAL', new Set(['S13'])]]));
  assert.equal(plan.changes[0].toName, 'S13');
  const none = planSave([target('GERIZAL', ['S11'])], w, new Map([['GERIZAL', new Set()]]));
  assert.equal(none.changes.length, 0);
});

test('no slot anywhere: waits, no change', () => {
  const plan = planSave([target('GERIZAL', ['S11'])], world({ gerizalSlots: { S11: 0, S13: 0 } }));
  assert.equal(plan.changes.length, 0);
  assert.match(plan.waiting[0].reason, /slot/);
});

test('dependent targets: neither works alone, so one combined save does both', () => {
  // GERIZAL S11 clashes with the current CSSECDV S30E, and CSSECDV S30C clashes
  // with the current GERIZAL S12. Together they fit.
  const w = world();
  w.schedules.set('4041:303', [{ day: 1, start: 450, end: 540 }]); // S30C = Mon 7:30, same as GERIZAL S12
  const plan = planSave([target('GERIZAL', ['S11']), target('CSSECDV', ['S30C'])], w);
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.changes.length, 2);
  assert.deepEqual([...plan.expected].sort(), [['4041', '303'], ['524', '11']]);
});

test('order dependence: the target that fits now goes first, the other waits for it', () => {
  // CSSECDV S30C fits now and frees Tuesday; GERIZAL S11 clashes until then.
  const w = world();
  const plan = planSave([target('GERIZAL', ['S11']), target('CSSECDV', ['S30C'])], w);
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].course, 'CSSECDV');
  assert.match(plan.waiting.find((x) => x.target.course === 'GERIZAL').reason, /waits/);
  // After that save, the next plan moves GERIZAL.
  const after = world();
  after.registered.set('4041', '303');
  after.grid[1].selected = '303';
  const next = planSave([target('GERIZAL', ['S11']), target('CSSECDV', ['S30C'])], after);
  assert.equal(next.satisfied.length, 1);
  assert.equal(next.changes.length, 1);
  assert.equal(next.changes[0].course, 'GERIZAL');
});

test('adding a course that is not enlisted yet', () => {
  const plan = planSave([target('NSCOM01', ['S40B'])], world());
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].fromId, null);
  assert.equal(plan.expected.get('3715'), '1400');
  assert.equal(plan.expected.size, 3);
});

test('a course not on the page waits with a reason', () => {
  const plan = planSave([target('GEWORLD', ['S11'])], world());
  assert.match(plan.waiting[0].reason, /isn't on your enlistment page's step 2 course list/);
  assert.equal(plan.waiting[0].blocked, true); // told to the owner once
});

test('the page not matching the saved enlistment stops everything', () => {
  const w = world();
  w.grid[1].checked = false; // CSSECDV enlisted, but unchecked on the page: a save would drop it
  assert.ok(planSave([target('GERIZAL', ['S11'])], w).problems.length);
  const w2 = world();
  w2.grid[2].checked = true; // NSCOM01 checked but not enlisted
  assert.ok(checkState(w2.grid, w2.registered).length);
  const empty = world();
  empty.registered = new Map();
  assert.match(checkState(empty.grid, empty.registered)[0], /no courses/);
  const noSched = world();
  noSched.schedules = null;
  assert.match(planSave([target('GERIZAL', ['S11'])], noSched).problems[0], /schedules/);
});

// ---------- The save guard ----------

const body = (list, extra = {}) =>
  JSON.stringify({
    COMMAND_TYPE: 'INSERT_UPDATE_STUDENT_ENLISTMENT',
    IS_FINAL_CONFIRM: 0,
    CourseSelectionList: list.map(([c, s]) => ({ COURSE_CREATION_ID: c, SECTION_CREATION_ID: s, STUDENT_ID: 1 })),
    CrossCampusEnlistmentList: [],
    ...extra,
  });
const expected = new Map([
  ['524', '11'],
  ['4041', '305'],
]);

test('guard passes the exact planned Save & Next', () => {
  assert.equal(checkSaveBody(body([['524', '11'], ['4041', '305']]), expected).ok, true);
  assert.equal(checkSaveBody(body([['4041', 305], [524, 11]]), expected).ok, true); // numbers, other order
});

test('guard refuses Final Submit in any form', () => {
  for (const f of [1, '1', true, null, undefined, '']) {
    const r = checkSaveBody(body([['524', '11'], ['4041', '305']], { IS_FINAL_CONFIRM: f }), expected);
    assert.equal(r.ok, false, `IS_FINAL_CONFIRM=${f}`);
  }
});

test('guard refuses a dropped course, a changed untouched course, or an extra course', () => {
  assert.match(checkSaveBody(body([['524', '11']]), expected).problems.join(), /DROPPED/);
  assert.equal(checkSaveBody(body([['524', '11'], ['4041', '303']]), expected).ok, false);
  assert.equal(checkSaveBody(body([['524', '11'], ['4041', '305'], ['3715', '1400']]), expected).ok, false);
  assert.equal(checkSaveBody(body([]), expected).ok, false);
  assert.equal(checkSaveBody(body([['524', '11'], ['524', '11'], ['4041', '305']]), expected).ok, false);
});

test('guard refuses odd requests', () => {
  assert.equal(checkSaveBody('not json', expected).ok, false);
  assert.equal(checkSaveBody(body([['524', '11'], ['4041', '305']], { COMMAND_TYPE: 'DELETE' }), expected).ok, false);
  assert.equal(
    checkSaveBody(body([['524', '11'], ['4041', '305']], { CrossCampusEnlistmentList: [{ x: 1 }] }), expected).ok,
    false,
  );
  assert.equal(checkSaveBody(JSON.stringify({ IS_FINAL_CONFIRM: 0, COMMAND_TYPE: 'INSERT_UPDATE_STUDENT_ENLISTMENT' }), expected).ok, false);
});

test('guard accepts the page\'s empty cross-campus placeholder, refuses a real one', () => {
  const zero = { STUDENT_ID: 0, COURSE_CREATION_ID: 0, SECTION_CREATION_ID: 0, ENROLLMENT_SEMESTER_ID: 0, CROSS_CAMPUS_NO: 0 };
  const list = [['524', '11'], ['4041', '305']];
  assert.equal(checkSaveBody(body(list, { CrossCampusEnlistmentList: [zero] }), expected).ok, true);
  assert.equal(
    checkSaveBody(body(list, { CrossCampusEnlistmentList: [{ ...zero, COURSE_CREATION_ID: 3715, SECTION_CREATION_ID: 1400 }] }), expected).ok,
    false,
  );
});

test('describeDiff names drops, changes and additions', () => {
  const lines = describeDiff(new Map([['a', '1'], ['b', '2']]), new Map([['b', '3'], ['c', '4']]));
  assert.deepEqual(lines, ['a: DROPPED (was section 1)', 'b: section 2 -> 3', 'c: added (section 4)']);
});

// ---------- Upgrades ----------

test('holding the first choice ends the target', () => {
  const plan = planSave([target('GERIZAL', ['S12', 'S11'])], world());
  assert.equal(plan.satisfied[0].section, 'S12');
  assert.equal(plan.changes.length, 0);
});

test('holding a lower choice: only sections above it are wanted, never below', () => {
  const w = world({ gerizalSlots: { S11: 3, S13: 9 } });
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]);
  // Holding S12 (2nd). S13 (3rd) has slots but is below: never taken. S11 (1st) is.
  const plan = planSave([target('GERIZAL', ['S11', 'S12', 'S13'])], w);
  assert.deepEqual(plan.trimmed.map((t) => [t.holding, t.sections]), [['S12', ['S11']]]);
  assert.equal(plan.changes[0].toName, 'S11');
  const noTop = planSave([target('GERIZAL', ['S11', 'S12', 'S13'])], world({ gerizalSlots: { S11: 0, S13: 9 } }));
  assert.equal(noTop.changes.length, 0);
  assert.match(noTop.waiting[0].reason, /holding S12; none of S11/);
});

// ---------- "Any of these" ----------

test('any of these: holding any listed section ends the target, even a lower one', () => {
  const w = world({ gerizalSlots: { S11: 3, S13: 9 } });
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]);
  const plan = planSave([{ ...target('GERIZAL', ['S11', 'S12', 'S13']), priority: 'any' }], w);
  assert.equal(plan.satisfied[0].section, 'S12'); // no upgrade to S11
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.trimmed.length, 0);
});

test('any of these: still picks in list order when not yet in one', () => {
  const w = world({ gerizalSlots: { S11: 3, S13: 9 } });
  w.schedules.set('4041:305', [{ day: 6, start: 600, end: 690 }]);
  const plan = planSave([{ ...target('GERIZAL', ['S13', 'S11']), priority: 'any' }], w);
  assert.equal(plan.changes[0].toName, 'S13');
});
