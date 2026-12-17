import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

function tempFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahbot-'));
  const file = path.join(dir, 'state.json');
  if (contents) fs.writeFileSync(file, JSON.stringify(contents));
  return file;
}

test('the 10-watch cap counts a person across all servers', () => {
  const store = new Store(tempFile());
  for (let i = 0; i < 6; i++) store.addWatch({ guildId: 'g1', userId: 'u1', course: `C${i}XX`, section: null, max: 10 });
  for (let i = 0; i < 4; i++) store.addWatch({ guildId: 'g2', userId: 'u1', course: `D${i}XX`, section: null, max: 10 });
  const { error } = store.addWatch({ guildId: 'g2', userId: 'u1', course: 'EXTRA', section: null, max: 10 });
  assert.match(error, /limit/);
  assert.equal(store.watchesIn('g1', 'u1').length, 6);
  assert.equal(store.watchesOfUser('u1').length, 10);
});

test('the same watch is a duplicate in one server but allowed in another', () => {
  const store = new Store(tempFile());
  const add = (guildId) => store.addWatch({ guildId, userId: 'u1', course: 'GERIZAL', section: 'S11', max: 10 });
  assert.ok(add('g1').watch);
  assert.match(add('g1').error, /already/);
  assert.ok(add('g2').watch);
});

test('each server has its own channel; removing a server drops its watches', () => {
  const store = new Store(tempFile());
  store.setChannel('g1', 'c1');
  store.setChannel('g2', 'c2');
  store.addWatch({ guildId: 'g2', userId: 'u1', course: 'GERIZAL', section: null, max: 10 });
  store.removeGuild('g2');
  assert.equal(store.channelFor('g1'), 'c1');
  assert.equal(store.channelFor('g2'), null);
  assert.equal(store.allWatches().length, 0);
});

test('old single-server data moves under the home server', () => {
  const file = tempFile({ channelId: 'c1', watches: [{ id: 'a', userId: 'u1', course: 'GERIZAL', section: null, notified: [] }] });
  const store = new Store(file, 'home');
  assert.equal(store.channelFor('home'), 'c1');
  assert.equal(store.watchesIn('home', 'u1').length, 1);
});

test('auto-enlist targets: one per course, start in dry mode, and are checked each round', () => {
  const file = tempFile();
  const store = new Store(file);
  assert.equal(store.autoEnlist().mode, 'dry');
  assert.equal(store.setAutoEnlistTarget('GERIZAL', ['S11']), 'added');
  assert.equal(store.setAutoEnlistTarget('GERIZAL', ['S11', 'S13']), 'updated');
  assert.equal(store.autoEnlist().targets.length, 1);
  assert.deepEqual(store.watchedCourses(), ['GERIZAL']);
  store.setAutoEnlistPaused('because');
  const reloaded = new Store(file);
  assert.deepEqual(reloaded.autoEnlist().targets[0].sections, ['S11', 'S13']);
  assert.equal(reloaded.autoEnlist().paused.reason, 'because');
  assert.ok(reloaded.removeAutoEnlistTarget(reloaded.autoEnlist().targets[0].id));
  assert.deepEqual(reloaded.watchedCourses(), []);
});

test('an older state file without auto-enlist loads with it off', () => {
  const store = new Store(tempFile({ channels: {}, watches: [] }));
  assert.deepEqual(store.autoEnlist(), { mode: 'dry', paused: null, targets: [] });
});

test('auto-enlist priority: best by default, kept when sections are trimmed, replaced when given', () => {
  const store = new Store(tempFile());
  store.setAutoEnlistTarget('GERIZAL', ['S11', 'S13']);
  assert.equal(store.autoEnlist().targets[0].priority, 'best');
  store.setAutoEnlistTarget('GERIZAL', ['S11', 'S13'], 'any');
  store.setAutoEnlistTarget('GERIZAL', ['S11']); // a trim: no priority given
  assert.equal(store.autoEnlist().targets[0].priority, 'any');
  store.setAutoEnlistTarget('GERIZAL', ['S11'], 'best');
  assert.equal(store.autoEnlist().targets[0].priority, 'best');
});
