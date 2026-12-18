// Notices when Archers Hub adds or removes a section of a watched course.
//
// The bot remembers every section it has seen per course (store: `sections`).
// - A section that wasn't there before is marked new; its first open-slot
//   alert says "New section".
// - A section missing from MISSING_ROUNDS fresh lists in a row is gone. The
//   course's any-section watchers are told; their watches stay.
// - A one-section watch whose section is missing for MISSING_ROUNDS fresh lists
//   in a row is removed, and its owner is told.
// Waiting a few rounds means one odd answer from the site never removes anything.

import { matchesSection } from './poller.js';
import { openSlots } from './courseFinder.js';

export const MISSING_ROUNDS = 3;

/**
 * Compare this round's sections with what the bot saw before. Updates `known`
 * and each watch's `missing` count in place.
 *
 * An empty list is skipped: the bot can't tell a glitch from a dissolved
 * course. If none of the remembered sections is listed any more (e.g. a new
 * term started), the course starts over quietly instead of reporting every
 * section as removed and every new one as new.
 *
 * @param {object} known  { [course]: { [sectionKey]: { section, missing, isNew } } }
 * @param {Array<object>} watches
 * @param {Map<string, Array<object>>} sectionsByCourse  courses that failed to load are absent
 * @returns {{ notices: Array<{ guildId, course, sections: string[], stillWatching: string[], ended: string[] }>,
 *             endedWatches: Array<object>, changed: boolean }}
 *   one notice per server per course; endedWatches are the watches to delete
 */
export function trackSections(known, watches, sectionsByCourse, { missingRounds = MISSING_ROUNDS } = {}) {
  let changed = false;
  const gone = new Map(); // course -> section names removed this round
  const endedWatches = [];

  for (const [course, sections] of sectionsByCourse) {
    if (sections.length === 0) continue;
    const listed = new Set(sections.map((s) => s.key));
    const before = known[course];

    if (!before || !Object.keys(before).some((key) => listed.has(key))) {
      known[course] = Object.fromEntries(sections.map((s) => [s.key, { section: s.section, missing: 0, isNew: false }]));
      changed = true;
      continue;
    }

    for (const s of sections) {
      const entry = before[s.key];
      if (!entry) {
        before[s.key] = { section: s.section, missing: 0, isNew: true };
        changed = true;
      } else if (entry.missing !== 0 || entry.section !== s.section) {
        entry.missing = 0;
        entry.section = s.section;
        changed = true;
      }
    }
    for (const [key, entry] of Object.entries(before)) {
      if (listed.has(key)) continue;
      entry.missing += 1;
      changed = true;
      if (entry.missing >= missingRounds) {
        delete before[key];
        if (!gone.has(course)) gone.set(course, []);
        gone.get(course).push(entry.section);
      }
    }
  }

  // One-section watches whose section stopped being listed.
  for (const watch of watches) {
    if (!watch.section) continue;
    const sections = sectionsByCourse.get(watch.course);
    if (!sections?.length) continue;
    if (sections.some((s) => matchesSection(s, watch.section))) {
      if (watch.missing) {
        delete watch.missing;
        changed = true;
      }
      continue;
    }
    watch.missing = (watch.missing ?? 0) + 1;
    changed = true;
    if (watch.missing >= missingRounds) endedWatches.push(watch);
  }

  // Group what to say by server and course.
  const notices = new Map(); // `${guildId}|${course}` -> notice
  const noticeFor = (guildId, course) => {
    const id = `${guildId}|${course}`;
    if (!notices.has(id)) notices.set(id, { guildId, course, sections: new Set(), stillWatching: new Set(), ended: new Set() });
    return notices.get(id);
  };
  for (const [course, names] of gone) {
    for (const watch of watches) {
      if (watch.course !== course || watch.section) continue;
      const n = noticeFor(watch.guildId, course);
      names.forEach((name) => n.sections.add(name));
      n.stillWatching.add(watch.userId);
    }
  }
  for (const watch of endedWatches) {
    const n = noticeFor(watch.guildId, watch.course);
    n.sections.add(sectionName(watch.section, gone.get(watch.course)));
    n.ended.add(watch.userId);
  }

  return {
    notices: [...notices.values()].map((n) => ({
      ...n,
      sections: [...n.sections].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })),
      stillWatching: [...n.stillWatching],
      ended: [...n.ended],
    })),
    endedWatches,
    changed,
  };
}

/** The site's spelling of a watched section if it was just removed, else what the person typed. */
function sectionName(typed, goneNames = []) {
  return goneNames.find((name) => name.toUpperCase() === typed.trim().toUpperCase()) ?? typed;
}

/** Is this section new since the bot started following its course? */
export function isNewSection(known, section) {
  return Boolean(known[section.course]?.[section.key]?.isNew);
}

/**
 * A new section counts as new until it is first seen open (and so alerted).
 * Call after the round's alerts are planned.
 */
export function clearNewOnceOpen(known, sectionsByCourse) {
  let changed = false;
  for (const [course, sections] of sectionsByCourse) {
    for (const s of sections) {
      const entry = known[course]?.[s.key];
      if (entry?.isNew && openSlots(s) > 0) {
        entry.isNew = false;
        changed = true;
      }
    }
  }
  return changed;
}

/** Forget courses nobody watches any more, so watching one again starts fresh. */
export function forgetUnwatched(known, courses) {
  let changed = false;
  const keep = new Set(courses);
  for (const course of Object.keys(known)) {
    if (!keep.has(course)) {
      delete known[course];
      changed = true;
    }
  }
  return changed;
}
