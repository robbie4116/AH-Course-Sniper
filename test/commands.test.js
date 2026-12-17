import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestCourses } from '../src/commands.js';

const codes = ['GERIZAL', 'CSSECDV', 'CSARCH2', 'LCFILIA', 'ITCS', 'CSSECDV', 'DISCS'];

test('codes starting with what was typed come first, then ones containing it', () => {
  assert.deepEqual(suggestCourses('cs', codes), ['CSARCH2', 'CSSECDV', 'DISCS', 'ITCS']);
});

test('spaces and case are ignored, duplicates removed', () => {
  assert.deepEqual(suggestCourses(' cs sec ', codes), ['CSSECDV']);
});

test('nothing typed lists everything in name order, up to the limit', () => {
  assert.deepEqual(suggestCourses('', codes, 3), ['CSARCH2', 'CSSECDV', 'DISCS']);
  const many = Array.from({ length: 2500 }, (_, i) => `C${String(i).padStart(4, '0')}`);
  assert.equal(suggestCourses('C', many).length, 25);
});

import { parseSectionList } from '../src/commands.js';

test('parseSectionList keeps the order, drops repeats, refuses junk', () => {
  assert.deepEqual(parseSectionList('S11, s13 S15'), ['S11', 'S13', 'S15']);
  assert.deepEqual(parseSectionList('S11,S11'), ['S11']);
  assert.equal(parseSectionList(''), null);
  assert.equal(parseSectionList('S11 & drop table'), null);
});

import { commands } from '../src/commands.js';

test('every command the bot handles is in the registered list', () => {
  const names = commands.map((c) => c.name);
  for (const n of ['setup', 'watch', 'unwatch', 'mywatches', 'sections', 'status', 'help', 'browser', 'preview', 'autoenlist']) {
    assert.ok(names.includes(n), `missing /${n}`);
  }
  const auto = commands.find((c) => c.name === 'autoenlist');
  assert.deepEqual(auto.options.map((o) => o.name), ['add', 'remove', 'list', 'mode', 'test', 'resume']);
  const add = auto.options.find((o) => o.name === 'add');
  const priority = add.options.find((o) => o.name === 'priority');
  assert.equal(priority.required, false);
  assert.deepEqual(priority.choices.map((c) => c.value), ['best', 'any']);
});
