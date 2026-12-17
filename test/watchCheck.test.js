import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkWatchTarget } from '../src/watchCheck.js';

const sec = (key, section, enrolled, capacity = 20) => ({ key, course: 'LCFILIA', section, capacity, enrolled });
const sections = [sec('1', 'Z14', 20), sec('2', 'N90A', 3, 45), sec('3', 'Y04', 20)];

test('a section that does not exist is rejected, listing the real ones', () => {
  const { error } = checkWatchTarget('LCFILIA', sections, 'S99');
  assert.match(error, /no section \*\*S99\*\*/);
  assert.match(error, /N90A, Y04, Z14/);
});

test('a course with no sections is rejected', () => {
  assert.match(checkWatchTarget('LCFILIA', [], null).error, /no sections/);
});

test('a full section is accepted with nothing open now', () => {
  const result = checkWatchTarget('LCFILIA', sections, 'Z14');
  assert.equal(result.section, 'Z14');
  assert.deepEqual(result.open, []);
  assert.deepEqual(result.matching.map((s) => s.key), ['1']);
});

test('a section open right now is reported, using the site spelling', () => {
  const result = checkWatchTarget('LCFILIA', sections, 'n90a');
  assert.equal(result.section, 'N90A');
  assert.deepEqual(result.open.map((s) => s.key), ['2']);
});

test('"any section" lists every open section', () => {
  const result = checkWatchTarget('LCFILIA', sections, null);
  assert.equal(result.section, null);
  assert.deepEqual(result.open.map((s) => s.section), ['N90A']);
});
