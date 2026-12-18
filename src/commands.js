// Slash command definitions. Registered by `npm run register`.

import { ChannelType, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Pick the channel for slot alerts and commands (server managers only).')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('Where alerts go and where commands work')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true),
    ),

  new SlashCommandBuilder()
    .setName('watch')
    .setDescription('Get pinged when a slot opens in a course or section.')
    .addStringOption((o) =>
      o.setName('course').setDescription('Course code, e.g. GERIZAL').setRequired(true).setAutocomplete(true),
    )
    .addStringOption((o) =>
      o
        .setName('section')
        .setDescription('Section, e.g. S11. Leave empty for any section.')
        .setMaxLength(20),
    ),

  new SlashCommandBuilder()
    .setName('unwatch')
    .setDescription('Stop watching one of your courses or sections.')
    .addStringOption((o) =>
      o.setName('watch').setDescription('Which one').setRequired(true).setAutocomplete(true),
    ),

  new SlashCommandBuilder().setName('mywatches').setDescription('List what you are watching.'),

  new SlashCommandBuilder()
    .setName('allwatches')
    .setDescription('Bot owner only: privately list watched courses across all servers.'),

  new SlashCommandBuilder()
    .setName('sections')
    .setDescription('Show the sections of a course and their open slots right now.')
    .addStringOption((o) =>
      o.setName('course').setDescription('Course code, e.g. GERIZAL').setRequired(true).setAutocomplete(true),
    ),

  new SlashCommandBuilder().setName('status').setDescription('Show whether the bot is logged in and checking.'),

  new SlashCommandBuilder().setName('help').setDescription('How the bot works and what each command does.'),

  new SlashCommandBuilder()
    .setName('browser')
    .setDescription("Bot owner only: bring the bot's Chrome window on screen, or hide it again.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Show or hide the window')
        .setRequired(true)
        .addChoices({ name: 'show', value: 'show' }, { name: 'hide', value: 'hide' }),
    ),

  new SlashCommandBuilder()
    .setName('autoenlist')
    .setDescription('Bot owner only: enlist automatically when a target section opens (never Final Submit).')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) =>
      s
        .setName('add')
        .setDescription('Add or update a target: a course and the sections you would take, best first.')
        .addStringOption((o) =>
          o.setName('course').setDescription('Course code, e.g. GERIZAL').setRequired(true).setAutocomplete(true),
        )
        .addStringOption((o) =>
          o
            .setName('sections')
            .setDescription('One or more sections, best first, e.g. S11 or S11, S13')
            .setRequired(true)
            .setMaxLength(100),
        )
        .addStringOption((o) =>
          o
            .setName('priority')
            .setDescription('Best first (default): keep trying for higher ones. Any of these: take one and stop.')
            .addChoices({ name: 'best first (default)', value: 'best' }, { name: 'any of these', value: 'any' }),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('Remove a target.')
        .addStringOption((o) => o.setName('target').setDescription('Which one').setRequired(true).setAutocomplete(true)),
    )
    .addSubcommand((s) => s.setName('list').setDescription('Show the targets, the mode and whether it is paused.'))
    .addSubcommand((s) =>
      s
        .setName('mode')
        .setDescription('Dry run (checks everything, sends nothing) or live.')
        .addStringOption((o) =>
          o
            .setName('value')
            .setDescription('dry or live')
            .setRequired(true)
            .addChoices({ name: 'dry run', value: 'dry' }, { name: 'live', value: 'live' }),
        ),
    )
    .addSubcommand((s) => s.setName('test').setDescription('Do a dry run right now, whatever the mode.'))
    .addSubcommand((s) => s.setName('resume').setDescription('Resume after auto-enlist paused itself.')),

  new SlashCommandBuilder()
    .setName('preview')
    .setDescription('Bot owner only: privately show one of every message the bot can send.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
]
  // Server channels only: no DMs, no group chats.
  .map((c) => c.setContexts(InteractionContextType.Guild).toJSON());

/** Fallback suggestions until the full course list has loaded. Any code can still be typed. */
export const KNOWN_COURSES = [
  'GEARTAP',
  'GEETHIC',
  'GELITPH',
  'GEMATMW',
  'GEPCOMM',
  'GERIZAL',
  'GERPHIS',
  'GESTSOC',
  'GEUSELF',
  'GEWORLD',
  'LCASEAN',
  'LCENWRD',
  'LCFAITH',
  'LCFILIA',
  'LCFILIB',
];

/**
 * Course codes to suggest for what was typed: codes starting with it first,
 * then codes containing it, each in name order. Discord shows at most 25.
 */
export function suggestCourses(typed, codes, limit = 25) {
  const t = String(typed ?? '').replace(/\s+/g, '').toUpperCase();
  const starts = [];
  const contains = [];
  for (const code of new Set(codes)) {
    if (code.startsWith(t)) starts.push(code);
    else if (code.includes(t)) contains.push(code);
  }
  return [...starts.sort(), ...contains.sort()].slice(0, limit);
}

/** "S11, s13 S15" -> ['S11', 'S13', 'S15'] (order kept, no repeats). null if it isn't a list of sections. */
export function parseSectionList(text) {
  const parts = String(text ?? '')
    .toUpperCase()
    .split(/[\s,;/]+/)
    .filter(Boolean);
  if (!parts.length || parts.some((p) => !/^[A-Z0-9]{1,8}$/.test(p))) return null;
  return [...new Set(parts)];
}
