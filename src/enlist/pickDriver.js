// Chooses the page auto-enlist works on:
//   - the enlistment page (step 2, "Save & Next") while enlistment is open;
//   - the Apply Add/Drop page once enlistment was final-submitted and step 2
//     can't be changed any more.
//
// Which one is decided in quiet time, not during an enlist: start() checks the
// enlistment page soon after the bot starts and then every few hours (a light
// check: one page load, nothing sent). A run uses that answer and goes straight
// to the right page. Only while the answer is unknown (the first check hasn't
// finished, or failed) does a run try the enlistment page first. If that page
// turns out closed during a run, the run falls back to Add/Drop and the answer
// is updated.

import { log } from '../log.js';
import { EnlistmentClosed } from './driver.js';

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000; // after a failed or skipped check
const FIRST_CHECK_MS = 30 * 1000; // after start, so the first check round goes first

export class PickDriver {
  /**
   * @param {{ load: Function, save: Function, isClosed: () => Promise<boolean> }} enlistment
   * @param {{ load: Function, save: Function }} addDrop
   */
  constructor(enlistment, addDrop) {
    this.enlistment = enlistment;
    this.addDrop = addDrop;
    this.closed = null; // true: enlistment page closed; false: open; null: not known yet
    this.checkedAt = null;
    this.timer = null;
  }

  #setClosed(closed, why) {
    if (closed !== this.closed) {
      log.info(
        closed
          ? `Enlistment is final-submitted or closed (${why}); auto-enlist uses the Add/Drop page.`
          : `Enlistment page is open (${why}); auto-enlist uses it.`,
      );
    }
    this.closed = closed;
    this.checkedAt = Date.now();
  }

  /** The background check. Throws if the page couldn't be checked (the last answer is kept). */
  async refresh() {
    this.#setClosed(await this.enlistment.isClosed(), 'background check');
    return this.closed;
  }

  /**
   * Check soon after start, then every few hours, on the bot's tab queue.
   * A check that fails or is skipped (logged out) is tried again sooner.
   * @param {{ runOnTab: (fn: () => Promise<any>) => Promise<any>, canRun?: () => boolean,
   *           firstMs?: number, everyMs?: number, retryMs?: number }} opts
   */
  start({ runOnTab, canRun = () => true, firstMs = FIRST_CHECK_MS, everyMs = CHECK_EVERY_MS, retryMs = RETRY_MS }) {
    this.stop();
    const tick = async () => {
      let ok = false;
      if (canRun()) {
        ok = await runOnTab(() => this.refresh()).then(
          () => true,
          (err) => {
            log.warn('Could not check whether enlistment is closed:', err.message);
            return false;
          },
        );
      }
      if (this.timer === null) return; // stopped meanwhile
      this.timer = setTimeout(tick, ok ? everyMs : retryMs);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, firstMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  async load(opts) {
    if (this.closed !== true) {
      try {
        const state = await this.enlistment.load(opts);
        if (this.closed === null) this.#setClosed(false, 'it loaded');
        return { via: 'enlistment', ...state, driver: this.enlistment };
      } catch (err) {
        if (!(err instanceof EnlistmentClosed)) throw err;
        this.#setClosed(true, 'found during a run');
      }
    }
    const state = await this.addDrop.load(opts);
    return { via: 'adddrop', ...state, driver: this.addDrop };
  }

  save(state, changes, expected) {
    return state.driver.save(state, changes, expected);
  }
}
