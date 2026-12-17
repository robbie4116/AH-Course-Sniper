// Bot state on disk: each server's bot channel and everyone's watches.
// A small JSON file is plenty for a handful of servers; writes are atomic.
//
// Shape:
//   channels: { [guildId]: channelId }
//   watches:  [{ id, guildId, userId, course, section|null, createdAt, notified: [sectionKey] }]
//   autoEnlist: { mode: 'dry'|'live', paused: null|{ reason, at },
//                 targets: [{ id, course, sections: [name, ...], priority: 'best'|'any', createdAt }] }   (owner only)

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateText, watchName } from './messages.js';

export class Store {
  /**
   * @param {string} file
   * @param {string|null} homeGuildId  older single-server state files are moved under this server
   */
  constructor(file, homeGuildId = null) {
    this.file = file;
    this.state = this.#load(homeGuildId);
  }

  #load(homeGuildId) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { channels: {}, watches: [], autoEnlist: defaultAutoEnlist() };
      throw new Error(`Could not read ${this.file}: ${err.message}`);
    }
    const state = {
      channels: raw.channels ?? {},
      watches: raw.watches ?? [],
      autoEnlist: { ...defaultAutoEnlist(), ...(raw.autoEnlist ?? {}) },
    };
    // Single-server versions kept one channelId and watches without guildId.
    if (raw.channelId && homeGuildId && !state.channels[homeGuildId]) state.channels[homeGuildId] = raw.channelId;
    for (const w of state.watches) if (!w.guildId && homeGuildId) w.guildId = homeGuildId;
    return state;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  channelFor(guildId) {
    return this.state.channels[guildId] ?? null;
  }

  setChannel(guildId, channelId) {
    this.state.channels[guildId] = channelId;
    this.save();
  }

  /** Forget a server (the bot was removed from it). */
  removeGuild(guildId) {
    delete this.state.channels[guildId];
    this.state.watches = this.state.watches.filter((w) => w.guildId !== guildId);
    this.save();
  }

  /** A person's watches in one server. */
  watchesIn(guildId, userId) {
    return this.state.watches.filter((w) => w.guildId === guildId && w.userId === userId);
  }

  /** A person's watches across all servers (the cap counts these). */
  watchesOfUser(userId) {
    return this.state.watches.filter((w) => w.userId === userId);
  }

  allWatches() {
    return this.state.watches;
  }

  guildWatches(guildId) {
    return this.state.watches.filter((w) => w.guildId === guildId);
  }

  /** Course codes to check each round: everyone's watches and the owner's auto-enlist targets, each once. */
  watchedCourses() {
    return [...new Set([...this.state.watches.map((w) => w.course), ...this.state.autoEnlist.targets.map((t) => t.course)])];
  }

  // ---------- Auto-enlist (owner only) ----------

  autoEnlist() {
    return this.state.autoEnlist;
  }

  /**
   * Add a target, or replace the sections of the course's existing one. One
   * target per course. priority: 'best' (default) or 'any'; left out, an
   * existing target keeps its own.
   */
  setAutoEnlistTarget(course, sections, priority) {
    const targets = this.state.autoEnlist.targets;
    const existing = targets.find((t) => t.course === course);
    if (existing) {
      existing.sections = sections;
      if (priority) existing.priority = priority;
    } else {
      targets.push({ id: randomUUID().slice(0, 8), course, sections, priority: priority ?? 'best', createdAt: new Date().toISOString() });
    }
    this.save();
    return existing ? 'updated' : 'added';
  }

  removeAutoEnlistTarget(id) {
    const before = this.state.autoEnlist.targets.length;
    this.state.autoEnlist.targets = this.state.autoEnlist.targets.filter((t) => t.id !== id);
    const removed = this.state.autoEnlist.targets.length < before;
    if (removed) this.save();
    return removed;
  }

  setAutoEnlistMode(mode) {
    this.state.autoEnlist.mode = mode === 'live' ? 'live' : 'dry';
    this.save();
  }

  /** Pause with a reason, or resume with null. */
  setAutoEnlistPaused(reason) {
    this.state.autoEnlist.paused = reason ? { reason, at: new Date().toISOString() } : null;
    this.save();
  }

  /**
   * Add a watch. section is null for "any section of this course".
   * Returns { watch } or { error }.
   */
  addWatch({ guildId, userId, course, section, max, notified = [] }) {
    const error = this.checkAdd({ guildId, userId, course, section, max });
    if (error) return { error };
    const watch = {
      id: randomUUID().slice(0, 8),
      guildId,
      userId,
      course,
      section,
      createdAt: new Date().toISOString(),
      notified, // section keys this person was already told are open
    };
    this.state.watches.push(watch);
    this.save();
    return { watch };
  }

  /** Why a watch can't be added (duplicate or over the cap), or null if it can. */
  checkAdd({ guildId, userId, course, section, max }) {
    const duplicate = this.watchesIn(guildId, userId).find((w) => w.course === course && w.section === section);
    if (duplicate) return privateText.alreadyWatching(watchName(duplicate));
    if (this.watchesOfUser(userId).length >= max) return privateText.atLimit(max);
    return null;
  }

  removeWatch(guildId, userId, watchId) {
    const before = this.state.watches.length;
    this.state.watches = this.state.watches.filter(
      (w) => !(w.guildId === guildId && w.userId === userId && w.id === watchId),
    );
    const removed = this.state.watches.length < before;
    if (removed) this.save();
    return removed;
  }
}

function defaultAutoEnlist() {
  return { mode: 'dry', paused: null, targets: [] };
}

export function describeWatch(w) {
  return w.section ? `${w.course} ${w.section}` : `${w.course} (any section)`;
}
