import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apiLimits, ApiTimeout, probeSession, setTimingLog } from '../src/courseFinder.js';
import { csvLine, timingLog, TIMING_COLUMNS } from '../src/timings.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const json = (ms) => ({ status: 200, url: '', type: 'application/json', text: '{}', ms });

/**
 * A stand-in for the Chrome tab. Each API request waits until the test answers
 * it with answer(n, result); cancelling one (as the real page does) answers it
 * with { aborted: 'cancelled' }.
 */
function fakePage() {
  const requests = [];
  const byId = new Map();
  return {
    requests,
    answer: (n, result) => requests[n].resolve(result),
    evaluate(_fn, args) {
      if (typeof args === 'number') {
        byId.get(args)?.resolve({ aborted: 'cancelled', ms: 999 });
        return Promise.resolve();
      }
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      const req = { args, resolve };
      requests.push(req);
      byId.set(args.id, req);
      return promise;
    },
  };
}

let records;
beforeEach(() => {
  records = [];
  setTimingLog((r) => records.push(r));
  Object.assign(apiLimits, { waitMs: 20, capMs: 1000, maxLate: 3, giveUpMs: 200 });
});
after(() => setTimingLog(null));

test('an answer in time is recorded with its time', async () => {
  const page = fakePage();
  const probe = probeSession(page);
  await tick();
  page.answer(0, json(123));
  assert.equal(await probe, true);
  assert.equal(records.length, 1);
  assert.deepEqual(
    { endpoint: records[0].endpoint, ms: records[0].ms, in_time: records[0].in_time, outcome: records[0].outcome },
    { endpoint: 'GetAllDropDownList', ms: 123, in_time: 'yes', outcome: 'ok' },
  );
});

test('a logged-out answer is recorded as logged_out', async () => {
  const page = fakePage();
  const probe = probeSession(page);
  await tick();
  page.answer(0, { status: 200, url: '', type: 'text/html', text: '<html>', ms: 50 });
  assert.equal(await probe, false);
  assert.equal(records[0].outcome, 'logged_out');
});

test('the bot stops waiting at the limit, and the late answer is still recorded', async () => {
  const page = fakePage();
  await assert.rejects(probeSession(page), (err) => err instanceof ApiTimeout);
  assert.equal(records.length, 0); // not finished yet
  page.answer(0, json(23_400));
  await tick();
  assert.equal(records.length, 1);
  assert.equal(records[0].in_time, 'no');
  assert.equal(records[0].outcome, 'ok');
  assert.equal(records[0].ms, 23_400);
});

test('a request at the cap is recorded as capped', async () => {
  const page = fakePage();
  await assert.rejects(probeSession(page), ApiTimeout);
  page.answer(0, { aborted: 'capped', ms: 120_000 });
  await tick();
  assert.equal(records[0].outcome, 'capped');
});

test('with too many late requests, the oldest is cancelled', async () => {
  const page = fakePage();
  for (let i = 0; i < 4; i += 1) await assert.rejects(probeSession(page), ApiTimeout);
  await tick();
  assert.deepEqual(records.map((r) => r.outcome), ['cancelled']);
  for (let i = 1; i < 4; i += 1) page.answer(i, json(30_000));
  await tick();
  assert.deepEqual(records.map((r) => r.outcome), ['cancelled', 'ok', 'ok', 'ok']);
});

test('a tab that never answers is given up on and recorded', async () => {
  const page = fakePage();
  await assert.rejects(probeSession(page), ApiTimeout);
  await tick(apiLimits.giveUpMs + 50);
  assert.equal(records[0].outcome, 'gave_up');
  page.answer(0, json(1)); // too late even for the log: not recorded twice
  await tick();
  assert.equal(records.length, 1);
});

test('csvLine quotes cells with commas, quotes or newlines', () => {
  assert.equal(csvLine(['a', 'b,c', 'say "hi"', null, 5]), 'a,"b,c","say ""hi""",,5\n');
});

test('timingLog writes a header once, then one line per request', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-timings-'));
  const file = path.join(dir, 'sub', 'timings.csv');
  const record = timingLog(file);
  record({ time: 't1', endpoint: 'GetCFData', course: 'GERIZAL', ms: 10, in_time: 'yes', outcome: 'ok' });
  await record({ time: 't2', endpoint: 'GetCFData', course: 'LCFILIA', ms: 20, in_time: 'no', outcome: 'capped' });
  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines[0], TIMING_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  assert.equal(lines[2], 't2,GetCFData,LCFILIA,,20,no,capped,');
  await fs.rm(dir, { recursive: true, force: true });
});
