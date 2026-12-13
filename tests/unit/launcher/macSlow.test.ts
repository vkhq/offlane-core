// SPDX-License-Identifier: GPL-3.0-or-later
// My Mac Is Slow: what is wrong, in one sentence, from fixed readings, and
// never a cause that wasn't measured; the list, whose rows open what helps
// and restart the Mac only for a press in the panel; and one reading of
// the Activity Board, which stops being watched once it is had. Every
// reading and every action is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView } from '../../../shared/launcher/views';
import type { ActivityLive } from '../../../shared/system/activity';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  type SlowReading,
  slowReadingOf,
  slowReport,
} from '../../../shared/system/slow';
import type { LiveProcesses } from '../../../src/system/activity';
import {
  MacSlow,
  readBoardOnce,
  RESTART_BY_HAND,
  SLOW_WATCHER,
} from '../../../src/launcher/features/macSlow';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { slowFeature } from '../../../src/launcher/system/slow';
import { readPhrase } from '../../../shared/launcher/systemPhrases';
import { Views } from '../../../src/launcher/views';

const GB = 1e9;
const DAY = 86_400_000;

/** A Mac with room to spare everywhere. */
const CALM: SlowReading = {
  cpu: 0.12,
  busiest: 'Safari',
  memory: { used: 6 * GB, total: 16 * GB },
  disk: { free: 200 * GB, total: 500 * GB },
  thermal: 'nominal',
  uptimeMs: 3 * DAY,
};

const said = (reading: Partial<SlowReading>) =>
  slowReport({ ...CALM, ...reading });

describe('what is wrong, in one sentence', () => {
  test('nothing, when everything has room', () => {
    const report = said({});
    assert.equal(
      report.sentence,
      'Nothing looks wrong right now: the processor, memory and disk all have room.',
    );
    assert.equal(report.help, 'board');
    assert.deepEqual(
      report.lines.map(({ title, note, wrong }) => [title, note, wrong]),
      [
        ['Heat', 'Normal', false],
        ['Processor', '12% busy · Safari uses the most', false],
        ['Memory', '6.0 GB of 16 GB in use', false],
        ['Startup Disk', '200 GB free of 500 GB', false],
        ['Uptime', 'Up 3 days', false],
      ],
    );
  });

  test('a busy processor, with the app that uses the most beside it', () => {
    const report = said({ cpu: 0.92, busiest: 'Google Chrome' });
    assert.equal(report.sentence, 'The processor is 92% busy.');
    assert.equal(report.help, 'top');
    assert.deepEqual(report.lines[0], {
      part: 'processor',
      title: 'Processor',
      note: '92% busy · Google Chrome uses the most',
      wrong: true,
      help: 'top',
    });
  });

  test('every thing wrong is named, the worst first', () => {
    const report = said({
      cpu: 0.95,
      memory: { used: 15.2 * GB, total: 16 * GB },
      disk: { free: 4.2 * GB, total: 500 * GB },
      thermal: 'serious',
    });
    assert.equal(
      report.sentence,
      'Your Mac is hot, so macOS is slowing it to cool it, the processor is 95% busy, memory is nearly full and the startup disk is nearly full.',
    );
    assert.deepEqual(
      report.lines.map(({ part, wrong }) => [part, wrong]),
      [
        ['heat', true],
        ['processor', true],
        ['memory', true],
        ['disk', true],
        ['uptime', false],
      ],
    );
    assert.equal(report.lines[3].note, '4.2 GB free of 500 GB · Nearly full');
    assert.equal(report.lines[3].help, 'tidy');
  });

  test('a disk is nearly full by what is left, or by its share', () => {
    assert.equal(
      said({ disk: { free: 9 * GB, total: 1000 * GB } }).sentence,
      'The startup disk is nearly full.',
    );
    assert.equal(
      said({ disk: { free: 90 * GB, total: 2000 * GB } }).sentence,
      'The startup disk is nearly full.',
    );
    assert.equal(
      said({ disk: { free: 110 * GB, total: 2000 * GB } }).lines.find(
        ({ part }) => part === 'disk',
      )?.wrong,
      false,
    );
  });

  test('never names what wasn’t measured', () => {
    const memory = said({ memory: { used: 15 * GB, total: 16 * GB } });
    assert.equal(memory.sentence, 'Memory is nearly full.');
    for (const word of ['processor', 'disk', 'hot', 'restart']) {
      assert.ok(!memory.sentence.includes(word), word);
    }
    // A long time on isn't a cause that was measured: it is only said
    // when nothing else is wrong, and then as what may help.
    const long = said({ cpu: 0.9, uptimeMs: 40 * DAY });
    assert.equal(long.sentence, 'The processor is 90% busy.');
    const alone = said({ uptimeMs: 40 * DAY });
    assert.equal(
      alone.sentence,
      'Nothing measured looks wrong, but your Mac has been on for 40 days: a restart may help.',
    );
    assert.equal(alone.help, 'restart');
    assert.deepEqual(alone.lines.at(-1), {
      part: 'uptime',
      title: 'Uptime',
      note: 'Up 40 days · A restart may help',
      wrong: false,
      help: 'restart',
    });
  });

  test('what couldn’t be read is said so, and never called fine', () => {
    const report = said({ cpu: null, busiest: null, thermal: null });
    assert.equal(
      report.sentence,
      'Nothing looks wrong in what could be read, but the processor couldn’t be.',
    );
    assert.deepEqual(
      report.lines.find(({ part }) => part === 'processor'),
      {
        part: 'processor',
        title: 'Processor',
        note: 'Couldn’t be read',
        wrong: false,
        help: 'board',
      },
    );
    // No heat line without a reading of it.
    assert.ok(!report.lines.some(({ part }) => part === 'heat'));
    const none = slowReport(slowReadingOf(null, null));
    assert.equal(none.sentence, 'Your Mac couldn’t be read just now.');
    assert.equal(none.help, 'board');
  });

  test('from the board’s reading', () => {
    const live = {
      cpu: { busy: 0.5, user: 0.4, system: 0.1 },
      memory: {
        total: 16 * GB,
        used: 8 * GB,
        apps: 6 * GB,
        wired: GB,
        compressed: GB,
        cached: 2 * GB,
        share: 0.5,
      },
      disk: { free: 100 * GB, total: 500 * GB, read: null, written: null },
      thermal: 'fair',
      apps: {
        cpu: [{ name: 'Xcode', path: null, value: 2, text: '200%' }],
        memory: [],
        energy: [],
      },
    } satisfies Pick<
      ActivityLive,
      'cpu' | 'memory' | 'disk' | 'thermal' | 'apps'
    >;
    assert.deepEqual(slowReadingOf(live, 5 * DAY), {
      cpu: 0.5,
      busiest: 'Xcode',
      memory: { used: 8 * GB, total: 16 * GB },
      disk: { free: 100 * GB, total: 500 * GB },
      thermal: 'fair',
      uptimeMs: 5 * DAY,
    });
    assert.equal(
      slowReadingOf(
        { ...live, cpu: null, disk: { ...live.disk, free: null } },
        -1,
      ).disk,
      null,
    );
    assert.equal(slowReadingOf(live, -1).uptimeMs, null);
  });
});

function setup(reading: SlowReading | null = CALM) {
  const opened: string[] = [];
  let reads = 0;
  let restarts = 0;
  const done = (what: string) => async (): Promise<RunResult> => {
    opened.push(what);
    return { kind: 'done', hide: false };
  };
  const list = new MacSlow({
    read: async () => {
      reads += 1;
      if (!reading) throw new Error('No reading');
      return reading;
    },
    openTop: done('top'),
    openTidy: done('tidy'),
    openBoard: done('board'),
    restart: async () => {
      restarts += 1;
      return { kind: 'done', hide: false, confirm: true };
    },
    views: new Views(() => {}),
  });
  return { list, opened, reads: () => reads, restarts: () => restarts };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const press = (list: MacSlow, row: LauncherItem, from: EndFrom = 'panel') =>
  list.run(
    { itemId: row.id, action: row.actions[0], query: '' } as ProcessRun,
    from,
  );

describe('the list', () => {
  test('the sentence first, then each thing measured, each opening what helps', async () => {
    const one = setup({
      ...CALM,
      cpu: 0.9,
      disk: { free: 5 * GB, total: 500 * GB },
    });
    const view = listOf(await one.list.open());
    assert.equal(view.title, 'My Mac Is Slow');
    assert.deepEqual(
      view.sections.map(({ title, items }) => [
        title,
        items.map((row) => [row.title, row.subtitle, row.actions.join(' ')]),
      ]),
      [
        [
          undefined,
          [
            [
              'The processor is 90% busy and the startup disk is nearly full.',
              'Open Top',
              'open',
            ],
          ],
        ],
        [
          'What Was Measured',
          [
            ['Processor', '90% busy · Safari uses the most', 'open'],
            ['Startup Disk', '5.0 GB free of 500 GB · Nearly full', 'open'],
            ['Heat', 'Normal', 'open'],
            ['Memory', '6.0 GB of 16 GB in use', 'open'],
            ['Uptime', 'Up 3 days', 'open-activity-board'],
          ],
        ],
      ],
    );
    const rows = view.sections.flatMap(({ items }) => items);
    for (const row of rows) {
      assert.match(row.id, /^process:[0-9a-f-]{36}$/);
      assert.equal(row.source, 'process');
    }
    for (const row of rows) await press(one.list, row);
    assert.deepEqual(one.opened, ['top', 'top', 'tidy', 'top', 'top', 'board']);
    assert.deepEqual(one.list.actions(rows[2].id), [
      { id: 'open', title: 'Open Disk Tidy', group: 'main', shortcut: '↵' },
    ]);
  });

  test('restart is offered after a long time on, and only by hand', async () => {
    const one = setup({ ...CALM, uptimeMs: 45 * DAY });
    const [first] = listOf(await one.list.open()).sections[0].items;
    assert.deepEqual(first.actions, ['restart-app']);
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      assert.deepEqual(await press(one.list, first, from), {
        kind: 'done',
        hide: false,
        toast: RESTART_BY_HAND,
        slow: true,
      });
    }
    assert.equal(one.restarts(), 0);
    // From the panel it goes to Restart, which asks twice itself.
    assert.deepEqual(await press(one.list, first), {
      kind: 'done',
      hide: false,
      confirm: true,
    });
    assert.equal(one.restarts(), 1);
  });

  test('a Mac that can’t be read is said so', async () => {
    const one = setup(null);
    assert.deepEqual(await one.list.open(), {
      kind: 'done',
      hide: false,
      toast: 'Your Mac couldn’t be read just now',
      slow: true,
    });
  });

  test('nothing is read while typing, and no row runs once the panel hides', async () => {
    const one = setup();
    const feature = slowFeature(() => one.list.open());
    for (const text of ['my mac is slow', 'Fan is loud', 'beach ball']) {
      const match = readPhrase(CARDS, text, 'en-GB');
      assert.equal(match?.card, 'slow', text);
      assert.equal(feature.rows(match).length, 1);
    }
    // Top keeps its own words.
    assert.equal(
      readPhrase(CARDS, 'why is my mac slow', 'en-GB')?.card,
      'slow',
    );
    assert.equal(
      readPhrase(CARDS, 'what is slowing my mac', 'en-GB')?.card,
      'top',
    );
    assert.equal(one.reads(), 0);
    const match = readPhrase(CARDS, 'my mac is slow', 'en-GB');
    assert.ok(match);
    const [row] = feature.rows(match);
    assert.equal(row.command, 'top -l 1 -n 0');
    const [first] = listOf(await feature.run({} as never, match, row))
      .sections[0].items;
    assert.equal(one.reads(), 1);
    one.list.clear();
    assert.ok(!one.list.has(first.id));
    await assert.rejects(press(one.list, first));
  });
});

/** A board as a fake: what it has read, and who watches it. */
function fakeBoard(latest: ActivityLive | null = null) {
  const watching = new Set<string>();
  const listeners = new Set<(live: LiveProcesses) => void>();
  let now = latest;
  return {
    board: {
      watch: (connection: string, on: boolean) => {
        if (on) watching.add(connection);
        else watching.delete(connection);
        return now;
      },
      listen: (listener: (live: LiveProcesses) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    read: (live: ActivityLive) => {
      now = live;
      for (const listener of listeners) {
        listener({ before: null, after: null, span: 2000 });
      }
    },
    watching,
    listeners,
  };
}

const live = (cpu: number | null) =>
  ({
    cpu: cpu === null ? null : { busy: cpu, user: cpu, system: 0 },
  }) as ActivityLive;

describe('one reading of the board', () => {
  test('waits for the processor’s use, then stops watching', async () => {
    const fake = fakeBoard(live(null));
    const read = readBoardOnce(fake.board, 10_000);
    assert.ok(fake.watching.has(SLOW_WATCHER));
    // The first reading tells no use of the processor: it waits on.
    fake.read(live(null));
    assert.ok(fake.watching.has(SLOW_WATCHER));
    fake.read(live(0.4));
    assert.equal((await read)?.cpu?.busy, 0.4);
    assert.equal(fake.watching.size, 0);
    assert.equal(fake.listeners.size, 0);
  });

  test('takes a reading already there', async () => {
    const fake = fakeBoard(live(0.7));
    assert.equal((await readBoardOnce(fake.board, 10_000))?.cpu?.busy, 0.7);
    assert.equal(fake.watching.size, 0);
  });

  test('gives up after a time, with what it has', async () => {
    const fake = fakeBoard(null);
    assert.equal(await readBoardOnce(fake.board, 5), null);
    assert.equal(fake.watching.size, 0);
    assert.equal(fake.listeners.size, 0);
  });
});
