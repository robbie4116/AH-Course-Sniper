// Decides whether a /watch request matches real sections, before it is saved.

import { openSlots } from './courseFinder.js';
import { matchesSection } from './poller.js';
import { privateText } from './messages.js';

const MAX_LISTED = 40;

/**
 * @param {string} course
 * @param {Array<object>} sections  the course's live sections
 * @param {string|null} wanted  section typed by the person, or null for any
 * @returns {{ error: string } | { section: string|null, matching: Array<object>, open: Array<object> }}
 *   section: the site's spelling of the section; open: matching sections open right now
 */
export function checkWatchTarget(course, sections, wanted) {
  if (sections.length === 0) return { error: privateText.noSections(course) };
  const matching = sections.filter((s) => matchesSection(s, wanted));
  if (matching.length === 0) {
    const names = [...new Set(sections.map((s) => s.section))].sort();
    const shown = names.length > MAX_LISTED ? [...names.slice(0, MAX_LISTED), '…'] : names;
    return { error: privateText.noSuchSection(course, wanted, shown) };
  }
  return {
    section: wanted ? matching[0].section : null,
    matching,
    open: matching.filter((s) => openSlots(s) > 0),
  };
}
