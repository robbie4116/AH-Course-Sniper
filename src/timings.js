// Writes one CSV line per Archers Hub API request, to find a good timeout.
// The bot turns it on in index.js; scripts and tests leave it off.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { log } from './log.js';

export const TIMING_COLUMNS = ['time', 'endpoint', 'course', 'course_id', 'ms', 'in_time', 'outcome', 'detail'];

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(values) {
  return `${values.map(csvCell).join(',')}\n`;
}

/** "2026-12-16 20:32:47" in local time. */
export function localStamp(date) {
  return date.toLocaleString('sv-SE', { hour12: false });
}

/**
 * Returns record(entry), which appends `entry` (keyed by TIMING_COLUMNS) to
 * `file`, adding the header line if the file is new. Writes go one at a time,
 * in order. A failed write is logged once and never stops the bot.
 */
export function timingLog(file) {
  let chain = Promise.resolve();
  let warned = false;
  return (entry) => {
    chain = chain
      .then(async () => {
        if (!existsSync(file)) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.appendFile(file, csvLine(TIMING_COLUMNS));
        }
        await fs.appendFile(file, csvLine(TIMING_COLUMNS.map((c) => entry[c])));
      })
      .catch((err) => {
        if (warned) return;
        warned = true;
        log.warn(`Could not write ${file}: ${err.message}`);
      });
    return chain;
  };
}
