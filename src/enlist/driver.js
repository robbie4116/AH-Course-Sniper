// Drives the Archers Hub enlistment page for auto-enlist, in its own tab.
//
// Uses the real page and its own scripts (clash check, fees), never a
// hand-made request. Every request from the tab passes the SaveGuard first:
//   - a save is let through only once, only after the bot armed it, and only
//     if its body is exactly the planned "Save & Next" (checkSaveBody);
//   - in a dry run, the save and every other write request are blocked.
// The bot only ever clicks #btnEnlistment ("Save & Next"). It never clicks
// Final Submit (#btnConfirmEnlistment) or its "Agree" button (#btnAgree), and
// it never presses OK on a pop-up: pop-ups are closed with Escape.

import { SessionExpired } from '../courseFinder.js';
import { log } from '../log.js';
import { checkSaveBody, parseOption, readRegistered, readSchedules } from './plan.js';

export const ENLISTMENT_URL = 'https://archershub.dlsu.edu.ph/Enlistment_V2/Index/2';
const SAVE_PATH = 'saveenlistmentdata';
// Write-like requests a dry run blocks. Reads under these prefixes are harmless.
const WRITE_PATH = /save|submit|create|demand|confirm|insert|update|delete|log/i;
const READ_ONLY_PREFIX = /^\/(common|menu|cache|globalnotification)\//i;
const LOAD_TIMEOUT_MS = 60_000;
const OUTCOME_TIMEOUT_MS = 45_000;

/** The enlistment page can't be changed any more (Final Submit done): use Add/Drop. */
export class EnlistmentClosed extends Error {}

/** After Final Submit the page's settings have no enlistment rule (and it has no step 2). */
export function hasNoEnlistmentRule(lists) {
  return Array.isArray(lists?.EnlistmentRuleConfiguration) && lists.EnlistmentRuleConfiguration.length === 0;
}

/** Decides about every request from the enlistment tab. */
export class SaveGuard {
  constructor({ dryRun }) {
    this.dryRun = dryRun;
    this.armed = null; // { expected, resolve } while one save may go out
    this.blocked = []; // what was stopped, for the report
  }

  /** Allow exactly one save whose course list is `expected`. Resolves with what happened to it. */
  arm(expected) {
    return new Promise((resolve) => {
      this.armed = { expected, resolve };
    });
  }

  disarm() {
    this.armed = null;
  }

  /** Playwright route handler. */
  handle(route) {
    const req = route.request();
    let path;
    try {
      path = new URL(req.url()).pathname;
    } catch {
      return route.continue();
    }
    const lower = path.toLowerCase();

    if (lower.includes(SAVE_PATH)) {
      const armed = this.armed;
      this.armed = null; // one save per arming, never a second
      if (!armed) {
        this.blocked.push(`${req.method()} ${path} (not armed)`);
        return route.abort('blockedbyclient');
      }
      this.lastBody = req.postData() ?? ''; // kept for the dry-run report
      const check = checkSaveBody(this.lastBody, armed.expected);
      if (!check.ok || this.dryRun) {
        this.blocked.push(`${req.method()} ${path} (${check.ok ? 'dry run' : 'did not match the plan'})`);
        armed.resolve({ sent: false, check });
        return route.abort('blockedbyclient');
      }
      armed.resolve({ sent: true, check });
      return route.continue();
    }

    // Never anything that looks like a final step, in any mode.
    if (req.method() !== 'GET' && /final/i.test(lower)) {
      this.blocked.push(`${req.method()} ${path}`);
      return route.abort('blockedbyclient');
    }
    if (this.dryRun && req.method() !== 'GET' && WRITE_PATH.test(lower) && !READ_ONLY_PREFIX.test(lower)) {
      this.blocked.push(`${req.method()} ${path}`);
      return route.abort('blockedbyclient');
    }
    return route.continue();
  }
}

export class EnlistmentDriver {
  /** @param {import('../browser.js').BrowserSession} session */
  constructor(session, { url = ENLISTMENT_URL } = {}) {
    this.session = session;
    this.url = url;
  }

  /**
   * Open the page in a new tab and read step 2.
   * @returns {Promise<{ page, guard, grid, registered, schedules, codeOf, close }>}
   */
  async load({ dryRun }) {
    const page = await this.session.newTab();
    const guard = new SaveGuard({ dryRun });
    const close = () => page.close().catch(() => {});
    try {
      // Requests answered by a service worker would skip page.route; make the
      // tab go straight to the network so every request meets the guard.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
      await page.route('**/*', (route) => guard.handle(route));
      page.on('dialog', (d) => d.dismiss().catch(() => {}));

      const dropDown = page
        .waitForResponse((r) => r.url().includes('/Enlistment_V2/GetAllDropDown'), { timeout: LOAD_TIMEOUT_MS })
        .catch(() => null);
      await page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: LOAD_TIMEOUT_MS });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      if (!new URL(page.url()).pathname.toLowerCase().startsWith('/enlistment_v2/')) {
        throw new SessionExpired(`enlistment page went to ${page.url()}`);
      }
      if (await page.locator('input[type="password"]').count()) throw new SessionExpired('enlistment page showed the login form');
      // After Final Submit the page gets no enlistment rule and has no step 2.
      const lists = await (await dropDown)?.json().catch(() => null);
      if (hasNoEnlistmentRule(lists)) {
        throw new EnlistmentClosed('The enlistment page has no enlistment rule (final-submitted or closed).');
      }

      const coursesResponse = page.waitForResponse((r) => r.url().includes('/Enlistment_V2/GetAllCourseSectionData'), {
        timeout: LOAD_TIMEOUT_MS,
      });
      const scheduleResponse = page
        .waitForResponse((r) => r.url().includes('/GetSectionScheduleData'), { timeout: LOAD_TIMEOUT_MS })
        .catch(() => null);
      await page.locator('a[href="#STEP2"]').first().click();

      const courseData = await (await coursesResponse).json();
      const scheduleRes = await scheduleResponse;
      const scheduleData = scheduleRes ? await scheduleRes.json().catch(() => null) : null;

      await page.waitForFunction(
        () =>
          document.querySelectorAll('select[id^="ddlSection"]').length > 0 &&
          !document.body.classList.contains('loader-active'),
        null,
        { timeout: 30_000 },
      );
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1500);

      const grid = await readGrid(page);
      const registered = readRegistered(courseData);
      const schedules = scheduleData ? readSchedules(scheduleData) : null;
      const codeOf = (id) => grid.find((r) => r.courseId === id)?.code ?? `course ${id}`;
      return { via: 'enlistment', dryRun, page, guard, grid, registered, schedules, codeOf, close };
    } catch (err) {
      await close();
      throw err;
    }
  }

  /**
   * Light check, for quiet times: is the enlistment page closed (final-submitted)?
   * Opens the page with every write blocked, reads its settings, and closes it.
   * Does not open step 2.
   * @returns {Promise<boolean>}
   */
  async isClosed() {
    const page = await this.session.newTab();
    const guard = new SaveGuard({ dryRun: true });
    try {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
      await page.route('**/*', (route) => guard.handle(route));
      page.on('dialog', (d) => d.dismiss().catch(() => {}));

      const dropDown = page
        .waitForResponse((r) => r.url().includes('/Enlistment_V2/GetAllDropDown'), { timeout: LOAD_TIMEOUT_MS })
        .catch(() => null);
      await page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: LOAD_TIMEOUT_MS });
      if (!new URL(page.url()).pathname.toLowerCase().startsWith('/enlistment_v2/')) {
        throw new SessionExpired(`enlistment page went to ${page.url()}`);
      }
      if (await page.locator('input[type="password"]').count()) throw new SessionExpired('enlistment page showed the login form');
      const lists = await (await dropDown)?.json().catch(() => null);
      if (!lists) throw new Error('The enlistment page did not send its settings.');
      return hasNoEnlistmentRule(lists);
    } finally {
      await page.close().catch(() => {});
    }
  }

  /**
   * Make the planned changes on the page and press Save & Next once.
   * Returns one of:
   *   { kind: 'stopped', reason }             nothing was sent (page didn't match the plan)
   *   { kind: 'blocked', check }              the guard stopped the save (dry run, or a mismatch)
   *   { kind: 'popup', text } / { kind: 'toast', text }   the site stopped before saving
   *   { kind: 'sent', code, check }           the save reached the server; code is its answer
   *   { kind: 'timeout' }
   */
  async save(state, changes, expected) {
    const { page, guard } = state;

    // 1. Make the changes, through the page's own jQuery so its handlers run.
    await page.evaluate((list) => {
      const $ = window.jQuery;
      for (const c of list) {
        const box = $(`#${c.chkId}`);
        if (!box.prop('checked')) box.prop('checked', true).trigger('change');
        $(`#${c.selId}`).val(String(c.toId)).trigger('change');
      }
    }, changes);
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1000);

    // 2. The page must now show exactly the planned selection.
    const grid = await readGrid(page);
    const shown = new Map(grid.filter((r) => r.checked).map((r) => [r.courseId, r.selected]));
    const differs = [...new Set([...shown.keys(), ...expected.keys()])].filter((id) => shown.get(id) !== expected.get(id));
    if (differs.length) {
      return {
        kind: 'stopped',
        reason: `After the changes, the page shows something else for ${differs.map(state.codeOf).join(', ')}.`,
      };
    }
    // The new section must still have a slot right now. A save into a full
    // section is the one case whose server-side handling is unknown, so don't send it.
    for (const c of changes) {
      const option = grid.find((r) => r.selId === c.selId)?.options.find((o) => o.id === String(c.toId));
      if (!(option?.slots > 0)) {
        return { kind: 'stopped', reason: `${c.course} ${c.toName} filled up before saving.`, filled: true };
      }
    }

    // 3. The button must be Save & Next and nothing else.
    const button = page.locator('#btnEnlistment');
    if ((await button.count()) !== 1 || !(await button.isVisible()) || !(await button.isEnabled())) {
      return { kind: 'stopped', reason: 'The Save & Next button is not there.' };
    }
    const label = (await button.innerText()).replace(/\s+/g, ' ').trim();
    if (label !== 'Save & Next') return { kind: 'stopped', reason: `The button says "${label}", not "Save & Next".` };

    // 4. Arm the guard for this one save, click, and see what happens.
    const toastsBefore = await toastTexts(page);
    const response = page
      .waitForResponse((r) => r.url().toLowerCase().includes(SAVE_PATH), { timeout: OUTCOME_TIMEOUT_MS + 15_000 })
      .catch(() => null);
    const decision = guard.arm(expected);
    let timer;
    try {
      await button.click();
      const outcome = await Promise.race([
        decision.then((d) => ({ kind: 'decision', ...d })),
        // A watcher that fails (page closed, its own timeout) must not end the race.
        waitForPopup(page).then((text) => ({ kind: 'popup', text }), never),
        waitForNewToast(page, toastsBefore).then((text) => ({ kind: 'toast', text }), never),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), OUTCOME_TIMEOUT_MS);
        }),
      ]);

      if (outcome.kind === 'popup') {
        // Never OK: Escape dismisses it, and a dismissed clash pop-up saves nothing.
        await page.keyboard.press('Escape').catch(() => {});
        return outcome;
      }
      if (outcome.kind !== 'decision') return outcome;
      if (!outcome.sent) return { kind: 'blocked', check: outcome.check, body: guard.lastBody };

      const res = await response;
      const code = res ? (await res.text().catch(() => '')).trim().replace(/^"|"$/g, '') : null;
      // Let the page finish what it does after a save (fees, step 3).
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      return { kind: 'sent', code, check: outcome.check };
    } finally {
      clearTimeout(timer);
      guard.disarm(); // nothing more may go out from this tab
    }
  }
}

const never = () => new Promise(() => {});

/** The step 2 rows that have a section dropdown. */
async function readGrid(page) {
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('tr')]
      .filter((tr) => tr.querySelector('select[id^="ddlSection"]'))
      .map((tr) => {
        const box = tr.querySelector('input[type="checkbox"]');
        const select = tr.querySelector('select[id^="ddlSection"]');
        const cells = tr.querySelectorAll('td');
        return {
          table: tr.closest('table')?.id ?? '',
          code: (cells[1]?.innerText ?? '').trim().toUpperCase(),
          courseId: String(tr.querySelector('[id^="hdnCourseCreationId"]')?.value ?? ''),
          chkId: box?.id ?? null,
          checked: Boolean(box?.checked),
          selId: select.id,
          selected: String(select.value ?? '0'),
          options: [...select.options].filter((o) => o.value && o.value !== '0').map((o) => ({ id: o.value, text: o.text })),
        };
      }),
  );
  return rows.map((r) => ({
    ...r,
    options: r.options.map((o) => ({ id: o.id, ...parseOption(o.text) })),
  }));
}

async function toastTexts(page) {
  return page.evaluate(() => [...document.querySelectorAll('.iziToast-message')].map((e) => e.innerText.trim())).catch(() => []);
}

async function waitForPopup(page) {
  const popup = page.locator('.swal2-popup');
  await popup.first().waitFor({ state: 'visible', timeout: OUTCOME_TIMEOUT_MS + 5_000 });
  return (await popup.first().innerText().catch(() => '(unreadable pop-up)')).replace(/\s+/g, ' ').trim();
}

async function waitForNewToast(page, before) {
  const seen = new Set(before);
  const handle = await page.waitForFunction(
    (old) => {
      const fresh = [...document.querySelectorAll('.iziToast-message')]
        .map((e) => e.innerText.trim())
        .filter((t) => t && !old.includes(t));
      return fresh.length ? fresh.join(' | ') : null;
    },
    [...seen],
    { timeout: OUTCOME_TIMEOUT_MS + 5_000, polling: 250 },
  );
  return handle.jsonValue();
}

/** Close a tab without letting a failure hide the real result. */
export async function closeQuietly(state) {
  try {
    await state?.close();
  } catch (err) {
    log.warn('Could not close the enlistment tab:', err.message);
  }
}
