// Turns section data into short text for Discord messages.

const DAYS = {
  MONDAY: 'Mon',
  TUESDAY: 'Tue',
  WEDNESDAY: 'Wed',
  THURSDAY: 'Thu',
  FRIDAY: 'Fri',
  SATURDAY: 'Sat',
  SUNDAY: 'Sun',
};
const DAY_ORDER = Object.values(DAYS);

/**
 * Parse the site's schedule text into meetings, sorted by weekday.
 * "[ FRIDAY - 11:00 AM - 12:30 PM   : Room - L330 ] | [ ... ]"
 *   -> [{ day: 'Fri', start: '11:00 AM', end: '12:30 PM', room: 'L330' }, ...]
 * Parts that don't fit the pattern are kept as { raw }.
 */
export function parseSchedule(raw) {
  if (!raw) return [];
  return String(raw)
    .split('|')
    .map((part) => part.replace(/[[\]]/g, '').trim())
    .filter(Boolean)
    .map((part) => {
      // The room is sometimes missing: "MONDAY - 02:30 PM - 04:00 PM" or "... PM :".
      const m = part.match(/^(\w+)\s*-\s*(\d{1,2}:\d{2}\s*[AP]M)\s*-\s*(\d{1,2}:\d{2}\s*[AP]M)\s*(?::\s*(.*))?$/i);
      if (!m) return { raw: part.replace(/\s+/g, ' ') };
      return {
        day: DAYS[m[1].toUpperCase()] ?? m[1],
        start: m[2].replace(/\s+/g, ' ').toUpperCase(),
        end: m[3].replace(/\s+/g, ' ').toUpperCase(),
        room: (m[4] ?? '').trim().replace(/^Room\s*-\s*/i, ''), // '' when not listed
      };
    })
    .sort((a, b) => dayIndex(a) - dayIndex(b));
}

function dayIndex(meeting) {
  const i = DAY_ORDER.indexOf(meeting.day);
  return i === -1 ? 99 : i;
}

/** "02:30 PM", "04:00 PM" -> "2:30–4:00 PM";  "11:00 AM", "12:30 PM" -> "11:00 AM–12:30 PM" */
export function timeRange(start, end) {
  const [s, sAp] = splitTime(start);
  const [e, eAp] = splitTime(end);
  return sAp === eAp ? `${s}–${e} ${eAp}` : `${s} ${sAp}–${e} ${eAp}`;
}

function splitTime(t) {
  const [clock, ap] = t.split(' ');
  return [clock.replace(/^0(?=\d)/, ''), ap];
}

/** One line per meeting: "Tue 11:00 AM–12:30 PM · Online" */
export function meetingLines(meetings) {
  return meetings.map((m) => (m.raw ? m.raw : `${m.day} ${timeRange(m.start, m.end)} · ${roomName(m)}`));
}

/** Days with the same time merged: "Mon/Thu 2:30–4:00 PM" */
export function compactSchedule(meetings) {
  const groups = new Map();
  const extra = [];
  for (const m of meetings) {
    if (m.raw) {
      extra.push(m.raw);
      continue;
    }
    const range = timeRange(m.start, m.end);
    if (!groups.has(range)) groups.set(range, []);
    groups.get(range).push(m.day);
  }
  return [...[...groups].map(([range, days]) => `${days.join('/')} ${range}`), ...extra].join(', ');
}

/** "Online" if every meeting is online, "F2F" (face-to-face) if none are, "Hybrid" if mixed, null if unknown. */
export function modality(meetings) {
  const known = (meetings ?? []).filter((m) => !m.raw && m.room);
  if (known.length === 0) return null;
  const online = known.filter((m) => /online/i.test(m.room)).length;
  if (online === known.length) return 'Online';
  if (online === 0) return 'F2F';
  return 'Hybrid';
}

/** The meeting's room, or "Room not listed" when the site leaves it out. */
export const roomName = (m) => m.room || 'Room not listed';

/** plural(1, 'slot') -> "1 slot", plural(2, 'slot') -> "2 slots" */
export function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}
