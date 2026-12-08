// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions: which app is kept away, the maths of breaks and of the time
// left, the history and its totals, and the feature on fakes. The native
// part, the scheduler and the clock are fakes: no real app is watched or
// quit.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { RunningApp } from '../../shared/launcher/appActions';
import {
  APP_COMMANDS,
  checkItemId,
  mayHaveHotkey,
} from '../../shared/launcher/commands';
import type { Job } from '../../shared/launcher/timers';
import type { RunDone } from '../../shared/launcher/types';
import type { FormValues, FormView } from '../../shared/launcher/views';
import {
  addPast,
  CLEAR_WORK_HISTORY_COMMAND,
  currentBreak,
  endBreak,
  endsAt,
  finished,
  historyPage,
  historyTotals,
  listBlocks,
  MAX_BREAKS,
  MAX_HISTORY,
  nextDue,
  type PastSession,
  readSite,
  readWorkSessions,
  type RunningSession,
  saveList,
  sessionBlocks,
  sessionLine,
  sitesTyped,
  takeBreak,
  WORK_SESSION_COMMANDS,
  type WorkList,
  type WorkSessionsKept,
  workedBy,
  workLeft,
  writeKept,
} from '../../shared/launcher/workSessions';
import {
  REMIND_EVERY_MS,
  WORK_SESSION_JOB,
  WorkSessions,
} from '../../src/launcher/features/workSessions';
import { LauncherStore } from '../../src/launcher/store';
import type { SubmitForm } from '../../src/launcher/views';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OWN = 'app.offlane.Offlane';
const CHAT = { bundleId: 'com.example.chat', name: 'Chat' };
const EDITOR = { bundleId: 'com.example.editor', name: 'Editor' };
const FINDER = 'com.apple.finder';
/** 8 December 2026, 10:00 UTC. */
const T0 = Date.UTC(2026, 11, 8, 10);

const BLOCK: WorkList = {
  name: 'Distractions',
  mode: 'block',
  apps: [CHAT],
  sites: ['example.com'],
};
const ALLOW: WorkList = {
  name: 'Writing',
  mode: 'allow',
  apps: [EDITOR],
  sites: [],
};

const session = (more: Partial<RunningSession> = {}): RunningSession => ({
  id: 's1',
  goal: 'Write the report',
  startedAt: T0,
  length: 50 * MINUTE,
  list: BLOCK,
  breaks: [],
  blocked: 0,
  ...more,
});

const past = (more: Partial<PastSession> = {}): PastSession => ({
  id: 'p1',
  goal: 'Read',
  list: '',
  startedAt: T0,
  endedAt: T0 + 30 * MINUTE,
  planned: 30 * MINUTE,
  worked: 30 * MINUTE,
  breaks: 0,
  early: false,
  blocked: 0,
  ...more,
});

describe('which app is kept away', () => {
  test('block these: the apps listed, and no other', () => {
    assert.equal(listBlocks(BLOCK, CHAT.bundleId, OWN), true);
    assert.equal(listBlocks(BLOCK, EDITOR.bundleId, OWN), false);
  });

  test('allow only these: every app not listed', () => {
    assert.equal(listBlocks(ALLOW, CHAT.bundleId, OWN), true);
    assert.equal(listBlocks(ALLOW, EDITOR.bundleId, OWN), false);
  });

  test('never Finder, the Mac’s own parts, Offlane, or an app with no bundle id', () => {
    const all = {
      mode: 'block' as const,
      apps: [
        { bundleId: FINDER, name: 'Finder' },
        { bundleId: OWN, name: 'Offlane' },
      ],
    };
    for (const list of [ALLOW, all]) {
      assert.equal(listBlocks(list, FINDER, OWN), false);
      assert.equal(listBlocks(list, OWN, OWN), false);
      assert.equal(listBlocks(list, 'com.apple.loginwindow', OWN), false);
      assert.equal(listBlocks(list, 'com.apple.systempreferences', OWN), false);
      assert.equal(listBlocks(list, '', OWN), false);
    }
    assert.equal(listBlocks(null, CHAT.bundleId, OWN), false);
  });

  test('only while the session runs, and not on a break', () => {
    const running = session({
      breaks: [{ start: T0 + 10 * MINUTE, end: T0 + 15 * MINUTE }],
    });
    const at = (ms: number) => sessionBlocks(running, CHAT.bundleId, ms, OWN);
    assert.equal(at(T0 - 1), false);
    assert.equal(at(T0), true);
    assert.equal(at(T0 + 12 * MINUTE), false);
    assert.equal(at(T0 + 15 * MINUTE), true);
    // Fifty minutes of work and five of break.
    assert.equal(at(T0 + 55 * MINUTE - 1), true);
    assert.equal(at(T0 + 55 * MINUTE), false);
    assert.equal(sessionBlocks(null, CHAT.bundleId, T0, OWN), false);
    assert.equal(
      sessionBlocks(session({ list: null }), CHAT.bundleId, T0, OWN),
      false,
    );
  });
});

describe('breaks and the time left', () => {
  test('a break pushes the end out by its length', () => {
    const one = takeBreak(session(), T0 + 20 * MINUTE, 5);
    assert.deepEqual(one.breaks, [
      { start: T0 + 20 * MINUTE, end: T0 + 25 * MINUTE },
    ]);
    assert.equal(endsAt(one), T0 + 55 * MINUTE);
    assert.equal(nextDue(one, T0 + 21 * MINUTE), T0 + 25 * MINUTE);
    assert.equal(nextDue(one, T0 + 30 * MINUTE), T0 + 55 * MINUTE);
  });

  test('the work kept stands still during a break', () => {
    const one = takeBreak(session(), T0 + 20 * MINUTE, 10);
    assert.equal(workedBy(one, T0 + 20 * MINUTE), 20 * MINUTE);
    assert.equal(workedBy(one, T0 + 27 * MINUTE), 20 * MINUTE);
    assert.equal(workedBy(one, T0 + 40 * MINUTE), 30 * MINUTE);
    assert.equal(workLeft(one, T0 + 27 * MINUTE), 30 * MINUTE);
    // Never more than its length, however late it is looked at.
    assert.equal(workedBy(one, T0 + 5 * HOUR), 50 * MINUTE);
    assert.equal(workLeft(one, T0 + 5 * HOUR), 0);
    assert.equal(workedBy(one, T0 - MINUTE), 0);
  });

  test('ending a break early brings the end forward by what was left of it', () => {
    const on = takeBreak(session(), T0 + 20 * MINUTE, 15);
    const back = endBreak(on, T0 + 24 * MINUTE);
    assert.deepEqual(back.breaks, [
      { start: T0 + 20 * MINUTE, end: T0 + 24 * MINUTE },
    ]);
    assert.equal(endsAt(back), T0 + 54 * MINUTE);
    assert.equal(currentBreak(back, T0 + 24 * MINUTE), null);
  });

  test('a break is refused on a break, once over, past the most, or of a length not offered', () => {
    const on = takeBreak(session(), T0 + MINUTE, 5);
    assert.throws(() => takeBreak(on, T0 + 2 * MINUTE, 5), /on a break/);
    assert.throws(() => takeBreak(session(), T0 + 50 * MINUTE, 5), /is over/);
    assert.throws(() => takeBreak(session(), T0, 7), /Not a break length/);
    let many = session({ length: 12 * HOUR });
    for (let at = 0; at < MAX_BREAKS; at += 1) {
      many = takeBreak(many, T0 + at * 10 * MINUTE, 5);
    }
    assert.throws(() => takeBreak(many, T0 + 5 * HOUR, 5), /breaks at most/);
    assert.throws(() => endBreak(session(), T0), /aren’t on a break/);
  });

  test('what the menu bar counts down to', () => {
    const on = takeBreak(session(), T0 + 20 * MINUTE, 5);
    assert.deepEqual(sessionLine(on, T0 + 21 * MINUTE), {
      goal: 'Write the report',
      list: 'Distractions',
      onBreak: true,
      until: T0 + 25 * MINUTE,
      endsAt: T0 + 55 * MINUTE,
      left: 30 * MINUTE,
    });
    const line = sessionLine(on, T0 + 30 * MINUTE);
    assert.equal(line.onBreak, false);
    assert.equal(line.until, T0 + 55 * MINUTE);
    assert.equal(line.left, 25 * MINUTE);
  });
});

describe('the history', () => {
  test('a finished session keeps the time worked and on breaks', () => {
    const one = endBreak(
      takeBreak(session(), T0 + 20 * MINUTE, 10),
      T0 + 25 * MINUTE,
    );
    const done = finished(one, T0 + 3 * HOUR);
    assert.equal(done.endedAt, T0 + 55 * MINUTE);
    assert.equal(done.worked, 50 * MINUTE);
    assert.equal(done.breaks, 5 * MINUTE);
    assert.equal(done.early, false);
    assert.equal(done.list, 'Distractions');
    const early = finished(one, T0 + 40 * MINUTE);
    assert.equal(early.worked, 35 * MINUTE);
    assert.equal(early.early, true);
  });

  test('a break under way is counted up to the end', () => {
    const on = takeBreak(session(), T0 + 20 * MINUTE, 10);
    const done = finished(on, T0 + 23 * MINUTE);
    assert.equal(done.breaks, 3 * MINUTE);
    assert.equal(done.worked, 20 * MINUTE);
  });

  test('totals for today, the last seven days and in all, by the Mac’s day', () => {
    const history = [
      past({ id: 'a', worked: 30 * MINUTE }),
      past({ id: 'b', worked: 20 * MINUTE, early: true }),
      past({
        id: 'c',
        startedAt: T0 - 3 * 24 * HOUR,
        endedAt: T0 - 3 * 24 * HOUR + HOUR,
        worked: HOUR,
      }),
      past({
        id: 'd',
        startedAt: T0 - 9 * 24 * HOUR,
        endedAt: T0 - 9 * 24 * HOUR + HOUR,
        worked: HOUR,
      }),
    ];
    const totals = historyTotals(history, T0 + HOUR, 'UTC');
    assert.deepEqual(totals.today, {
      sessions: 2,
      completed: 1,
      worked: 50 * MINUTE,
    });
    assert.deepEqual(totals.week, {
      sessions: 3,
      completed: 2,
      worked: 110 * MINUTE,
    });
    assert.deepEqual(totals.all, {
      sessions: 4,
      completed: 3,
      worked: 170 * MINUTE,
    });
    // 10:00 UTC is already the next day in Tokyo, where 09:00 the day
    // before isn't today.
    const late = [past({ id: 'e', startedAt: T0 - 2 * HOUR })];
    assert.equal(historyTotals(late, T0, 'UTC').today.sessions, 1);
    assert.equal(
      historyTotals(late, T0 + 9 * HOUR, 'Asia/Tokyo').today.sessions,
      0,
    );
  });

  test('pages, the newest first', () => {
    let history: PastSession[] = [];
    for (let at = 0; at < 150; at += 1) {
      history = addPast(
        history,
        past({ id: `p${at}`, endedAt: T0 + at * MINUTE }),
      );
    }
    const first = historyPage(history);
    assert.equal(first.sessions.length, 100);
    assert.equal(first.sessions[0].id, 'p149');
    assert.equal(first.more, true);
    const next = historyPage(history, first.sessions.at(-1)!.endedAt);
    assert.equal(next.sessions.length, 50);
    assert.equal(next.sessions[0].id, 'p49');
    assert.equal(next.more, false);
  });

  test('kept to its most, the oldest going first', () => {
    const one = (at: number) =>
      past({
        id: `p${at}`,
        startedAt: T0 + at * HOUR,
        endedAt: T0 + at * HOUR + 30 * MINUTE,
      });
    const kept = readWorkSessions({
      history: Array.from({ length: MAX_HISTORY + 5 }, (_, at) => one(at)),
    }).history;
    assert.equal(kept.length, MAX_HISTORY);
    assert.equal(kept[0].id, `p${MAX_HISTORY + 4}`);
    assert.equal(kept.at(-1)!.id, 'p5');
    // Adding one past the most lets the oldest go.
    const added = addPast(kept, one(MAX_HISTORY + 5));
    assert.equal(added.length, MAX_HISTORY);
    assert.equal(added[0].id, `p${MAX_HISTORY + 5}`);
    assert.equal(added.at(-1)!.id, 'p6');
  });

  test('a length written as people read it', () => {
    assert.equal(writeKept(30_000), 'under a minute');
    assert.equal(writeKept(40 * MINUTE), '40 min');
    assert.equal(writeKept(85 * MINUTE), '1 h 25 min');
    assert.equal(writeKept(2 * HOUR), '2 h');
  });
});

describe('what is kept, made safe', () => {
  test('sites in one form, and what isn’t a site refused', () => {
    assert.equal(readSite('https://www.Example.com/'), 'example.com');
    assert.equal(readSite('example.com:8080/news?x=1'), 'example.com/news');
    assert.equal(readSite('*.example.org'), '*.example.org');
    assert.equal(readSite('sub.example.co.uk/a/b'), 'sub.example.co.uk/a/b');
    for (const bad of [
      '',
      'localhost',
      'not a site',
      '-x.com',
      'a..b',
      5,
      null,
    ]) {
      assert.equal(readSite(bad), null, String(bad));
    }
    assert.deepEqual(sitesTyped('example.com, news.example.org\nnope'), {
      sites: ['example.com', 'news.example.org'],
      bad: ['nope'],
    });
  });

  test('lists keep the first of each name; bad lists, apps and sites are left out', () => {
    const kept = readWorkSessions({
      lists: [
        BLOCK,
        { ...ALLOW, name: 'distractions' },
        { name: 'No mode', apps: [] },
        {
          name: '  Mixed  ',
          mode: 'allow',
          apps: [EDITOR, { bundleId: 'has space', name: 'X' }, { name: 'Y' }],
          sites: ['example.com', 'example.com', 'not a site'],
        },
      ],
    });
    assert.deepEqual(kept.lists, [
      BLOCK,
      { name: 'Mixed', mode: 'allow', apps: [EDITOR], sites: ['example.com'] },
    ]);
  });

  test('a running session that isn’t sound is dropped', () => {
    assert.deepEqual(
      readWorkSessions({ running: session() }).running,
      session(),
    );
    for (const bad of [
      { ...session(), length: MINUTE },
      { ...session(), length: 13 * HOUR },
      { ...session(), goal: '   ' },
      { ...session(), id: '../x' },
      { ...session(), startedAt: -1 },
    ]) {
      assert.equal(readWorkSessions({ running: bad }).running, null);
    }
    // Breaks out of order, or inside one another, are left out.
    const breaks = readWorkSessions({
      running: session({
        breaks: [
          { start: T0 + MINUTE, end: T0 + 2 * MINUTE },
          { start: T0 + 90_000, end: T0 + 3 * MINUTE },
          { start: T0 + 4 * MINUTE, end: T0 + 3 * MINUTE },
        ],
      }),
    }).running!.breaks;
    assert.deepEqual(breaks, [{ start: T0 + MINUTE, end: T0 + 2 * MINUTE }]);
  });

  test('a past session that claims more time than it took is dropped', () => {
    assert.equal(readWorkSessions({ history: [past()] }).history.length, 1);
    assert.equal(
      readWorkSessions({ history: [past({ worked: HOUR })] }).history.length,
      0,
    );
    for (const bad of [undefined, null, 'x', 5, []]) {
      assert.deepEqual(readWorkSessions(bad), {
        lists: [],
        running: null,
        history: [],
      });
    }
  });

  test('saving a list replaces one of its name, whatever its case', () => {
    const lists = saveList([BLOCK], { ...ALLOW, name: 'DISTRACTIONS' });
    assert.deepEqual(lists, [{ ...ALLOW, name: 'DISTRACTIONS' }]);
    assert.equal(saveList(lists, ALLOW).length, 2);
  });
});

// ---- The feature, on fakes

const app = (
  pid: number,
  bundleId: string,
  more: Partial<RunningApp> = {},
): RunningApp => ({
  pid,
  bundleId,
  path: `/Applications/${bundleId.split('.').pop()}.app`,
  hidden: false,
  front: false,
  ...more,
});

function harness(
  options: {
    kept?: Partial<WorkSessionsKept>;
    native?: boolean;
    hidden?: boolean;
    running?: RunningApp[];
    quitThrows?: boolean;
  } = {},
) {
  let now = T0;
  let kept: WorkSessionsKept = {
    lists: [BLOCK, ALLOW],
    running: null,
    history: [],
    ...options.kept,
  };
  const jobs: Job[] = [];
  let jobIds = 0;
  const quit: number[] = [];
  const told: { title: string; body: string }[] = [];
  let watcher: ((pid: number, bundleId: string) => void) | null = null;
  let watchCalls = 0;
  let changed = 0;
  let form: { view: FormView; submit: SubmitForm } | null = null;
  const native = {
    runningApps: () => options.running ?? [],
    quitApp: (pid: number) => {
      if (options.quitThrows) throw new Error('no');
      quit.push(pid);
      return true;
    },
    watchAppStarts: (fn: ((pid: number, bundleId: string) => void) | null) => {
      watchCalls += 1;
      watcher = fn;
      return true;
    },
  };
  const work = new WorkSessions({
    native: () => (options.native === false ? null : native),
    kept: () => kept,
    keep: (next) => {
      kept = readWorkSessions(next);
    },
    scheduler: {
      schedule: (kind, at, payload = {}) => {
        const job = { id: `j${(jobIds += 1)}`, kind, at, payload };
        jobs.push(job);
        return job;
      },
      cancel: (id) => {
        const at = jobs.findIndex((job) => job.id === id);
        if (at === -1) return false;
        jobs.splice(at, 1);
        return true;
      },
      list: () => [...jobs].sort((a, b) => a.at - b.at),
    },
    views: {
      push: (view) => ({ kind: 'push', viewId: 'v1', view }),
      pushForm: (view, submit) => {
        form = { view, submit };
        return { kind: 'push', viewId: 'f1', view };
      },
    },
    tell: (title, body) => told.push({ title, body }),
    changed: () => (changed += 1),
    nameOf: (bundleId) => (bundleId === CHAT.bundleId ? 'Chat App' : null),
    ownBundleId: OWN,
    hidden: options.hidden ?? false,
    locale: () => 'en-GB',
    timeZone: () => 'UTC',
    now: () => now,
  });
  return {
    work,
    quit,
    told,
    jobs,
    kept: () => kept,
    watching: () => watcher !== null,
    start: (pid: number, bundleId: string) => watcher?.(pid, bundleId),
    watchCalls: () => watchCalls,
    changed: () => changed,
    form: () => form!,
    at: (ms: number) => {
      now = ms;
    },
    /** Runs the jobs due by now, as the scheduler would. */
    runDue: () => {
      for (const job of [...jobs].sort((a, b) => a.at - b.at)) {
        if (job.at > now) continue;
        jobs.splice(jobs.indexOf(job), 1);
        work.due(job);
      }
    },
  };
}

describe('a session on fakes', () => {
  test('starting one schedules its end and watches apps', () => {
    const h = harness();
    h.work.start();
    assert.equal(h.watching(), false);
    const done = h.work.begin({
      goal: 'Write the report',
      length: 50 * MINUTE,
      list: 'distractions',
    });
    assert.deepEqual(done, {
      kind: 'done',
      hide: false,
      toast: 'Work session until 10:50',
    });
    assert.equal(h.watching(), true);
    assert.deepEqual(
      h.jobs.map(({ kind, at, payload }) => ({ kind, at, what: payload.what })),
      [{ kind: WORK_SESSION_JOB, at: T0 + 50 * MINUTE, what: 'end' }],
    );
    assert.equal(h.kept().running?.list?.name, 'Distractions');
    assert.ok(h.changed() > 0);
  });

  test('starting is refused while one runs, without a goal, with a length out of range or a list not saved', () => {
    const h = harness();
    h.work.start();
    assert.throws(() => h.work.begin({ goal: ' ', length: HOUR }), /Say what/);
    assert.throws(
      () => h.work.begin({ goal: 'A', length: MINUTE }),
      /5 minutes/,
    );
    assert.throws(
      () => h.work.begin({ goal: 'A', length: 13 * HOUR }),
      /12 hours/,
    );
    assert.throws(() => h.work.begin({ goal: 'A', length: '1h' }), /5 minutes/);
    assert.throws(
      () => h.work.begin({ goal: 'A', length: HOUR, list: 'Nope' }),
      /no list by that name/,
    );
    h.work.begin({ goal: 'A', length: HOUR });
    assert.throws(
      () => h.work.begin({ goal: 'B', length: HOUR }),
      /is running/,
    );
    // With nothing kept away, no app is watched.
    assert.equal(h.watching(), false);
  });

  test('an app kept away is asked to quit, and reminded of the goal once a minute', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.start(41, CHAT.bundleId);
    assert.deepEqual(h.quit, [41]);
    assert.deepEqual(h.told, [
      {
        title: 'Work Session',
        body: 'Chat is kept away until 11:00. Your goal: Write',
      },
    ]);
    h.at(T0 + REMIND_EVERY_MS - 1);
    h.start(42, CHAT.bundleId);
    assert.deepEqual(h.quit, [41, 42]);
    assert.equal(h.told.length, 1);
    h.at(T0 + REMIND_EVERY_MS);
    h.start(43, CHAT.bundleId);
    assert.equal(h.told.length, 2);
    assert.equal(h.kept().running?.blocked, 3);
  });

  test('apps not kept away, Finder and Offlane are left alone', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Writing' });
    h.start(1, EDITOR.bundleId);
    h.start(2, FINDER);
    h.start(3, OWN);
    h.start(4, '');
    assert.deepEqual(h.quit, []);
    h.start(5, CHAT.bundleId);
    assert.deepEqual(h.quit, [5]);
  });

  test('what isn’t a process id or a bundle id is ignored', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.work.started(-1, CHAT.bundleId);
    h.work.started(1.5, CHAT.bundleId);
    h.work.started('7', CHAT.bundleId);
    h.work.started(7, 7);
    assert.deepEqual(h.quit, []);
  });

  test('an app that can’t be asked to quit isn’t counted', () => {
    const h = harness({ quitThrows: true });
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.start(41, CHAT.bundleId);
    assert.equal(h.kept().running?.blocked, 0);
    assert.deepEqual(h.told, []);
  });

  test('the app in front as it starts is looked at too', () => {
    const h = harness({ running: [app(9, CHAT.bundleId, { front: true })] });
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    assert.deepEqual(h.quit, [9]);
  });

  test('on a break nothing is kept away, and the session’s end moves', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.at(T0 + 10 * MINUTE);
    assert.deepEqual(h.work.pause(), {
      kind: 'done',
      hide: false,
      toast: 'Break until 10:15',
    });
    h.start(41, CHAT.bundleId);
    assert.deepEqual(h.quit, []);
    assert.deepEqual(
      h.jobs.map(({ at, payload }) => ({ at, what: payload.what })),
      [{ at: T0 + 15 * MINUTE, what: 'break' }],
    );
    h.at(T0 + 15 * MINUTE);
    h.runDue();
    assert.deepEqual(h.told.at(-1), {
      title: 'Break Over',
      body: 'Back to: Write',
    });
    assert.deepEqual(
      h.jobs.map(({ at, payload }) => ({ at, what: payload.what })),
      [{ at: T0 + 65 * MINUTE, what: 'end' }],
    );
    h.start(42, CHAT.bundleId);
    assert.deepEqual(h.quit, [42]);
  });

  test('a break ended early brings the end forward', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR });
    h.at(T0 + 10 * MINUTE);
    h.work.pause(15);
    h.at(T0 + 12 * MINUTE);
    assert.equal(h.work.resume().toast, 'Back to: Write');
    assert.equal(h.work.state().running?.endsAt, T0 + 62 * MINUTE);
    assert.throws(() => h.work.resume(), /aren’t on a break/);
  });

  test('at its end it goes into the history, and apps are watched no more', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.at(T0 + HOUR);
    h.runDue();
    assert.equal(h.kept().running, null);
    assert.equal(h.watching(), false);
    assert.deepEqual(h.jobs, []);
    assert.equal(h.kept().history.length, 1);
    assert.equal(h.kept().history[0].worked, HOUR);
    assert.equal(h.kept().history[0].early, false);
    assert.deepEqual(h.told.at(-1), {
      title: 'Work Session Done',
      body: 'You kept 1 h on: Write',
    });
    assert.equal(h.work.state().totals.today.sessions, 1);
    // Nothing is kept away once it has ended.
    h.work.started(41, CHAT.bundleId);
    assert.deepEqual(h.quit, []);
  });

  test('one that ended while Offlane wasn’t running is put in the history as it starts', () => {
    const h = harness({
      kept: { running: session({ startedAt: T0 - 2 * HOUR }) },
    });
    h.work.start();
    assert.equal(h.kept().running, null);
    assert.equal(h.kept().history[0].worked, 50 * MINUTE);
    assert.equal(h.kept().history[0].endedAt, T0 - 70 * MINUTE);
    assert.equal(h.watching(), false);
  });

  test('ending early asks once more, then keeps it as ended early', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR });
    h.at(T0 + 20 * MINUTE);
    const asked = h.work.end();
    assert.equal(asked.confirm, true);
    assert.equal(asked.toast, '40 min left. Press ↵ again to end early');
    assert.ok(h.kept().running);
    const ended = h.work.end();
    assert.equal(ended.toast, 'Kept 20 min on your goal');
    assert.equal(h.kept().running, null);
    assert.equal(h.kept().history[0].early, true);
    assert.equal(h.kept().history[0].worked, 20 * MINUTE);
    // Nothing is said as if it had run its time.
    assert.equal(h.told.length, 0);
    assert.throws(() => h.work.end(), /No work session/);
    assert.throws(() => h.work.pause(), /No work session/);
  });

  test('a second ↵ too late asks again', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR });
    h.work.end();
    h.at(T0 + 60_000);
    assert.equal(h.work.end().confirm, true);
    assert.ok(h.kept().running);
  });

  test('turning the launcher off stops the watch; the session goes on', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.work.stop();
    assert.equal(h.watching(), false);
    assert.ok(h.kept().running);
    h.start(41, CHAT.bundleId);
    h.work.started(41, CHAT.bundleId);
    assert.deepEqual(h.quit, []);
    h.work.start();
    assert.equal(h.watching(), true);
  });

  test('a reset, which forgets the session, stops the watch and its job', () => {
    const h = harness();
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.work['deps'].keep({ lists: [], running: null, history: [] });
    h.work.settle();
    assert.equal(h.watching(), false);
    assert.deepEqual(h.jobs, []);
  });

  test('a job left from a session gone does nothing', () => {
    const h = harness();
    h.work.start();
    const handled = h.work.due({
      id: 'x',
      at: T0,
      kind: WORK_SESSION_JOB,
      payload: { session: 'old', what: 'end' },
    });
    assert.equal(handled, true);
    assert.deepEqual(h.told, []);
    assert.equal(
      h.work.due({ id: 'y', at: T0, kind: 'timer', payload: {} }),
      false,
    );
  });

  test('in the tests’ hidden mode, or without the native part, no app is watched or quit', () => {
    for (const options of [{ hidden: true }, { native: false }]) {
      const h = harness(options);
      h.work.start();
      const done = h.work.begin({
        goal: 'Write',
        length: HOUR,
        list: 'Distractions',
      });
      assert.equal(h.watchCalls(), 0);
      h.work.started(41, CHAT.bundleId);
      assert.deepEqual(h.quit, []);
      if (options.native === false) {
        assert.match(done.toast!, /can’t be kept away on this Mac/);
      }
    }
  });

  test('clearing the history asks once more, then forgets it', () => {
    const h = harness({ kept: { history: [past()] } });
    const asked = h.work.clearHistory();
    assert.equal(asked.confirm, true);
    assert.equal(h.kept().history.length, 1);
    h.work.clearHistory();
    assert.deepEqual(h.kept().history, []);
  });

  test('lists are saved, replaced and deleted; a session keeps its copy', () => {
    const h = harness({ kept: { lists: [] } });
    h.work.saveList({ ...BLOCK, sites: ['https://Example.com/', 'nope'] });
    assert.deepEqual(h.kept().lists, [{ ...BLOCK, sites: ['example.com'] }]);
    assert.throws(() => h.work.saveList({ name: 'X' }), /a name and a mode/);
    assert.throws(() => h.work.saveList(null), /a name and a mode/);
    h.work.start();
    h.work.begin({ goal: 'Write', length: HOUR, list: 'Distractions' });
    h.work.deleteList('DISTRACTIONS');
    assert.deepEqual(h.kept().lists, []);
    assert.equal(h.kept().running?.list?.name, 'Distractions');
    h.start(41, CHAT.bundleId);
    assert.deepEqual(h.quit, [41]);
    assert.throws(() => h.work.deleteList('Distractions'), /no list/);
  });

  test('the history is paged, and a time that isn’t one is refused', () => {
    const h = harness({ kept: { history: [past()] } });
    assert.deepEqual(h.work.history(undefined), {
      sessions: [past()],
      more: false,
    });
    assert.deepEqual(h.work.history(T0), { sessions: [], more: false });
    assert.throws(() => h.work.history('1'), /Not a time/);
  });

  test('the start form checks what is typed', async () => {
    const h = harness();
    h.work.start();
    h.work.form();
    const { view, submit } = h.form();
    assert.deepEqual(
      view.fields.find(({ id }) => id === 'list')?.kind === 'dropdown' &&
        (
          view.fields.find(({ id }) => id === 'list') as {
            options: { value: string }[];
          }
        ).options.map(({ value }) => value),
      ['', 'Distractions', 'Writing'],
    );
    const values = (more: FormValues): FormValues => ({
      goal: 'Write',
      length: '50m',
      list: '',
      ...more,
    });
    assert.deepEqual(await submit(values({ goal: '  ' })), {
      kind: 'errors',
      errors: { goal: 'Say what it is for' },
    });
    assert.equal((await submit(values({ length: '2m' }))).kind, 'errors');
    const done = (await submit(values({ list: 'Writing' }))) as RunDone;
    assert.equal(done.pop, true);
    assert.equal(h.kept().running?.length, 50 * MINUTE);
    // With one running, the command shows it instead.
    assert.equal(
      (h.work.form() as { view: { type: string } }).view.type,
      'detail',
    );
  });

  test('the list form saves the apps ticked and refuses a bad site', async () => {
    const h = harness({
      kept: { lists: [] },
      running: [app(1, CHAT.bundleId), app(2, FINDER), app(3, OWN)],
    });
    h.work.listForm();
    const { view, submit } = h.form();
    // Finder and Offlane are never offered.
    assert.deepEqual(
      view.fields
        .filter(({ kind }) => kind === 'checkbox')
        .map(({ label }) => label),
      ['Chat App'],
    );
    assert.deepEqual(
      await submit({ name: 'Mine', mode: 'block', sites: 'example.com, ???' }),
      { kind: 'errors', errors: { sites: 'Not a site: ???' } },
    );
    await submit({
      name: 'Mine',
      mode: 'block',
      sites: 'example.com',
      [`app:${CHAT.bundleId}`]: true,
    });
    assert.deepEqual(h.kept().lists, [
      {
        name: 'Mine',
        mode: 'block',
        apps: [{ bundleId: CHAT.bundleId, name: 'Chat App' }],
        sites: ['example.com'],
      },
    ]);
  });

  test('the view keeps the person’s words out of the markdown', () => {
    const h = harness({
      kept: { history: [past({ goal: '**bold** [x](y)' })] },
    });
    h.work.start();
    h.work.begin({ goal: '# Not a heading', length: HOUR });
    const shown = h.work.view() as {
      view: {
        markdown: string;
        text?: string;
        metadata: { label: string; value: string }[];
      };
    };
    assert.ok(!shown.view.markdown.includes('Not a heading'));
    assert.ok(!shown.view.markdown.includes('bold'));
    assert.ok(shown.view.text?.includes('**bold** [x](y)'));
    assert.deepEqual(shown.view.metadata[0], {
      label: 'Goal',
      value: '# Not a heading',
    });
  });
});

describe('the commands', () => {
  test('each is listed, and passes as a command', () => {
    for (const command of WORK_SESSION_COMMANDS) {
      assert.ok(
        APP_COMMANDS.some(({ id }) => id === command.id),
        command.id,
      );
      assert.equal(
        checkItemId(command.id, new Set(), { has: () => false })?.kind,
        'command',
      );
    }
  });

  test('clearing the history is asked for twice, so has no hotkey', () => {
    assert.equal(mayHaveHotkey(CLEAR_WORK_HISTORY_COMMAND.id), false);
    assert.equal(mayHaveHotkey('command:start-work-session'), true);
  });
});

describe('Work Sessions in the launcher’s file', () => {
  async function folder() {
    return realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-work-')));
  }

  test('is kept across a restart, checked as it is read', async () => {
    const dir = await folder();
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.workSessions(), {
        lists: [],
        running: null,
        history: [],
      });
      store.saveWorkSessions({
        lists: [BLOCK],
        running: session(),
        history: [past()],
      });
      assert.deepEqual(new LauncherStore(file).workSessions(), {
        lists: [BLOCK],
        running: session(),
        history: [past()],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a backup carries the lists and history, never the session under way; a reset forgets it all', async () => {
    const dir = await folder();
    try {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.saveWorkSessions({
        lists: [BLOCK],
        running: session(),
        history: [past()],
      });
      const backup = store.backup() as { workSessions: object };
      assert.deepEqual(backup.workSessions, {
        lists: [BLOCK],
        history: [past()],
      });
      store.restore(
        {
          ...backup,
          workSessions: {
            lists: [ALLOW],
            running: session({ id: 'other', goal: 'From a file' }),
            history: [],
          },
        },
        false,
      );
      assert.deepEqual(store.workSessions(), {
        lists: [ALLOW],
        running: session(),
        history: [],
      });
      store.reset();
      assert.deepEqual(store.workSessions(), {
        lists: [],
        running: null,
        history: [],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
