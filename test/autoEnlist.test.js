import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutoEnlister, openTargets, worthTelling } from '../src/enlist/autoEnlist.js';
import { SaveGuard } from '../src/enlist/driver.js';
import { SessionExpired } from '../src/courseFinder.js';
import { Store } from '../src/store.js';

// ---------- A fake enlistment site ----------
// GERIZAL (524) in S12, CSSECDV (4041) in S30E. Section schedules decide clashes.

const opt = (id, name, slots) => ({ id, name, slots });
const mt = (day, start, end) => [{ day, start, end }];

function fakeSite() {
  const site = {
    registered: new Map([
      ['524', '12'],
      ['4041', '305'],
    ]),
    slots: { 11: 3, 13: 0, 303: 4 },
    schedules: new Map([
      ['524:11', mt(2, 540, 630)],
      ['524:12', mt(1, 450, 540)],
      ['524:13', mt(2, 540, 630)],
      ['4041:303', mt(3, 600, 690)],
      ['4041:305', mt(6, 600, 690)],
    ]),
    behavior: 'ok', // what the next live save does
    loads: 0,
    saves: [],
  };
  const driver = {
    async load({ dryRun }) {
      site.loads += 1;
      const reg = new Map(site.registered);
      const grid = [
        {
          code: 'GERIZAL', courseId: '524', chkId: 'c1', selId: 's1', checked: true, selected: reg.get('524'),
          options: [opt('11', 'S11', site.slots[11]), opt('12', 'S12', 0), opt('13', 'S13', site.slots[13])],
        },
        {
          code: 'CSSECDV', courseId: '4041', chkId: 'c2', selId: 's2', checked: true, selected: reg.get('4041'),
          options: [opt('303', 'S30C', site.slots[303]), opt('305', 'S30E', 0)],
        },
      ];
      return {
        dryRun, grid, registered: reg, schedules: site.schedules,
        codeOf: (id) => grid.find((r) => r.courseId === id)?.code ?? id,
        close: async () => {},
      };
    },
    async save(state, changes, expected) {
      site.saves.push({ dryRun: state.dryRun, expected: new Map(expected) });
      if (state.dryRun) return { kind: 'blocked', check: { ok: true, problems: [] } };
      switch (site.behavior) {
        case 'ok':
          site.registered = new Map(expected);
          return { kind: 'sent', code: '1', check: { ok: true } };
        case 'full':
          return { kind: 'sent', code: '4', check: { ok: true } };
        case 'drops-a-course': // the server applies part of it: the nightmare case
          site.registered = new Map([...expected].slice(0, 1));
          return { kind: 'sent', code: '4', check: { ok: true } };
        case 'filled-before-click':
          return { kind: 'stopped', reason: 'GERIZAL S11 filled up before saving.', filled: true };
        case 'popup':
          return { kind: 'popup', text: 'Clash Occured' };
        case 'throws-after-saving':
          site.registered = new Map(expected);
          throw new Error('tab crashed');
        default:
          throw new Error('bad behavior');
      }
    },
  };
  return { site, driver };
}

function setup({ mode = 'live', targets = [['GERIZAL', ['S11']]] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahbot-ae-'));
  const store = new Store(path.join(dir, 'state.json'));
  store.setAutoEnlistMode(mode);
  for (const [course, sections] of targets) store.setAutoEnlistTarget(course, sections);
  const { site, driver } = fakeSite();
  const reports = [];
  const ae = new AutoEnlister({
    store,
    driver,
    runOnTab: (fn) => fn(),
    report: async (r) => reports.push(r),
  });
  return { store, site, ae, reports };
}

const cf = (course, sections) => new Map([[course, sections.map(([section, enrolled, remark = '']) => ({ course, section, capacity: 40, enrolled, remark }))]]);

test('live swap: S12 -> S11, CSSECDV untouched, target removed', async () => {
  const { store, site, ae } = setup();
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'done');
  assert.deepEqual([...site.registered], [['524', '11'], ['4041', '305']]);
  assert.equal(store.autoEnlist().targets.length, 0);
  assert.equal(r.paused, null);
});

test('dry run: nothing changes, the request is checked and stopped, target stays', async () => {
  const { store, site, ae } = setup({ mode: 'dry' });
  const r = await ae.run({ dryRun: true });
  assert.equal(r.saves[0].result, 'dry-ok');
  assert.equal(site.saves[0].dryRun, true);
  assert.deepEqual([...site.registered], [['524', '12'], ['4041', '305']]);
  assert.equal(store.autoEnlist().targets.length, 1);
});

test('section filled before the save: nothing lost, keeps waiting, not paused', async () => {
  const { store, site, ae } = setup();
  site.behavior = 'full';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'full');
  assert.equal(store.autoEnlist().paused, null);
  assert.equal(store.autoEnlist().targets.length, 1);
});

test('the server dropping a course pauses everything and flags danger', async () => {
  const { store, site, ae } = setup();
  site.behavior = 'drops-a-course';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.danger, true);
  assert.equal(r.saves[0].result, 'danger');
  assert.match(r.saves[0].diff.join(), /CSSECDV: DROPPED/);
  assert.ok(store.autoEnlist().paused);
});

test('a clash pop-up pauses auto-enlist', async () => {
  const { store, site, ae } = setup();
  site.behavior = 'popup';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'not-saved');
  assert.ok(store.autoEnlist().paused);
});

test('a crash after the save went out is still verified, and counts as done when it worked', async () => {
  const { store, site, ae } = setup();
  site.behavior = 'throws-after-saving';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'done-unclear');
  assert.equal(r.danger, false);
  assert.equal(store.autoEnlist().targets.length, 0);
  assert.ok(store.autoEnlist().paused); // still asks the owner to look
});

test('dependent targets in one run: CSSECDV first frees the time, then GERIZAL moves', async () => {
  const { store, site, ae } = setup({ targets: [['GERIZAL', ['S11']], ['CSSECDV', ['S30C']]] });
  site.schedules.set('4041:305', mt(2, 600, 690)); // S30E clashes with GERIZAL S11
  const r = await ae.run({ dryRun: false });
  assert.deepEqual(r.saves.map((s) => s.result), ['done', 'done']);
  assert.deepEqual([...site.registered].sort(), [['4041', '303'], ['524', '11']]);
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('targets that need each other go in one combined save', async () => {
  const { site, ae } = setup({ targets: [['GERIZAL', ['S11']], ['CSSECDV', ['S30C']]] });
  site.schedules.set('4041:305', mt(2, 600, 690)); // GERIZAL S11 clashes with S30E
  site.schedules.set('4041:303', mt(1, 450, 540)); // S30C clashes with GERIZAL S12
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves.length, 1);
  assert.equal(r.saves[0].changes.length, 2);
  assert.equal(site.saves.length, 1);
});

test('already in the first choice: removed without saving', async () => {
  const { store, site, ae } = setup({ targets: [['GERIZAL', ['S12', 'S13']]] });
  const r = await ae.run({ dryRun: false });
  assert.deepEqual(r.satisfied, ['GERIZAL S12']);
  assert.equal(site.saves.length, 0);
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('logged out: no pause, tries again next round', async () => {
  const { store, ae } = setup();
  ae.driver.load = async () => {
    throw new SessionExpired('login form');
  };
  const r = await ae.run({ dryRun: false });
  assert.match(r.problems[0], /logged out/);
  assert.equal(store.autoEnlist().paused, null);
});

test('afterRound runs only when a target section is open and unrestricted, and not twice for the same thing', async () => {
  const { site, ae, reports } = setup({ mode: 'dry' });
  await ae.afterRound(cf('GERIZAL', [['S11', 40]])); // full
  assert.equal(site.loads, 0);
  await ae.afterRound(cf('GERIZAL', [['S11', 30, 'RESTRICTED']])); // restricted
  assert.equal(site.loads, 0);
  await ae.afterRound(cf('GERIZAL', [['S11', 30]]));
  assert.equal(site.saves.length, 1);
  assert.equal(reports.length, 1);
  await ae.afterRound(cf('GERIZAL', [['S11', 29]])); // same open section again: skip
  assert.equal(site.saves.length, 1);
});

test('afterRound does nothing while paused', async () => {
  const { store, site, ae } = setup();
  store.setAutoEnlistPaused('test');
  await ae.afterRound(cf('GERIZAL', [['S11', 30]]));
  assert.equal(site.loads, 0);
});

test('openTargets and worthTelling', () => {
  const { open, eligible } = openTargets([{ course: 'GERIZAL', sections: ['S11', 'S13'] }], cf('GERIZAL', [['S11', 30], ['S13', 40]]));
  assert.deepEqual(open, ['GERIZAL S11']);
  assert.deepEqual([...eligible.get('GERIZAL')], ['S11']);
  assert.equal(worthTelling({ saves: [], satisfied: [], problems: [], paused: null, danger: false }), false);
});

// ---------- The guard's routing ----------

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
const SAVE = 'https://archershub.dlsu.edu.ph/Enlistment_V2/SaveEnlistmentData/';
const saveBody = (final = 0) =>
  JSON.stringify({
    COMMAND_TYPE: 'INSERT_UPDATE_STUDENT_ENLISTMENT',
    IS_FINAL_CONFIRM: final,
    CourseSelectionList: [{ COURSE_CREATION_ID: 524, SECTION_CREATION_ID: 11 }],
  });
const plan = new Map([['524', '11']]);

test('guard: an unarmed save is blocked', () => {
  const g = new SaveGuard({ dryRun: false });
  const r = fakeRoute('POST', SAVE, saveBody());
  g.handle(r);
  assert.equal(r.done, 'abort');
});

test('guard: armed live save that matches goes out once; a second one is blocked', async () => {
  const g = new SaveGuard({ dryRun: false });
  const decision = g.arm(plan);
  const first = fakeRoute('POST', SAVE, saveBody());
  g.handle(first);
  assert.equal(first.done, 'continue');
  assert.equal((await decision).sent, true);
  const second = fakeRoute('POST', SAVE, saveBody());
  g.handle(second);
  assert.equal(second.done, 'abort');
});

test('guard: Final Submit is blocked even when armed', async () => {
  const g = new SaveGuard({ dryRun: false });
  const decision = g.arm(plan);
  const r = fakeRoute('POST', SAVE, saveBody(1));
  g.handle(r);
  assert.equal(r.done, 'abort');
  assert.equal((await decision).sent, false);
});

test('guard: dry run blocks the save and other writes, but not reads', async () => {
  const g = new SaveGuard({ dryRun: true });
  const decision = g.arm(plan);
  const save = fakeRoute('POST', SAVE, saveBody());
  g.handle(save);
  assert.equal(save.done, 'abort');
  assert.equal((await decision).check.ok, true);
  const fee = fakeRoute('POST', 'https://archershub.dlsu.edu.ph/OnlinePaymentRequest/CreateDemandRequest/');
  g.handle(fee);
  assert.equal(fee.done, 'abort');
  const clash = fakeRoute('POST', 'https://archershub.dlsu.edu.ph/Enlistment/GetCourseClashDetails/');
  g.handle(clash);
  assert.equal(clash.done, 'continue');
});

test('guard: anything "final" is blocked in live mode too', () => {
  const g = new SaveGuard({ dryRun: false });
  const r = fakeRoute('POST', 'https://archershub.dlsu.edu.ph/Enlistment_V2/FinalSubmit/');
  g.handle(r);
  assert.equal(r.done, 'abort');
});

// ---------- Upgrades ----------

test('landing mid-list keeps trying only for the sections above', async () => {
  // GERIZAL list S13, S11: S13 is full, S11 open -> take S11 (2nd), keep S13 only.
  const { store, site, ae } = setup({ targets: [['GERIZAL', ['S13', 'S11']]] });
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'done');
  assert.equal(site.registered.get('524'), '11');
  assert.deepEqual(store.autoEnlist().targets.map((t) => t.sections), [['S13']]);
  assert.deepEqual(r.holding, ['GERIZAL: holding S11, still trying for S13']);
  // Later S13 opens: upgrade, then the target is done.
  site.slots[13] = 2;
  const r2 = await ae.run({ dryRun: false });
  assert.equal(r2.saves[0].result, 'done');
  assert.equal(site.registered.get('524'), '13');
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('already holding a lower choice when added: the lower ones are dropped right away', async () => {
  // Holding S12; list S11, S12, S13 -> becomes S11 only. S13 open is ignored.
  const { store, site, ae } = setup({ targets: [['GERIZAL', ['S11', 'S12', 'S13']]] });
  site.slots = { 11: 0, 13: 5, 303: 4 };
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves.length, 0);
  assert.equal(site.saves.length, 0);
  assert.deepEqual(store.autoEnlist().targets[0].sections, ['S11']);
});

test('landing on the first choice removes the target', async () => {
  const { store, ae } = setup({ targets: [['GERIZAL', ['S11', 'S13']]] });
  await ae.run({ dryRun: false });
  assert.equal(store.autoEnlist().targets.length, 0);
});

test('a section that fills while the bot works: nothing sent, keeps waiting, not paused', async () => {
  const { store, site, ae } = setup();
  site.behavior = 'filled-before-click';
  const r = await ae.run({ dryRun: false });
  assert.equal(r.saves[0].result, 'full');
  assert.equal(store.autoEnlist().paused, null);
  assert.equal(store.autoEnlist().targets.length, 1);
  assert.deepEqual([...site.registered], [['524', '12'], ['4041', '305']]);
});

test('any of these: landing on a lower section ends the target (no upgrade later)', async () => {
  const { store, site, ae } = setup({ targets: [] });
  store.setAutoEnlistTarget('GERIZAL', ['S13', 'S11'], 'any');
  const r = await ae.run({ dryRun: false }); // S13 full, S11 open -> S11
  assert.equal(r.saves[0].result, 'done');
  assert.equal(site.registered.get('524'), '11');
  assert.equal(store.autoEnlist().targets.length, 0);
  assert.deepEqual(r.holding, []);
});
