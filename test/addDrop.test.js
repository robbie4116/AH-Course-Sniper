import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildGrid,
  checkAddBody,
  checkAddDropState,
  checkChangeBody,
  creditRoom,
  missingCourses,
  NOT_ON_ADD_LIST,
  readEnlisted,
  readEnlistedFromAddData,
  readPendingAdds,
  readProfile,
  planMissing,
  scheduleRows,
  viewsFor,
} from '../src/enlist/addDropPlan.js';
import { AddDropGuard } from '../src/enlist/addDropDriver.js';
import { PickDriver } from '../src/enlist/pickDriver.js';
import { EnlistmentClosed } from '../src/enlist/driver.js';
import { planSave, readSchedules } from '../src/enlist/plan.js';
import { AutoEnlister, seatLines } from '../src/enlist/autoEnlist.js';
import { Store } from '../src/store.js';

// ---------- The Add/Drop save (Add course) ----------

const addBody = ({ final = 0, list = [{ COURSE_CREATION_ID: '8625', SECTION_CREATION_ID: '65', ACTIVE: 1 }], type = 'INSERT_UPDATE_STUDENT_ADD_DROP' } = {}) =>
  JSON.stringify({ ACADEMIC_SESSION_ID: '156', COMMAND_TYPE: type, IS_FINAL_CONFIRM: final, CourseSelectionList: list });
const oneAdd = new Map([['8625', '65']]);

test('add check: a plain Save with exactly the planned add passes', () => {
  assert.equal(checkAddBody(addBody(), oneAdd).ok, true);
});

test('add check: Final Submit is refused', () => {
  const c = checkAddBody(addBody({ final: 1 }), oneAdd);
  assert.equal(c.ok, false);
  assert.match(c.problems.join(), /Final Submit/);
});

test('add check: any drop is refused, even alongside the planned add', () => {
  const c = checkAddBody(
    addBody({ list: [{ COURSE_CREATION_ID: '8625', SECTION_CREATION_ID: '65', ACTIVE: 1 }, { COURSE_CREATION_ID: '524', SECTION_CREATION_ID: '766', ACTIVE: 2 }] }),
    oneAdd,
  );
  assert.equal(c.ok, false);
  assert.match(c.problems.join(), /drops course 524/);
});

test('add check: an unplanned add, a wrong section, or a missing earlier add is refused', () => {
  const extra = addBody({ list: [{ COURSE_CREATION_ID: '8625', SECTION_CREATION_ID: '65', ACTIVE: 1 }, { COURSE_CREATION_ID: '226', SECTION_CREATION_ID: '385', ACTIVE: 1 }] });
  assert.equal(checkAddBody(extra, oneAdd).ok, false);
  const wrong = addBody({ list: [{ COURSE_CREATION_ID: '8625', SECTION_CREATION_ID: '66', ACTIVE: 1 }] });
  assert.equal(checkAddBody(wrong, oneAdd).ok, false);
  const withEarlier = new Map([['8625', '65'], ['226', '385']]);
  assert.equal(checkAddBody(addBody(), withEarlier).ok, false);
});

test('add check: the wrong command or a body that is not JSON is refused', () => {
  assert.equal(checkAddBody(addBody({ type: 'INSERT_UPDATE_STUDENT_ENLISTMENT' }), oneAdd).ok, false);
  assert.equal(checkAddBody('nope', oneAdd).ok, false);
});

// ---------- The Change of Section request (Proceed) ----------

const changeBody = (rows = [{ OLD_SECTION_CREATION_ID: '766', NEW_SECTION_CREATION_ID: '703', COURSE_CREATION_ID: '524' }], extra = {}) =>
  JSON.stringify({ ACADEMIC_SESSION_ID: '156', TYPE_ID: '2', REASON_ID: '7', SaveSectionDetails: rows, ...extra });
const gerizal = [{ courseId: '524', fromId: '766', toId: '703' }];

test('change check: exactly the planned row passes', () => {
  assert.equal(checkChangeBody(changeBody(), gerizal).ok, true);
});

test('change check: the spaces the page leaves in ids (" 385") are fine', () => {
  const body = changeBody([{ OLD_SECTION_CREATION_ID: ' 766', NEW_SECTION_CREATION_ID: '703', COURSE_CREATION_ID: '524' }], { TYPE_ID: '2' });
  assert.equal(checkChangeBody(body, gerizal).ok, true);
});

test('change check: wrong old or new section, an extra row, or a missing row is refused', () => {
  assert.equal(checkChangeBody(changeBody([{ OLD_SECTION_CREATION_ID: '700', NEW_SECTION_CREATION_ID: '703', COURSE_CREATION_ID: '524' }]), gerizal).ok, false);
  assert.equal(checkChangeBody(changeBody([{ OLD_SECTION_CREATION_ID: '766', NEW_SECTION_CREATION_ID: '704', COURSE_CREATION_ID: '524' }]), gerizal).ok, false);
  const extra = changeBody([
    { OLD_SECTION_CREATION_ID: '766', NEW_SECTION_CREATION_ID: '703', COURSE_CREATION_ID: '524' },
    { OLD_SECTION_CREATION_ID: '385', NEW_SECTION_CREATION_ID: '386', COURSE_CREATION_ID: '6429' },
  ]);
  assert.equal(checkChangeBody(extra, gerizal).ok, false);
  assert.equal(checkChangeBody(changeBody([]), gerizal).ok, false);
});

test('change check: a course change (type 3) is refused', () => {
  assert.equal(checkChangeBody(changeBody(undefined, { TYPE_ID: '3' }), gerizal).ok, false);
  assert.equal(checkChangeBody(changeBody(undefined, { SaveDetails: [] }), gerizal).ok, false);
});

// ---------- Reading the page's data ----------

test('reads enlisted courses, submitted changes, saved adds and the credit room', () => {
  const { enlisted, submitted } = readEnlisted({
    BindSection: [
      { COURSE_CREATION_ID: 524, SECTION_CREATION_ID: 766, NEW_SECTION_CREATION_ID: 0 },
      { COURSE_CREATION_ID: 6429, SECTION_CREATION_ID: 385, NEW_SECTION_CREATION_ID: 386 },
    ],
  });
  assert.deepEqual([...enlisted], [['524', '766'], ['6429', '385']]);
  assert.deepEqual([...submitted], [['6429', '386']]);

  const addData = {
    RuleDetails: [{ MAX_CREDIT: 21, MAX_CREDIT_CAN_ENROLL: 0 }],
    GetEnlistedSubject: [{ CREDITS: 3, IS_EXCLUDE: 0 }, { CREDITS: 3, IS_EXCLUDE: 0 }, { CREDITS: 1, IS_EXCLUDE: 1 }],
    AddOfferCourseList: [
      { COURSE_CREATION_ID: 8625, SECTION_CREATION_ID: 65, IS_ADD_DROP: 1, ADD_DROP_APPROVAL_STATUS: 0, CREDITS: 3, IS_EXCLUDE: 0 },
      { COURSE_CREATION_ID: 226, SECTION_CREATION_ID: 385, IS_ADD_DROP: 1, ADD_DROP_APPROVAL_STATUS: 3, CREDITS: 3, IS_EXCLUDE: 0 }, // rejected
      { COURSE_CREATION_ID: 1174, SECTION_CREATION_ID: 0, IS_ADD_DROP: 0, CREDITS: 3, IS_EXCLUDE: 0 },
    ],
  };
  const pending = readPendingAdds(addData);
  assert.deepEqual([...pending], [['8625', '65']]);
  assert.equal(creditRoom(addData, pending), 21 - 6 - 3);
});

test('schedules from both views are merged, the Add/Drop one first', () => {
  const rows = scheduleRows(
    [{ COURSE_CREATION_ID: 524, CAMPUS_ROOM_ID: 703, COURSE_NAME: '[ MONDAY - 11:00 AM - 12:30 PM -  ]' }],
    [
      { COURSE_CREATION_ID: 524, SECTION_CREATION_ID: 703, OVERALL_SCHEDULE: '[ FRIDAY - 11:00 AM - 12:30 PM -  ]' },
      { COURSE_CREATION_ID: 524, SECTION_CREATION_ID: 766, OVERALL_SCHEDULE: '[ TUESDAY - 09:15 AM - 10:45 AM -  ]' },
    ],
  );
  const map = readSchedules(rows);
  assert.deepEqual(map.get('524:703'), [{ day: 1, start: 660, end: 750 }]);
  assert.deepEqual(map.get('524:766'), [{ day: 2, start: 555, end: 645 }]);
});

test('a ticked drop box stops everything', () => {
  const problems = checkAddDropState({ enlisted: new Map([['524', '766']]), pending: new Map(), dropChecked: ['GERIZAL'] });
  assert.match(problems.join(), /Drop course table/);
});

// ---------- Planning on Add/Drop ----------
// Enlisted: GERIZAL (524) in Y02 (766), Mon/Thu 7:30. Addable: CSC700M (8625), DATAPRE (1174).

const mt = (day, start, end) => [{ day, start, end }];
function addDropState({ addRows = {}, changeRow = {}, pending = new Map(), submitted = new Map(), room = 12, canChange = true, schedules } = {}) {
  const enlisted = new Map([['524', '766']]);
  const grid = buildGrid({
    changeRows: [
      {
        code: 'GERIZAL', courseId: '524', currentId: '766', currentName: 'Y02', currentText: 'Y02 {Avail. Slots:  0}', selId: 'ddlSectionChange1', selected: '0',
        options: [{ id: '703', text: 'Y01 {Avail. Slots: 2}' }, { id: '704', text: 'Y03 {Avail. Slots: 0}' }],
        ...changeRow,
      },
    ],
    addRows: [
      { code: 'CSC700M', courseId: '8625', chkId: 'chk1', selId: 'ddlSection1', checked: false, disabled: false, selected: '0', options: [{ id: '65', text: 'G01 {Avail. Slots: 8}' }], credits: 3, excluded: 0, ...addRows.CSC700M },
      { code: 'DATAPRE', courseId: '1174', chkId: 'chk2', selId: 'ddlSection2', checked: false, disabled: false, selected: '0', options: [{ id: '50', text: 'N30 {Avail. Slots: 1}' }], credits: 3, excluded: 0, ...addRows.DATAPRE },
    ],
    enlisted,
    pending,
    submitted,
    room,
    canChange,
  });
  return {
    grid,
    registered: new Map([...pending, ...enlisted]),
    schedules:
      schedules ??
      new Map([
        ['524:766', mt(1, 450, 540)],
        ['524:703', mt(2, 450, 540)],
        ['8625:65', mt(3, 450, 540)],
        ['1174:50', mt(4, 450, 540)],
      ]),
    oneKindPerSave: true,
  };
}
const target = (id, course, sections, priority = 'best') => ({ id, course, sections, priority });

test('plan: an enlisted course becomes a section change, from the current section', () => {
  const p = planSave([target('t1', 'GERIZAL', ['Y01'])], addDropState());
  assert.deepEqual(p.problems, []);
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].kind, 'change');
  assert.equal(p.changes[0].fromId, '766');
  assert.equal(p.changes[0].toId, '703');
  assert.deepEqual([...p.expected], [['524', '703']]);
});

test('plan: a course you are not in becomes an add', () => {
  const p = planSave([target('t1', 'CSC700M', ['G01'])], addDropState());
  assert.equal(p.changes[0].kind, 'add');
  assert.equal(p.changes[0].fromId, null);
  assert.deepEqual([...p.expected], [['524', '766'], ['8625', '65']]);
});

test('plan: a hidden (full) section is not a candidate', () => {
  const p = planSave([target('t1', 'GERIZAL', ['Y04'])], addDropState());
  assert.equal(p.changes.length, 0);
  assert.equal(p.waiting.length, 1);
});

test('plan: a saved add counts as held; a higher choice for it waits with the reason', () => {
  const pending = new Map([['8625', '65']]);
  const state = addDropState({ pending, addRows: { CSC700M: { checked: true, disabled: true, selected: '65', options: [{ id: '64', text: 'G02 {Avail. Slots: 4}' }, { id: '65', text: 'G01 {Avail. Slots: 7}' }] } } });
  const first = planSave([target('t1', 'CSC700M', ['G01'])], state);
  assert.equal(first.satisfied.length, 1);
  const higher = planSave([target('t1', 'CSC700M', ['G02', 'G01'])], state);
  assert.equal(higher.changes.length, 0);
  assert.match(higher.waiting[0].reason, /saved as an add/);
});

test('plan: a course the page will not let you add, or over the credit limit, waits', () => {
  const locked = planSave([target('t1', 'CSC700M', ['G01'])], addDropState({ addRows: { CSC700M: { disabled: true } } }));
  assert.match(locked.waiting[0].reason, /doesn't let you add/);
  assert.equal(locked.waiting[0].blocked, true);
  const credits = planSave([target('t1', 'CSC700M', ['G01'])], addDropState({ room: 2 }));
  assert.match(credits.waiting[0].reason, /credit limit/);
  assert.equal(credits.waiting[0].blocked, true);
});

test('plan: a submitted section change, or no Proceed button, holds every change', () => {
  const submitted = planSave([target('t1', 'GERIZAL', ['Y01'])], addDropState({ submitted: new Map([['524', '703']]) }));
  assert.equal(submitted.changes.length, 0);
  assert.match(submitted.waiting[0].reason, /already has a submitted change/);
  const noButton = planSave([target('t1', 'GERIZAL', ['Y01'])], addDropState({ canChange: false }));
  assert.match(noButton.waiting[0].reason, /no Proceed button/);
});

test('plan: two changes that fit one at a time go one per save, never an add mixed with a change', () => {
  const p = planSave([target('t1', 'GERIZAL', ['Y01']), target('t2', 'CSC700M', ['G01'])], addDropState());
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].course, 'GERIZAL');
  assert.match(p.waiting[0].reason, /waits for this save first/);
});

test('plan: an add and a change that only fit together are not combined', () => {
  // CSC700M G01 clashes with GERIZAL's current Y02; it fits only after GERIZAL moves to Y01.
  const schedules = new Map([
    ['524:766', mt(1, 450, 540)],
    ['524:703', mt(2, 450, 540)],
    ['8625:65', mt(1, 450, 540)],
    ['1174:50', mt(4, 450, 540)],
  ]);
  const p = planSave([target('t2', 'CSC700M', ['G01']), target('t1', 'GERIZAL', ['Y01'])], addDropState({ schedules }));
  // GERIZAL moves first on its own; CSC700M waits for it and goes in the next save.
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].course, 'GERIZAL');
});

// ---------- The network guard ----------

function fakeRoute(method, url, body = '') {
  const r = { done: null };
  r.request = () => ({ method: () => method, url: () => url, postData: () => body });
  r.abort = async () => {
    r.done = 'abort';
  };
  r.continue = async () => {
    r.done = 'continue';
  };
  return r;
}
const HOST = 'https://archershub.dlsu.edu.ph';
const ADD = `${HOST}/ApplyAddDrop_V2/SaveEnlistmentData/`;
const CHANGE = `${HOST}/ApplyAddDrop_V2/SaveChangeOfCourse/`;
const addCheck = (body) => checkAddBody(body, oneAdd);
const changeCheck = (body) => checkChangeBody(body, gerizal);

test('add/drop guard: unarmed saves are blocked', () => {
  const g = new AddDropGuard({ dryRun: false });
  for (const url of [ADD, CHANGE]) {
    const r = fakeRoute('POST', url, addBody());
    g.handle(r);
    assert.equal(r.done, 'abort');
  }
});

test('add/drop guard: an armed live save that matches goes out once', async () => {
  const g = new AddDropGuard({ dryRun: false });
  const decision = g.arm('change', changeCheck);
  const first = fakeRoute('POST', CHANGE, changeBody());
  g.handle(first);
  assert.equal(first.done, 'continue');
  assert.equal((await decision).sent, true);
  const second = fakeRoute('POST', CHANGE, changeBody());
  g.handle(second);
  assert.equal(second.done, 'abort');
});

test('add/drop guard: a Final Submit or a drop is blocked even when armed', async () => {
  const g = new AddDropGuard({ dryRun: false });
  let decision = g.arm('add', addCheck);
  const final = fakeRoute('POST', ADD, addBody({ final: 1 }));
  g.handle(final);
  assert.equal(final.done, 'abort');
  assert.equal((await decision).sent, false);
  decision = g.arm('add', addCheck);
  const drop = fakeRoute('POST', ADD, addBody({ list: [{ COURSE_CREATION_ID: '8625', SECTION_CREATION_ID: '65', ACTIVE: 1 }, { COURSE_CREATION_ID: '524', SECTION_CREATION_ID: '766', ACTIVE: 2 }] }));
  g.handle(drop);
  assert.equal(drop.done, 'abort');
  assert.equal((await decision).sent, false);
});

test('add/drop guard: armed for an add, a section change is blocked', async () => {
  const g = new AddDropGuard({ dryRun: false });
  const decision = g.arm('add', addCheck);
  const r = fakeRoute('POST', CHANGE, changeBody());
  g.handle(r);
  assert.equal(r.done, 'abort');
  assert.equal((await decision).sent, false);
});

test('add/drop guard: dry run checks and blocks the save, blocks other writes, lets reads through', async () => {
  const g = new AddDropGuard({ dryRun: true });
  const decision = g.arm('add', addCheck);
  const save = fakeRoute('POST', ADD, addBody());
  g.handle(save);
  assert.equal(save.done, 'abort');
  const d = await decision;
  assert.equal(d.sent, false);
  assert.equal(d.check.ok, true);
  for (const url of [`${HOST}/ApplyAddDrop_V2/SendApprovalMail`, `${HOST}/GlobalNotification/CreateNotification/`]) {
    const r = fakeRoute('POST', url);
    g.handle(r);
    assert.equal(r.done, 'abort', url);
  }
  for (const url of [`${HOST}/ApplyAddDrop_V2/GetAllCourseForAddDrop/`, `${HOST}/Enlistment/GetCourseClashDetails/`, `${HOST}/ApplyAddDrop_V2/GetAddDropDemandAndPaidStatus/`]) {
    const r = fakeRoute('POST', url);
    g.handle(r);
    assert.equal(r.done, 'continue', url);
  }
});

test('add/drop guard: payments, demands and anything "final" are blocked in live mode too', () => {
  const g = new AddDropGuard({ dryRun: false });
  for (const url of [`${HOST}/OnlinePaymentRequest/CreateDemandRequest/`, `${HOST}/Enlistment/SaveStudentPaymentPayAtOfflineData/`, `${HOST}/ApplyAddDrop_V2/FinalSubmit/`]) {
    const r = fakeRoute('POST', url);
    g.handle(r);
    assert.equal(r.done, 'abort', url);
  }
});

// ---------- Picking the page ----------

test('picker: uses the enlistment page while it is open', async () => {
  const enlistment = { load: async () => ({ grid: [] }), save: async () => 'enlistment' };
  const addDrop = { load: async () => assert.fail('should not load Add/Drop'), save: async () => 'adddrop' };
  const pick = new PickDriver(enlistment, addDrop);
  const state = await pick.load({ dryRun: true });
  assert.equal(state.via, 'enlistment');
  assert.equal(await pick.save(state, [], new Map()), 'enlistment');
});

function closedSite({ closed = true, checkFails = false } = {}) {
  const calls = { enlistmentLoads: 0, checks: 0, addDropLoads: 0 };
  const enlistment = {
    load: async () => {
      calls.enlistmentLoads += 1;
      if (closed) throw new EnlistmentClosed('closed');
      return { grid: [] };
    },
    isClosed: async () => {
      calls.checks += 1;
      if (checkFails) throw new Error('logged out');
      return closed;
    },
    save: async () => 'enlistment',
  };
  const addDrop = {
    load: async () => {
      calls.addDropLoads += 1;
      return { grid: [] };
    },
    save: async () => 'adddrop',
  };
  return { calls, enlistment, addDrop };
}

test('picker: after the background check says closed, runs go straight to Add/Drop', async () => {
  const { calls, enlistment, addDrop } = closedSite();
  const pick = new PickDriver(enlistment, addDrop);
  assert.equal(await pick.refresh(), true);
  for (let i = 0; i < 3; i++) {
    const state = await pick.load({ dryRun: true });
    assert.equal(state.via, 'adddrop');
    assert.equal(await pick.save(state, [], new Map()), 'adddrop');
  }
  assert.equal(calls.enlistmentLoads, 0); // no time spent on the old page during runs
  assert.equal(calls.addDropLoads, 3);
});

test('picker: before any check, a run tries the old page once, then remembers', async () => {
  const { calls, enlistment, addDrop } = closedSite();
  const pick = new PickDriver(enlistment, addDrop);
  assert.equal((await pick.load({ dryRun: true })).via, 'adddrop');
  assert.equal((await pick.load({ dryRun: true })).via, 'adddrop');
  assert.equal(calls.enlistmentLoads, 1);
});

test('picker: a failed background check keeps the last answer', async () => {
  const site = closedSite();
  const pick = new PickDriver(site.enlistment, site.addDrop);
  await pick.refresh();
  site.enlistment.isClosed = async () => {
    throw new Error('logged out');
  };
  await assert.rejects(pick.refresh(), /logged out/);
  assert.equal(pick.closed, true);
});

test('picker: when enlistment opens again (new term), the check switches back', async () => {
  const site = closedSite();
  const pick = new PickDriver(site.enlistment, site.addDrop);
  await pick.refresh();
  site.enlistment.isClosed = async () => false;
  site.enlistment.load = async () => ({ grid: [] });
  assert.equal(await pick.refresh(), false);
  assert.equal((await pick.load({ dryRun: true })).via, 'enlistment');
});

test('picker: the background loop checks on the tab queue, and retries sooner after a failure', async () => {
  const { calls, enlistment, addDrop } = closedSite({ checkFails: true });
  const pick = new PickDriver(enlistment, addDrop);
  let queued = 0;
  pick.start({ runOnTab: (fn) => ((queued += 1), fn()), firstMs: 1, retryMs: 5, everyMs: 60_000 });
  await new Promise((r) => setTimeout(r, 60));
  pick.stop();
  assert.ok(calls.checks >= 2, `checked ${calls.checks} times`);
  assert.equal(queued, calls.checks);
});

test('picker: no background check while logged out', async () => {
  const { calls, enlistment, addDrop } = closedSite();
  const pick = new PickDriver(enlistment, addDrop);
  pick.start({ runOnTab: (fn) => fn(), canRun: () => false, firstMs: 1, retryMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  pick.stop();
  assert.equal(calls.checks, 0);
});

test('picker: other errors (e.g. logged out) are not hidden', async () => {
  const enlistment = { load: async () => { throw new Error('logged out'); }, save: async () => {} };
  const addDrop = { load: async () => assert.fail('should not load Add/Drop'), save: async () => {} };
  await assert.rejects(new PickDriver(enlistment, addDrop).load({ dryRun: true }), /logged out/);
});

// ---------- A whole run on a fake Add/Drop page ----------

function fakeAddDropSite() {
  const site = { enlisted: new Map([['524', '766']]), pending: new Map(), submitted: new Map(), behavior: 'enlists', slots: { 65: 8, 703: 2 } };
  const driver = {
    async load({ dryRun }) {
      const pending = new Map(site.pending);
      const state = addDropState({
        pending,
        submitted: new Map(site.submitted),
        changeRow: site.enlisted.get('524') === '703'
          ? { currentId: '703', currentName: 'Y01', currentText: `Y01 {Avail. Slots: ${site.slots[703]}}`, options: [{ id: '766', text: 'Y02 {Avail. Slots: 1}' }] }
          : {},
        addRows: {
          CSC700M: pending.has('8625') || site.enlisted.has('8625')
            ? { checked: true, disabled: true, selected: '65', options: [{ id: '65', text: `G01 {Avail. Slots: ${site.slots[65]}}` }] }
            : { options: [{ id: '65', text: `G01 {Avail. Slots: ${site.slots[65]}}` }] },
        },
      });
      // An add that shows as enlisted is listed on Change of Section too.
      const enlisted = new Map(site.enlisted);
      return {
        ...state, via: 'adddrop', dryRun, enlisted, pending, submitted: new Map(site.submitted),
        registered: new Map([...pending, ...enlisted]), problems: [],
        codeOf: (id) => state.grid.find((r) => r.courseId === id)?.code ?? id, close: async () => {},
      };
    },
    async save(state, changes) {
      if (state.dryRun) return { kind: 'blocked', check: { ok: true, problems: [] }, button: 'Save' };
      for (const c of changes) {
        if (c.kind === 'add') {
          site.slots[65] -= site.behavior === 'enlists' ? 1 : 0;
          if (site.behavior === 'enlists') site.enlisted.set(String(c.courseId), String(c.toId));
          else site.pending.set(String(c.courseId), String(c.toId));
        } else if (site.behavior === 'approval') site.submitted.set(String(c.courseId), String(c.toId));
        else site.enlisted.set(String(c.courseId), String(c.toId));
      }
      return { kind: 'sent', code: '1', check: { ok: true }, button: changes[0].kind === 'add' ? 'Save' : 'Proceed', meaning: 'saved' };
    },
  };
  return { site, driver };
}

function setupAddDrop(targets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahbot-ad-'));
  const store = new Store(path.join(dir, 'state.json'));
  store.setAutoEnlistMode('live');
  for (const [course, sections] of targets) store.setAutoEnlistTarget(course, sections);
  const { site, driver } = fakeAddDropSite();
  const ae = new AutoEnlister({ store, driver, runOnTab: (fn) => fn(), report: async () => {} });
  return { store, site, ae };
}

test('run: an add that shows as enlisted reports the seat as held', async () => {
  const { store, site, ae } = setupAddDrop([['CSC700M', ['G01']]]);
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'done');
  assert.equal(r.saves[0].via, 'adddrop');
  assert.deepEqual(r.saves[0].changes, ['CSC700M: add G01']);
  assert.match(r.saves[0].seat[0], /seat held.*open slots 8 → 7/);
  assert.equal(site.enlisted.get('8625'), '65');
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('run: an add that is only saved says it may be a draft, and does not pause', async () => {
  const { store, site, ae } = setupAddDrop([['CSC700M', ['G01']]]);
  site.behavior = 'draft';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'done');
  assert.match(r.saves[0].seat[0], /not shown as enlisted yet.*Final Submit/);
  assert.equal(r.paused, null);
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('run: two targets open together: a section change, then an add, in one run', async () => {
  const { store, site, ae } = setupAddDrop([['GERIZAL', ['Y01']], ['CSC700M', ['G01']]]);
  const r = await ae.run({ dryRun: false });
  assert.deepEqual(r.saves.map((s) => s.result), ['done', 'done']);
  assert.deepEqual(r.saves.map((s) => s.changes[0]), ['GERIZAL Y02 → Y01', 'CSC700M: add G01']);
  assert.equal(site.enlisted.get('524'), '703');
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('run: a section change the site lists as waiting for approval is reported, not paused', async () => {
  const { store, site, ae } = setupAddDrop([['GERIZAL', ['Y01']]]);
  site.behavior = 'approval';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'submitted');
  assert.equal(r.paused, null);
  assert.equal(store.autoEnlist().targets.length, 1);
});

test('run: dry run on Add/Drop changes nothing', async () => {
  const { site, ae } = setupAddDrop([['GERIZAL', ['Y01']]]);
  const r = await ae.run({ dryRun: true });
  assert.equal(r.saves[0].result, 'dry-ok');
  assert.equal(site.enlisted.get('524'), '766');
});

test('seat lines are only for adds', () => {
  const after = { enlisted: new Map(), grid: [] };
  assert.deepEqual(seatLines([{ kind: 'change', course: 'GERIZAL', courseId: '524', toId: '703', toName: 'Y01' }], after), []);
});

// ---------- Opening only the view a run needs ----------

test('views: a course you are in opens only Change of Section; one you are not opens only Add/Drop', () => {
  const profile = new Set(['GERIZAL', 'THS-ST3']);
  assert.deepEqual(viewsFor(['GERIZAL'], profile, 0), ['change']);
  assert.deepEqual(viewsFor(['CSC700M'], profile, 0), ['add']);
});

test('views: saved adds mean a section change also reads Add/Drop first (their schedules)', () => {
  assert.deepEqual(viewsFor(['GERIZAL'], new Set(['GERIZAL']), 1), ['add', 'change']);
});

test('views: both kinds, or anything unknown, opens both', () => {
  const profile = new Set(['GERIZAL']);
  assert.deepEqual(viewsFor(['GERIZAL', 'CSC700M'], profile, 0), ['change', 'add']);
  assert.deepEqual(viewsFor(['GERIZAL'], null, 0), ['add', 'change']);
  assert.deepEqual(viewsFor(['GERIZAL'], profile, null), ['add', 'change']);
  assert.deepEqual(viewsFor([], profile, 0), ['add', 'change']);
});

test('reads the enlistment profile and the enlisted list from Add/Drop data', () => {
  assert.deepEqual([...readProfile({ ProfileEnlistmentCourseList: [{ COURSE_CODE: 'GERIZAL' }, { COURSE_CODE: ' ths-st3 ' }] })], ['GERIZAL', 'THS-ST3']);
  assert.equal(readProfile({}), null);
  const { enlisted, info } = readEnlistedFromAddData({
    GetEnlistedSubject: [{ COURSE_CREATION_ID: 524, SECTION_NAME: 'Y02' }],
    DropRegisteredCourseList: [{ COURSE_CREATION_ID: 524, COURSE_CODE: 'GERIZAL', SECTION_CREATION_ID: 766 }],
  });
  assert.deepEqual([...enlisted], [['524', '766']]);
  assert.deepEqual(info.get('524'), { code: 'GERIZAL', section: 'Y02' });
});

test('plan: with only Add/Drop read, enlisted courses are stand-ins and stay untouched', () => {
  const enlisted = new Map([['524', '766']]);
  const grid = buildGrid({
    addRows: [{ code: 'CSC700M', courseId: '8625', chkId: 'c', selId: 's', checked: false, disabled: false, selected: '0', options: [{ id: '65', text: 'G01 {Avail. Slots: 8}' }], credits: 3, excluded: 0 }],
    changeRows: null,
    enlisted,
    pending: new Map(),
    enlistedInfo: new Map([['524', { code: 'GERIZAL', section: 'Y02' }]]),
  });
  const state = { grid, registered: new Map(enlisted), schedules: new Map(), oneKindPerSave: true, covers: () => true, notListed: NOT_ON_ADD_LIST };
  const p = planSave([target('t1', 'CSC700M', ['G01']), target('t2', 'GERIZAL', ['Y01'])], state);
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.changes.map((c) => c.course), ['CSC700M']);
  assert.equal(p.waiting.find((w) => w.target.course === 'GERIZAL').reason, 'not checked this run');
  // Already in Y02 (the stand-in knows the section name): a Y02 target is satisfied.
  assert.equal(planSave([target('t3', 'GERIZAL', ['Y02'])], state).satisfied.length, 1);
});

test('plan: a course not on the Add course list is blocked, with the Add/Drop wording', () => {
  const state = { ...addDropState(), covers: () => true, notListed: NOT_ON_ADD_LIST };
  const p = planSave([target('t1', 'MATH101', ['S11'])], state);
  assert.equal(p.waiting[0].blocked, true);
  assert.match(p.waiting[0].reason, /isn't on your Add\/Drop page's Add course list/);
});

test('plan: with only Change of Section read, a course it did not look at is not blocked', () => {
  const state = { ...addDropState(), covers: () => false };
  const p = planSave([target('t1', 'MATH101', ['S11'])], state);
  assert.equal(p.waiting[0].blocked, undefined);
  assert.equal(p.waiting[0].reason, 'not checked this run');
});

test('seat: listed on the enlistment profile counts as held', () => {
  const add = { kind: 'add', course: 'CSC700M', courseId: '8625', toId: '65', toName: 'G01', slots: 8 };
  const lines = seatLines([add], { enlisted: new Map(), profile: new Set(['CSC700M']), grid: [] });
  assert.match(lines[0], /seat held\. It shows as enlisted on your enlistment profile/);
  const both = seatLines([add], { enlisted: new Map([['8625', '65']]), profile: new Set(['CSC700M']), grid: [] });
  assert.match(both[0], /on Add\/Drop and on your enlistment profile/);
});

// ---------- Telling the owner once about a target that can't be enlisted ----------

function blockedSetup({ quick = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahbot-bl-'));
  const store = new Store(path.join(dir, 'state.json'));
  store.setAutoEnlistMode('live');
  store.setAutoEnlistTarget('MATH101', ['S11']);
  const site = { listed: false, enlisted: false };
  const loads = [];
  const driver = {
    async load(opts) {
      loads.push(opts);
      const base = { via: 'adddrop', problems: [], codeOf: (id) => (id === '9001' ? 'MATH101' : id), close: async () => {} };
      // Like the real driver: still missing -> stop at the quick reads.
      if (quick && !site.listed && !site.enlisted) return { ...base, missing: new Set(opts.courses) };
      const s = addDropState({
        pending: site.enlisted ? new Map([['9001', '91']]) : new Map(),
        addRows: site.listed
          ? {
              DATAPRE: {
                code: 'MATH101', courseId: '9001', options: [{ id: '91', text: 'S11 {Avail. Slots: 5}' }],
                ...(site.enlisted ? { checked: true, disabled: true, selected: '91' } : {}),
              },
            }
          : {},
      });
      const pending = site.enlisted ? new Map([['9001', '91']]) : new Map();
      return { ...s, ...base, pending, enlisted: new Map([['524', '766']]), covers: () => true, notListed: NOT_ON_ADD_LIST };
    },
    async save(state, changes) {
      site.enlisted = true;
      return { kind: 'sent', code: '1', check: { ok: true }, button: 'Save', meaning: 'saved', changes };
    },
  };
  const reports = [];
  const ae = new AutoEnlister({ store, driver, runOnTab: (fn) => fn(), report: async (r) => reports.push(r), rerunGapMs: 0 });
  const open = new Map([['MATH101', [{ course: 'MATH101', section: 'S11', capacity: 40, enrolled: 10, remark: '' }]]]);
  return { store, ae, reports, loads, open, site };
}

test('blocked: told once, then still checked quietly every round', async () => {
  const { ae, reports, loads, open } = blockedSetup();
  await ae.afterRound(open);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].newBlocked, true);
  assert.match(reports[0].blocked[0], /^MATH101 \(S11\): isn't on your Add\/Drop page's Add course list/);
  assert.deepEqual(reports[0].waiting, []); // not listed twice
  assert.deepEqual(loads[0].courses, ['MATH101']);
  await ae.afterRound(open);
  await ae.afterRound(open);
  assert.equal(loads.length, 3); // still checked
  assert.equal(reports.length, 1); // but told only once
});

test('blocked: when the course shows up later, the next run enlists it and reports that', async () => {
  const { store, ae, reports, open, site } = blockedSetup();
  await ae.afterRound(open);
  site.listed = true;
  await ae.afterRound(open);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].saves[0].result, 'done');
  assert.deepEqual(reports[1].saves[0].changes, ['MATH101: add S11']);
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('blocked: on Add/Drop a still-missing course stops at the quick reads', async () => {
  const { ae, reports, loads, open, site } = blockedSetup({ quick: true });
  await ae.afterRound(open);
  assert.equal(reports.length, 1);
  assert.match(reports[0].blocked[0], /Add course list/);
  await ae.afterRound(open);
  assert.equal(reports.length, 1);
  site.listed = true;
  await ae.afterRound(open);
  assert.equal(reports[1].saves[0].result, 'done');
  assert.equal(loads.length, 4); // 3 runs + the check after the save
});

test('blocked: told again when the reason changes', async () => {
  const { ae, reports, open, site } = blockedSetup();
  await ae.afterRound(open);
  site.listed = true;
  // Listed now, but the page won't let you tick it: a different reason.
  const load = ae.driver.load;
  ae.driver.load = async (opts) => {
    const s = await load(opts);
    s.grid = s.grid.map((r) => (r.code === 'MATH101' ? { ...r, locked: "the Add/Drop page doesn't let you add it (pre-requisite, mandatory or withdrawn)", blocked: true } : r));
    return s;
  };
  await ae.afterRound(open);
  assert.equal(reports.length, 2);
  assert.match(reports[1].blocked[0], /doesn't let you add it/);
});

test('blocked: setting the target again tells again', async () => {
  const { ae, reports, loads, open } = blockedSetup();
  await ae.afterRound(open);
  ae.forget('MATH101');
  await ae.afterRound(open);
  assert.equal(loads.length, 2);
  assert.equal(reports.length, 2);
});

test('blocked: a test run always shows it, but only pings the first time', async () => {
  const { ae } = blockedSetup();
  const first = await ae.run({ dryRun: true });
  const second = await ae.run({ dryRun: true });
  assert.equal(first.newBlocked, true);
  assert.equal(second.newBlocked, false);
  assert.equal(second.blocked.length, 1);
});

test('quick stop: only when every looked-at course is on neither list', () => {
  const profile = new Set(['GERIZAL']);
  const addData = { AddOfferCourseList: [{ COURSE_CODE: 'HCI2000' }] };
  assert.deepEqual([...missingCourses(['MATH101'], profile, addData)], ['MATH101']);
  assert.equal(missingCourses(['MATH101', 'HCI2000'], profile, addData), null);
  assert.equal(missingCourses(['GERIZAL'], profile, addData), null);
  assert.equal(missingCourses(['MATH101'], null, addData), null);
  assert.equal(missingCourses(['MATH101'], profile, null), null);
  const plan = planMissing([target('t1', 'MATH101', ['S11']), target('t2', 'GERIZAL', ['Y01'])], new Set(['MATH101']));
  assert.equal(plan.waiting[0].blocked, true);
  assert.equal(plan.waiting[1].reason, 'not checked this run');
  assert.equal(plan.changes.length, 0);
});
