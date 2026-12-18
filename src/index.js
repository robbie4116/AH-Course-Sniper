import { loadConfig } from './config.js';
import { Store } from './store.js';
import { BrowserSession } from './browser.js';
import { Poller } from './poller.js';
import { createBot } from './discord.js';
import { log } from './log.js';
import { setTimingLog } from './courseFinder.js';
import { timingLog } from './timings.js';
import { AutoEnlister } from './enlist/autoEnlist.js';
import { EnlistmentDriver } from './enlist/driver.js';
import { AddDropDriver } from './enlist/addDropDriver.js';
import { PickDriver } from './enlist/pickDriver.js';

const config = loadConfig();
setTimingLog(timingLog(config.timingsFile));
const store = new Store(config.dataFile, config.homeGuildId);
const session = new BrowserSession(config);

let poller;
// Which page auto-enlist uses (enlistment page or Add/Drop), checked in quiet time.
const pages = new PickDriver(new EnlistmentDriver(session), new AddDropDriver(session));
const tabFree = () => !poller.status.needsHuman && !poller.relogging && poller.loginFailures === 0;
// Owner only. Starts in dry-run mode; see src/enlist/autoEnlist.js.
const autoEnlist = new AutoEnlister({
  store,
  driver: pages,
  runOnTab: (fn) => poller.tab.run(fn),
  report: (result) => bot.notify.autoEnlist(result),
  canRun: tabFree,
});
const bot = createBot({ config, store, getPoller: () => poller, getAutoEnlist: () => autoEnlist });
poller = new Poller({
  session,
  store,
  intervalMs: config.pollIntervalMs,
  notify: bot.notify,
  targetCourses: () => store.autoEnlist().targets.map((t) => t.course),
  afterTargets: (sectionsByCourse) => autoEnlist.afterRound(sectionsByCourse),
});

await bot.login();
poller.start();
pages.start({ runOnTab: (fn) => poller.tab.run(fn), canRun: tabFree });
log.info(`Checking every ~${config.pollIntervalMs / 1000}s. Press Ctrl+C to stop (Chrome stays open).`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    log.info('Shutting down...');
    poller.stop();
    pages.stop();
    await bot.client.destroy();
    process.exit(0);
  });
}
