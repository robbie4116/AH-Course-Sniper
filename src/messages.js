// Every message the bot sends, in one place. Each function returns a Discord
// message payload: { content?, embeds: [embed] }. Embeds are the cards with a
// colored bar. Mentions inside an embed show a name but never ping, so a
// message that must ping puts the mentions in `content`, above the card.
//
// Bar colors: green = open / good news, blurple = normal result,
// orange = needs your attention, red = mistake.
// Status marks: 🟢 open, 🔒 open but restricted, 🔴 full, ⚪ unknown.
// Preview everything in Discord with /preview (owner only).

import { openSlots, isRestricted } from './courseFinder.js';
import { modality, plural, roomName, timeRange } from './format.js';

export const COLORS = {
  green: 0x57f287,
  blurple: 0x5865f2,
  orange: 0xf0a030,
  red: 0xed4245,
};

const OPEN = '🟢';
const RESTRICTED = '🔒';
const FULL = '🔴';
const UNKNOWN = '⚪';
const FOOTER = 'AH Slot Watcher';
const LIMITS = { title: 256, description: 4096, fieldName: 256, fieldValue: 1024, footer: 2048, author: 256 };
const OPEN_BLOCKS_IN_WATCH = 5; // open sections shown as blocks in a /watch reply
const OPEN_BLOCKS_IN_SECTIONS = 10; // ...and in /sections
const REMARK_MAX = 150; // longer remarks are cut in section blocks

const user = (id) => `<@${id}>`;
const channel = (id) => `<#${id}>`;
const chip = (text) => `\`${text}\``;
const bySection = (a, b) => a.section.localeCompare(b.section, 'en', { numeric: true });

/** Plain-text name of a watch, e.g. "LCFILIA Z14" or "LCFILIA (any section)". */
export const watchLabel = (w) => (w.section ? `${w.course} ${w.section}` : `${w.course} (any section)`);
/** Bold name of a watch for descriptions. */
export const watchName = (w) => (w.section ? `**${w.course} ${w.section}**` : `**${w.course}** (any section)`);

function cut(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Join lines, stopping before the limit and saying how many were left out. */
function fitLines(lines, max = LIMITS.fieldValue) {
  const out = [];
  let length = 0;
  for (let i = 0; i < lines.length; i++) {
    const more = `…and ${lines.length - i} more`;
    if (length + lines[i].length + 1 + more.length > max) {
      out.push(more);
      break;
    }
    out.push(lines[i]);
    length += lines[i].length + 1;
  }
  return out.join('\n') || '​';
}

/** Build one embed, keeping every part inside Discord's limits. */
function embed({ color, title, url, author, description, fields = [], footer = FOOTER, timestamp = true }) {
  const e = { color };
  if (title) e.title = cut(title, LIMITS.title);
  if (url) e.url = url;
  if (author) e.author = { name: cut(author.name, LIMITS.author), ...(author.iconUrl ? { icon_url: author.iconUrl } : {}) };
  if (description) e.description = cut(description, LIMITS.description);
  if (fields.length) {
    e.fields = fields.slice(0, 25).map((f) => ({
      name: cut(f.name, LIMITS.fieldName),
      value: cut(f.value || '​', LIMITS.fieldValue),
      inline: Boolean(f.inline),
    }));
  }
  if (footer) e.footer = { text: cut(footer, LIMITS.footer) };
  if (timestamp) e.timestamp = new Date().toISOString();
  return e;
}

/** One line per meeting: "`Mon` 2:30–4:00 PM · Online" */
function scheduleLines(meetings) {
  if (!meetings?.length) return 'Not listed';
  return meetings.map((m) => (m.raw ? m.raw : `${chip(m.day)} ${timeRange(m.start, m.end)} · ${roomName(m)}`)).join('\n');
}

/**
 * One open section as its own block:
 *   🟢 N90A · 42 of 45 open
 *   Juan Dela Cruz · Hybrid
 *   `Mon` 2:30–4:00 PM · Online
 */
function openSectionField(s) {
  const about = [s.teacher, modality(s.meetings)].filter(Boolean).join(' · ');
  const restricted = isRestricted(s);
  return {
    name: `${restricted ? RESTRICTED : OPEN} ${s.section} · ${openSlots(s)} of ${s.capacity} open${restricted ? ' · Restricted' : ''}`,
    value: [about, remarkLine(s, REMARK_MAX), s.meetings?.length ? scheduleLines(s.meetings) : 'Schedule not listed']
      .filter(Boolean)
      .join('\n'),
  };
}

/** A remark that is just "RESTRICTED" adds nothing to the 🔒 in the heading. */
const bareRestricted = (s) => /^restricted\.?$/i.test(s.remark ?? '');

/**
 * The section's remark as one line, or '' if it has none or it's a bare
 * "RESTRICTED" (the heading already says so). Restricted ones stay plain so
 * the 🔒 isn't repeated; other notes are in italics.
 */
function remarkLine(s, max = LIMITS.fieldValue) {
  if (!s.remark || bareRestricted(s)) return '';
  return isRestricted(s) ? cut(s.remark, max) : `*${cut(s.remark, max)}*`;
}

/** Unrestricted open sections first, then restricted ones, each in name order. */
const byAccess = (a, b) => isRestricted(a) - isRestricted(b) || bySection(a, b);

/** Open sections as blocks, up to `limit`, then a line saying how many more. */
function openSectionFields(open, limit, moreHint) {
  const fields = open.slice(0, limit).map(openSectionField);
  const rest = open.length - limit;
  if (rest > 0) fields.push({ name: `…and ${rest} more open`, value: moreHint });
  return fields;
}

const scheduleField = (s) => {
  const mode = modality(s.meetings);
  return { name: mode ? `Schedule · ${mode}` : 'Schedule', value: scheduleLines(s.meetings) };
};

/** "🟢 2 open  ·  🔒 1 restricted  ·  🔴 9 full", leaving out zero counts except open. */
function counts(sections) {
  const open = sections.filter((s) => openSlots(s) > 0);
  const restricted = open.filter(isRestricted).length;
  const parts = [`${OPEN} ${open.length - restricted} open`];
  if (restricted) parts.push(`${RESTRICTED} ${restricted} restricted`);
  parts.push(`${FULL} ${sections.length - open.length} full`);
  return parts.join('  ·  ');
}

// ---------- Posted in the channel ----------

/**
 * @param {boolean} [p.lifted]  the section was restricted when last pinged, and isn't now
 * @param {boolean} [p.isNew]  Archers Hub added the section after the bot started checking the course
 */
export function slotAlert({ section: s, userIds, courseFinderUrl, term, lifted = false, isNew = false }) {
  const mode = modality(s.meetings);
  const restricted = isRestricted(s);
  const fields = [];
  if (s.teacher) fields.push({ name: 'Teacher', value: s.teacher, inline: true });
  if (mode) fields.push({ name: 'Mode', value: mode, inline: true });
  fields.push({ name: 'Schedule', value: scheduleLines(s.meetings) });

  const seats = `**${openSlots(s)}** of **${s.capacity}** seats open`;
  const newTag = isNew ? ' · 🆕 New' : '';
  const lines = [restricted ? `${RESTRICTED} ${seats} · **Restricted**${newTag}` : `${OPEN} ${seats}${newTag}`];
  if (lifted) lines.push('🔓 No longer restricted.');
  const remark = remarkLine(s);
  if (remark) lines.push(remark);

  const what = isNew
    ? restricted ? 'New restricted section open' : 'New section open'
    : restricted ? 'Restricted slot open' : lifted ? 'Restriction lifted' : 'Slot open';
  return {
    content: `${what} for ${userIds.map(user).join(' ')}`,
    embeds: [
      embed({
        color: restricted ? COLORS.orange : COLORS.green,
        author: { name: term ? `Archers Hub · ${term}` : 'Archers Hub' },
        title: `${s.course} ${s.section}`,
        url: courseFinderUrl,
        description: lines.join('\n'),
        fields,
      }),
    ],
  };
}

/**
 * Sections of a watched course that Archers Hub no longer lists.
 * @param {object} p
 * @param {string} p.course
 * @param {string[]} p.sections  section names
 * @param {string[]} p.stillWatching  people watching the whole course: their watch stays
 * @param {string[]} p.ended  people whose one-section watch was removed
 */
export function sectionRemoved({ course, sections, stillWatching = [], ended = [], term }) {
  const one = sections.length === 1;
  const names = sections.map((name) => `**${name}**`);
  const listed = one ? '' : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are `;
  const lines = [`${one ? 'No' : `${listed}no`} longer listed this term.`];
  if (ended.length) lines.push(`Watch ended: ${ended.map(user).join(' ')}`);
  if (stillWatching.length) lines.push(`Still watching other ${course} sections: ${stillWatching.map(user).join(' ')}`);
  const title = one ? `${course} ${sections[0]} removed` : `${course} · ${plural(sections.length, 'section')} removed`;
  return {
    content: `${one ? 'Section' : 'Sections'} removed for ${[...new Set([...ended, ...stillWatching])].map(user).join(' ')}`,
    embeds: [
      embed({
        color: COLORS.orange,
        author: { name: term ? `Archers Hub · ${term}` : 'Archers Hub' },
        title,
        description: lines.join('\n'),
      }),
    ],
  };
}

export function setupDone({ max }) {
  return {
    embeds: [
      embed({
        color: COLORS.green,
        title: 'Slot alerts are set up here',
        description: `Use \`/watch\` to get pinged when a full class opens up.\nEveryone can watch up to **${max}** sections.`,
        footer: `${FOOTER} · Type /help to see how it works`,
      }),
    ],
  };
}

export function loginNeeded({ ownerId, reason }) {
  return {
    content: `${user(ownerId)} Archers Hub login needed`,
    embeds: [
      embed({
        color: COLORS.orange,
        title: 'Archers Hub login needed',
        description: "The bot couldn't get back into Archers Hub by itself. Checking is paused, but it keeps retrying on its own.",
        fields: [
          { name: 'Reason', value: cut(reason, LIMITS.fieldValue) },
          {
            name: 'What to do',
            value:
              "The bot's Chrome window should be on screen now. Log in there and checking resumes by itself. " +
              "If you can't see it, run `/browser show` or `npm run browser`.",
          },
        ],
      }),
    ],
  };
}

export function loginFixed() {
  return {
    embeds: [embed({ color: COLORS.green, title: 'Logged back in to Archers Hub', description: 'Checking has resumed.' })],
  };
}

// ---------- Command results (public) ----------

/**
 * @param {object} p
 * @param {object} p.watch
 * @param {{ name: string, iconUrl?: string }} p.person  who ran the command
 * @param {Array<object>|null} p.sections  matching sections, or null if they couldn't be checked
 */
export function watchAdded({ watch, person, sections }) {
  const card = { color: COLORS.blurple, author: person, title: `Now watching ${watchLabel(watch)}` };

  if (!sections) {
    return {
      embeds: [
        embed({
          ...card,
          description:
            `${UNKNOWN} Couldn't reach Archers Hub to check this, so it was saved as typed.\n` +
            "You'll still be pinged when a slot opens.",
        }),
      ],
    };
  }

  // One section
  if (watch.section) {
    const s = sections[0];
    const isOpen = openSlots(s) > 0;
    const openMark = isRestricted(s) ? `${RESTRICTED} Open · Restricted` : `${OPEN} Open`;
    const fields = [
      { name: 'Status', value: isOpen ? openMark : `${FULL} Full`, inline: true },
      isOpen
        ? { name: 'Seats open', value: `${openSlots(s)} of ${s.capacity}`, inline: true }
        : { name: 'Enlisted', value: `${s.enrolled} / ${s.capacity}`, inline: true },
    ];
    if (s.teacher) fields.push({ name: 'Teacher', value: s.teacher, inline: true });
    const note = remarkLine(s);
    if (note) fields.push({ name: 'Note', value: note });
    fields.push(scheduleField(s));
    return {
      embeds: [
        embed({
          ...card,
          fields,
          footer: isOpen ? "It's open now. You'll be pinged if it fills up and opens again." : "You'll be pinged when a slot opens.",
        }),
      ],
    };
  }

  // Whole course
  const open = sections.filter((s) => openSlots(s) > 0).sort(byAccess);
  if (open.length === 0) {
    return {
      embeds: [
        embed({
          ...card,
          description: `${FULL} All ${plural(sections.length, 'section')} are full. You'll be pinged when one opens.`,
        }),
      ],
    };
  }
  return {
    embeds: [
      embed({
        ...card,
        description: counts(sections),
        fields: openSectionFields(open, OPEN_BLOCKS_IN_WATCH, `See them all with \`/sections ${watch.course}\``),
        footer: 'Open sections ping only if they fill up and open again.',
      }),
    ],
  };
}

export function watchRemoved({ watch, person }) {
  return {
    embeds: [embed({ color: COLORS.blurple, author: person, title: `Stopped watching ${watchLabel(watch)}` })],
  };
}

export function allWatchedCourses({ courses, person }) {
  const sorted = [...courses].sort();
  const list = sorted.map(chip).join('\n');
  const oversized = list.length > LIMITS.description;
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        author: person,
        title: 'Monitored courses',
        description: oversized ? 'The full list is attached.' : list || 'No watches or auto-enlist targets yet.',
        footer: `${FOOTER} · ${plural(sorted.length, 'course')} from watches and auto-enlist targets`,
      }),
    ],
    ...(oversized ? { files: [{ attachment: Buffer.from(sorted.join('\n'), 'utf8'), name: 'watched-courses.txt' }] } : {}),
  };
}

export function watchList({ person, watches, total, max }) {
  // A watch's `notified` holds the sections that were open at the last check.
  // Restricted ones are stored as "key#r" (see alertKey in poller.js).
  const lines = watches.map((w) => {
    const openNow = w.notified.length;
    if (openNow === 0) return `${FULL} ${watchName(w)} · Full`;
    const restricted = w.notified.filter((k) => k.endsWith('#r')).length;
    if (restricted === openNow) {
      return w.section
        ? `${RESTRICTED} ${watchName(w)} · Open, restricted`
        : `${RESTRICTED} ${watchName(w)} · ${restricted} open, restricted`;
    }
    if (w.section) return `${OPEN} ${watchName(w)} · Open`;
    return `${OPEN} ${watchName(w)} · ${openNow - restricted} open${restricted ? `, ${restricted} restricted` : ''}`;
  });
  const elsewhere = total - watches.length;
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        author: person,
        title: 'Watchlist',
        description: lines.length ? fitLines(lines, LIMITS.description) : 'Nothing here yet. Add one with `/watch`.',
        footer: `${FOOTER} · ${total} of ${max} used${elsewhere > 0 ? ` (${elsewhere} in other servers)` : ''}`,
      }),
    ],
  };
}

/**
 * @param {{ name: string, iconUrl?: string }} [p.person]  who ran the command; the term moves to the footer
 */
export function sectionList({ course, sections, term, courseFinderUrl, person }) {
  const open = sections.filter((s) => openSlots(s) > 0).sort(byAccess);
  const full = sections.filter((s) => openSlots(s) === 0).sort(bySection);
  const restricted = open.filter(isRestricted).length;
  const free = open.length - restricted;

  const fields = openSectionFields(open, OPEN_BLOCKS_IN_SECTIONS, 'Check the Course Finder for the rest.');
  if (full.length) {
    fields.push({ name: `${FULL} Full (${full.length})`, value: fitLines([full.map((s) => chip(s.section)).join(' ')]) });
  }

  return {
    embeds: [
      embed({
        color: free ? COLORS.green : COLORS.blurple,
        author: person ?? { name: term ? `Archers Hub · ${term}` : 'Archers Hub' },
        footer: [FOOTER, person ? term : null].filter(Boolean).join(' · '),
        title: `${course} · ${free} of ${plural(sections.length, 'section')} open${restricted ? ` · ${restricted} restricted` : ''}`,
        url: courseFinderUrl,
        description: !open.length
          ? `${FULL} Every section is full right now.`
          : !free
            ? 'Only restricted sections have open seats.'
            : undefined,
        fields,
      }),
    ],
  };
}

export function statusReport({ status, serverWatches, serverPeople, courses, intervalSeconds }) {
  const login =
    status.loggedIn === null
      ? chip('Not checked yet')
      : status.loggedIn
        ? chip('Logged in')
        : `${chip('Logged out')} ${status.needsHuman ?? ''}`;
  const last = status.lastRoundAt ? `<t:${Math.floor(status.lastRoundAt.getTime() / 1000)}:R>` : 'None yet';
  return {
    embeds: [
      embed({
        color: status.loggedIn === false ? COLORS.orange : COLORS.blurple,
        title: 'Bot status',
        fields: [
          { name: 'Archers Hub', value: login, inline: true },
          { name: 'Last check', value: `${last}${status.lastError ? `\n-# ${status.lastError}` : ''}`, inline: true },
          { name: 'Interval', value: chip(`~${intervalSeconds}s`), inline: true },
          { name: 'This server', value: `${plural(serverWatches, 'watch', 'watches')} from ${plural(serverPeople, 'person', 'people')}`, inline: true },
          { name: 'Checking', value: plural(courses, 'course'), inline: true },
        ],
      }),
    ],
  };
}

export function help({ max, channelId, intervalSeconds }) {
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        title: 'AH Slot Watcher',
        description:
          `Pings you when a full class on Archers Hub gets an open slot. Checks every ~${intervalSeconds} seconds.\n` +
          (channelId ? `Use the commands in ${channel(channelId)}.` : 'A server manager needs to run `/setup` first.'),
        fields: [
          {
            name: 'Commands',
            value: [
              '`/watch course [section]` Watch a section, or the whole course if you leave out the section',
              '`/unwatch` Stop watching one',
              `\`/mywatches\` Your list (up to ${max})`,
              '`/sections course` Every section and its open slots right now',
              '`/status` Check the bot is running',
              '`/autoenlist` Bot owner only: enlist automatically when a target section opens',
            ].join('\n'),
          },
          {
            name: 'Good to know',
            value: [
              '• Any course offered this term works. Start typing its code to see suggestions.',
              '• You get one ping per opening. If the section fills and opens again, you get pinged again.',
              '• Watching a whole course covers sections added later. Their ping is marked 🆕 New.',
              "• If a section is taken down, you're told. A watch on just that section is removed.",
              '• Slots go fast. Enlist as soon as you see the ping.',
            ].join('\n'),
          },
        ],
        footer: `${FOOTER} · 🔒 marks restricted sections. The bot can't tell who they're open to.`,
        timestamp: false,
      }),
    ],
  };
}

// ---------- Private: mistakes and problems (only the person sees these) ----------

/** Wrap a private line of text in a small red card. */
export function problem(text) {
  return { embeds: [embed({ color: COLORS.red, description: text, footer: null, timestamp: false })] };
}

/** Private confirmations for the owner's /browser command. */
export const ownerText = {
  browserShown: () => "The bot's Chrome window is on screen. Use `/browser hide` when you're done.",
  browserHidden: () => "The bot's Chrome window is hidden again.",
};

export const privateText = {
  notSetUp: () => "This server isn't set up yet. Someone with **Manage Server** needs to run `/setup` first.",
  wrongChannel: (channelId) => `Use the bot in ${channel(channelId)}.`,
  setupElsewhere: (channelId) => `Done. Alerts and commands now go in ${channel(channelId)}.`,
  cannotPost: (channelId) => `I can't post in ${channel(channelId)}. Give me **View Channel**, **Send Messages** and **Embed Links** there.`,
  badCourseCode: (code) => `\`${code}\` isn't a course code. Use letters and numbers, like **GERIZAL**.`,
  courseNotOffered: (code) => `**${code}** isn't offered this term. Check the code and try again.`,
  noSections: (code) => `**${code}** has no sections this term, so there's nothing to watch.`,
  noSuchSection: (code, wanted, names) => `**${code}** has no section **${wanted}**.\n-# Sections: ${names.join(', ')}`,
  alreadyWatching: (name) => `You're already watching ${name}.`,
  atLimit: (max) => `You're at the limit of ${max} watches. Remove one with \`/unwatch\` first.`,
  pickFromList: () => 'Pick one of your watches from the list.',
  ownerOnly: () => 'Only the bot owner can use this.',
  browserNotShown: (message) => `Couldn't bring the Chrome window on screen: ${message}`,
  browserStaysVisible: () => "The window stays on screen while a login is needed. It hides by itself once you're logged in.",
  browserNotHidden: () => 'Hiding is turned off (`HIDE_BROWSER=false` in `.env`).',
  failed: (message) => `Something went wrong: ${message}`,
  lookupUnavailable: (reason) =>
    ({
      needsHuman: "I'm logged out of Archers Hub, so I can't look that up right now. The bot owner has been told. Try again later.",
      relogging: "I'm logging back in to Archers Hub. Try again in a minute or two.",
      slow: 'Archers Hub is too slow to answer right now. Try again in a minute.',
    })[reason] ?? "I can't reach Archers Hub right now. Try again in a minute.",
};

// ---------- Auto-enlist (owner only) ----------

const BUTTONS =
  'Only **Save & Next** (enlistment page) or, after Final Submit, **Save** / **Proceed** (Add/Drop page) are used. Never Final Submit, never a drop.';

const RESULT_LINE = {
  done: '✅ Saved and checked: the enlistment now matches the plan.',
  submitted: '📨 Sent. The site lists the section change as submitted but not done yet (waiting for approval).',
  'done-unclear': '⚠️ Saved and it matches the plan, but the bot lost track part-way. Check it anyway.',
  'dry-ok': '🧪 Dry run passed: the request matched the plan exactly and was stopped before sending.',
  'dry-problem': '🧪 Dry run found a problem (nothing was sent).',
  full: '⏳ The section filled before the save. Nothing changed; still waiting.',
  'not-saved': '⏸️ Not saved. Nothing changed. Auto-enlist is paused.',
  danger: '🚨 YOUR ENLISTMENT CHANGED IN A WAY THAT WAS NOT PLANNED.',
};

/** The result of one auto-enlist run. Pings the owner when something was saved or went wrong. */
export function autoEnlistReport({ result, ownerId, mode, person = null }) {
  const live = !result.dryRun;
  const urgent = result.danger || Boolean(result.paused);
  const saved = result.saves.some((s) => s.result === 'done' || s.result === 'done-unclear' || s.result === 'submitted');
  // A target the page won't let you enlist in: told once (newBlocked), and pings you.
  const cantEnlist = Boolean(result.newBlocked);
  const color = result.danger
    ? COLORS.red
    : urgent || (cantEnlist && !saved)
      ? COLORS.orange
      : saved || result.satisfied.length
        ? COLORS.green
        : COLORS.blurple;
  const title = result.danger
    ? '🚨 Auto-enlist: check your enlistment NOW'
    : result.paused
      ? 'Auto-enlist paused'
      : saved
        ? 'Auto-enlist: enlisted'
        : cantEnlist
          ? "Auto-enlist: a target can't be enlisted"
          : live
          ? 'Auto-enlist'
          : 'Auto-enlist dry run';

  const fields = [];
  if (result.trigger?.length) fields.push({ name: 'Open now', value: result.trigger.join(', ') });
  for (const [i, s] of result.saves.entries()) {
    fields.push({
      name: `${result.saves.length > 1 ? `Save ${i + 1}: ` : ''}${s.changes.join(' + ')}`,
      value: [
        RESULT_LINE[s.result] ?? s.result,
        ...(s.seat ?? []).map((line) => `🎟️ ${line}`),
        `-# ${s.via === 'adddrop' ? 'Add/Drop page · ' : ''}${s.outcome}`,
        ...(s.diff.length ? ['Changes on the site:', ...s.diff.map((d) => `• ${d}`)] : []),
      ].join('\n'),
    });
  }
  if (result.satisfied.length) fields.push({ name: 'Already where you want (target removed)', value: result.satisfied.join('\n') });
  if (result.holding?.length) fields.push({ name: 'Holding a lower choice (still trying higher)', value: fitLines(result.holding) });
  if (result.blocked?.length) {
    fields.push({
      name: "Can't be enlisted from this page",
      value: fitLines([
        ...result.blocked,
        "-# Still checked quietly while its section is open, and enlisted as soon as the page allows it. You're told again only if the reason changes.",
      ]),
    });
  }
  if (result.waiting.length) fields.push({ name: 'Waiting', value: fitLines(result.waiting) });
  if (result.problems.length) fields.push({ name: 'Problems', value: fitLines(result.problems) });
  if (result.paused) fields.push({ name: 'Paused', value: `${result.paused}\nNothing more is tried until you run \`/autoenlist resume\`.` });

  const description = result.busy
    ? 'Another auto-enlist run is in progress. Try again in a minute.'
    : `Mode: **${mode}**${live ? '' : ' (nothing is ever sent)'}. ${BUTTONS}`;
  return {
    content: urgent || saved || cantEnlist ? `${user(ownerId)} ${title}` : undefined,
    embeds: [embed({ color, author: person ?? undefined, title, description, fields })],
  };
}

/** /autoenlist list */
export function autoEnlistList({ settings, person }) {
  const lines = settings.targets.map((t) =>
    t.priority === 'any' && t.sections.length > 1
      ? `• **${t.course}**: ${t.sections.map((x) => chip(x)).join(' · ')} *(any of these)*`
      : `• **${t.course}**: ${t.sections.map((x) => chip(x)).join(' → ')}`,
  );
  return {
    embeds: [
      embed({
        color: settings.paused ? COLORS.orange : COLORS.blurple,
        author: person,
        title: `Auto-enlist targets (${settings.targets.length})`,
        description: [
          lines.length ? lines.join('\n') : 'No targets. Add one with `/autoenlist add`.',
          '',
          `**Mode:** ${settings.mode === 'live' ? 'Live' : 'Dry run'}`,
          ...(settings.paused ? [`**Paused:** ${settings.paused.reason} Resume with \`/autoenlist resume\`.`] : []),
        ].join('\n'),
      }),
    ],
  };
}

/** /autoenlist add (public) */
export function autoEnlistAdded({ course, sections, priority = 'best', how, person, mode, unchecked = null }) {
  const any = priority === 'any';
  const fields = [
    { name: any ? 'Sections' : 'Sections (best first)', value: sections.map((x) => chip(x)).join(any ? ' · ' : ' → '), inline: true },
    { name: 'Priority', value: any ? 'Any of these' : 'Best first', inline: true },
    { name: 'Mode', value: mode === 'live' ? 'Live' : 'Dry run', inline: true },
  ];
  if (unchecked) fields.push({ name: 'Not checked', value: `Couldn't check the sections against the Course Finder right now (${unchecked}).` });
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        author: person,
        title: `${how === 'updated' ? 'Updated' : 'New'} auto-enlist target: ${course}`,
        description: `When one of these opens, the bot enlists you. ${BUTTONS}`,
        fields,
        footer:
          sections.length < 2
            ? `${FOOTER} · Remove it with /autoenlist remove`
            : any
              ? `${FOOTER} · Takes the first one that opens, then stops`
              : `${FOOTER} · Landing on a lower one keeps trying for the ones above it, never below`,
      }),
    ],
  };
}

/** /autoenlist remove (public) */
export function autoEnlistRemoved({ target, person }) {
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        author: person,
        title: `Removed auto-enlist target ${target.course}`,
        description: `Sections were ${target.sections.map((x) => chip(x)).join(target.priority === 'any' ? ' · ' : ' → ')}. Your enlistment is not changed.`,
      }),
    ],
  };
}

/** /autoenlist mode (public) */
export function autoEnlistMode({ mode, person }) {
  const live = mode === 'live';
  return {
    embeds: [
      embed({
        color: live ? COLORS.orange : COLORS.blurple,
        author: person,
        title: live ? 'Auto-enlist is LIVE' : 'Auto-enlist is in dry run',
        description: live
          ? `When a target opens, the bot saves for real. ${BUTTONS}\nAnything unexpected stops the save and pauses auto-enlist.`
          : 'The bot does everything except send the save, and reports what it would have done.',
        footer: `${FOOTER} · Switch with /autoenlist mode`,
      }),
    ],
  };
}

/** /autoenlist resume (public) */
export function autoEnlistResumed({ person, wasPaused }) {
  return {
    embeds: [
      embed({
        color: wasPaused ? COLORS.green : COLORS.blurple,
        author: person,
        title: wasPaused ? 'Auto-enlist resumed' : "Auto-enlist isn't paused",
        description: wasPaused
          ? `It was paused because: ${cut(wasPaused, 900)}\nIt tries again when a target section opens.`
          : 'It is already running. Nothing to resume.',
      }),
    ],
  };
}

/** /autoenlist test, while it runs (public). Replaced by the report. */
export function autoEnlistTesting({ person, targets }) {
  return {
    embeds: [
      embed({
        color: COLORS.blurple,
        author: person,
        title: 'Auto-enlist dry run…',
        description: targets.length
          ? `Checking ${targets.map((t) => `**${t.course}**`).join(', ')} on the enlistment or Add/Drop page. Nothing is sent. This takes up to a minute or two.`
          : 'There are no targets to check. Add one with `/autoenlist add`.',
      }),
    ],
  };
}

/** Private mistakes for /autoenlist (shown with problem()). */
export const autoEnlistText = {
  badSections: (text) => `\`${text}\` isn't a list of sections. Use codes like \`S11\` or \`S11, S13\`.`,
  tooManyTargets: (max) => `You already have ${max} targets. Remove one first.`,
  unknownSections: (course, missing, names) =>
    `**${course}** has no section ${missing.map((m) => `**${m}**`).join(', ')}.\n-# Sections: ${names.join(', ')}`,
};
