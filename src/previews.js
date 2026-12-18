// Builds one example of every message, for /preview and `npm run preview`.

import * as msg from './messages.js';
import { parseSections, openSlots, isRestricted } from './courseFinder.js';

const row = (id, name, enlisted, capacity, schedule, teacher = null, remark = '') => ({
  SECTION_CREATION_ID: id,
  SECTION_NAME: name,
  CAPACITY: capacity,
  ENLISTED: enlisted,
  SCHEDULE: schedule,
  MAIN_TEACHER: teacher,
  SECTION_REMARK: remark,
});

/** Sample LCFILIA sections, shaped like the real API's, for when live data isn't available. Teachers are made up. */
export const SAMPLE_SECTIONS = parseSections(
  [
    row(1, 'N90A', 3, 45, '[ MONDAY - 02:30 PM - 04:00 PM   : Online ] | [ THURSDAY - 02:30 PM - 04:00 PM   : Room - L110 ]', 'Juan Dela Cruz'),
    row(2, 'N90B', 2, 45, '[ TUESDAY - 07:30 AM - 09:00 AM   : Online ] | [ FRIDAY - 07:30 AM - 09:00 AM   : Online ]'),
    row(3, 'Z14', 20, 20, '[ MONDAY - 02:30 PM - 04:00 PM   : Online ] | [ THURSDAY - 02:30 PM - 04:00 PM   : Room - L226 ]', 'Maria Santos'),
    row(4, 'Y04', 20, 20, '[ MONDAY - 02:30 PM - 04:00 PM   : Room - J211 ] | [ THURSDAY - 02:30 PM - 04:00 PM   : Room - J211 ]', 'Jose Reyes'),
    row(6, 'N91', 30, 45, '[ WEDNESDAY - 09:15 AM - 10:45 AM   : Room - L110 ] | [ SATURDAY - 09:15 AM - 10:45 AM   : Online ]', 'Carlo Garcia', 'RESTRICTED'),
    row(5, 'M01', 40, 40, '[ TUESDAY - 12:45 PM - 02:15 PM   : Room - L109 ] | [ FRIDAY - 12:45 PM - 02:15 PM   : Online ]', 'Ana Lim'),
  ],
  'LCFILIA',
);

/**
 * @param {object} p
 * @param {Array<object>} p.sections  LCFILIA sections (live or SAMPLE_SECTIONS)
 * @param {string|null} p.term
 * @param {{ id: string, name: string, iconUrl?: string }} p.person  shown as the one running commands
 * @param {string|null} p.channelId
 * @returns {Array<{ label: string, payload: object }>}
 */
export function buildPreviews({ sections, term, person, channelId, max, intervalSeconds, courseFinderUrl }) {
  const unrestrictedOpen = (s) => openSlots(s) > 0 && !isRestricted(s);
  const open = sections.find(unrestrictedOpen) ?? SAMPLE_SECTIONS.find(unrestrictedOpen);
  const restricted = sections.find((s) => openSlots(s) > 0 && isRestricted(s)) ?? SAMPLE_SECTIONS.find(isRestricted);
  const full = sections.find((s) => openSlots(s) === 0) ?? sections[0];
  const course = sections[0]?.course ?? 'LCFILIA';
  const watchFull = { userId: person.id, course, section: full.section, notified: [] };
  const watchAny = { userId: person.id, course, section: null, notified: sections.filter((s) => openSlots(s) > 0).map((s) => s.key) };
  const watchOpen = { userId: person.id, course, section: open.section, notified: [open.key] };
  const who = { name: person.name, iconUrl: person.iconUrl };
  const p = msg.privateText;

  return [
    { label: 'Slot alert (public, pings the watchers)', payload: msg.slotAlert({ section: open, userIds: [person.id], courseFinderUrl, term }) },
    { label: 'Slot alert, restricted section (public)', payload: msg.slotAlert({ section: restricted, userIds: [person.id], courseFinderUrl, term }) },
    { label: 'Slot alert, restriction lifted (public)', payload: msg.slotAlert({ section: { ...restricted, remark: '' }, userIds: [person.id], courseFinderUrl, term, lifted: true }) },
    { label: 'Slot alert, new section (public)', payload: msg.slotAlert({ section: open, userIds: [person.id], courseFinderUrl, term, isNew: true }) },
    { label: 'Slot alert, new restricted section (public)', payload: msg.slotAlert({ section: restricted, userIds: [person.id], courseFinderUrl, term, isNew: true }) },
    {
      label: 'Section removed (public, pings its watchers)',
      payload: msg.sectionRemoved({ course, sections: [full.section], ended: [person.id], stillWatching: [person.id], term }),
    },
    { label: '/watch on a full section (public)', payload: msg.watchAdded({ watch: watchFull, person: who, sections: [full] }) },
    { label: '/watch on a section that is open now (public)', payload: msg.watchAdded({ watch: watchOpen, person: who, sections: [open] }) },
    { label: '/watch on a whole course (public)', payload: msg.watchAdded({ watch: watchAny, person: who, sections }) },
    { label: '/watch when Archers Hub is unreachable (public)', payload: msg.watchAdded({ watch: watchFull, person: who, sections: null }) },
    { label: '/unwatch (public)', payload: msg.watchRemoved({ watch: watchFull, person: who }) },
    { label: '/mywatches (public)', payload: msg.watchList({ person: who, watches: [watchFull, watchAny], total: 3, max }) },
    { label: '/sections (public)', payload: msg.sectionList({ course, sections, term, courseFinderUrl, person: who }) },
    {
      label: '/status (public)',
      payload: msg.statusReport({
        status: { loggedIn: true, lastRoundAt: new Date(Date.now() - 60_000), lastError: null },
        serverWatches: 4,
        serverPeople: 2,
        courses: 6,
        intervalSeconds,
      }),
    },
    { label: '/help (public)', payload: msg.help({ max, channelId, intervalSeconds }) },
    { label: '/setup (public, posted in the bot channel)', payload: msg.setupDone({ max }) },
    {
      label: 'Login needed (to you)',
      payload: msg.loginNeeded({ ownerId: person.id, reason: 'Google wants the password again (Google session expired).' }),
    },
    { label: 'Login fixed (to you)', payload: msg.loginFixed() },
    { label: 'Mistake: course not offered (private)', payload: msg.problem(p.courseNotOffered('GERIZL')) },
    {
      label: 'Mistake: no such section (private)',
      payload: msg.problem(p.noSuchSection(course, 'S99', sections.map((s) => s.section).sort())),
    },
    { label: 'Mistake: watch limit (private)', payload: msg.problem(p.atLimit(max)) },
    { label: 'Mistake: wrong channel (private)', payload: msg.problem(p.wrongChannel(channelId ?? '0')) },
    { label: '/sections while logging back in (private)', payload: msg.problem(p.lookupUnavailable('relogging')) },
    { label: '/sections when Archers Hub is too slow (private)', payload: msg.problem(p.lookupUnavailable('slow')) },
    ...autoEnlistPreviews({ person, who }),
  ];
}

/** Every auto-enlist card (owner only). Made-up courses and sections. */
function autoEnlistPreviews({ person, who }) {
  const a = msg.autoEnlistText;
  const target = { id: 't1', course: 'GERIZAL', sections: ['S11', 'S13'] };
  const targets = [target, { id: 't2', course: 'LCLSTRI', sections: ['Y15', 'Y16'], priority: 'any' }];
  const base = { trigger: ['GERIZAL S11'], saves: [], satisfied: [], holding: [], waiting: [], problems: [], paused: null, danger: false };
  const step = (result, outcome, diff = []) => ({ changes: ['GERIZAL S12 → S11'], outcome, diff, result });
  const report = (label, result, mode) => ({ label, payload: msg.autoEnlistReport({ result, ownerId: person.id, mode }) });
  return [
    { label: '/autoenlist add (public)', payload: msg.autoEnlistAdded({ course: 'GERIZAL', sections: ['S11', 'S13'], how: 'added', person: who, mode: 'live' }) },
    {
      label: '/autoenlist add, any of these (public)',
      payload: msg.autoEnlistAdded({ course: 'LCLSTRI', sections: ['Y15', 'Y16', 'Z34'], priority: 'any', how: 'added', person: who, mode: 'live' }),
    },
    { label: '/autoenlist add, replacing a target (public)', payload: msg.autoEnlistAdded({ course: 'GERIZAL', sections: ['S11'], how: 'updated', person: who, mode: 'dry' }) },
    { label: '/autoenlist remove (public)', payload: msg.autoEnlistRemoved({ target, person: who }) },
    { label: '/autoenlist list (public)', payload: msg.autoEnlistList({ settings: { mode: 'live', paused: null, targets }, person: who }) },
    {
      label: '/autoenlist list while paused (public)',
      payload: msg.autoEnlistList({ settings: { mode: 'live', paused: { reason: 'An attempt did not go through: the site showed a pop-up and saved nothing.' }, targets }, person: who }),
    },
    { label: '/autoenlist mode live (public)', payload: msg.autoEnlistMode({ mode: 'live', person: who }) },
    { label: '/autoenlist mode dry (public)', payload: msg.autoEnlistMode({ mode: 'dry', person: who }) },
    { label: '/autoenlist resume (public)', payload: msg.autoEnlistResumed({ person: who, wasPaused: 'A clash pop-up appeared.' }) },
    { label: '/autoenlist resume, not paused (public)', payload: msg.autoEnlistResumed({ person: who, wasPaused: null }) },
    { label: '/autoenlist test, while running (public)', payload: msg.autoEnlistTesting({ person: who, targets }) },
    report('Auto-enlist: dry run passed', { ...base, dryRun: true, saves: [step('dry-ok', 'the bot stopped the save request on purpose (dry run). It matched the plan exactly')] }, 'dry'),
    report('Auto-enlist: enlisted (pings you)', { ...base, dryRun: false, saves: [step('done', 'saved request sent; the site answered 1 (saved)', ['GERIZAL: section 12 -> 11'])] }, 'live'),
    report(
      'Auto-enlist: got a lower choice (pings you)',
      { ...base, dryRun: false, trigger: ['GERIZAL S13'], saves: [{ ...step('done', 'saved request sent; the site answered 1 (saved)', ['GERIZAL: section 12 -> 13']), changes: ['GERIZAL S12 → S13'] }], holding: ['GERIZAL: holding S13, still trying for S11'] },
      'live',
    ),
    report(
      'Auto-enlist: added on Add/Drop, seat held (pings you)',
      {
        ...base,
        dryRun: false,
        trigger: ['CSC700M G01'],
        saves: [
          {
            via: 'adddrop',
            changes: ['CSC700M: add G01'],
            outcome: 'Save request sent; the site answered 1 (saved)',
            diff: ['CSC700M: added (section 65)'],
            seat: ['CSC700M G01: seat held. It shows as enlisted (open slots 8 → 7).'],
            result: 'done',
          },
        ],
      },
      'live',
    ),
    report(
      'Auto-enlist: added on Add/Drop, maybe a draft (pings you)',
      {
        ...base,
        dryRun: false,
        trigger: ['CSC700M G01'],
        saves: [
          {
            via: 'adddrop',
            changes: ['CSC700M: add G01'],
            outcome: 'Save request sent; the site answered 1 (saved)',
            diff: ['CSC700M: added (section 65)'],
            seat: ['CSC700M G01: saved, but not shown as enlisted yet. It may only count after Final Submit; do that by hand if you want it locked in (open slots 8 → 8).'],
            result: 'done',
          },
        ],
      },
      'live',
    ),
    report(
      'Auto-enlist: section changed on Add/Drop (pings you)',
      {
        ...base,
        dryRun: false,
        saves: [{ via: 'adddrop', changes: ['GERIZAL Y02 → Y01'], outcome: 'Proceed request sent; the site answered 1 (saved)', diff: ['GERIZAL: section 766 -> 703'], result: 'done' }],
      },
      'live',
    ),
    report(
      "Auto-enlist: a course can't be added on Add/Drop (pings you once)",
      {
        ...base,
        dryRun: false,
        trigger: ['CSC700M G01'],
        blocked: ["CSC700M (G01): isn't on your Add/Drop page's Add course list, so you may not be allowed to add it"],
        newBlocked: true,
      },
      'live',
    ),
    report(
      "Auto-enlist: a course isn't on the enlistment page (pings you once)",
      {
        ...base,
        dryRun: false,
        trigger: ['CSC700M G01'],
        blocked: ["CSC700M (G01): isn't on your enlistment page's step 2 course list, so it can't be enlisted there"],
        newBlocked: true,
      },
      'live',
    ),
    report('Auto-enlist: section filled first', { ...base, dryRun: false, saves: [step('full', 'stopped before saving: GERIZAL S11 filled up before saving.')], waiting: ['LCLSTRI (Y03): none of its sections has a slot'] }, 'live'),
    report('Auto-enlist: already in first choice', { ...base, dryRun: false, satisfied: ['GERIZAL S11'] }, 'live'),
    report(
      'Auto-enlist: paused after a clash (pings you)',
      { ...base, dryRun: false, saves: [step('not-saved', 'the site showed a pop-up and saved nothing: "Clash Occured"')], paused: 'An attempt did not go through: the site showed a pop-up and saved nothing.' },
      'live',
    ),
    report(
      'Auto-enlist: unplanned change, danger (pings you)',
      { ...base, dryRun: false, danger: true, saves: [step('danger', 'saved request sent; the site answered 4 (section capacity is full)', ['GERIZAL: section 12 -> 11', 'CSSECDV: DROPPED (was section 2153)'])], paused: 'Your enlistment changed in a way that was not planned. Check it now.' },
      'live',
    ),
    { label: 'Mistake: bad section list (private)', payload: msg.problem(a.badSections('S11 & S1-3')) },
    { label: 'Mistake: no such section (private)', payload: msg.problem(a.unknownSections('GERIZAL', ['S99'], ['S11', 'S12', 'S13'])) },
  ];
}
