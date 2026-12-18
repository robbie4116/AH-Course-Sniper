// The check loop: every round, search the auto-enlist target courses first
// (then run auto-enlist), then every other watched course, then tell
// watchers about sections that went from full to open.

import { ApiTimeout, fetchSections, openSlots, probeSession, SessionExpired, isRestricted } from './courseFinder.js';
import { clearNewOnceOpen, forgetUnwatched, isNewSection, trackSections } from './sectionChanges.js';
import { sleep } from './browser.js';
import { log } from './log.js';

/** Does a section match what the person typed ("S11", a class number, or null for any)? */
export function matchesSection(section, wanted) {
  if (!wanted) return true;
  const w = wanted.trim().toUpperCase();
  return section.section?.toUpperCase() === w || String(section.classNbr ?? '').toUpperCase() === w;
}

/**
 * What a watch's `notified` list stores for an open section: its key, plus
 * "#r" while it's restricted. So when a restriction is lifted, the key changes
 * and watchers are pinged again.
 */
export const alertKey = (s) => (isRestricted(s) ? `${s.key}#r` : s.key);

/**
 * Decide who to ping. Updates each watch's `notified` list in place.
 * A watch is pinged once when a matching section opens, and again only after
 * that section fills back up and opens again. A restricted section pings
 * too (the card says so), and pings again if the restriction is lifted. A
 * section that becomes restricted after a ping doesn't ping again.
 *
 * @param {Array<object>} watches
 * @param {Map<string, Array<object>>} sectionsByCourse  courses that failed to load are absent
 * @param {object} [known]  sections seen before, per course (see sectionChanges.js); marks new sections
 * @returns {{ alerts: Array<{ guildId: string, section: object, userIds: string[], lifted: boolean, isNew: boolean }>, changed: boolean }}
 *   one alert per server per section, listing that server's watchers
 *   (two if some were told it was restricted and others hear of it first now)
 */
export function planAlerts(watches, sectionsByCourse, known = {}) {
  const alerts = new Map(); // `${guildId}|${alertKey}|${lifted}` -> alert
  let changed = false;

  for (const watch of watches) {
    const sections = sectionsByCourse.get(watch.course);
    if (!sections) continue; // no fresh data: leave this watch as it is

    const open = sections.filter((s) => matchesSection(s, watch.section) && openSlots(s) > 0);
    const openKeys = open.map(alertKey);
    const before = new Set(watch.notified);

    for (const s of open) {
      const key = alertKey(s);
      if (before.has(key)) continue;
      if (isRestricted(s) && before.has(s.key)) continue; // pinged while unrestricted: no news
      const lifted = !isRestricted(s) && before.has(`${s.key}#r`);
      const id = `${watch.guildId}|${key}|${lifted}`;
      if (!alerts.has(id)) alerts.set(id, { guildId: watch.guildId, section: s, userIds: new Set(), lifted, isNew: isNewSection(known, s) });
      alerts.get(id).userIds.add(watch.userId);
    }

    if (openKeys.length !== before.size || openKeys.some((k) => !before.has(k))) {
      watch.notified = openKeys;
      changed = true;
    }
  }

  return {
    alerts: [...alerts.values()].map((a) => ({ ...a, userIds: [...a.userIds] })),
    changed,
  };
}

/**
 * Runs jobs on the bot's one Chrome tab, one at a time. Urgent jobs (people's
 * commands) go before waiting normal jobs (the check round's searches). A job
 * that is already running always finishes first.
 */
export class TabQueue {
  #busy = false;
  #urgent = [];
  #normal = [];

  /**
   * @param {() => Promise<any>} fn
   * @param {{ urgent?: boolean }} [opts]
   * @returns {{ result: Promise<any>, cancel: () => boolean }}
   *   cancel() drops the job if it hasn't started; returns true if it was dropped.
   */
  add(fn, { urgent = false } = {}) {
    const line = urgent ? this.#urgent : this.#normal;
    let job;
    const result = new Promise((resolve, reject) => {
      job = { fn, resolve, reject };
    });
    line.push(job);
    this.#next();
    const cancel = () => {
      const i = line.indexOf(job);
      if (i < 0) return false;
      line.splice(i, 1);
      return true;
    };
    return { result, cancel };
  }

  run(fn, opts) {
    return this.add(fn, opts).result;
  }

  #next() {
    if (this.#busy) return;
    const job = this.#urgent.shift() ?? this.#normal.shift();
    if (!job) return;
    this.#busy = true;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        this.#busy = false;
        this.#next();
      });
  }
}

/**
 * A command could not look anything up right now. `reason` is one of:
 * 'needsHuman' (the owner must log in), 'relogging' (the bot is logging back
 * in by itself), 'slow' (Archers Hub took too long).
 */
export class LookupUnavailable extends Error {
  constructor(reason, detail) {
    super(detail);
    this.name = 'LookupUnavailable';
    this.reason = reason;
  }
}

/** A round could not get a working session; the next round retries. */
export class LoginFailed extends Error {
  constructor(reason) {
    super(`Not logged in to Archers Hub: ${reason}`);
    this.name = 'LoginFailed';
  }
}

const COMMAND_TIME_LIMIT_MS = 45_000;
// Failed login checks in a row before the owner is pinged, unless the failure
// is one only a person can fix (then right away). With the retry backoff
// below, that is a problem that lasts a few minutes.
const LOGIN_FAILURES_BEFORE_PING = 3;
const RELOGIN_BACKOFF_MS = [5_000, 30_000]; // pauses after the 1st and 2nd logged-out round in a row
const WAKE_MIN_GAP_MS = 30_000; // a command's 401 starts a round early at most this often

export class Poller {
  /**
   * @param {object} deps
   * @param {import('./browser.js').BrowserSession} deps.session
   * @param {import('./store.js').Store} deps.store
   * @param {number} deps.intervalMs
   * @param {object} deps.notify  { alerts(list), sessionProblem(reason), sessionRecovered() }
   * @param {object} [deps.api]  { fetchSections, probeSession }; replaceable in tests
   * @param {number} [deps.commandTimeLimitMs]
   * @param {number} [deps.searchGapMs]  base pause between a round's searches
   * @param {number[]} [deps.reloginBackoffMs]  pauses after the 1st, 2nd… logged-out round in a row
   * @param {number} [deps.loginFailuresBeforePing]
   * @param {() => string[]} [deps.targetCourses]  courses to search first each round (auto-enlist targets)
   * @param {(sectionsByCourse: Map) => Promise<void>} [deps.afterTargets]  runs as soon as the target
   *   courses are searched, before the other courses (auto-enlist); gets only the target courses' sections
   */
  constructor({
    session,
    store,
    intervalMs,
    notify,
    api = { fetchSections, probeSession },
    commandTimeLimitMs = COMMAND_TIME_LIMIT_MS,
    searchGapMs = 1500,
    reloginBackoffMs = RELOGIN_BACKOFF_MS,
    loginFailuresBeforePing = LOGIN_FAILURES_BEFORE_PING,
    targetCourses = () => [],
    afterTargets = null,
  }) {
    this.targetCourses = targetCourses;
    this.afterTargets = afterTargets;
    this.reloginBackoffMs = reloginBackoffMs;
    this.loginFailuresBeforePing = loginFailuresBeforePing;
    this.loginFailures = 0; // failed login checks in a row
    this.session = session;
    this.store = store;
    this.intervalMs = intervalMs;
    this.notify = notify;
    this.api = api;
    this.commandTimeLimitMs = commandTimeLimitMs;
    this.searchGapMs = searchGapMs;
    this.running = false;
    this.tab = new TabQueue();
    this.relogging = false; // true while the bot is logging back in by itself
    this.fullCheckNeeded = false; // a search got 401: next login check loads the real page
    this.sessionConfirmed = false; // the last login check passed and no search was refused since
    this.expiredStreak = 0; // rounds in a row that ended logged out, for the retry backoff
    this.roundStartedAt = 0;
    this.wakeUp = null; // ends the pause between rounds early
    this.status = {
      lastRoundAt: null,
      lastRoundOk: null,
      loggedIn: null,
      needsHuman: null, // reason string while a human must log in
      lastError: null,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#loop();
  }

  stop() {
    this.running = false;
    this.wakeUp?.();
  }

  /**
   * Live sections for one course (used by /watch and /sections). Goes ahead of
   * the check round's remaining searches, so it waits for at most one search.
   * Throws LookupUnavailable straight away while the bot is logged out, and
   * after the time limit if Archers Hub is slow.
   */
  async sectionsFor(course) {
    if (this.status.needsHuman) {
      throw new LookupUnavailable('needsHuman', `Not logged in to Archers Hub: ${this.status.needsHuman}`);
    }
    if (this.relogging || this.loginFailures > 0) {
      throw new LookupUnavailable('relogging', 'The bot is logging back in to Archers Hub.');
    }

    const job = this.tab.add(
      async () => {
        // Logging in is the round's job; a command never waits through it.
        if (this.relogging) throw new LookupUnavailable('relogging', 'The bot is logging back in to Archers Hub.');
        try {
          return await this.api.fetchSections(await this.session.getPage(), course);
        } catch (err) {
          if (err instanceof SessionExpired) {
            this.fullCheckNeeded = true;
            // Start a round now to log back in, unless one started very recently.
            if (Date.now() - this.roundStartedAt > WAKE_MIN_GAP_MS) this.#wake();
            throw new LookupUnavailable('relogging', err.message);
          }
          if (err instanceof ApiTimeout) throw new LookupUnavailable('slow', err.message);
          throw err;
        }
      },
      { urgent: true },
    );

    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        job.cancel(); // if it hasn't started, don't run it at all
        reject(new LookupUnavailable('slow', `No answer within ${this.commandTimeLimitMs / 1000}s.`));
      }, this.commandTimeLimitMs);
    });
    // If the time limit wins, the job may still fail later; that's expected, not an error.
    job.result.catch(() => {});
    try {
      return await Promise.race([job.result, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #loop() {
    while (this.running) {
      let loggedOut = false;
      await this.#round().catch((err) => {
        loggedOut = err instanceof SessionExpired || err instanceof LoginFailed;
        this.status.lastRoundOk = false;
        this.status.lastError = err.message;
        log.error('Check round failed:', err.message);
      });
      if (!this.running) break;
      this.expiredStreak = loggedOut ? this.expiredStreak + 1 : 0;
      await this.#nap(this.#pauseAfterRound());
    }
  }

  /**
   * Logged out, or the login check failed: try again in 5s, then 30s, then at the normal pace,
   * so a login problem the bot can't see can never make it hammer the site.
   */
  #pauseAfterRound() {
    const backoff = this.reloginBackoffMs[this.expiredStreak - 1];
    if (backoff !== undefined) return backoff;
    return this.intervalMs + Math.random() * 0.3 * this.intervalMs;
  }

  /** Pause between rounds; #wake() ends it early. */
  #nap(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wakeUp = null;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  #wake() {
    this.wakeUp?.();
  }

  async #round() {
    this.status.lastRoundAt = new Date();
    this.roundStartedAt = Date.now();
    const courses = this.store.watchedCourses();

    if (this.#loginCheckNeeded(courses)) {
      const login = await this.tab.run(() => this.#ensureSession());
      if (!login.ok) throw new LoginFailed(login.reason);
    } else {
      // The session worked last time: skip the separate check and let the
      // first search double as it (a logged-out search throws SessionExpired).
      // So a slow site costs one course, not the whole round.
      await this.tab.run(() => this.session.ensureOnSite()).catch((err) => {
        this.sessionConfirmed = false; // Chrome trouble: the next round runs the full check
        throw err;
      });
    }

    if (courses.length === 0) {
      this.status.lastRoundOk = true;
      this.status.lastError = null;
      return;
    }
    // Watches added during the round were checked by /watch itself; leave them for the next round.
    const roundWatches = new Set(this.store.allWatches());

    // Auto-enlist targets go first, as one group, so an attempt can start a few
    // seconds after its section is seen open instead of after every course.
    // The attempt needs fresh data for all targets at once, to plan saves that
    // only work together.
    const targetSet = new Set(this.targetCourses().filter((c) => courses.includes(c)));
    const targets = courses.filter((c) => targetSet.has(c));
    const others = courses.filter((c) => !targetSet.has(c));

    const sectionsByCourse = new Map();
    let searched = 0;
    const search = async (list) => {
      for (const course of list) {
        if (!this.running) return false;
        if (searched++ > 0) await sleep(this.searchGapMs * (1 + Math.random() * 1.7)); // space out searches
        try {
          // One search per turn on the tab, so commands can go in between.
          const sections = await this.tab.run(async () => this.api.fetchSections(await this.session.getPage(), course));
          sectionsByCourse.set(course, sections);
        } catch (err) {
          if (err instanceof SessionExpired) {
            this.fullCheckNeeded = true; // the quick probe may still pass: load the real page next time
            throw err;
          }
          log.warn(`Could not read ${course}: ${err.message}`);
        }
      }
      return true;
    };

    if (!(await search(targets))) return;
    if (targets.length && this.afterTargets && this.running) {
      const targetSections = new Map(targets.filter((c) => sectionsByCourse.has(c)).map((c) => [c, sectionsByCourse.get(c)]));
      await this.afterTargets(targetSections).catch((err) => log.error('Auto-enlist step failed:', err.message));
    }
    if (!(await search(others))) return;

    // Alerts for every course, targets included, once all are searched.
    const watches = this.store.allWatches().filter((w) => roundWatches.has(w));
    const known = this.store.knownSections();
    const tracked = trackSections(known, watches, sectionsByCourse);
    if (tracked.endedWatches.length) this.store.dropWatches(tracked.endedWatches);
    const ended = new Set(tracked.endedWatches);
    const { alerts, changed } = planAlerts(watches.filter((w) => !ended.has(w)), sectionsByCourse, known);
    const cleared = clearNewOnceOpen(known, sectionsByCourse);
    const forgot = forgetUnwatched(known, this.store.watchedCourses());
    if (changed || tracked.changed || cleared || forgot) this.store.save();
    if (tracked.notices.length) await this.notify.sectionsRemoved(tracked.notices);
    if (alerts.length) await this.notify.alerts(alerts);

    this.status.lastRoundOk = sectionsByCourse.size === courses.length;
    this.status.lastError = this.status.lastRoundOk ? null : 'Some courses could not be read.';
    log.info(`Checked ${sectionsByCourse.size}/${courses.length} courses, ${alerts.length} alert(s).`);
  }

  /**
   * Does this round need the separate login check before searching? Not while
   * the session is known to work. It does after startup, after a refused
   * search or a failed login, while waiting for a human (who may be mid
   * sign-in), and with nothing watched (then the check is what keeps the
   * session alive).
   */
  #loginCheckNeeded(courses) {
    return (
      !this.sessionConfirmed ||
      this.fullCheckNeeded ||
      this.loginFailures > 0 ||
      Boolean(this.status.needsHuman) ||
      courses.length === 0
    );
  }

  async #ensureSession() {
    // The first failed probe means a real login is starting, which can take
    // minutes. Commands answer straight away meanwhile instead of waiting.
    // After a 401, after a failed check, or while waiting for a human, also
    // test the sections endpoint: the quick probe can pass while that one refuses.
    const full = this.fullCheckNeeded;
    const deep = full || this.loginFailures > 0 || Boolean(this.status.needsHuman);
    const probe = async (page) => {
      const ok = await this.api.probeSession(page, { deep });
      if (!ok) this.relogging = true;
      return ok;
    };
    if (full) {
      log.warn('A search was refused (401). Reloading Archers Hub to renew the session...');
      this.relogging = true;
    }

    let result;
    try {
      result = await this.session.ensureLoggedIn(probe, { full });
      this.fullCheckNeeded = false;
    } catch (err) {
      // Archers Hub being slow is not a login problem: don't call the owner for it.
      if (err instanceof ApiTimeout) throw err;
      // Chrome didn't start or a page didn't load. Usually passes on a retry;
      // counted like a failed login, so it reaches the owner only if it lasts.
      result = { ok: false, reason: `Browser problem: ${err.message}` };
    } finally {
      this.relogging = false;
    }

    this.status.loggedIn = result.ok;
    this.sessionConfirmed = result.ok;
    if (result.ok) {
      this.loginFailures = 0;
      if (this.status.needsHuman) {
        this.status.needsHuman = null;
        await this.session.setNeedsHuman(false).catch((err) => log.warn('Could not hide the Chrome window:', err.message));
        await this.notify.sessionRecovered().catch(() => {});
      }
      return result;
    }

    this.loginFailures += 1;
    if (this.status.needsHuman) return result; // the owner already knows

    if (result.human || this.loginFailures >= this.loginFailuresBeforePing) {
      this.status.needsHuman = result.reason;
      // Window first, so it is on screen by the time the ping arrives.
      await this.session.setNeedsHuman(true).catch((err) => log.warn('Could not show the Chrome window:', err.message));
      await this.notify.sessionProblem(result.reason).catch(() => {});
    } else {
      log.warn(
        `Login check ${this.loginFailures}/${this.loginFailuresBeforePing} failed; ` +
          `retrying before pinging the owner. (${result.reason})`,
      );
    }
    return result;
  }
}
