// Reads class sections from the Archers Hub Course Finder JSON API.
//
// Found with `npm run discover`. The Course Finder page calls:
//   POST /CourseFinder/GetAllDropDownList/            -> campuses and terms
//   POST /CourseFinder/GetCourseList/   Campusno, AcademicSession            -> course codes -> ids
//   POST /CourseFinder/GetCFData/       Campusno, AcademicSession, Courseid  -> sections
// The calls run inside the logged-in Chrome tab (page.evaluate + fetch), so
// they carry the session cookies like the page's own requests. The site
// treats a section as full when ENLISTED >= CAPACITY; so does this file.

import { parseSchedule } from './format.js';
import { log } from './log.js';
import { localStamp } from './timings.js';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // campus/term/course list: refresh every 6 hours
const MISS_REFRESH_MS = 10 * 60 * 1000; // unknown course: refresh the list at most this often
/**
 * Time limits for one API request. The bot stops waiting after waitMs, but the
 * request itself keeps going in the tab until capMs, only so its real time
 * can be recorded. At most maxLate such late requests run at once: Chrome
 * keeps few connections per site, and piled-up ones would slow the bot's own
 * requests. giveUpMs is the backstop for a tab that stops responding.
 * Changeable in tests.
 */
export const apiLimits = {
  waitMs: 15_000,
  capMs: 120_000,
  maxLate: 3,
  giveUpMs: 135_000,
};

export class SessionExpired extends Error {
  constructor(detail) {
    super(`Archers Hub session expired (${detail}).`);
    this.name = 'SessionExpired';
  }
}

export class CourseNotFound extends Error {
  constructor(code) {
    super(`No course ${code} is offered this term.`);
    this.name = 'CourseNotFound';
  }
}

export class ApiTimeout extends Error {
  constructor(path) {
    super(`Archers Hub did not answer ${path} within ${apiLimits.waitMs / 1000}s.`);
    this.name = 'ApiTimeout';
  }
}

let recordTiming = () => {};

/** Where apiPost reports each request's time (see timings.js). Off by default. */
export function setTimingLog(record) {
  recordTiming = record ?? (() => {});
}

const late = []; // requests the bot stopped waiting for, oldest first: { page, id }
let nextRequestId = 0;
const TIMED_OUT = Symbol('timed out');

/** "/CourseFinder/GetCFData/" -> "GetCFData" */
const endpointName = (path) => path.split('/').filter(Boolean).at(-1) ?? path;

/** What a finished request came to: { outcome, detail }. */
function outcomeOf(res) {
  if (res.aborted) return { outcome: res.aborted, detail: '' };
  if (res.error) return { outcome: 'error', detail: res.error };
  if (!res.type.includes('application/json')) {
    return { outcome: 'logged_out', detail: `${res.status} ${res.type || 'no content type'}` };
  }
  if (res.status !== 200) return { outcome: 'http_error', detail: `HTTP ${res.status}` };
  return { outcome: 'ok', detail: '' };
}

/**
 * POST a form to the API from inside the page. Throws SessionExpired if we get
 * HTML back, ApiTimeout if the site doesn't answer within apiLimits.waitMs.
 * Without the time limit, one hung request would block the tab, and every
 * check and command, forever. Every request's time goes to the timing log,
 * late ones when they finally finish.
 *
 * @param {{ course?: string, courseId?: string|number }} [about]  for the timing log
 */
async function apiPost(page, path, form = {}, about = {}) {
  const id = ++nextRequestId;
  const started = new Date();
  const call = page
    .evaluate(
      async ({ path, form, capMs, id }) => {
        const aborts = (window.__ahAborts ??= new Map());
        const abort = new AbortController();
        aborts.set(id, abort);
        const timer = setTimeout(() => abort.abort('capped'), capMs);
        const t0 = performance.now();
        const ms = () => Math.round(performance.now() - t0);
        try {
          const r = await fetch(path, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'X-Requested-With': 'XMLHttpRequest',
              Accept: 'application/json, text/javascript, */*; q=0.01',
            },
            body: new URLSearchParams(form).toString(),
            credentials: 'same-origin',
            signal: abort.signal,
          });
          const text = await r.text();
          return { status: r.status, url: r.url, type: r.headers.get('content-type') ?? '', text, ms: ms() };
        } catch (err) {
          if (abort.signal.aborted) return { aborted: String(abort.signal.reason), ms: ms() };
          return { error: String(err?.message ?? err), ms: ms() };
        } finally {
          clearTimeout(timer);
          aborts.delete(id);
        }
      },
      { path, form, capMs: apiLimits.capMs, id },
    )
    // The tab itself failed (closed, or it went to another page mid-request).
    .catch((err) => ({ error: `tab: ${err.message}`, ms: Date.now() - started.getTime() }));

  const record = (res, inTime) => {
    const { outcome, detail } = outcomeOf(res);
    recordTiming({
      time: localStamp(started),
      endpoint: endpointName(path),
      course: about.course ?? '',
      course_id: about.courseId ?? '',
      ms: res.ms,
      in_time: inTime ? 'yes' : 'no',
      outcome,
      detail,
    });
    return outcome;
  };

  let waitTimer;
  const res = await Promise.race([
    call,
    new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve(TIMED_OUT), apiLimits.waitMs);
    }),
  ]).finally(() => clearTimeout(waitTimer));

  if (res === TIMED_OUT) {
    followLateRequest(page, id, call, record, about.course ?? endpointName(path));
    throw new ApiTimeout(path);
  }

  record(res, true);
  if (res.error) throw new Error(`${path} failed: ${res.error}`);
  if (!res.type.includes('application/json')) {
    throw new SessionExpired(`${path} returned ${res.status} ${res.type || 'no content type'}`);
  }
  if (res.status !== 200) throw new Error(`${path} returned HTTP ${res.status}`);
  return JSON.parse(res.text);
}

/** Let a request the bot stopped waiting for finish in the background, and record its real time. */
function followLateRequest(page, id, call, record, label) {
  const entry = { page, id };
  late.push(entry);
  if (late.length > apiLimits.maxLate) {
    const oldest = late.shift();
    oldest.page
      .evaluate((id) => window.__ahAborts?.get(id)?.abort('cancelled'), oldest.id)
      .catch(() => {});
  }

  let backstop;
  Promise.race([
    call,
    new Promise((resolve) => {
      backstop = setTimeout(() => resolve({ aborted: 'gave_up', ms: apiLimits.giveUpMs }), apiLimits.giveUpMs);
    }),
  ])
    .finally(() => clearTimeout(backstop))
    .then((res) => {
      const i = late.indexOf(entry);
      if (i >= 0) late.splice(i, 1);
      const outcome = record(res, false);
      const secs = (res.ms / 1000).toFixed(1);
      if (outcome === 'ok') log.info(`${label} answered after ${secs}s (too late: the bot waits ${apiLimits.waitMs / 1000}s).`);
      else log.info(`${label} never answered in time: ${outcome} after ${secs}s.`);
    });
}

/** "GERIZAL - ANG BUHAY AT MGA AKDA NI RIZAL" -> "GERIZAL" */
export function courseCodeOf(courseName) {
  return String(courseName ?? '').split(' - ')[0].trim().toUpperCase();
}

/** Turn GetCFData rows into the bot's section shape. */
export function parseSections(rows, course) {
  return (rows ?? []).map((r) => ({
    key: String(r.SECTION_CREATION_ID) + (r.BATCH_CREATION_ID ? `-${r.BATCH_CREATION_ID}` : ''),
    course,
    section: String(r.SECTION_NAME ?? '').trim(),
    classNbr: null,
    type: r.SUBJECT_TYPE ?? '',
    teacher: [r.MAIN_TEACHER, r.ADDITIONAL_TEACHER]
      .map((t) => String(t ?? '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(', '),
    meetings: parseSchedule(r.SCHEDULE),
    capacity: Number.parseInt(r.CAPACITY, 10) || 0,
    enrolled: Number.parseInt(r.ENLISTED, 10) || 0,
    remark: String(r.SECTION_REMARK ?? '').replace(/\s+/g, ' ').trim(),
  }));
}

/** Does the section's remark say it's restricted (e.g. "RESTRICTED")? Who it's for isn't known. */
export function isRestricted(section) {
  return /restrict/i.test(section.remark ?? '');
}

export function openSlots(section) {
  return Math.max(0, section.capacity - section.enrolled);
}

/** Remembers campus, term and the course list between rounds. */
class CourseFinderApi {
  constructor() {
    this.campus = null;
    this.session = null;
    this.sessionName = null;
    this.courses = new Map(); // code -> id
    this.loadedAt = 0;
  }

  async #refresh(page) {
    const drops = await apiPost(page, '/CourseFinder/GetAllDropDownList/');
    const campus = drops.CampusDrp?.find((c) => c.IS_STUDENT_CAMPUS == 1) ?? drops.CampusDrp?.[0];
    const term = drops.SessionDrp?.find((s) => s.IS_CURRENT_SESSION == true) ?? drops.SessionDrp?.[0];
    if (!campus || !term) throw new Error('Could not find the current campus and term.');

    const list = await apiPost(page, '/CourseFinder/GetCourseList/', {
      Campusno: campus.CAMPUSNO,
      AcademicSession: term.ACADEMIC_SESSION_ID,
    });
    // One code can have several course ids (e.g. GERIZAL is 524 and 11992),
    // and the sections can be under any of them, so keep them all.
    this.courses = new Map();
    for (const c of list.CourseDrp ?? []) {
      const code = courseCodeOf(c.COURSE_NAME);
      if (!this.courses.has(code)) this.courses.set(code, []);
      this.courses.get(code).push(c.COURSE_CREATION_ID);
    }
    this.campus = campus.CAMPUSNO;
    this.session = term.ACADEMIC_SESSION_ID;
    this.sessionName = term.ACADEMIC_SESSION_NAME;
    this.loadedAt = Date.now();
  }

  async courseIds(page, code) {
    const age = Date.now() - this.loadedAt;
    if (!this.loadedAt || age > CACHE_TTL_MS) await this.#refresh(page);
    let ids = this.courses.get(code);
    if (!ids && age > MISS_REFRESH_MS) {
      await this.#refresh(page);
      ids = this.courses.get(code);
    }
    if (!ids) throw new CourseNotFound(code);
    return ids;
  }

  async sections(page, code) {
    const byKey = new Map();
    for (const id of await this.courseIds(page, code)) {
      const rows = await apiPost(
        page,
        '/CourseFinder/GetCFData/',
        { Campusno: this.campus, AcademicSession: this.session, Courseid: id },
        { course: code, courseId: id },
      );
      for (const s of parseSections(rows, code)) byKey.set(s.key, s);
    }
    return [...byKey.values()];
  }
}

const api = new CourseFinderApi();

/**
 * @param {import('playwright-core').Page} page  a tab on the Archers Hub site
 * @param {string} course  course code, e.g. "GERIZAL"
 */
export function fetchSections(page, course) {
  return api.sections(page, course);
}

/**
 * Logged-in check. True if the API answers with JSON.
 * The quick check only asks for the drop-down lists. That endpoint can keep
 * answering while the sections endpoint already says 401, so { deep: true }
 * also asks for the sections of one known course.
 */
export async function probeSession(page, { deep = false } = {}) {
  try {
    await apiPost(page, '/CourseFinder/GetAllDropDownList/');
    const someCourseId = deep ? api.courses.values().next().value?.[0] : undefined;
    if (someCourseId !== undefined) {
      await apiPost(
        page,
        '/CourseFinder/GetCFData/',
        { Campusno: api.campus, AcademicSession: api.session, Courseid: someCourseId },
        { courseId: someCourseId },
      );
    }
    return true;
  } catch (err) {
    if (err instanceof SessionExpired) return false;
    throw err;
  }
}

/**
 * Every course code offered this term, from the list already loaded for
 * lookups. Makes no request: empty until the first lookup after startup.
 */
export function knownCourseCodes() {
  return [...api.courses.keys()];
}

export function currentTermName() {
  return api.sessionName;
}
