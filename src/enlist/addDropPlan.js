// Auto-enlist on the Apply Add/Drop page (after enlistment was final-submitted),
// with no browser in it, so it can be tested.
//
// The page has two paths, and the bot uses only these two:
//   Add/Drop -> Add course     for a course you are not enlisted in. Button "Save"
//                              (never "Final Submit"). The request lists only
//                              changes: ACTIVE 1 = add, ACTIVE 2 = drop.
//   Change of Section/Schedule for a course you are enlisted in. Button "Proceed".
//                              The request lists only the rows being changed.
// Drops are never sent: any request with a drop in it is refused.
//
// Words used below (same as plan.js):
//   enlisted    Map courseId -> sectionId the Change of Section page lists as yours.
//   pending     Map courseId -> sectionId of adds saved on Add/Drop (not final-submitted).
//   registered  enlisted + pending: what a save must keep.

import { parseOption } from './plan.js';

/** The Add/Drop page's answers to Save (FinalSaveAddDrop in ApplyAddDrop_V2.js). */
export const ADD_CODES = {
  1: 'saved',
  0: 'saved',
  4: 'section capacity is full',
  '-197': 'the site refused the save (-197)',
};

/** The Change of Section answers to Proceed (FinalSubmitChangeofsectioncourse). */
export const CHANGE_CODES = {
  1: 'saved',
  4: 'section capacity is full',
};

/** GetAddDropCChangeOfSection -> { enlisted, submitted }. submitted: changes waiting for approval. */
export function readEnlisted(changeData) {
  const enlisted = new Map();
  const submitted = new Map();
  for (const r of changeData?.BindSection ?? []) {
    enlisted.set(String(r.COURSE_CREATION_ID), String(r.SECTION_CREATION_ID));
    if (Number(r.NEW_SECTION_CREATION_ID) > 0) submitted.set(String(r.COURSE_CREATION_ID), String(r.NEW_SECTION_CREATION_ID));
  }
  return { enlisted, submitted };
}

/** GetAllCourseForAddDrop -> Map courseId -> sectionId of adds already saved (not rejected). */
export function readPendingAdds(addData) {
  const pending = new Map();
  for (const c of addData?.AddOfferCourseList ?? []) {
    if (Number(c.IS_ADD_DROP) === 1 && Number(c.ADD_DROP_APPROVAL_STATUS) !== 3) {
      pending.set(String(c.COURSE_CREATION_ID), String(c.SECTION_CREATION_ID));
    }
  }
  return pending;
}

/** Credits that may still be added: the rule's maximum minus enlisted and saved adds. Null if unknown. */
export function creditRoom(addData, pending) {
  const rule = addData?.RuleDetails?.[0];
  if (!rule) return null;
  const max = Number(rule.MAX_CREDIT) + Number(rule.MAX_CREDIT_CAN_ENROLL ?? 0);
  if (!Number.isFinite(max)) return null;
  let used = 0;
  for (const c of addData.GetEnlistedSubject ?? []) if (Number(c.IS_EXCLUDE) === 0) used += Number(c.CREDITS) || 0;
  for (const c of addData.AddOfferCourseList ?? []) {
    if (pending.has(String(c.COURSE_CREATION_ID)) && Number(c.IS_EXCLUDE) === 0) used += Number(c.CREDITS) || 0;
  }
  return max - used;
}

/** Why a target course is not on the Add/Drop page at all. */
export const NOT_ON_ADD_LIST = "isn't on your Add/Drop page's Add course list, so you may not be allowed to add it";

/**
 * The page's two tables -> one grid that planSave() understands.
 *
 * Only the view the bot will act on needs to be opened. A view that wasn't
 * opened this run is passed as null:
 *   changeRows null: enlisted courses become stand-in rows from `enlistedInfo`
 *                    (locked: not checked this run).
 *   addRows null:    no Add course rows; only allowed when nothing is saved as an add.
 *
 * @param {object} p
 * @param {object[]|null} p.addRows     Add course table rows as read from the page
 *   { code, courseId, chkId, selId, checked, disabled, selected, options: [{id, text}], credits, excluded }
 * @param {object[]|null} p.changeRows  Change of Section rows as read from the page
 *   { code, courseId, currentId, currentName, currentText?, selId, selected, options: [{id, text}] }
 * @param {Map<string,string>} p.enlisted
 * @param {Map<string,string>} p.pending
 * @param {Map<string,{code: string, section: string}>} [p.enlistedInfo]  for stand-in rows
 * @param {Map<string,string>} [p.submitted]
 * @param {number|null} [p.room]   credits that may still be added
 * @param {boolean} [p.canChange]  the Proceed button is there
 * @param {boolean} [p.canAdd]     the Add course table and Save button are there
 */
export function buildGrid({
  addRows, changeRows, enlisted, pending, enlistedInfo = new Map(), submitted = new Map(), room = null, canChange = true, canAdd = true,
}) {
  const parse = (options) => options.map((o) => ({ id: String(o.id), ...parseOption(o.text) }));
  const grid = [];
  if (changeRows) {
    for (const r of changeRows) {
      // The dropdown leaves out the current section; add it back so the plan can see it.
      const options = parse(r.options);
      if (!options.some((o) => o.id === String(r.currentId))) {
        const current = r.currentText ? parseOption(r.currentText) : { name: String(r.currentName).toUpperCase(), slots: null };
        options.push({ id: String(r.currentId), ...current });
      }
      let locked = null;
      if (submitted.size) locked = 'Change of Section already has a submitted change, and the site takes no new one until it is processed';
      else if (!canChange) locked = 'the Change of Section page has no Proceed button right now';
      grid.push({
        kind: 'change', table: 'change', code: r.code, courseId: String(r.courseId), selId: r.selId,
        checked: true, selected: String(r.currentId), options, locked,
      });
    }
  } else {
    for (const [courseId, sectionId] of enlisted) {
      const info = enlistedInfo.get(courseId);
      grid.push({
        kind: 'change', table: 'change', code: info?.code ?? `course ${courseId}`, courseId, checked: true, selected: sectionId,
        options: [{ id: sectionId, name: String(info?.section ?? '').toUpperCase(), slots: null }],
        locked: 'not checked this run',
      });
    }
  }
  for (const r of addRows ?? []) {
    if (enlisted.has(String(r.courseId))) continue; // shown as enlisted: changed through Change of Section
    let locked = null;
    let blocked = false;
    if (pending.has(String(r.courseId))) locked = 'saved as an add on Add/Drop; it can be moved once it shows as enlisted';
    else if (!canAdd) [locked, blocked] = ['adding courses is not available on Add/Drop right now', true];
    else if (r.disabled) [locked, blocked] = ["the Add/Drop page doesn't let you add it (pre-requisite, mandatory or withdrawn)", true];
    else if (room !== null && Number(r.excluded) === 0 && Number(r.credits) > room) {
      [locked, blocked] = [`adding it would go over your credit limit (${room} credits left)`, true];
    }
    grid.push({
      kind: 'add', table: 'add', code: r.code, courseId: String(r.courseId), chkId: r.chkId, selId: r.selId,
      checked: Boolean(r.checked), selected: String(r.selected ?? '0'), options: parse(r.options), locked, blocked,
    });
  }
  return grid;
}

/** Extra checks before planning on Add/Drop. Returns problems ([] = fine). */
export function checkAddDropState({ enlisted, pending, dropChecked = [] }) {
  const problems = [];
  if (enlisted.size === 0) problems.push('Add/Drop lists no enlisted courses. Refusing to touch anything.');
  if (dropChecked.length) problems.push(`The Drop course table has ${dropChecked.join(', ')} ticked. Refusing to touch anything.`);
  for (const [id, s] of pending) {
    if (enlisted.has(id) && enlisted.get(id) !== s) problems.push(`Course ${id} is enlisted in section ${enlisted.get(id)} but saved as an add in ${s}.`);
  }
  return problems;
}

/**
 * Which views to open this run, so the last one opened is the one acted on.
 * Courses on your enlistment profile are section changes; others are adds.
 * Saved adds are part of your schedule, so a section change then also opens
 * Add/Drop first (its schedules cover them).
 * @param {string[]} courses         target courses to look at
 * @param {Set<string>|null} profile codes on your enlistment profile (null: unknown)
 * @param {number|null} pendingCount adds saved on Add/Drop (null: unknown)
 * @returns {Array<'add'|'change'>}
 */
export function viewsFor(courses, profile, pendingCount) {
  if (!profile || !courses.length || pendingCount === null) return ['add', 'change'];
  const change = courses.some((c) => profile.has(c));
  const add = courses.some((c) => !profile.has(c));
  if (add && change) return ['change', 'add'];
  if (add) return ['add'];
  return pendingCount > 0 ? ['add', 'change'] : ['change'];
}

/**
 * Target courses the quick reads show are on neither your enlistment profile
 * nor the Add course list. When that is every course this run looks at, the
 * run stops there (no view opened). Null when it can't be told.
 * @returns {Set<string>|null}
 */
export function missingCourses(courses, profile, addData) {
  const list = addData?.AddOfferCourseList;
  if (!profile || !Array.isArray(list) || !courses.length) return null;
  const offered = new Set(list.map((c) => String(c.COURSE_CODE ?? '').trim().toUpperCase()));
  const missing = new Set(courses.map((c) => String(c).toUpperCase()).filter((c) => !profile.has(c) && !offered.has(c)));
  return missing.size === courses.length ? missing : null;
}

/** The plan for a run that stopped at the quick reads: every looked-at course is missing. */
export function planMissing(targets, missing) {
  return {
    problems: [], satisfied: [], trimmed: [], changes: [], expected: null,
    waiting: targets.map((target) =>
      missing.has(target.course) ? { target, reason: NOT_ON_ADD_LIST, blocked: true } : { target, reason: 'not checked this run' },
    ),
  };
}

/** GetProfileEnlistmentgridList -> Set of course codes enlisted this term, or null. */
export function readProfile(data) {
  const list = data?.ProfileEnlistmentCourseList;
  if (!Array.isArray(list)) return null;
  return new Set(list.map((c) => String(c.COURSE_CODE ?? '').trim().toUpperCase()).filter(Boolean));
}

/** GetAllCourseForAddDrop -> enlisted courses: Map courseId -> sectionId, and Map courseId -> { code, section }. */
export function readEnlistedFromAddData(addData) {
  const names = new Map((addData?.GetEnlistedSubject ?? []).map((c) => [String(c.COURSE_CREATION_ID), String(c.SECTION_NAME ?? '')]));
  const enlisted = new Map();
  const info = new Map();
  for (const c of addData?.DropRegisteredCourseList ?? []) {
    const id = String(c.COURSE_CREATION_ID);
    enlisted.set(id, String(c.SECTION_CREATION_ID));
    info.set(id, { code: String(c.COURSE_CODE ?? '').trim().toUpperCase(), section: names.get(id) ?? '' });
  }
  return { enlisted, info };
}

// The page builds some ids by splitting "524, 7, 766" without trimming, so " 766" is normal.
const id = (v) => String(v ?? '').trim();

function parseBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * The last check before an Add/Drop Save leaves the browser. Passes only when
 * it is a plain Save (never Final Submit), drops nothing, and adds exactly
 * `adds` (the adds saved before plus the planned ones).
 * @param {string} body  raw body of /ApplyAddDrop_V2/SaveEnlistmentData/
 * @param {Map<string,string>} adds  courseId -> sectionId
 */
export function checkAddBody(body, adds) {
  const data = parseBody(body);
  if (!data) return { ok: false, problems: ['The save request is not JSON.'] };
  const problems = [];
  const final = data.IS_FINAL_CONFIRM;
  if (final === undefined || final === null || final === '' || Number(final) !== 0) {
    problems.push(`IS_FINAL_CONFIRM is ${JSON.stringify(final)}, not 0. This would be a Final Submit.`);
  }
  if (data.COMMAND_TYPE !== 'INSERT_UPDATE_STUDENT_ADD_DROP') problems.push(`Unexpected COMMAND_TYPE ${JSON.stringify(data.COMMAND_TYPE)}.`);
  const sent = new Map();
  if (!Array.isArray(data.CourseSelectionList)) {
    problems.push('The request has no course list.');
  } else {
    for (const c of data.CourseSelectionList) {
      const course = id(c?.COURSE_CREATION_ID);
      if (Number(c?.ACTIVE) === 2) {
        problems.push(`The request drops course ${course}. Drops are never sent.`);
        continue;
      }
      if (Number(c?.ACTIVE) !== 1) {
        problems.push(`Course ${course} has ACTIVE ${JSON.stringify(c?.ACTIVE)}, not 1 (add).`);
        continue;
      }
      if (sent.has(course)) problems.push(`Course ${course} is in the request twice.`);
      sent.set(course, id(c?.SECTION_CREATION_ID));
    }
    const wrong = [];
    for (const [course, s] of adds) if (sent.get(id(course)) !== id(s)) wrong.push(`${course} should be section ${s}, is ${sent.get(id(course)) ?? 'missing'}`);
    for (const [course, s] of sent) if (![...adds.keys()].some((k) => id(k) === course)) wrong.push(`${course} (section ${s}) was not planned`);
    if (wrong.length) problems.push(`The add list is not the planned one: ${wrong.join('; ')}`);
  }
  return { ok: problems.length === 0, problems, sent };
}

/**
 * The last check before a Change of Section Proceed leaves the browser. Passes
 * only when it changes exactly the planned rows, from the current section to
 * the planned one, and is a section change (not a course change).
 * @param {string} body  raw body of /ApplyAddDrop_V2/SaveChangeOfCourse/
 * @param {Array<{ courseId: string, fromId: string, toId: string }>} changes
 */
export function checkChangeBody(body, changes) {
  const data = parseBody(body);
  if (!data) return { ok: false, problems: ['The request is not JSON.'] };
  const problems = [];
  if (id(data.TYPE_ID) !== '2') problems.push(`TYPE_ID is ${JSON.stringify(data.TYPE_ID)}, not 2 (change of section).`);
  if (data.SaveDetails !== undefined) problems.push('The request has a course change in it.');
  const rows = Array.isArray(data.SaveSectionDetails) ? data.SaveSectionDetails : null;
  if (!rows) {
    problems.push('The request has no section list.');
    return { ok: false, problems };
  }
  const seen = new Set();
  for (const r of rows) {
    const course = id(r?.COURSE_CREATION_ID);
    if (seen.has(course)) problems.push(`Course ${course} is in the request twice.`);
    seen.add(course);
    const plan = changes.find((c) => id(c.courseId) === course);
    if (!plan) {
      problems.push(`Course ${course} was not planned.`);
      continue;
    }
    if (id(r?.OLD_SECTION_CREATION_ID) !== id(plan.fromId)) {
      problems.push(`Course ${course}: old section is ${id(r?.OLD_SECTION_CREATION_ID)}, should be ${plan.fromId}.`);
    }
    if (id(r?.NEW_SECTION_CREATION_ID) !== id(plan.toId)) {
      problems.push(`Course ${course}: new section is ${id(r?.NEW_SECTION_CREATION_ID)}, should be ${plan.toId}.`);
    }
  }
  for (const c of changes) if (!seen.has(id(c.courseId))) problems.push(`Course ${c.courseId} is missing from the request.`);
  return { ok: problems.length === 0, problems };
}

/** Merge GetSectionScheduleData rows with the Change of Section page's own schedule rows. */
export function scheduleRows(addSchedule, changeSchedule) {
  const rows = Array.isArray(addSchedule) ? [...addSchedule] : [];
  const have = new Set(rows.map((r) => `${r.COURSE_CREATION_ID}:${r.CAMPUS_ROOM_ID}`));
  for (const r of changeSchedule ?? []) {
    const key = `${r.COURSE_CREATION_ID}:${r.SECTION_CREATION_ID}`;
    if (have.has(key)) continue;
    rows.push({ COURSE_CREATION_ID: r.COURSE_CREATION_ID, CAMPUS_ROOM_ID: r.SECTION_CREATION_ID, COURSE_NAME: r.OVERALL_SCHEDULE });
  }
  return rows;
}
