// Dry run of auto-enlist from the terminal, against the live enlistment page
// (or the Apply Add/Drop page once enlistment was final-submitted).
// Nothing is ever sent: the save request is checked by the guard and blocked,
// and every other write request from the tab is blocked too.
//
//   npm run autoenlist-dry -- GERIZAL S11 S13      try one target (course + sections, best first)
//   npm run autoenlist-dry -- GERIZAL S11 S13 --any   same, with "any of these" priority
//   npm run autoenlist-dry                         use the targets saved with /autoenlist
//
// Uses its own copy of the state, so it never changes the bot's saved targets.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browserConfig, ROOT } from '../src/config.js';
import { BrowserSession } from '../src/browser.js';
import { EnlistmentDriver } from '../src/enlist/driver.js';
import { AddDropDriver } from '../src/enlist/addDropDriver.js';
import { PickDriver } from '../src/enlist/pickDriver.js';
import { AutoEnlister } from '../src/enlist/autoEnlist.js';
import { Store } from '../src/store.js';

const args = process.argv.slice(2);
const priority = args.includes('--any') ? 'any' : 'best';
const [course, ...sections] = args.filter((a) => a !== '--any').map((a) => a.toUpperCase());
const scratch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ahbot-dry-')), 'state.json');
const real = path.join(ROOT, 'data', 'state.json');
if (fs.existsSync(real)) fs.copyFileSync(real, scratch);
const store = new Store(scratch);
store.setAutoEnlistMode('dry');
store.setAutoEnlistPaused(null);
if (course) {
  store.autoEnlist().targets = [];
  store.setAutoEnlistTarget(course, sections, priority);
}

const session = new BrowserSession({ ...browserConfig(), hideWindow: false });
const driver = new PickDriver(new EnlistmentDriver(session), new AddDropDriver(session));
const ae = new AutoEnlister({ store, driver, runOnTab: (fn) => fn(), report: async () => {} });

console.log('Targets:', store.autoEnlist().targets.map((t) => `${t.course} ${t.sections.join('/')}`).join(', ') || '(none)');
let lastBody = null;
const save = driver.save.bind(driver);
driver.save = async (...args) => {
  const o = await save(...args);
  lastBody = o.body ?? null;
  return o;
};
// Like the bot: decide the page before the run (the bot does this in quiet time).
await driver.refresh().catch((err) => console.log("Could not check the enlistment page first:", err.message));
const result = await ae.run({ dryRun: true });
if (lastBody && process.env.SHOW_BODY) console.log("Blocked request body:", lastBody);
console.log(JSON.stringify(result, null, 2));
process.exit(0);
