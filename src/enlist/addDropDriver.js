// Drives the Apply Add/Drop page for auto-enlist, in its own tab. Used after
// enlistment was final-submitted, when the enlistment page can't be changed.
//
// Uses the real page and its own scripts (clash check, credit limit), never a
// hand-made request. Two locks stand between the page and the server:
//   1. In the page: every save request is held back unless the bot armed it
//      just before pressing the button (never in a dry run). This also covers
//      the page's synchronous requests (Proceed sends one).
//   2. On the network (AddDropGuard): a save goes out only once, only after the
//      bot armed it, and only if its body is exactly the plan (checkAddBody /
//      checkChangeBody). In a dry run every write is blocked.
// The bot only ever presses "Save" (#btnProcPay) on Add/Drop and "Proceed"
// (#btnSubmitDetail) on Change of Section, and "Yes" on the "Are you sure?"
// question those buttons ask. It never presses Final Submit
// (#btnConfirmEnlistment), never ticks a drop, never touches payments, and
// closes any other pop-up (e.g. a clash) with Escape.

import { SessionExpired } from '../courseFinder.js';
import { parseOption, readSchedules, sameSelection, describeDiff } from './plan.js';
import {
  ADD_CODES,
  buildGrid,
  CHANGE_CODES,
  checkAddBody,
  checkAddDropState,
  checkChangeBody,
  creditRoom,
  readEnlisted,
  readPendingAdds,
  scheduleRows,
} from './addDropPlan.js';

export const ADD_DROP_URL = 'https://archershub.dlsu.edu.ph/ApplyAddDrop_V2/Index/7';
const ADD_SAVE = '/applyadddrop_v2/saveenlistmentdata';
const CHANGE_SAVE = '/applyadddrop_v2/savechangeofcourse';
const TYPE_ADD = 1;
const TYPE_CHANGE = 2;
// Reads the page makes with POST. Always allowed.
const READ = /^(get|view|calculate)/i;
// Write-like requests a dry run blocks.
const WRITE = /save|submit|create|demand|confirm|insert|update|delete|log|send|mail|notif/i;
const READ_ONLY_PREFIX = /^\/(common|menu|cache|globalnotification\/get)/i;
const LOAD_TIMEOUT_MS = 60_000;
const SIDE_TIMEOUT_MS = 20_000;
const OUTCOME_TIMEOUT_MS = 45_000;
const CONFIRM = {
  add: /are you sure.*want to save/i,
  change: /are you sure.*want to proceed/i,
};

/** Runs in the page before its scripts: holds back every save the bot did not arm. */
function pageLock() {
  const SAVE = /\/applyadddrop_v2\/(saveenlistmentdata|savechangeofcourse)|final/i;
  window.__ahSaves = [];
  window.__ahArmed = null;
  const pathOf = (url) => {
    try {
      return new URL(String(url), location.href).pathname.toLowerCase().replace(/\/+$/, '');
    } catch {
      return String(url).toLowerCase();
    }
  };
  // Lets one request through only if the bot armed exactly this path.
  const allow = (method, url, body) => {
    if (String(method).toUpperCase() === 'GET' || !SAVE.test(String(url))) return true;
    const path = pathOf(url);
    const passed = window.__ahArmed === path;
    window.__ahArmed = null;
    window.__ahSaves.push({ path, body: typeof body === 'string' ? body : null, passed });
    return passed;
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ah = { method, url };
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__ah && !allow(this.__ah.method, this.__ah.url, body)) throw new Error('Held back by the AH bot');
    return send.call(this, body);
  };
  const fetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input?.url;
    const method = init?.method ?? input?.method ?? 'GET';
    if (!allow(method, url, init?.body)) return Promise.reject(new TypeError('Held back by the AH bot'));
    return fetch.apply(this, arguments);
  };
}

/** Decides about every request from the Add/Drop tab. */
export class AddDropGuard {
  constructor({ dryRun }) {
    this.dryRun = dryRun;
    this.armed = null; // { kind, check, resolve } while one save may go out
    this.blocked = [];
  }

  /** Allow exactly one save of this kind whose body passes `check`. Resolves with what happened to it. */
  arm(kind, check) {
    return new Promise((resolve) => {
      this.armed = { kind, check, resolve };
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
    const method = req.method();
    const save = lower.startsWith(ADD_SAVE) ? 'add' : lower.startsWith(CHANGE_SAVE) ? 'change' : null;

    if (save) {
      const armed = this.armed;
      this.armed = null; // one save per arming, never a second
      if (!armed || armed.kind !== save) {
        this.blocked.push(`${method} ${path} (not armed)`);
        armed?.resolve({ sent: false, check: { ok: false, problems: [`A ${save} request went out instead of a ${armed.kind}.`] } });
        return route.abort('blockedbyclient');
      }
      const body = req.postData() ?? '';
      const check = armed.check(body);
      if (!check.ok || this.dryRun) {
        this.blocked.push(`${method} ${path} (${check.ok ? 'dry run' : 'did not match the plan'})`);
        armed.resolve({ sent: false, check, body });
        return route.abort('blockedbyclient');
      }
      armed.resolve({ sent: true, check, body });
      return route.continue();
    }
    if (method === 'GET') return route.continue();
    const last = lower.split('/').filter(Boolean).pop() ?? '';
    // Never a final step, a payment or a demand, in any mode.
    if (/final|payment|demand/.test(lower) && !READ.test(last)) {
      this.blocked.push(`${method} ${path}`);
      return route.abort('blockedbyclient');
    }
    if (this.dryRun && !READ.test(last) && WRITE.test(last) && !READ_ONLY_PREFIX.test(lower)) {
      this.blocked.push(`${method} ${path}`);
      return route.abort('blockedbyclient');
    }
    return route.continue();
  }
}

export class AddDropDriver {
  /** @param {import('../browser.js').BrowserSession} session */
  constructor(session, { url = ADD_DROP_URL } = {}) {
    this.session = session;
    this.url = url;
  }

  /**
   * Open the page in a new tab and read both views (Add/Drop, Change of Section).
   * The state has the same shape as the enlistment page's (grid, registered,
   * schedules, codeOf), plus what only Add/Drop has.
   */
  async load({ dryRun }) {
    const page = await this.session.newTab();
    const guard = new AddDropGuard({ dryRun });
    const close = () => page.close().catch(() => {});
    try {
      // Requests answered by a service worker would skip page.route.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
      await page.addInitScript(pageLock);
      await page.route('**/*', (route) => guard.handle(route));
      page.on('dialog', (d) => d.dismiss().catch(() => {}));

      const dropDown = page.waitForResponse((r) => r.url().includes('/ApplyAddDrop_V2/GetAllDropDown'), { timeout: LOAD_TIMEOUT_MS });
      await page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: LOAD_TIMEOUT_MS });
      if (!new URL(page.url()).pathname.toLowerCase().startsWith('/applyadddrop_v2/')) {
        dropDown.catch(() => {});
        throw new SessionExpired(`Add/Drop page went to ${page.url()}`);
      }
      if (await page.locator('input[type="password"]').count()) {
        dropDown.catch(() => {});
        throw new SessionExpired('Add/Drop page showed the login form');
      }
      const lists = await (await dropDown).json();
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      if (!(await page.evaluate(() => Boolean(window.jQuery && window.__ahSaves)))) {
        throw new Error('The Add/Drop page did not load its scripts (or the bot lock is missing).');
      }

      const rows = Array.isArray(lists?.AcademicDropDown) ? lists.AcademicDropDown : [];
      const sessionIds = [...new Set(rows.map((r) => String(r.ACADEMIC_SESSION_ID)))];
      if (sessionIds.length !== 1) {
        throw new Error(
          sessionIds.length ? `Add/Drop offers more than one academic session (${sessionIds.join(', ')}).` : 'Add/Drop is not open right now.',
        );
      }
      const sessionId = sessionIds[0];
      const addRule = rows.find((r) => Number(r.MST_ADD_DROP_CONFIG_TYPE_ID) === TYPE_ADD);
      const changeRule = rows.find((r) => Number(r.MST_ADD_DROP_CONFIG_TYPE_ID) === TYPE_CHANGE);

      const add = addRule ? await this.#showAdd(page, sessionId) : null;
      const change = changeRule ? await this.#showChange(page, sessionId) : null;

      const pending = readPendingAdds(add?.data);
      let enlisted;
      let submitted = new Map();
      if (change?.data) ({ enlisted, submitted } = readEnlisted(change.data));
      else {
        enlisted = new Map();
        for (const c of add?.data?.DropRegisteredCourseList ?? []) enlisted.set(String(c.COURSE_CREATION_ID), String(c.SECTION_CREATION_ID));
      }
      const registered = new Map([...pending, ...enlisted]);

      const changeRows = (change?.table.rows ?? []).map((r) => ({
        ...r,
        currentText: change.sections.find((s) => String(s.SECTION_CREATION_ID) === r.currentId && String(s.COURSE_CREATION_ID) === r.courseId)
          ?.SECTION_NAME,
      }));
      const grid = buildGrid({
        addRows: add?.table.rows ?? [],
        changeRows,
        enlisted,
        pending,
        submitted,
        room: creditRoom(add?.data, pending),
        canChange: Boolean(change?.table.canProceed),
        canAdd: Boolean(addRule && Number(addRule.IS_ADD_ACTIVITY) === 1 && add?.table.canSave),
      });
      const problems = checkAddDropState({ enlisted, pending, dropChecked: add?.table.dropChecked ?? [] });
      const schedules = add?.schedule || change?.data?.Schedule?.length ? readSchedules(scheduleRows(add?.schedule, change?.data?.Schedule)) : null;
      const codeOf = (id) => grid.find((r) => r.courseId === id)?.code ?? `course ${id}`;
      return {
        via: 'adddrop', dryRun, page, guard, sessionId, grid, registered, enlisted, pending, submitted,
        schedules, problems, codeOf, close, oneKindPerSave: true,
      };
    } catch (err) {
      await close();
      throw err;
    }
  }

  /** Pick a type and the session, as a person would, and wait for the page to fill. */
  async #show(page, type, sessionId, mainPath, sidePaths) {
    const wait = (path, timeout) =>
      page.waitForResponse((r) => r.url().includes(path) && r.request().method() === 'POST', { timeout });
    const main = wait(mainPath, LOAD_TIMEOUT_MS);
    const sides = sidePaths.map((p) => wait(p, SIDE_TIMEOUT_MS).catch(() => null));
    await page.evaluate(
      ([t, s]) => {
        const $ = window.jQuery;
        $('#ddlTypeDropdown').val(String(t)).trigger('change');
        $('#ddlAcadSessionAddDrop').val(String(s)).trigger('change');
      },
      [type, sessionId],
    );
    const data = await (await main).json();
    const side = await Promise.all(sides.map(async (p) => (await p)?.json().catch(() => null) ?? null));
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    return { data, side };
  }

  async #showAdd(page, sessionId) {
    const { data, side } = await this.#show(page, TYPE_ADD, sessionId, '/ApplyAddDrop_V2/GetAllCourseForAddDrop', [
      '/Enlistment/GetSectionScheduleData',
    ]);
    return { data, schedule: Array.isArray(side[0]) ? side[0] : null, table: await readAddTable(page) };
  }

  async #showChange(page, sessionId) {
    const { data, side } = await this.#show(page, TYPE_CHANGE, sessionId, '/ApplyAddDrop_V2/GetAddDropCChangeOfSection', [
      '/Enlistment_V2/GetCourseWiseSectionData',
    ]);
    return { data, sections: side[0]?.SectionDetails ?? [], table: await readChangeTable(page) };
  }

  /**
   * Make the planned changes on the page and press its button once.
   * Same results as the enlistment page driver ('stopped', 'blocked', 'popup',
   * 'toast', 'sent', 'timeout'), plus `button` and `meaning`.
   */
  async save(state, changes) {
    const kinds = new Set(changes.map((c) => c.kind));
    if (kinds.size !== 1) return { kind: 'stopped', reason: 'Adds and section changes cannot go in one request.' };
    return kinds.has('add') ? this.#saveAdds(state, changes) : this.#saveChanges(state, changes);
  }

  async #saveAdds(state, changes) {
    const { page } = state;
    await this.#showAdd(page, state.sessionId); // fresh view, nothing left over
    let table = await readAddTable(page);
    if (table.dropChecked.length) return { kind: 'stopped', reason: `The Drop table has ${table.dropChecked.join(', ')} ticked.` };
    const picks = [];
    for (const c of changes) {
      const row = table.rows.find((r) => r.courseId === String(c.courseId));
      if (!row) return { kind: 'stopped', reason: `${c.course} is not in the Add course table.` };
      if (row.disabled || row.checked) return { kind: 'stopped', reason: `${c.course} can't be ticked on the Add course table.` };
      picks.push({ chkId: row.chkId, selId: row.selId, toId: String(c.toId) });
    }

    // 1. Tick, pick the section, pick a reason: through the page's own jQuery so its handlers run.
    await page.evaluate((list) => {
      const $ = window.jQuery;
      for (const p of list) {
        const box = $(`#${p.chkId}`);
        if (!box.prop('checked')) box.prop('checked', true).trigger('change');
        $(`#${p.selId}`).val(p.toId).trigger('change');
      }
      const reason = $('#ddlACReason');
      if (reason.length && String(reason.val() ?? '0') === '0') {
        const first = reason.find('option').filter((_, o) => o.value && o.value !== '0').first().val();
        if (first) reason.val(first).trigger('change');
      }
    }, picks);
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1000);

    // 2. The page must now show exactly the adds saved before plus the planned ones, and no drop.
    table = await readAddTable(page);
    const want = new Map(state.pending);
    for (const c of changes) want.set(String(c.courseId), String(c.toId));
    const shown = new Map(table.rows.filter((r) => r.checked).map((r) => [r.courseId, r.selected]));
    if (!sameSelection(shown, want)) {
      return { kind: 'stopped', reason: `After the changes, the Add course table shows something else: ${describeDiff(want, shown, state.codeOf).join('; ')}` };
    }
    if (table.dropChecked.length) return { kind: 'stopped', reason: `The Drop table has ${table.dropChecked.join(', ')} ticked.` };
    for (const c of changes) {
      const option = table.rows.find((r) => r.courseId === String(c.courseId))?.options.find((o) => o.id === String(c.toId));
      if (!(parseOption(option?.text).slots > 0)) return { kind: 'stopped', reason: `${c.course} ${c.toName} filled up before saving.`, filled: true };
    }

    // 3. The button must be Save and nothing else.
    const button = await checkButton(page, '#btnProcPay', 'Save');
    if (button.problem) return { kind: 'stopped', reason: button.problem };

    return this.#press(state, button.locator, {
      kind: 'add',
      path: ADD_SAVE,
      label: 'Save',
      codes: ADD_CODES,
      check: (body) => checkAddBody(body, want),
    });
  }

  async #saveChanges(state, changes) {
    const { page } = state;
    await this.#showChange(page, state.sessionId);
    let table = await readChangeTable(page);
    const picks = [];
    for (const c of changes) {
      const row = table.rows.find((r) => r.courseId === String(c.courseId));
      if (!row) return { kind: 'stopped', reason: `${c.course} is not on the Change of Section page.` };
      if (row.currentId !== String(c.fromId)) return { kind: 'stopped', reason: `${c.course} is no longer in ${c.fromName}.` };
      if (!row.options.some((o) => o.id === String(c.toId))) {
        return { kind: 'stopped', reason: `${c.course} ${c.toName} is no longer offered (full).`, filled: true };
      }
      picks.push({ selId: row.selId, toId: String(c.toId) });
    }

    // 1. Pick the new sections and a reason.
    await page.evaluate((list) => {
      const $ = window.jQuery;
      for (const p of list) $(`#${p.selId}`).val(p.toId).trigger('change');
      const reason = $('#ddlChangeReason');
      if (reason.length && String(reason.val() ?? '0') === '0') {
        const first = reason.find('option').filter((_, o) => o.value && o.value !== '0').first().val();
        if (first) reason.val(first).trigger('change');
      }
    }, picks);
    await page.waitForTimeout(800);

    // 2. Only the planned rows may have a new section, each with a slot.
    table = await readChangeTable(page);
    const want = new Map(changes.map((c) => [String(c.courseId), String(c.toId)]));
    const shown = new Map(table.rows.filter((r) => r.selected && r.selected !== '0').map((r) => [r.courseId, r.selected]));
    if (!sameSelection(shown, want)) {
      return { kind: 'stopped', reason: `After the changes, the Change of Section page shows something else: ${describeDiff(want, shown, state.codeOf).join('; ')}` };
    }
    for (const c of changes) {
      const option = table.rows.find((r) => r.courseId === String(c.courseId))?.options.find((o) => o.id === String(c.toId));
      if (!(parseOption(option?.text).slots > 0)) return { kind: 'stopped', reason: `${c.course} ${c.toName} filled up before saving.`, filled: true };
    }

    // 3. The button must be Proceed and nothing else.
    const button = await checkButton(page, '#btnSubmitDetail', 'Proceed');
    if (button.problem) return { kind: 'stopped', reason: button.problem };

    const planned = changes.map((c) => ({ courseId: String(c.courseId), fromId: String(c.fromId), toId: String(c.toId) }));
    return this.#press(state, button.locator, {
      kind: 'change',
      path: CHANGE_SAVE,
      label: 'Proceed',
      codes: CHANGE_CODES,
      check: (body) => checkChangeBody(body, planned),
    });
  }

  /** Arm both locks for one request, press the button, answer "Are you sure?", and see what happens. */
  async #press(state, button, { kind, path, label, codes, check }) {
    const { page, guard, dryRun } = state;
    const toastsBefore = await toastTexts(page);
    const heldBefore = await page.evaluate(() => window.__ahSaves.length);
    const response = page
      .waitForResponse((r) => new URL(r.url()).pathname.toLowerCase().startsWith(path), { timeout: OUTCOME_TIMEOUT_MS + 15_000 })
      .catch(() => null);
    const decision = guard.arm(kind, check);
    if (!dryRun) await page.evaluate((p) => { window.__ahArmed = p; }, path);
    const deadline = Date.now() + OUTCOME_TIMEOUT_MS;
    let confirmed = false;
    try {
      await button.click();
      for (;;) {
        let timer;
        const outcome = await Promise.race([
          decision.then((d) => ({ kind: 'decision', ...d })),
          // Held back in the page: in a dry run that is the plan; the body is still checked.
          waitForHeld(page, heldBefore).then((held) => ({ kind: 'decision', sent: false, check: check(held.body ?? ''), body: held.body }), never),
          waitForPopup(page).then((text) => ({ kind: 'popup', text }), never),
          waitForNewToast(page, toastsBefore).then((text) => ({ kind: 'toast', text }), never),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, deadline - Date.now()));
          }),
        ]).finally(() => clearTimeout(timer));

        if (outcome.kind === 'popup') {
          if (!confirmed && CONFIRM[kind].test(outcome.text)) {
            // The button's own "Are you sure?" question: the one pop-up the bot answers Yes.
            confirmed = true;
            await page.locator('.swal2-popup .swal2-confirm').first().click();
            await page.locator('.swal2-popup').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
            continue;
          }
          // Anything else (a clash, a warning): never OK. Escape saves nothing.
          await page.keyboard.press('Escape').catch(() => {});
          return { ...outcome, button: label };
        }
        if (outcome.kind !== 'decision') return { ...outcome, button: label };
        if (!outcome.sent) return { kind: 'blocked', check: outcome.check, body: outcome.body ?? guard.lastBody, button: label };

        const res = await response;
        const code = res ? (await res.text().catch(() => '')).trim().replace(/^"|"$/g, '') : null;
        await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        return { kind: 'sent', code, check: outcome.check, button: label, meaning: codes[code] ?? null };
      }
    } finally {
      guard.disarm();
      await page.evaluate(() => { window.__ahArmed = null; }).catch(() => {});
    }
  }
}

const never = () => new Promise(() => {});

async function checkButton(page, selector, label) {
  const locator = page.locator(selector);
  if ((await locator.count()) !== 1 || !(await locator.isVisible()) || !(await locator.isEnabled())) {
    return { problem: `The ${label} button is not there.` };
  }
  const text = (await locator.innerText()).replace(/\s+/g, ' ').trim();
  if (text !== label) return { problem: `The button says "${text}", not "${label}".` };
  return { locator };
}

/** The Add course table, and which Drop course boxes are ticked. */
async function readAddTable(page) {
  return page.evaluate(() => {
    const visible = (el) => Boolean(el && el.offsetParent !== null);
    const rows = [...document.querySelectorAll('#tblRegularCourses tbody tr')]
      .map((tr) => {
        const box = tr.querySelector('input.chkCourseOffer');
        const select = tr.querySelector('select[id^="ddlSection"]');
        if (!box || !select) return null;
        const [excluded, , credits] = String(box.dataset.exclude ?? '').split(',');
        return {
          code: (tr.cells[1]?.innerText ?? '').trim().toUpperCase(),
          courseId: String(box.value),
          chkId: box.id,
          selId: select.id,
          checked: box.checked,
          disabled: box.disabled,
          selected: String(select.value ?? '0'),
          options: [...select.options].filter((o) => o.value && o.value !== '0').map((o) => ({ id: o.value, text: o.text })),
          credits: Number(credits),
          excluded: Number(excluded),
        };
      })
      .filter(Boolean);
    const dropChecked = [...document.querySelectorAll('#tblDropCourses tbody input[type="checkbox"]')]
      .filter((b) => b.checked)
      .map((b) => (b.closest('tr')?.cells[1]?.innerText ?? b.value).trim());
    return { rows, dropChecked, canSave: visible(document.querySelector('#btnProcPay')) };
  });
}

/** The Change of Section table. */
async function readChangeTable(page) {
  return page.evaluate(() => {
    const visible = (el) => Boolean(el && el.offsetParent !== null);
    const rows = [...document.querySelectorAll('#tblChangeOfSection tbody tr')]
      .map((tr) => {
        const hidden = tr.querySelector('input[id^="hdnSectionCreationId"]');
        const select = tr.querySelector('select[id^="ddlSectionChange"]');
        if (!hidden || !select) return null;
        const fill = String(hidden.dataset.filldata ?? '').split(',').map((s) => s.trim());
        return {
          code: ((tr.cells[0]?.innerText ?? '').trim().split(/\s+/)[0] ?? '').toUpperCase(),
          courseId: String(fill[0] || hidden.value),
          currentId: String(fill[2] ?? ''),
          currentName: (tr.cells[3]?.innerText ?? '').trim(),
          selId: select.id,
          selected: String(select.value ?? '0'),
          options: [...select.options].filter((o) => o.value && o.value !== '0').map((o) => ({ id: o.value, text: o.text })),
        };
      })
      .filter(Boolean);
    return { rows, canProceed: visible(document.querySelector('#btnSubmitDetail')) };
  });
}

async function toastTexts(page) {
  return page.evaluate(() => [...document.querySelectorAll('.iziToast-message')].map((e) => e.innerText.trim())).catch(() => []);
}

async function waitForHeld(page, before) {
  const handle = await page.waitForFunction(
    (n) => window.__ahSaves.slice(n).find((s) => !s.passed) ?? null,
    before,
    { timeout: OUTCOME_TIMEOUT_MS + 5_000, polling: 250 },
  );
  return handle.jsonValue();
}

async function waitForPopup(page) {
  const popup = page.locator('.swal2-popup');
  await popup.first().waitFor({ state: 'visible', timeout: OUTCOME_TIMEOUT_MS + 5_000 });
  return (await popup.first().innerText().catch(() => '(unreadable pop-up)')).replace(/\s+/g, ' ').trim();
}

async function waitForNewToast(page, before) {
  const handle = await page.waitForFunction(
    (old) => {
      const fresh = [...document.querySelectorAll('.iziToast-message')].map((e) => e.innerText.trim()).filter((t) => t && !old.includes(t));
      return fresh.length ? fresh.join(' | ') : null;
    },
    before,
    { timeout: OUTCOME_TIMEOUT_MS + 5_000, polling: 250 },
  );
  return handle.jsonValue();
}
