// Auto-enlist decisions, with no browser in them, so they can be tested.
//
// The enlistment page's "Save & Next" sends the WHOLE selection: every checked
// course with its section. A course left out is dropped. So everything here is
// about one rule: the request may differ from what is enlisted now only in
// the planned changes. Anything else is refused before it leaves the browser.
//
// Words used below:
//   registered  Map courseId -> sectionId: what the server says is enlisted now
//               (GetAllCourseSectionData, IS_REGISTERED = 1).
//   grid        the step 2 rows as the page shows them (checkbox, dropdown).
//   expected    Map courseId -> sectionId: registered with the planned changes.

const DAY = { MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6, SUNDAY: 7 };

/** Biggest number of targets changed in one save (a combined save). */
export const MAX_COMBINED = 3;

/** Why a target course is not on the enlistment page at all. */
export const NOT_LISTED = "isn't on your enlistment page's step 2 course list, so it can't be enlisted there";

/** "S11 {Avail. Slots: 10}" -> { name: 'S11', slots: 10 }. Slots null when not shown. */
export function parseOption(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/^(.*?)\s*\{\s*Avail\.?\s*Slots\s*:\s*(-?\d+)\s*\}\s*$/i);
  if (m) return { name: m[1].trim().toUpperCase(), slots: Number(m[2]) };
  return { name: t.toUpperCase(), slots: null };
}

function minutes(clock, ampm) {
  let [h, m] = clock.split(':').map(Number);
  if (ampm.toUpperCase() === 'PM' && h !== 12) h += 12;
  if (ampm.toUpperCase() === 'AM' && h === 12) h = 0;
  return h * 60 + m;
}

/**
 * The page's schedule text -> meetings, or null when it can't be read.
 * "[ MONDAY - 07:30 AM - 09:00 AM -  ] | [ THURSDAY - ... ]"
 *   -> [{ day: 1, start: 450, end: 540 }, { day: 4, ... }]
 */
export function parseMeetings(text) {
  const re = /(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY)\s*-\s*(\d{1,2}:\d{2})\s*([AP]M)\s*-\s*(\d{1,2}:\d{2})\s*([AP]M)/gi;
  const out = [];
  for (const m of String(text ?? '').matchAll(re)) {
    out.push({ day: DAY[m[1].toUpperCase()], start: minutes(m[2], m[3]), end: minutes(m[4], m[5]) });
  }
  return out.length ? out : null;
}

/** GetSectionScheduleData -> Map "courseId:sectionId" -> meetings (null if unreadable). */
export function readSchedules(data) {
  const rows = Array.isArray(data) ? data : Object.values(data ?? {}).find(Array.isArray) ?? [];
  const map = new Map();
  for (const r of rows) {
    const key = `${r.COURSE_CREATION_ID}:${r.CAMPUS_ROOM_ID}`;
    const meetings = parseMeetings(r.COURSE_NAME);
    const before = map.get(key);
    if (before === undefined) map.set(key, meetings);
    else if (before && meetings) map.set(key, [...before, ...meetings]);
    else map.set(key, null);
  }
  return map;
}

/** GetAllCourseSectionData -> Map courseId -> sectionId of every enlisted course. */
export function readRegistered(data) {
  const map = new Map();
  for (const value of Object.values(data ?? {})) {
    if (!Array.isArray(value)) continue;
    for (const c of value) {
      if (Number(c?.IS_REGISTERED) === 1) map.set(String(c.COURSE_CREATION_ID), String(c.SECTION_CREATION_ID));
    }
  }
  return map;
}

/**
 * Is the page showing exactly what the server has saved? If not, a save
 * could drop or add courses, so nothing may be changed. Returns problems ([] = fine).
 */
export function checkState(grid, registered) {
  const problems = [];
  if (registered.size === 0) problems.push('The site says no courses are enlisted. Refusing to touch anything.');
  if (grid.length === 0) problems.push('The step 2 course table is empty.');
  for (const [courseId, sectionId] of registered) {
    const rows = grid.filter((r) => r.courseId === courseId);
    if (rows.length !== 1) {
      problems.push(`Enlisted course ${courseId} shows ${rows.length} times in the table.`);
      continue;
    }
    const [row] = rows;
    if (!row.checked) problems.push(`${row.code} is enlisted but its box is not checked.`);
    if (row.selected !== sectionId) problems.push(`${row.code} is enlisted in section ${sectionId} but the page shows ${row.selected}.`);
  }
  for (const row of grid) {
    if (row.checked && !registered.has(row.courseId)) problems.push(`${row.code} is checked but not enlisted.`);
  }
  return problems;
}

const sectionName = (row, sectionId) => row.options.find((o) => o.id === sectionId)?.name ?? null;

function overlaps(a, b) {
  return a.day === b.day && a.start < b.end && b.start < a.end;
}

/**
 * Courses whose meetings overlap a changed course in the resulting schedule.
 * Unreadable schedules can't be checked here; the site's own clash check
 * still runs before saving.
 */
export function findClashes(expected, changedIds, schedules, codeOf = (id) => id) {
  const clashes = [];
  for (const changed of changedIds) {
    const mine = schedules.get(`${changed}:${expected.get(changed)}`);
    if (!mine) continue;
    for (const [other, sectionId] of expected) {
      if (other === changed) continue;
      if (changedIds.includes(other) && other < changed) continue; // each pair once
      const theirs = schedules.get(`${other}:${sectionId}`);
      if (theirs && mine.some((a) => theirs.some((b) => overlaps(a, b)))) {
        clashes.push(`${codeOf(changed)} and ${codeOf(other)}`);
      }
    }
  }
  return clashes;
}

function* combinations(items, size, start = 0, picked = []) {
  if (picked.length === size) {
    yield picked;
    return;
  }
  for (let i = start; i < items.length; i++) yield* combinations(items, size, i + 1, [...picked, items[i]]);
}

function* choices(lists, i = 0, picked = []) {
  if (i === lists.length) {
    yield picked;
    return;
  }
  for (const c of lists[i]) yield* choices(lists, i + 1, [...picked, c]);
}

/**
 * Decide what to change in this save.
 *
 * @param {Array<{ id: string, course: string, sections: string[], priority?: 'best'|'any' }>} targets
 *   sections in priority order. priority 'best' (default) keeps trying for higher
 *   sections after landing on a lower one; 'any' is done once in any of them.
 * @param {{ grid: object[], registered: Map<string,string>, schedules: Map<string, object[]|null>, oneKindPerSave?: boolean }} state
 *   A grid row may carry `kind` ('add' | 'change'), `locked` (why it can't be changed now) and
 *   `blocked` (the lock is the page refusing the course, not a passing state).
 *   The state may carry `covers(course)` (false: the page wasn't read for it this run)
 *   and `notListed` (the reason to give for a course the page doesn't list).
 * @param {Map<string, Set<string>>} [eligible]  course -> section names the Course
 *   Finder showed open and unrestricted. A course missing here is not limited.
 * @returns {{
 *   problems: string[],                 non-empty = stop, change nothing
 *   satisfied: object[],                targets already in their first choice
 *   trimmed: Array<{ target, holding, sections }>  targets holding a lower choice:
 *                                       only `sections` (the ones above it) are still wanted
 *   waiting: Array<{ target, reason, blocked? }>, targets that can't move now;
 *                                       blocked: the page won't let you enlist in it at all
 *   changes: object[],                  what to change in this save ([] = nothing)
 *   expected: Map<string,string>|null,  the exact selection the save must send
 * }}
 */
export function planSave(targets, state, eligible = new Map()) {
  const { grid, registered, schedules } = state;
  const result = { problems: checkState(grid, registered), satisfied: [], trimmed: [], waiting: [], changes: [], expected: null };
  if (result.problems.length) return result;
  if (!schedules) {
    result.problems.push('Could not read the section schedules, so clashes cannot be checked.');
    return result;
  }

  const codeOf = (id) => grid.find((r) => r.courseId === id)?.code ?? id;
  const active = []; // { target, row, candidates }
  for (const target of targets) {
    const rows = grid.filter((r) => r.code === target.course);
    if (rows.length > 1) {
      result.waiting.push({ target, reason: 'shows more than once on the page' });
      continue;
    }
    if (!rows.length) {
      // A page read only in part this run (Add/Drop) says which courses it didn't look at.
      if (state.covers && !state.covers(target.course)) {
        result.waiting.push({ target, reason: 'not checked this run' });
      } else {
        result.waiting.push({ target, reason: state.notListed ?? NOT_LISTED, blocked: true });
      }
      continue;
    }
    const [row] = rows;
    const current = registered.get(row.courseId) ?? null;
    const currentName = current ? sectionName(row, current) : null;
    // Best first: holding the first choice ends the target. Holding a lower one
    // keeps only the sections above it; the bot never moves you down the list.
    // Any of these: holding any listed section ends the target.
    const held = currentName ? target.sections.indexOf(currentName) : -1;
    if (held === 0 || (held > 0 && target.priority === 'any')) {
      result.satisfied.push({ target, section: currentName });
      continue;
    }
    // A row the page won't let the bot change (e.g. a course already saved on
    // Add/Drop, or one that can't be added): wait, with the reason.
    if (row.locked) {
      result.waiting.push({ target, reason: row.locked, ...(row.blocked ? { blocked: true } : {}) });
      continue;
    }
    const wanted = held > 0 ? target.sections.slice(0, held) : target.sections;
    if (held > 0) result.trimmed.push({ target, holding: currentName, sections: wanted });
    const open = eligible.get(target.course);
    const candidates = [];
    for (const name of wanted) {
      const option = row.options.find((o) => o.name === name);
      if (!option || !(option.slots > 0)) continue;
      if (open && !open.has(name)) continue;
      candidates.push(option);
    }
    if (!candidates.length) {
      result.waiting.push({
        target,
        reason: held > 0 ? `holding ${currentName}; none of ${wanted.join(', ')} has a slot` : 'none of its sections has a slot',
      });
      continue;
    }
    active.push({ target, row, current, currentName, candidates });
  }
  if (!active.length) return result;

  // Fewest changes first, targets in the order they were added, sections in
  // priority order. A combined save only when no smaller one works.
  for (let size = 1; size <= Math.min(MAX_COMBINED, active.length); size++) {
    for (const group of combinations(active, size)) {
      // On Add/Drop, adds and section changes are different requests, so one save holds one kind.
      if (state.oneKindPerSave && new Set(group.map((a) => a.row.kind)).size > 1) continue;
      for (const picks of choices(group.map((a) => a.candidates))) {
        const expected = new Map(registered);
        group.forEach((a, i) => expected.set(a.row.courseId, picks[i].id));
        const changedIds = group.map((a) => a.row.courseId);
        if (findClashes(expected, changedIds, schedules, codeOf).length) continue;
        result.expected = expected;
        result.changes = group.map((a, i) => ({
          targetId: a.target.id,
          course: a.target.course,
          kind: a.row.kind ?? (a.current ? 'change' : 'add'),
          courseId: a.row.courseId,
          chkId: a.row.chkId,
          selId: a.row.selId,
          fromId: a.current,
          fromName: a.currentName,
          toId: picks[i].id,
          toName: picks[i].name,
          slots: picks[i].slots,
        }));
        const chosen = new Set(group);
        for (const a of active) {
          if (!chosen.has(a)) result.waiting.push({ target: a.target, reason: 'waits for this save first' });
        }
        return result;
      }
    }
  }

  for (const a of active) {
    const expected = new Map(registered);
    expected.set(a.row.courseId, a.candidates[0].id);
    const clashes = findClashes(expected, [a.row.courseId], schedules, codeOf);
    result.waiting.push({ target: a.target, reason: `would clash: ${clashes.join('; ')}` });
  }
  return result;
}

/** Map courseId -> sectionId, compared as strings. */
export function sameSelection(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (String(b.get(k)) !== String(v)) return false;
  return true;
}

/** "GERIZAL S12 -> S11" lines for what differs between two selections. */
export function describeDiff(before, after, codeOf = (id) => id) {
  const lines = [];
  for (const [id, s] of before) {
    if (!after.has(id)) lines.push(`${codeOf(id)}: DROPPED (was section ${s})`);
    else if (String(after.get(id)) !== String(s)) lines.push(`${codeOf(id)}: section ${s} -> ${after.get(id)}`);
  }
  for (const [id, s] of after) if (!before.has(id)) lines.push(`${codeOf(id)}: added (section ${s})`);
  return lines;
}

/**
 * The last check before a save leaves the browser. `body` is the raw request
 * body of /Enlistment_V2/SaveEnlistmentData/. It passes only when it is a
 * plain "Save & Next" (never Final Submit) and its course list is exactly
 * `expected`.
 */
export function checkSaveBody(body, expected) {
  const problems = [];
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, problems: ['The save request is not JSON.'] };
  }
  const final = data?.IS_FINAL_CONFIRM;
  if (final === undefined || final === null || final === '' || Number(final) !== 0) {
    problems.push(`IS_FINAL_CONFIRM is ${JSON.stringify(final)}, not 0. This would be a Final Submit.`);
  }
  if (data?.COMMAND_TYPE !== 'INSERT_UPDATE_STUDENT_ENLISTMENT') {
    problems.push(`Unexpected COMMAND_TYPE ${JSON.stringify(data?.COMMAND_TYPE)}.`);
  }
  // With no cross-campus course, the page sends one placeholder entry of zeros.
  const cross = Array.isArray(data?.CrossCampusEnlistmentList) ? data.CrossCampusEnlistmentList : [];
  if (cross.some((c) => Number(c?.COURSE_CREATION_ID) !== 0 || Number(c?.SECTION_CREATION_ID) !== 0)) {
    problems.push('The request has cross-campus courses in it.');
  }
  const sent = new Map();
  if (!Array.isArray(data?.CourseSelectionList)) {
    problems.push('The request has no course list.');
  } else {
    for (const c of data.CourseSelectionList) {
      const id = String(c?.COURSE_CREATION_ID);
      if (sent.has(id)) problems.push(`Course ${id} is in the request twice.`);
      sent.set(id, String(c?.SECTION_CREATION_ID));
    }
    if (!sameSelection(expected, sent)) {
      problems.push(`The course list is not the planned one: ${describeDiff(expected, sent).join('; ')}`);
    }
  }
  return { ok: problems.length === 0, problems, sent };
}

/** What the site's save answer means (SubmitEnlistment in Enlistment_V2.js). */
export const SAVE_CODES = {
  1: 'saved',
  0: 'saved',
  4: 'section capacity is full',
  '-7': 'enlistment has already been completed',
  '-77': 'not eligible for enlistment',
  '-120': 'admission withdrawn',
  '-195': 'already registered for the term',
  '-777': 'over the credit limit',
  '-786': 'the site refused the save (-786)',
};
