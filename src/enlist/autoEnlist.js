// Auto-enlist for the bot owner only: when a check round sees one of the
// owner's target sections open, change the enlistment with "Save & Next".
//
// The page is picked by PickDriver: the enlistment page (step 2, "Save &
// Next") while enlistment is open, the Apply Add/Drop page ("Save" to add a
// course, "Proceed" to change a section) after Final Submit. Never Final
// Submit, never a drop.
//
// One attempt:
//   1. Load the page and read what the server says is enlisted (the snapshot).
//   2. Plan: which targets can move now without a clash (plan.js).
//   3. Save once through the page; the guard lets out only the planned list.
//   4. Load the page again and compare with the snapshot and the plan.
//      - matches the plan: done; targets that moved are removed.
//      - matches the snapshot: nothing happened. A full section just waits;
//        anything else (clash pop-up, odd answer) pauses auto-enlist.
//      - anything else: something changed that should not have. Pause and
//        ping the owner at once.
// After a successful save it plans again, so a target that was waiting for
// another one goes next, in the same round.
//
// Mode "dry" (the default) does all of it except the save itself: the guard
// checks the real request and then blocks it.

import { isRestricted, openSlots, SessionExpired } from '../courseFinder.js';
import { log } from '../log.js';
import { closeQuietly } from './driver.js';
import { planMissing } from './addDropPlan.js';
import { describeDiff, planSave, SAVE_CODES, sameSelection } from './plan.js';

const MAX_SAVES_PER_RUN = 4;
// Same open sections again: re-run at most this often. Short, so a course that
// appears on the enlistment page later, or a slot the page shows a bit late,
// is caught within minutes. Each re-run is one enlistment page load (~14 requests).
const RERUN_GAP_MS = 3 * 60 * 1000;
// A target the page won't let you enlist in (not on the page, can't be added)
// is told once. It is still tried at the normal pace (it may show up later),
// quietly: you're told again only if the reason changes or you set it again.

const blockKey = (t) => `${t.course}|${t.sections.join(",")}|${t.priority ?? "best"}`;
const targetLine = (w) => `${w.target.course} (${w.target.sections.join(", ")}): ${w.reason}`;

export class AutoEnlister {
  /**
   * @param {object} deps
   * @param {import('../store.js').Store} deps.store
   * @param {{ load: Function, save: Function }} deps.driver
   * @param {(fn: () => Promise<any>) => Promise<any>} deps.runOnTab  runs fn on the bot's tab queue
   * @param {(report: object) => Promise<void>} deps.report  tells the owner
   * @param {() => boolean} [deps.canRun]  false while logged out
   */
  constructor({
    store, driver, runOnTab, report, canRun = () => true, maxSaves = MAX_SAVES_PER_RUN, rerunGapMs = RERUN_GAP_MS,
  }) {
    this.store = store;
    this.driver = driver;
    this.runOnTab = runOnTab;
    this.report = report;
    this.canRun = canRun;
    this.maxSaves = maxSaves;
    this.rerunGapMs = rerunGapMs;
    this.running = false;
    this.last = { signature: null, at: 0 };
    this.blocked = new Map(); // blockKey(target) -> reason already told
  }

  /** Forget that a course couldn't be enlisted (the owner just set its target again). */
  forget(course) {
    for (const key of this.blocked.keys()) if (key.startsWith(`${course}|`)) this.blocked.delete(key);
  }


  /**
   * Called during each check round, right after the target courses are
   * searched, with their sections. Runs when a
   * target section is open (and not restricted) in the Course Finder.
   */
  async afterRound(sectionsByCourse) {
    const settings = this.store.autoEnlist();
    if (settings.paused || !settings.targets.length || this.running || !this.canRun()) return;

    const { eligible, open } = openTargets(settings.targets, sectionsByCourse);
    if (!open.length) {
      this.last = { signature: null, at: 0 };
      return;
    }
    const signature = `${settings.mode}:${open.sort().join(',')}`;
    if (signature === this.last.signature && Date.now() - this.last.at < this.rerunGapMs) return;
    this.last = { signature, at: Date.now() };

    log.info(`Auto-enlist (${settings.mode}): open now: ${open.join(', ')}.`);
    const result = await this.run({ dryRun: settings.mode !== 'live', eligible, trigger: open });
    if (worthTelling(result)) await this.report(result).catch((err) => log.error('Could not send the auto-enlist report:', err.message));
  }

  /**
   * One run on the tab queue. Never throws; the result says what happened.
   * @param {{ dryRun: boolean, eligible?: Map<string, Set<string>>, trigger?: string[] }} opts
   */
  async run({ dryRun, eligible = new Map(), trigger = [] }) {
    if (this.running) return { dryRun, trigger, busy: true, saves: [], satisfied: [], holding: [], waiting: [], problems: [] };
    this.running = true;
    try {
      return await this.runOnTab(() => this.#run({ dryRun, eligible, trigger }));
    } catch (err) {
      log.error('Auto-enlist failed:', err);
      return { dryRun, trigger, saves: [], satisfied: [], holding: [], waiting: [], problems: [`Unexpected error: ${err.message}`] };
    } finally {
      this.running = false;
    }
  }

  /**
   * The owner now holds `section` for this target. First choice, or any
   * choice for an "any of these" target: remove the target. Lower choice of a
   * "best first" target: keep only the sections above it (never move down).
   */
  #keepOnlyAbove(targetId, section, result) {
    const target = this.store.autoEnlist().targets.find((t) => t.id === targetId);
    if (!target) return;
    const i = target.sections.indexOf(section);
    if (i <= 0 || target.priority === 'any') {
      this.store.removeAutoEnlistTarget(targetId);
      return;
    }
    const higher = target.sections.slice(0, i);
    const line = `${target.course}: holding ${section}, still trying for ${higher.join(', ')}`;
    if (!result.holding.includes(line)) result.holding.push(line);
    if (higher.length === target.sections.length) return;
    this.store.setAutoEnlistTarget(target.course, higher);
  }

  /**
   * Remember targets the page won't let you enlist in, and say so once.
   * A target seen in any other state is forgotten, so a later block is told again.
   */
  #noteBlocked(plan, result) {
    for (const w of plan.waiting) {
      const key = blockKey(w.target);
      if (!w.blocked) {
        if (w.reason !== 'not checked this run') this.blocked.delete(key);
        continue;
      }
      const line = targetLine(w);
      if (!result.blocked.includes(line)) result.blocked.push(line);
      if (this.blocked.get(key) !== w.reason) result.newBlocked = true;
      this.blocked.set(key, w.reason);
    }
    for (const t of [...plan.satisfied, ...plan.trimmed]) this.blocked.delete(blockKey(t.target));
  }

  async #run({ dryRun, eligible, trigger }) {
    const result = { dryRun, trigger, saves: [], satisfied: [], holding: [], waiting: [], blocked: [], newBlocked: false, problems: [], paused: null, danger: false };
    // The courses to look at: the ones open now, or every target (a test run).
    const courses = () => {
      const open = [...new Set(trigger.map((t) => String(t).split(" ")[0]))];
      return open.length ? open : this.store.autoEnlist().targets.map((t) => t.course);
    };
    const pause = (reason) => {
      this.store.setAutoEnlistPaused(reason);
      result.paused = reason;
    };

    for (let i = 0; i < this.maxSaves; i++) {
      const targets = this.store.autoEnlist().targets;
      if (!targets.length) break;

      let state;
      let plan;
      let outcome;
      try {
        state = await this.driver.load({ dryRun, courses: courses() });
      } catch (err) {
        result.problems.push(
          err instanceof SessionExpired ? 'Archers Hub was logged out. Will try again next round.' : `Could not load the enlistment or Add/Drop page: ${err.message}`,
        );
        return result;
      }
      try {
        // Add/Drop's quick read already showed every course is still missing: no view was opened.
        plan = state.missing ? planMissing(targets, state.missing) : planSave(targets, state, eligible);
        if (state.problems?.length) plan.problems.unshift(...state.problems);
        if (plan.problems.length) {
          result.problems.push(...plan.problems);
          pause(`The ${pageName(state)} did not match your saved enlistment.`);
          return result;
        }
        for (const s of plan.satisfied) {
          this.store.removeAutoEnlistTarget(s.target.id);
          result.satisfied.push(`${s.target.course} ${s.section}`);
        }
        for (const t of plan.trimmed) this.#keepOnlyAbove(t.target.id, t.holding, result);
        this.#noteBlocked(plan, result);
        result.waiting = plan.waiting.filter((w) => !w.blocked && w.reason !== 'not checked this run').map(targetLine);
        if (!plan.changes.length) return result;
        // A failure part-way may still have sent the save, so it is checked like any other attempt.
        outcome = await this.driver
          .save(state, plan.changes, plan.expected)
          .catch((err) => ({ kind: 'error', reason: err.message }));
      } finally {
        await closeQuietly(state);
      }

      // Read the result back from the server, with every write blocked.
      let after;
      try {
        after = await this.driver.load({ dryRun: true, courses: courses() });
      } catch (err) {
        result.problems.push(`Could not check the enlistment after the attempt: ${err.message}`);
        if (outcome.kind === 'sent') result.danger = true;
        pause('Could not check the result of a save. Check your enlistment by hand.');
        return result;
      } finally {
        await closeQuietly(after);
      }

      const step = {
        via: state.via ?? 'enlistment',
        changes: plan.changes.map((c) => (c.kind === 'add' && !c.fromName ? `${c.course}: add ${c.toName}` : `${c.course} ${c.fromName ?? '(not enlisted)'} → ${c.toName}`)),
        outcome: describeOutcome(outcome),
        diff: describeDiff(state.registered, after.registered, state.codeOf),
        result: null,
      };
      result.saves.push(step);

      if (sameSelection(after.registered, plan.expected)) {
        // Top choice: target done. Lower choice: keep trying only for the ones above it.
        for (const c of plan.changes) this.#keepOnlyAbove(c.targetId, c.toName, result);
        if (state.via === 'adddrop') step.seat = seatLines(plan.changes, after);
        if (outcome.kind === 'sent') {
          step.result = 'done';
          continue; // plan again: a waiting target may fit now
        }
        // The planned change is saved, but the bot lost track part-way.
        step.result = 'done-unclear';
        pause('A save went through, but the bot lost track of it part-way. It matches the plan; check it anyway.');
        return result;
      }
      // A section change the site took, but lists as waiting (approval) instead of done.
      if (
        outcome.kind === 'sent' &&
        after.submitted?.size &&
        plan.changes.every((c) => c.kind === 'change' && after.submitted.get(String(c.courseId)) === String(c.toId))
      ) {
        step.result = 'submitted';
        return result;
      }
      if (sameSelection(after.registered, state.registered)) {
        if (dryRun) {
          step.result = outcome.kind === 'blocked' && outcome.check?.ok ? 'dry-ok' : 'dry-problem';
          return result;
        }
        if ((outcome.kind === 'sent' && outcome.code === '4') || (outcome.kind === 'stopped' && outcome.filled)) {
          step.result = 'full'; // someone took the slot first: keep waiting
          return result;
        }
        step.result = 'not-saved';
        pause(`An attempt did not go through: ${step.outcome}`);
        return result;
      }
      step.result = 'danger';
      result.danger = true;
      pause('Your enlistment changed in a way that was not planned. Check it now.');
      return result;
    }
    return result;
  }
}

const pageName = (state) => (state?.via === 'adddrop' ? 'Add/Drop page' : 'enlistment page');

/**
 * After an add on Add/Drop: does the seat look held? Shown as enlisted on
 * Add/Drop, or listed on your enlistment profile, means yes. Saved but not listed there may be a
 * draft that only counts after Final Submit. Slot counts are only a hint:
 * other students move them too.
 */
export function seatLines(changes, after) {
  const lines = [];
  for (const c of changes) {
    if (c.kind !== 'add') continue;
    const id = String(c.courseId);
    const slotsAfter = after.grid?.find((r) => r.courseId === id)?.options.find((o) => o.id === String(c.toId))?.slots;
    const slots = Number.isFinite(c.slots) && Number.isFinite(slotsAfter) ? ` (open slots ${c.slots} → ${slotsAfter})` : '';
    const onAddDrop = after.enlisted?.get(id) === String(c.toId);
    const onProfile = Boolean(after.profile?.has(String(c.course).toUpperCase()));
    const where = onAddDrop && onProfile ? 'on Add/Drop and on your enlistment profile' : onAddDrop ? 'on Add/Drop' : 'on your enlistment profile';
    lines.push(
      onAddDrop || onProfile
        ? `${c.course} ${c.toName}: seat held. It shows as enlisted ${where}${slots}.`
        : `${c.course} ${c.toName}: saved, but not shown as enlisted yet. It may only count after Final Submit; do that by hand if you want it locked in${slots}.`,
    );
  }
  return lines;
}

/** Which target sections are open and unrestricted in this round's Course Finder data. */
export function openTargets(targets, sectionsByCourse) {
  const eligible = new Map();
  const open = [];
  for (const t of targets) {
    const sections = sectionsByCourse.get(t.course);
    if (!sections) continue;
    const names = new Set(
      sections.filter((s) => openSlots(s) > 0 && !isRestricted(s)).map((s) => String(s.section).toUpperCase()),
    );
    eligible.set(t.course, names);
    for (const name of t.sections) if (names.has(name)) open.push(`${t.course} ${name}`);
  }
  return { eligible, open };
}

export function describeOutcome(o) {
  switch (o?.kind) {
    case 'sent': {
      const meaning = o.meaning ?? (o.button ? null : SAVE_CODES[o.code]);
      return `${o.button ?? 'Save & Next'} request sent; the site answered ${o.code ?? '(nothing)'}${meaning ? ` (${meaning})` : ''}`;
    }
    case 'blocked':
      return o.check?.ok
        ? 'the bot stopped the save request on purpose (dry run). It matched the plan exactly'
        : `the bot stopped the save request: ${o.check?.problems?.join(' ') ?? 'it did not match the plan'}`;
    case 'popup':
      return `the site showed a pop-up and saved nothing: "${o.text}"`;
    case 'toast':
      return `the site showed a warning and saved nothing: "${o.text}"`;
    case 'stopped':
      return `stopped before saving: ${o.reason}`;
    case 'error':
      return `the attempt failed part-way: ${o.reason}`;
    case 'timeout':
      return `nothing happened within 45 seconds of pressing ${o.button ?? 'Save & Next'}`;
    default:
      return 'unknown';
  }
}

/** Automatic runs stay quiet when nothing happened (targets just waiting). */
export function worthTelling(r) {
  return Boolean(r.saves.length || r.satisfied.length || r.problems.length || r.paused || r.danger || r.newBlocked);
}
