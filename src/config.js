import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name} in .env (see .env.example)`);
  return value;
}

function optional(name, fallback) {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function int(name, fallback, min) {
  const n = Number.parseInt(optional(name, String(fallback)), 10);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number >= ${min}`);
  return n;
}

/** Settings the browser side needs. Does not need Discord settings. */
export function browserConfig() {
  return {
    courseFinderUrl: optional('COURSE_FINDER_URL', 'https://archershub.dlsu.edu.ph/CourseFinder/index/53'),
    chromePath: optional('CHROME_PATH', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'),
    debugPort: int('CHROME_DEBUG_PORT', 9333, 1024),
    profileDir: path.join(ROOT, 'chrome-profile'),
    // Keep the Chrome window off-screen unless a human needs to log in.
    hideWindow: optional('HIDE_BROWSER', 'true').toLowerCase() !== 'false',
  };
}

/** Full settings for the bot. */
export function loadConfig() {
  return {
    ...browserConfig(),
    discordToken: required('DISCORD_TOKEN'),
    clientId: required('DISCORD_CLIENT_ID'),
    // Your own server. Optional: it gets the owner's login alerts (otherwise they
    // come by DM), and older single-server data is moved under it.
    homeGuildId: optional('DISCORD_GUILD_ID', null),
    ownerUserId: required('OWNER_USER_ID'),
    pollIntervalMs: int('POLL_INTERVAL_SECONDS', 90, 60) * 1000,
    maxWatchesPerUser: int('MAX_WATCHES_PER_USER', 10, 1),
    dataFile: path.join(ROOT, 'data', 'state.json'),
    // One line per Archers Hub request, with how long it took.
    timingsFile: path.join(ROOT, 'data', 'timings.csv'),
  };
}
