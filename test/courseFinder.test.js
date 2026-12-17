import { test } from 'node:test';
import assert from 'node:assert/strict';
import { courseCodeOf, parseSections, openSlots, isRestricted } from '../src/courseFinder.js';

// Shape copied from a real GetCFData response (names trimmed).
const rows = [
  {
    COURSE_CREATION_ID: 524,
    SECTION_CREATION_ID: 481,
    SECTION_NAME: 'M02',
    CAPACITY: 40,
    UPDATED_CAPACITY: 0,
    SUBJECT_TYPE: 'Lecture',
    MAIN_TEACHER: 'Teacher A',
    SCHEDULE: '[ FRIDAY - 11:00 AM - 12:30 PM   : Online ] | [ TUESDAY - 11:00 AM - 12:30 PM   : Room - L330 ]',
    ENLISTED: 40,
    BATCH_CREATION_ID: 0,
  },
  {
    SECTION_CREATION_ID: 2096,
    SECTION_NAME: 'B92',
    CAPACITY: 28,
    SUBJECT_TYPE: 'Lecture',
    SCHEDULE: null,
    ENLISTED: 22,
    BATCH_CREATION_ID: 0,
  },
];

test('course code comes from the part before " - "', () => {
  assert.equal(courseCodeOf('GERIZAL - ANG BUHAY AT MGA AKDA NI RIZAL'), 'GERIZAL');
  assert.equal(courseCodeOf('SH-PHYSICS - PHYSICAL SCIENCE'), 'SH-PHYSICS');
});

test('parses sections and open slots like the site does', () => {
  const [full, open] = parseSections(rows, 'GERIZAL');
  assert.equal(full.key, '481');
  assert.equal(full.section, 'M02');
  assert.equal(full.capacity, 40);
  assert.equal(full.enrolled, 40);
  assert.equal(openSlots(full), 0);
  assert.deepEqual(full.meetings, [
    { day: 'Tue', start: '11:00 AM', end: '12:30 PM', room: 'L330' },
    { day: 'Fri', start: '11:00 AM', end: '12:30 PM', room: 'Online' },
  ]);
  assert.equal(openSlots(open), 6);
  assert.deepEqual(open.meetings, []);
});

test('over-enrolled sections count as 0 open, not negative', () => {
  assert.equal(openSlots({ capacity: 20, enrolled: 23 }), 0);
});

test('teacher names join main and additional teacher, dropping blanks', () => {
  const [a, b] = parseSections(
    [
      { SECTION_CREATION_ID: 1, SECTION_NAME: 'A', MAIN_TEACHER: 'Ma. Florina  Orillos-Juan', ADDITIONAL_TEACHER: 'Second Person', CAPACITY: 1, ENLISTED: 1 },
      { SECTION_CREATION_ID: 2, SECTION_NAME: 'B', MAIN_TEACHER: null, ADDITIONAL_TEACHER: null, CAPACITY: 1, ENLISTED: 1 },
    ],
    'X',
  );
  assert.equal(a.teacher, 'Ma. Florina Orillos-Juan, Second Person');
  assert.equal(b.teacher, '');
});

test('parseSections keeps the remark, and isRestricted reads it', () => {
  const [a, b, c] = parseSections(
    [
      { SECTION_CREATION_ID: 1, SECTION_NAME: 'A', CAPACITY: 1, ENLISTED: 0, SECTION_REMARK: ' RESTRICTED ' },
      { SECTION_CREATION_ID: 2, SECTION_NAME: 'B', CAPACITY: 1, ENLISTED: 0, SECTION_REMARK: 'English section.' },
      { SECTION_CREATION_ID: 3, SECTION_NAME: 'C', CAPACITY: 1, ENLISTED: 0, SECTION_REMARK: null },
    ],
    'X',
  );
  assert.equal(a.remark, 'RESTRICTED');
  assert.equal(c.remark, '');
  assert.deepEqual([a, b, c].map(isRestricted), [true, false, false]);
});
