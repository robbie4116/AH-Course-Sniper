import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, timeRange, meetingLines, compactSchedule, plural, modality } from '../src/format.js';

const raw = '[ THURSDAY - 02:30 PM - 04:00 PM   : Room - L110 ] | [ MONDAY - 02:30 PM - 04:00 PM   : Online ]';

test('schedule is split into meetings, sorted Mon to Sun', () => {
  assert.deepEqual(parseSchedule(raw), [
    { day: 'Mon', start: '02:30 PM', end: '04:00 PM', room: 'Online' },
    { day: 'Thu', start: '02:30 PM', end: '04:00 PM', room: 'L110' },
  ]);
});

test('unexpected schedule text is kept as is', () => {
  assert.deepEqual(parseSchedule('TBA'), [{ raw: 'TBA' }]);
  assert.deepEqual(parseSchedule(null), []);
});

test('time ranges drop leading zeros and repeat AM/PM only when it changes', () => {
  assert.equal(timeRange('02:30 PM', '04:00 PM'), '2:30–4:00 PM');
  assert.equal(timeRange('11:00 AM', '12:30 PM'), '11:00 AM–12:30 PM');
});

test('one line per meeting, and a compact form that merges days', () => {
  const meetings = parseSchedule(raw);
  assert.deepEqual(meetingLines(meetings), ['Mon 2:30–4:00 PM · Online', 'Thu 2:30–4:00 PM · L110']);
  assert.equal(compactSchedule(meetings), 'Mon/Thu 2:30–4:00 PM');
});

test('plural', () => {
  assert.equal(plural(1, 'slot'), '1 slot');
  assert.equal(plural(3, 'watch', 'watches'), '3 watches');
});

test('mode: online, face-to-face, hybrid, or unknown', () => {
  const m = (room) => ({ day: 'Mon', start: '01:00 PM', end: '02:00 PM', room });
  assert.equal(modality([m('Online'), m('Online')]), 'Online');
  assert.equal(modality([m('L110'), m('J210')]), 'F2F');
  assert.equal(modality([m('Online'), m('L110')]), 'Hybrid');
  assert.equal(modality([]), null);
  assert.equal(modality([{ raw: 'TBA' }]), null);
});

test('a meeting with no room is still read, and shown as "Room not listed"', () => {
  for (const raw of [
    '[ THURSDAY - 02:30 PM - 04:00 PM   : Room - L110 ] | [ MONDAY - 02:30 PM - 04:00 PM ]',
    '[ THURSDAY - 02:30 PM - 04:00 PM   : Room - L110 ] | [ MONDAY - 02:30 PM - 04:00 PM   : ]',
  ]) {
    const meetings = parseSchedule(raw);
    assert.deepEqual(meetings, [
      { day: 'Mon', start: '02:30 PM', end: '04:00 PM', room: '' },
      { day: 'Thu', start: '02:30 PM', end: '04:00 PM', room: 'L110' },
    ]);
    assert.deepEqual(meetingLines(meetings), ['Mon 2:30–4:00 PM · Room not listed', 'Thu 2:30–4:00 PM · L110']);
    assert.equal(compactSchedule(meetings), 'Mon/Thu 2:30–4:00 PM');
    assert.equal(modality(meetings), 'F2F'); // only the known room counts
  }
});
