import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Poller, TabQueue, LookupUnavailable } from '../src/poller.js';
import { ApiTimeout, SessionExpired } from '../src/courseFinder.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

function makePoller({ courses = [], fetchSections, probeSession = async () => true, ...rest } = {}) {
  const known = {};
  const watches = courses.map((course, i) => ({ id: `w${i}`, guildId: 'g', userId: 'u', course, section: null, notified: [] }));
  return new Poller({
    session: {
      getPage: async () => ({}),
      ensureOnSite: async () => {},
      setNeedsHuman: async () => {},
      ensureLoggedIn: async (probe) => ((await probe({})) ? { ok: true } : { ok: false, reason: 'needs a human' }),
    },
    store: { watchedCourses: () => courses, allWatches: () => watches, knownSections: () => known, dropWatches() {}, save() {} },
    intervalMs: 60_000,
    notify: { alerts: async () => {}, sessionProblem: async () => {}, sessionRecovered: async () => {} },
    api: { fetchSections, probeSession },
    searchGapMs: 0,
    ...rest,
  });
}

test('TabQueue: a running job finishes, then urgent jobs go before waiting normal ones', async () => {
  const q = new TabQueue();
  const order = [];
  const first = deferred();
  const jobs = [
    q.run(async () => { order.push('running'); await first.promise; }),
    q.run(async () => order.push('normal')),
    q.run(async () => order.push('urgent'), { urgent: true }),
  ];
  await tick();
  first.resolve();
  await Promise.all(jobs);
  assert.deepEqual(order, ['running', 'urgent', 'normal']);
});

test('TabQueue: a cancelled job that has not started never runs', async () => {
  const q = new TabQueue();
  const first = deferred();
  let ran = false;
  const busy = q.run(() => first.promise);
  const job = q.add(async () => { ran = true; });
  assert.equal(job.cancel(), true);
  first.resolve();
  await busy;
  await tick();
  assert.equal(ran, false);
});

test('a command during a check round waits for one search, not the whole round', async () => {
  const order = [];
  const aStarted = deferred();
  const aDone = deferred();
  const poller = makePoller({
    courses: ['A', 'B', 'C'],
    fetchSections: async (_page, course) => {
      order.push(course);
      if (course === 'A') {
        aStarted.resolve();
        await aDone.promise;
      }
      return [];
    },
  });
  poller.start();
  await aStarted.promise;
  const command = poller.sectionsFor('X');
  aDone.resolve();
  await command;
  await tick(20);
  poller.stop();
  assert.deepEqual(order, ['A', 'X', 'B', 'C']);
});

test('while a human must log in, commands answer at once without searching', async () => {
  let searched = false;
  const poller = makePoller({ fetchSections: async () => { searched = true; return []; } });
  poller.status.needsHuman = 'Google wants the password again.';
  await assert.rejects(poller.sectionsFor('X'), (err) => err instanceof LookupUnavailable && err.reason === 'needsHuman');
  assert.equal(searched, false);
});

test('a hung search gives up at the time limit, and a command behind it never runs', async () => {
  const calls = [];
  const poller = makePoller({
    commandTimeLimitMs: 50,
    fetchSections: (_page, course) => {
      calls.push(course);
      return new Promise(() => {}); // never answers
    },
  });
  const first = poller.sectionsFor('A');
  const second = poller.sectionsFor('B');
  await assert.rejects(first, (err) => err instanceof LookupUnavailable && err.reason === 'slow');
  await assert.rejects(second, (err) => err instanceof LookupUnavailable && err.reason === 'slow');
  assert.deepEqual(calls, ['A']);
});

test('a command that finds the session expired says the bot is logging back in', async () => {
  const poller = makePoller({ fetchSections: async () => { throw new SessionExpired('test'); } });
  await assert.rejects(poller.sectionsFor('X'), (err) => err instanceof LookupUnavailable && err.reason === 'relogging');
});

test('a slow probe fails the round without telling the owner to log in', async () => {
  let ownerTold = false;
  const poller = makePoller({
    fetchSections: async () => [],
    probeSession: async () => { throw new ApiTimeout('/CourseFinder/GetAllDropDownList/'); },
  });
  poller.notify.sessionProblem = async () => { ownerTold = true; };
  poller.start();
  await tick(20);
  poller.stop();
  assert.equal(ownerTold, false);
  assert.equal(poller.status.needsHuman, null);
  assert.equal(poller.status.lastRoundOk, false);
});

test('after a 401, the next login check reloads the page, tests the sections endpoint, and retries with backoff', async () => {
  const checks = [];
  let searches = 0;
  const poller = makePoller({
    courses: ['A'],
    reloginBackoffMs: [10, 10],
    fetchSections: async () => {
      searches += 1;
      if (searches === 1) throw new SessionExpired('GetCFData returned 401');
      return [];
    },
    probeSession: async (_page, opts) => {
      checks.at(-1).deep = opts.deep;
      return true;
    },
  });
  const ensure = poller.session.ensureLoggedIn;
  poller.session.ensureLoggedIn = (probe, opts = {}) => {
    checks.push({ full: Boolean(opts.full) });
    if (opts.full) return probe({}).then((ok) => ({ ok })); // a full check skips the first probe
    return ensure(probe, opts);
  };
  poller.start();
  await tick(60); // round 1 (401), 10ms backoff, round 2
  poller.stop();
  assert.deepEqual(checks.slice(0, 2), [
    { full: false, deep: false },
    { full: true, deep: true },
  ]);
  assert.equal(searches, 2);
  assert.equal(poller.fullCheckNeeded, false);
  assert.equal(poller.status.lastRoundOk, true);
});

test('logged-out rounds in a row back off, then return to the normal pace', async () => {
  let rounds = 0;
  const poller = makePoller({
    courses: ['A'],
    intervalMs: 10_000,
    reloginBackoffMs: [10, 30],
    fetchSections: async () => {
      rounds += 1;
      throw new SessionExpired('401');
    },
  });
  poller.start();
  await tick(150); // enough for rounds at 0, +10ms and +30ms, not for the 10s normal pause
  poller.stop();
  assert.equal(rounds, 3);
  assert.equal(poller.expiredStreak, 3);
});

/** A poller whose login check returns (or throws) whatever `check(n)` gives for the nth check. */
function loginPoller(check) {
  const events = [];
  let n = 0;
  const poller = makePoller({
    courses: ['A'],
    reloginBackoffMs: [5, 5],
    intervalMs: 5,
    loginFailuresBeforePing: 3,
    fetchSections: async () => [],
  });
  poller.intervalMs = 5;
  poller.session.ensureLoggedIn = async () => check(++n);
  poller.session.setNeedsHuman = async (v) => { events.push(v ? 'show' : 'hide'); };
  poller.notify.sessionProblem = async (reason) => { events.push(`ping: ${reason}`); };
  poller.notify.sessionRecovered = async () => { events.push('recovered'); };
  return { poller, events, checks: () => n };
}

test('a browser problem retries quietly and pings (window first) only after it repeats', async () => {
  const { poller, events, checks } = loginPoller((n) => {
    if (n <= 3) throw new Error('Could not reach Chrome on port 9333');
    return { ok: true };
  });
  poller.start();
  while (checks() < 2) await tick(1);
  assert.deepEqual(events, []); // two failures: nobody told yet
  while (checks() < 4) await tick(1);
  await tick(5);
  poller.stop();
  assert.deepEqual(events, ['show', 'ping: Browser problem: Could not reach Chrome on port 9333', 'hide', 'recovered']);
  assert.equal(poller.status.needsHuman, null);
  assert.equal(poller.loginFailures, 0);
});

test('a failure only a person can fix pings right away, and only once', async () => {
  const { poller, events, checks } = loginPoller(() => ({ ok: false, human: true, reason: 'Google wants the password again.' }));
  poller.start();
  while (checks() < 3) await tick(1);
  poller.stop();
  assert.deepEqual(events, ['show', 'ping: Google wants the password again.']);
  assert.equal(poller.status.needsHuman, 'Google wants the password again.');
});

test('failed login checks back off like logged-out rounds', async () => {
  const { poller, checks } = loginPoller(() => ({ ok: false, reason: 'Still on the login page after trying Google.' }));
  poller.intervalMs = 10_000;
  poller.start();
  await tick(100); // checks at 0, +5ms, +5ms; then the 10s normal pause
  poller.stop();
  assert.equal(checks(), 3);
});

test('while the bot is retrying a failed login, commands say it is logging back in', async () => {
  let searched = false;
  const poller = makePoller({ fetchSections: async () => { searched = true; return []; } });
  poller.loginFailures = 1;
  await assert.rejects(poller.sectionsFor('X'), (err) => err instanceof LookupUnavailable && err.reason === 'relogging');
  assert.equal(searched, false);
});

/** Counts login checks and searches; every check passes. */
function countingPoller({ courses = ['A', 'B'], fetchSections = async () => [], ...rest } = {}) {
  const counts = { checks: 0, searches: [] };
  const poller = makePoller({
    courses,
    fetchSections: async (page, course) => {
      counts.searches.push(course);
      return fetchSections(page, course);
    },
    ...rest,
  });
  const ensure = poller.session.ensureLoggedIn;
  poller.session.ensureLoggedIn = (probe, opts) => {
    counts.checks += 1;
    return ensure(probe, opts);
  };
  poller.intervalMs = 5;
  return { poller, counts };
}

test('once the session works, rounds search straight away without a separate login check', async () => {
  const { poller, counts } = countingPoller();
  poller.start();
  while (counts.searches.length < 6) await tick(1); // three rounds
  poller.stop();
  assert.equal(counts.checks, 1); // only the first round after startup
  assert.equal(poller.status.lastRoundOk, true);
});

test('with nothing watched, every round still runs the login check to keep the session alive', async () => {
  const { poller, counts } = countingPoller({ courses: [] });
  poller.start();
  while (counts.checks < 3) await tick(1);
  poller.stop();
  assert.equal(counts.searches.length, 0);
});

test('a slow search skips only that course, and does not bring the login check back', async () => {
  let ownerTold = false;
  const { poller, counts } = countingPoller({
    courses: ['A', 'B', 'C'],
    fetchSections: async (_page, course) => {
      if (course === 'A') throw new ApiTimeout('/CourseFinder/GetCFData/');
      return [];
    },
  });
  poller.notify.sessionProblem = async () => { ownerTold = true; };
  poller.start();
  while (counts.searches.length < 6) await tick(1); // two rounds
  poller.stop();
  assert.deepEqual(counts.searches.slice(0, 6), ['A', 'B', 'C', 'A', 'B', 'C']);
  assert.equal(counts.checks, 1);
  assert.equal(poller.status.lastRoundOk, false);
  assert.equal(ownerTold, false);
});

test('a search refused as logged out brings back the full login check on the next round', async () => {
  let refused = false;
  const fullChecks = [];
  const { poller, counts } = countingPoller({
    courses: ['A'],
    reloginBackoffMs: [5, 5],
    fetchSections: async () => {
      if (counts.searches.length === 2 && !refused) {
        refused = true;
        throw new SessionExpired('GetCFData returned 401');
      }
      return [];
    },
  });
  const ensure = poller.session.ensureLoggedIn;
  poller.session.ensureLoggedIn = (probe, opts = {}) => {
    fullChecks.push(Boolean(opts.full));
    return ensure(probe, opts);
  };
  poller.start();
  while (counts.searches.length < 4) await tick(1);
  poller.stop();
  // Round 1: check + search. Round 2: search only, refused. Round 3: full check + search.
  assert.deepEqual(fullChecks, [false, true]);
  assert.equal(poller.fullCheckNeeded, false);
});

test('if the tab cannot get to the site, the next round runs the login check', async () => {
  const { poller, counts } = countingPoller({ courses: ['A'] });
  let siteVisits = 0;
  poller.session.ensureOnSite = async () => {
    siteVisits += 1;
    if (siteVisits === 1) throw new Error('Could not reach Chrome on port 9333');
  };
  poller.start();
  while (counts.checks < 2 || counts.searches.length < 2) await tick(1);
  poller.stop();
  // Round 1: check + search. Round 2: Chrome trouble, no search. Round 3: check again + search.
  assert.equal(counts.checks, 2);
  assert.equal(counts.searches.length, 2);
});
