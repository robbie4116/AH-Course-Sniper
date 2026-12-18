// Discord side: command handling and sending messages.
// The bot can be in several servers. Each server picks one channel with
// /setup; commands work only there, and that server's alerts are posted there.
//
// Results are public (everyone in the channel sees them). Mistakes such as a
// typo, a duplicate, the watch limit or the wrong channel are private, so the
// channel stays readable. All wording and embeds live in messages.js.

import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { KNOWN_COURSES, parseSectionList, suggestCourses } from './commands.js';
import { CourseNotFound, currentTermName, knownCourseCodes } from './courseFinder.js';
import { checkWatchTarget } from './watchCheck.js';
import { alertKey, LookupUnavailable } from './poller.js';
import { openTargets } from './enlist/autoEnlist.js';
import { buildPreviews, SAMPLE_SECTIONS } from './previews.js';
import * as msg from './messages.js';
import { log } from './log.js';

const COURSE_CODE = /^[A-Z0-9-]{3,12}$/;
const NO_PINGS = { parse: [] }; // show @names without notifying anyone
const MAX_AUTOENLIST_TARGETS = 10;

export function createBot({ config, store, getPoller, getAutoEnlist }) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const intervalSeconds = Math.round(config.pollIntervalMs / 1000);
  const max = config.maxWatchesPerUser;

  client.once(Events.ClientReady, (c) => {
    log.info(`Discord: logged in as ${c.user.tag}, in ${c.guilds.cache.size} server(s).`);
  });

  client.on(Events.GuildCreate, (guild) => log.info(`Added to server "${guild.name}" (${guild.id}).`));
  client.on(Events.GuildDelete, (guild) => {
    if (!guild.available) return; // outage, not a removal
    log.info(`Removed from server ${guild.id}; deleting its channel setting and watches.`);
    store.removeGuild(guild.id);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (!interaction.inGuild()) return;
      if (interaction.isAutocomplete()) return await autocomplete(interaction);
      if (!interaction.isChatInputCommand()) return;

      // These work in any channel, even before /setup.
      if (interaction.commandName === 'setup') return await setup(interaction);
      if (interaction.commandName === 'help') return await helpCommand(interaction);
      if (interaction.commandName === 'preview') return await preview(interaction);
      if (interaction.commandName === 'browser') return await browserCommand(interaction);
      if (interaction.commandName === 'autoenlist') return await autoEnlistCommand(interaction);
      if (interaction.commandName === 'allwatches') {
        if (interaction.user.id !== config.ownerUserId) {
          return await privately(interaction, msg.privateText.ownerOnly());
        }
        return await interaction.reply({
          ...msg.allWatchedCourses({ courses: store.watchedCourses(), person: personOf(interaction) }),
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_PINGS,
        });
      }

      const channelId = store.channelFor(interaction.guildId);
      if (!channelId) return await privately(interaction, msg.privateText.notSetUp());
      if (interaction.channelId !== channelId) return await privately(interaction, msg.privateText.wrongChannel(channelId));

      switch (interaction.commandName) {
        case 'watch':
          return await watch(interaction);
        case 'unwatch':
          return await unwatch(interaction);
        case 'mywatches':
          return await myWatches(interaction);
        case 'sections':
          return await sections(interaction);
        case 'status':
          return await status(interaction);
      }
    } catch (err) {
      log.error('Command failed:', err);
      await privately(interaction, msg.privateText.failed(err.message)).catch(() => {});
    }
  });

  // ---------- Replies ----------

  /** A small red card only the person who ran the command can see. Works before or after deferring. */
  function privately(interaction, text) {
    const reply = { ...msg.problem(text), allowedMentions: NO_PINGS };
    if (interaction.deferred || interaction.replied) return interaction.editReply(reply);
    return interaction.reply({ ...reply, flags: MessageFlags.Ephemeral });
  }

  /** Reply everyone in the channel can see. */
  function publicly(interaction, payload) {
    return interaction.reply({ ...payload, allowedMentions: NO_PINGS });
  }

  /**
   * For commands that must look something up first: think privately (so a
   * mistake stays private), then post the result publicly.
   * work() returns { private: text } or { public: payload }.
   *
   * The result is posted as a plain channel message, not a follow-up. A
   * follow-up is shown as a reply to the private placeholder, so once that is
   * deleted, everyone else would see "Original message was deleted". The card
   * names who asked instead.
   */
  async function lookUp(interaction, work) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await work();
    if (result.private) return privately(interaction, result.private);
    try {
      const channel = interaction.channel ?? (await client.channels.fetch(interaction.channelId));
      await channel.send({ ...result.public, allowedMentions: NO_PINGS });
    } catch (err) {
      log.warn(`Could not post in channel ${interaction.channelId}: ${err.message}`);
      return privately(interaction, msg.privateText.cannotPost(interaction.channelId));
    }
    await interaction.deleteReply().catch(() => {});
  }

  /** Name and avatar of whoever ran the command, for the top line of a card. */
  function personOf(interaction) {
    return {
      name: interaction.member?.displayName ?? interaction.user.globalName ?? interaction.user.username,
      iconUrl: interaction.user.displayAvatarURL({ size: 64 }),
    };
  }

  // ---------- Commands ----------

  async function setup(interaction) {
    const channel = interaction.options.getChannel('channel', true);
    store.setChannel(interaction.guildId, channel.id);
    const welcome = msg.setupDone({ max });

    if (interaction.channelId === channel.id) return publicly(interaction, welcome);

    const posted = await sendToGuild(interaction.guildId, welcome).catch(() => false);
    await privately(
      interaction,
      posted ? msg.privateText.setupElsewhere(channel.id) : msg.privateText.cannotPost(channel.id),
    );
  }

  async function helpCommand(interaction) {
    await publicly(interaction, msg.help({ max, channelId: store.channelFor(interaction.guildId), intervalSeconds }));
  }

  /** Owner only: shows one of every message, privately, so you can see how they look. */
  async function preview(interaction) {
    if (interaction.user.id !== config.ownerUserId) return privately(interaction, msg.privateText.ownerOnly());
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let sections = SAMPLE_SECTIONS;
    let source = 'sample data (Archers Hub was unreachable)';
    try {
      const live = await getPoller().sectionsFor('LCFILIA');
      if (live.length) {
        sections = live;
        source = 'live LCFILIA data';
      }
    } catch (err) {
      log.warn(`Preview using sample data: ${err.message}`);
    }

    const person = { id: interaction.user.id, ...personOf(interaction) };
    const previews = buildPreviews({
      sections,
      term: currentTermName(),
      person,
      channelId: store.channelFor(interaction.guildId),
      max,
      intervalSeconds,
      courseFinderUrl: config.courseFinderUrl,
    });

    await interaction.editReply({ content: `Showing ${previews.length} messages, using ${source}. Only you can see these.` });
    for (const [i, { label, payload }] of previews.entries()) {
      const heading = `-# ${i + 1}/${previews.length} · ${label}`;
      await interaction.followUp({
        ...payload,
        content: payload.content ? `${heading}\n${payload.content}` : heading,
        allowedMentions: NO_PINGS,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  /**
   * Owner only: show or hide the bot's Chrome window. The window is hidden by
   * moving it off-screen, so clicking it in the taskbar doesn't bring it back.
   */
  async function browserCommand(interaction) {
    if (interaction.user.id !== config.ownerUserId) return privately(interaction, msg.privateText.ownerOnly());
    // Showing may have to start Chrome first, which can take up to a minute.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const session = getPoller().session;
    const done = (text) => interaction.editReply({ content: text, allowedMentions: NO_PINGS });

    if (interaction.options.getString('action', true) === 'show') {
      try {
        await session.showWindow();
      } catch (err) {
        return privately(interaction, msg.privateText.browserNotShown(err.message));
      }
      return done(msg.ownerText.browserShown());
    }
    if (session.needsHuman) return privately(interaction, msg.privateText.browserStaysVisible());
    if (!session.hide) return privately(interaction, msg.privateText.browserNotHidden());
    try {
      await session.hideWindow();
    } catch (err) {
      return privately(interaction, msg.privateText.failed(err.message));
    }
    return done(msg.ownerText.browserHidden());
  }

  /**
   * Owner only: auto-enlist targets. Works in any channel. Replies are public,
   * so the channel sees them; anyone else gets a private refusal and nothing runs.
   * The bot only uses Save & Next, or Save / Proceed on Add/Drop. Never Final Submit (see src/enlist/).
   */
  async function autoEnlistCommand(interaction) {
    if (interaction.user.id !== config.ownerUserId) return privately(interaction, msg.privateText.ownerOnly());
    await interaction.deferReply();
    const reply = (payload) => interaction.editReply({ content: '', ...payload, allowedMentions: NO_PINGS });
    const settings = store.autoEnlist();
    const person = personOf(interaction);

    switch (interaction.options.getSubcommand()) {
      case 'list':
        return reply(msg.autoEnlistList({ settings, person }));

      case 'add': {
        const course = normalizeCourse(interaction.options.getString('course', true));
        if (!COURSE_CODE.test(course)) return privately(interaction, msg.privateText.badCourseCode(course));
        const raw = interaction.options.getString('sections', true);
        const sections = parseSectionList(raw);
        if (!sections) return privately(interaction, msg.autoEnlistText.badSections(raw));
        const isNew = !settings.targets.some((t) => t.course === course);
        if (isNew && settings.targets.length >= MAX_AUTOENLIST_TARGETS) {
          return privately(interaction, msg.autoEnlistText.tooManyTargets(MAX_AUTOENLIST_TARGETS));
        }
        let unchecked = null;
        try {
          const list = await getPoller().sectionsFor(course);
          if (!list.length) return privately(interaction, msg.privateText.noSections(course));
          const names = [...new Set(list.map((x) => String(x.section).toUpperCase()))].sort();
          const missing = sections.filter((x) => !names.includes(x));
          if (missing.length) return privately(interaction, msg.autoEnlistText.unknownSections(course, missing, names));
        } catch (err) {
          if (err instanceof CourseNotFound) return privately(interaction, msg.privateText.courseNotOffered(course));
          unchecked = err.message;
        }
        const priority = interaction.options.getString('priority') ?? 'best';
        const how = store.setAutoEnlistTarget(course, sections, priority);
        getAutoEnlist().forget(course); // set again: try it again, even if the page refused it before
        return reply(msg.autoEnlistAdded({ course, sections, priority, how, person, mode: store.autoEnlist().mode, unchecked }));
      }

      case 'remove': {
        const id = interaction.options.getString('target', true);
        const target = settings.targets.find((t) => t.id === id);
        if (!target || !store.removeAutoEnlistTarget(id)) return privately(interaction, msg.privateText.pickFromList());
        return reply(msg.autoEnlistRemoved({ target, person }));
      }

      case 'mode': {
        const mode = interaction.options.getString('value', true);
        store.setAutoEnlistMode(mode);
        return reply(msg.autoEnlistMode({ mode, person }));
      }

      case 'resume': {
        const wasPaused = settings.paused?.reason ?? null;
        if (wasPaused) store.setAutoEnlistPaused(null);
        return reply(msg.autoEnlistResumed({ person, wasPaused }));
      }

      case 'test': {
        await reply(msg.autoEnlistTesting({ person, targets: settings.targets }));
        // Use the Course Finder's open, unrestricted sections, like a real run.
        const byCourse = new Map();
        for (const t of settings.targets) {
          try {
            byCourse.set(t.course, await getPoller().sectionsFor(t.course));
          } catch (err) {
            log.warn(`Auto-enlist test: could not read ${t.course}: ${err.message}`);
          }
        }
        const { eligible, open } = openTargets(settings.targets, byCourse);
        const result = await getAutoEnlist().run({ dryRun: true, eligible, trigger: open });
        return reply(msg.autoEnlistReport({ result, ownerId: config.ownerUserId, mode: 'dry (test)', person }));
      }
    }
  }

  async function watch(interaction) {
    const course = normalizeCourse(interaction.options.getString('course', true));
    if (!COURSE_CODE.test(course)) return privately(interaction, msg.privateText.badCourseCode(course));
    const typed = interaction.options.getString('section')?.trim().toUpperCase() || null;
    const request = { guildId: interaction.guildId, userId: interaction.user.id, course, section: typed, max };

    // Cheap checks first, so a duplicate or a full list costs no search.
    const blocked = store.checkAdd(request);
    if (blocked) return privately(interaction, blocked);

    await lookUp(interaction, async () => {
      // Check the course and section against the live Course Finder.
      let check = null;
      try {
        check = checkWatchTarget(course, await getPoller().sectionsFor(course), typed);
        if (check.error) return { private: check.error };
      } catch (err) {
        if (err instanceof CourseNotFound) return { private: msg.privateText.courseNotOffered(course) };
        log.warn(`Could not check ${course} for /watch: ${err.message}`); // save it unchecked
      }

      // Sections already open are shown in the reply instead of pinged next round.
      const { watch: w, error } = store.addWatch({
        ...request,
        section: check ? check.section : typed,
        notified: check ? check.open.map(alertKey) : [],
      });
      if (error) return { private: error };
      return {
        public: msg.watchAdded({
          watch: w,
          person: personOf(interaction),
          sections: check ? check.matching : null,
        }),
      };
    });
  }

  async function unwatch(interaction) {
    const id = interaction.options.getString('watch', true);
    const target = store.watchesIn(interaction.guildId, interaction.user.id).find((w) => w.id === id);
    if (!target || !store.removeWatch(interaction.guildId, interaction.user.id, id)) {
      return privately(interaction, msg.privateText.pickFromList());
    }
    await publicly(
      interaction,
      msg.watchRemoved({ watch: target, person: personOf(interaction) }),
    );
  }

  async function myWatches(interaction) {
    await publicly(
      interaction,
      msg.watchList({
        person: personOf(interaction),
        watches: store.watchesIn(interaction.guildId, interaction.user.id),
        total: store.watchesOfUser(interaction.user.id).length,
        max,
      }),
    );
  }

  async function sections(interaction) {
    const course = normalizeCourse(interaction.options.getString('course', true));
    if (!COURSE_CODE.test(course)) return privately(interaction, msg.privateText.badCourseCode(course));
    await lookUp(interaction, async () => {
      try {
        const list = await getPoller().sectionsFor(course);
        if (!list.length) return { private: msg.privateText.noSections(course) };
        return { public: msg.sectionList({ course, sections: list, term: currentTermName(), courseFinderUrl: config.courseFinderUrl, person: personOf(interaction) }) };
      } catch (err) {
        if (err instanceof CourseNotFound) return { private: msg.privateText.courseNotOffered(course) };
        if (err instanceof LookupUnavailable) return { private: msg.privateText.lookupUnavailable(err.reason) };
        throw err;
      }
    });
  }

  async function status(interaction) {
    const here = store.guildWatches(interaction.guildId);
    await publicly(
      interaction,
      msg.statusReport({
        status: getPoller().status,
        serverWatches: here.length,
        serverPeople: new Set(here.map((w) => w.userId)).size,
        courses: store.watchedCourses().length,
        intervalSeconds,
      }),
    );
  }

  async function autocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    const typed = String(focused.value).toUpperCase();
    let choices;
    if (focused.name === 'target') {
      choices =
        interaction.user.id === config.ownerUserId
          ? store
              .autoEnlist()
              .targets.map((t) => ({ name: `${t.course}: ${t.sections.join(', ')}`, value: t.id }))
              .filter((c) => c.name.toUpperCase().includes(typed))
          : [];
    } else if (focused.name === 'watch') {
      choices = store
        .watchesIn(interaction.guildId, interaction.user.id)
        .map((w) => ({ name: msg.watchLabel(w), value: w.id }))
        .filter((c) => c.name.toUpperCase().includes(typed));
    } else {
      // Filters the course list already in memory: no Archers Hub request per keystroke.
      const offered = knownCourseCodes();
      const codes = [...(offered.length ? offered : KNOWN_COURSES), ...store.watchedCourses()];
      choices = suggestCourses(typed, codes).map((c) => ({ name: c, value: c }));
    }
    await interaction.respond(choices.slice(0, 25));
  }

  // ---------- Posts not tied to a command ----------

  async function sendToGuild(guildId, payload, pingUserIds = []) {
    const channelId = store.channelFor(guildId);
    const channel = channelId ? await client.channels.fetch(channelId).catch(() => null) : null;
    if (!channel?.isTextBased()) return false;
    await channel.send({ ...payload, allowedMentions: { users: pingUserIds } });
    return true;
  }

  async function dmOwner(payload) {
    const owner = await client.users.fetch(config.ownerUserId).catch(() => null);
    await owner?.send(payload).catch((err) => log.error('Could not DM the owner:', err.message));
  }

  /** Called by the poller. */
  const notify = {
    async alerts(list) {
      const term = currentTermName();
      for (const { guildId, section, userIds, lifted, isNew } of list) {
        const payload = msg.slotAlert({ section, userIds, lifted, isNew, courseFinderUrl: config.courseFinderUrl, term });
        const sent = await sendToGuild(guildId, payload, userIds).catch((err) => {
          log.error(`Could not send alert in server ${guildId}:`, err.message);
          return false;
        });
        if (!sent) log.warn(`No usable bot channel in server ${guildId}; alert for ${section.course} ${section.section} not delivered.`);
      }
    },
    async sectionsRemoved(list) {
      const term = currentTermName();
      for (const notice of list) {
        const payload = msg.sectionRemoved({ ...notice, term });
        const pings = [...new Set([...notice.ended, ...notice.stillWatching])];
        const sent = await sendToGuild(notice.guildId, payload, pings).catch((err) => {
          log.error(`Could not send removed-section notice in server ${notice.guildId}:`, err.message);
          return false;
        });
        if (!sent) log.warn(`No usable bot channel in server ${notice.guildId}; removed-section notice for ${notice.course} not delivered.`);
      }
    },
    async sessionProblem(reason) {
      await dmOwner(msg.loginNeeded({ ownerId: config.ownerUserId, reason }));
    },
    async sessionRecovered() {
      await dmOwner(msg.loginFixed());
    },
    async autoEnlist(result) {
      const payload = msg.autoEnlistReport({ result, ownerId: config.ownerUserId, mode: store.autoEnlist().mode });
      const sent = config.homeGuildId && await sendToGuild(
        config.homeGuildId, payload, payload.content ? [config.ownerUserId] : [],
      ).catch(() => false);
      if (!sent) await dmOwner(payload);
    },
  };

  return { client, notify, login: () => client.login(config.discordToken) };
}

function normalizeCourse(value) {
  return value.replace(/\s+/g, '').toUpperCase();
}
