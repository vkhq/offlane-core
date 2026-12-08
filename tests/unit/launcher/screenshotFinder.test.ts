// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../../src/launcher/database';
import { type KeySealer, openLauncherDb } from '../../../src/launcher/db';
import {
  ScreenshotFinder,
  type ScreenshotFinderDeps,
  THUMBNAILS_ANSWER,
} from '../../../src/launcher/features/screenshotFinder';
import type { Clock } from '../../../src/launcher/scheduler';
import { ScreenshotIndexer } from '../../../src/launcher/screenshots/indexer';
import { ReadQueue } from '../../../src/launcher/screenshots/queue';
import { ScreenshotIndex } from '../../../src/launcher/screenshots/store';
import { Views } from '../../../src/launcher/views';
import { FRAME_LIMITS, FrameKind } from '../../../shared/core/wire';
import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
  type CheckedRun,
  ITEM_ACTIONS,
} from '../../../shared/launcher/commands';
import type { Effect } from '../../../shared/launcher/effects';
import {
  CAPTURE_COLUMNS,
  CAPTURE_FILTERS,
  CAPTURE_MOST,
  CAPTURE_PAGE,
  CAPTURE_THUMBNAIL_PX,
  captureAge,
  captureItemId,
  captureOf,
  captureSections,
  capturesText,
  captureThumbnailKey,
  CLEAR_OUT_AGES,
  CLEAR_OUT_COMMAND,
  clearedOutText,
  clearOutBefore,
  clearOutPicks,
  clearOutQuestion,
  dayStart,
  filterBounds,
  MORE_CAPTURES_ID,
  SCREENSHOT_FINDER_COMMAND,
  stillThatCapture,
  thumbnailOf,
  weekFirstDay,
  weekStart,
} from '../../../shared/launcher/screenshotFinder';
import {
  type CaptureItem,
  type FoundCapture,
  type KnownCapture,
  captureKind,
  checkPageRequest,
} from '../../../shared/launcher/screenshots';
import type { ActionId, RunResult } from '../../../shared/launcher/types';
import type {
  FormResult,
  FormView,
  GridSection,
  GridView,
  ViewPatch,
} from '../../../shared/launcher/views';

const root = mkdtempSync(path.join(tmpdir(), 'shot-finder-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

/** Stands in for safeStorage: reversible, and its output isn't the input. */
const sealer: KeySealer = {
  encrypt: async (text) =>
    Buffer.from(`sealed:${Buffer.from(text).toString('base64')}`),
  decrypt: async (data) => {
    const text = data.toString();
    if (!text.startsWith('sealed:')) throw new Error('not ours');
    return Buffer.from(text.slice(7), 'base64').toString();
  },
};

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** A Wednesday afternoon, by whatever clock the tests run on. */
const NOW = new Date(2026, 11, 9, 15, 30).getTime();
const at = (...parts: [number, number, number, number?, number?]) =>
  new Date(...parts).getTime();

const ids = (sections: GridSection[]) =>
  sections.flatMap(({ cells }) => cells.map(({ id }) => id));
const titles = (sections: GridSection[]) =>
  sections.flatMap(({ cells }) => cells.map(({ title }) => title));

const item = (id: number, over: Partial<CaptureItem> = {}): CaptureItem => ({
  id,
  path: `/d/${id}.png`,
  name: `${id}.png`,
  kind: 'picture',
  created: NOW,
  size: 100,
  state: 'read',
  ...over,
});

const known = (id: number, over: Partial<KnownCapture> = {}): KnownCapture => ({
  id,
  path: `/d/${id}.png`,
  kind: 'picture',
  created: NOW - 100 * DAY,
  modified: NOW - 100 * DAY,
  size: 100,
  ...over,
});

describe('the times Screenshot Finder’s filter means', () => {
  test('a day starts at midnight by this Mac’s clock', () => {
    assert.equal(dayStart(NOW), at(2026, 11, 9));
    assert.equal(dayStart(at(2026, 11, 9)), at(2026, 11, 9));
    assert.equal(dayStart(at(2026, 11, 9) - 1), at(2026, 11, 8));
  });

  test('a week starts on Monday, or on the day asked for', () => {
    assert.equal(weekStart(NOW), at(2026, 11, 7));
    assert.equal(weekStart(NOW, 0), at(2026, 11, 6));
    assert.equal(weekStart(NOW, 6), at(2026, 11, 5));
    // On the week's first day, it began this morning.
    assert.equal(weekStart(at(2026, 11, 7, 10)), at(2026, 11, 7));
    // And on its last, six days ago.
    assert.equal(weekStart(at(2026, 11, 13, 23, 59)), at(2026, 11, 7));
    // Into the month before, and the year before.
    assert.equal(weekStart(at(2026, 11, 2, 9)), at(2026, 10, 30));
    assert.equal(weekStart(at(2027, 0, 1, 9)), at(2026, 11, 28));
  });

  test('a week with a clock change in it still starts at midnight', () => {
    for (const month of [2, 3, 9, 10]) {
      for (let day = 1; day <= 30; day += 1) {
        const start = new Date(weekStart(at(2026, month, day, 12)));
        assert.equal(start.getHours(), 0);
        assert.equal(start.getDay(), 1);
        assert.ok(at(2026, month, day, 12) - start.getTime() < 7 * DAY + HOUR);
      }
    }
  });

  test('a day that isn’t one is taken as Monday', () => {
    for (const bad of [-1, 7, 1.5, Number.NaN]) {
      assert.equal(weekStart(NOW, bad), at(2026, 11, 7));
    }
  });

  test('where weeks start follows the language, and is Monday if unknown', () => {
    assert.equal(weekFirstDay('en-GB'), 1);
    assert.equal(weekFirstDay('en-US'), 0);
    assert.equal(weekFirstDay('not a locale'), 1);
    assert.equal(weekFirstDay(''), 1);
  });

  test('a capture is today’s, this week’s or older', () => {
    assert.equal(captureAge(NOW - HOUR, NOW), 'today');
    assert.equal(captureAge(at(2026, 11, 9), NOW), 'today');
    assert.equal(captureAge(at(2026, 11, 9) - 1, NOW), 'week');
    assert.equal(captureAge(at(2026, 11, 7), NOW), 'week');
    assert.equal(captureAge(at(2026, 11, 7) - 1, NOW), 'older');
    // Sunday is this week's where weeks start on it.
    assert.equal(captureAge(at(2026, 11, 6, 12), NOW, 0), 'week');
    assert.equal(captureAge(at(2026, 11, 6, 12), NOW, 1), 'older');
    // A clock put back leaves one in the future: it is today's.
    assert.equal(captureAge(NOW + DAY, NOW), 'today');
  });

  test('each choice asks the index for its times or its kind', () => {
    assert.deepEqual(filterBounds('all', NOW), {});
    assert.deepEqual(filterBounds(undefined, NOW), {});
    assert.deepEqual(filterBounds('today', NOW), { since: at(2026, 11, 9) });
    assert.deepEqual(filterBounds('week', NOW), { since: at(2026, 11, 7) });
    assert.deepEqual(filterBounds('week', NOW, 0), { since: at(2026, 11, 6) });
    assert.deepEqual(filterBounds('older', NOW), { before: at(2026, 11, 7) });
    assert.deepEqual(filterBounds('picture', NOW), { kind: 'picture' });
    assert.deepEqual(filterBounds('recording', NOW), { kind: 'recording' });
    assert.deepEqual(filterBounds('yesterday', NOW), {});
  });

  test('This Week and Older share no capture, and miss none', () => {
    const week = filterBounds('week', NOW);
    const older = filterBounds('older', NOW);
    assert.equal(week.since, older.before);
  });

  test('every choice of the filter means something', () => {
    for (const { value } of CAPTURE_FILTERS) {
      const bounds = filterBounds(value, NOW);
      assert.equal(Object.keys(bounds).length, value === 'all' ? 0 : 1, value);
    }
  });
});

describe('Screenshot Finder’s cells', () => {
  test('an id names a capture by the index’s number, and only that', () => {
    assert.equal(captureItemId(42), 'capture:42');
    assert.equal(captureOf('capture:42'), 42);
    assert.equal(captureOf(MORE_CAPTURES_ID), 'more');
    for (const bad of [
      'capture:',
      'capture:0',
      'capture:007',
      'capture:-1',
      'capture:1.5',
      'capture:1e3',
      'capture:/Users/someone/a.png',
      'capture:99999999999999999',
      'file:/a.png',
      42,
      null,
    ]) {
      assert.equal(captureOf(bad), null, String(bad));
    }
  });

  test('a thumbnail’s key names its capture and its size', () => {
    const key = captureThumbnailKey({ id: 7, size: 1234 });
    assert.equal(thumbnailOf(key), 7);
    assert.notEqual(key, captureThumbnailKey({ id: 7, size: 1235 }));
    for (const bad of [
      'capture:7',
      'capture-picture:7',
      'capture-picture:0.1',
      'capture-picture:x.1',
      `${key}/../a`,
      7,
    ]) {
      assert.equal(thumbnailOf(bad), null, String(bad));
    }
  });

  test('they are grouped by how long ago, in the order given', () => {
    const sections = captureSections(
      [
        item(5, { created: NOW - HOUR }),
        item(4, { created: at(2026, 11, 9) }),
        item(3, { created: at(2026, 11, 8, 12) }),
        item(2, { created: at(2026, 11, 1) }),
        item(1, { created: at(2025, 0, 1) }),
      ],
      NOW,
    );
    assert.deepEqual(
      sections.map(({ title, cells }) => [title, cells.map(({ id }) => id)]),
      [
        ['Today', ['capture:5', 'capture:4']],
        ['Earlier This Week', ['capture:3']],
        ['Older', ['capture:2', 'capture:1']],
      ],
    );
    assert.deepEqual(sections[0].cells[0], {
      id: 'capture:5',
      title: '5.png',
      icon: { type: 'cached', key: captureThumbnailKey({ id: 5, size: 100 }) },
    });
  });

  test('a cell holds no path and no picture, only a key to ask by', () => {
    const [{ cells }] = captureSections(
      [item(1, { path: '/Users/someone/Secret/1.png' })],
      NOW,
    );
    assert.ok(!JSON.stringify(cells).includes('Secret'));
    assert.equal(cells[0].image, undefined);
  });

  test('a last cell shows more, where there are more', () => {
    assert.deepEqual(ids(captureSections([item(1)], NOW, 1, true)), [
      'capture:1',
      MORE_CAPTURES_ID,
    ]);
    assert.deepEqual(ids(captureSections([item(1)], NOW, 1, false)), [
      'capture:1',
    ]);
    assert.deepEqual(captureSections([], NOW, 1, true), []);
  });

  test('the fullest grid is under what one answer may hold', () => {
    const name = `${'n'.repeat(251)}.png`;
    const sections = captureSections(
      Array.from({ length: CAPTURE_MOST + CAPTURE_PAGE }, (_, index) =>
        item(1e15 + index, { name, size: 1e12 }),
      ),
      NOW,
      1,
      true,
    );
    const bytes = Buffer.byteLength(JSON.stringify(sections));
    assert.ok(bytes < FRAME_LIMITS[FrameKind.json] * 0.75, `${bytes} bytes`);
  });
});

describe('what the page may ask of a capture', () => {
  const tools = new Set([
    'compress-images',
    'convert-images',
    'compress-video',
    'convert-video',
    'resize-images',
  ]);
  const listed = {
    has: (id: string) => id === 'capture:3' || id === MORE_CAPTURES_ID,
  };

  test('both commands are listed', () => {
    const commands = APP_COMMANDS.map(({ id }) => id as string);
    assert.ok(commands.includes(SCREENSHOT_FINDER_COMMAND.id));
    assert.ok(commands.includes(CLEAR_OUT_COMMAND.id));
  });

  test('only a capture main listed this show is one', () => {
    assert.deepEqual(checkItemId('capture:3', tools, listed), {
      kind: 'capture',
      itemId: 'capture:3',
      id: 3,
    });
    assert.equal(checkItemId('capture:4', tools, listed), null);
    assert.equal(checkItemId('capture:3', tools), null);
    assert.equal(checkItemId('capture:/etc/passwd', tools, listed), null);
  });

  test('it is opened, shown, previewed and copied, and never trashed', () => {
    for (const action of ITEM_ACTIONS.capture) {
      assert.ok(
        checkRunRequest(
          { itemId: 'capture:3', action, query: '' },
          tools,
          listed,
        ),
        action,
      );
    }
    for (const action of [
      'trash',
      'copy-path',
      'run',
      'delete',
    ] as ActionId[]) {
      assert.equal(
        checkRunRequest(
          { itemId: 'capture:3', action, query: '' },
          tools,
          listed,
        ),
        null,
        action,
      );
    }
  });

  test('it goes only to the tools that compress or convert', () => {
    const ask = (toolId: unknown) =>
      checkRunRequest(
        { itemId: 'capture:3', action: 'open-in-tool', query: '', toolId },
        tools,
        listed,
      );
    assert.equal(ask('compress-images')?.inTool, 'compress-images');
    assert.equal(ask('convert-video')?.inTool, 'convert-video');
    assert.equal(ask('resize-images'), null);
    assert.equal(ask(undefined), null);
    // One the catalogue doesn't have.
    assert.equal(
      checkRunRequest(
        {
          itemId: 'capture:3',
          action: 'open-in-tool',
          query: '',
          toolId: 'compress-images',
        },
        new Set(),
        listed,
      ),
      null,
    );
  });

  test('the cell that shows more is only opened', () => {
    const ask = (action: string, toolId?: string) =>
      checkRunRequest(
        { itemId: MORE_CAPTURES_ID, action, query: '', toolId },
        tools,
        listed,
      );
    assert.ok(ask('open'));
    assert.equal(ask('reveal'), null);
    assert.equal(ask('copy-file'), null);
    assert.equal(ask('open-in-tool', 'compress-images'), null);
  });
});

describe('which screenshots Clear Out picks', () => {
  test('an age is one of those offered, counted back from now', () => {
    assert.equal(clearOutBefore('30', NOW), NOW - 30 * DAY);
    assert.equal(clearOutBefore('365', NOW), NOW - 365 * DAY);
    for (const { value, days } of CLEAR_OUT_AGES) {
      assert.equal(clearOutBefore(value, NOW), NOW - days * DAY);
    }
    for (const bad of ['0', '31', 30, '', undefined, '-30', 'Infinity']) {
      assert.equal(clearOutBefore(bad, NOW), null, String(bad));
    }
  });

  test('only old ones are picked', () => {
    const before = NOW - 30 * DAY;
    const picks = clearOutPicks(
      [
        known(1, { created: before - DAY }),
        known(2, { created: before - 1 }),
        known(3, { created: before }),
        known(4, { created: before + 1 }),
        known(5, { created: NOW }),
        known(6, { created: NOW + DAY }),
      ],
      before,
      false,
    );
    assert.deepEqual(
      picks.map(({ id }) => id),
      [1, 2],
    );
  });

  test('recordings are picked only when asked for too', () => {
    const all = [
      known(1),
      known(2, { path: '/d/2.mov', kind: 'recording' }),
      known(3, { path: '/d/3.mov', kind: 'recording', created: NOW }),
    ];
    const before = NOW - 30 * DAY;
    assert.deepEqual(
      clearOutPicks(all, before, false).map(({ id }) => id),
      [1],
    );
    assert.deepEqual(
      clearOutPicks(all, before, true).map(({ id }) => id),
      [1, 2],
    );
  });

  test('one with no sensible time is never picked', () => {
    const odd = [0, -1, Number.NaN, Number.NEGATIVE_INFINITY].map(
      (created, id) => known(id + 1, { created }),
    );
    assert.deepEqual(clearOutPicks(odd, NOW, true), []);
  });

  test('a file put in a capture’s place is not that capture', () => {
    const one = known(1);
    const found: FoundCapture = {
      path: one.path,
      kind: one.kind,
      created: one.created,
      modified: one.modified,
      size: one.size,
    };
    assert.equal(stillThatCapture(one, found), true);
    assert.equal(stillThatCapture(one, null), false);
    assert.equal(stillThatCapture(one, { ...found, size: 101 }), false);
    assert.equal(stillThatCapture(one, { ...found, modified: NOW }), false);
    assert.equal(stillThatCapture(one, { ...found, created: NOW }), false);
    assert.equal(stillThatCapture(one, { ...found, kind: 'recording' }), false);
    assert.equal(
      stillThatCapture(one, { ...found, path: '/d/other.png' }),
      false,
    );
  });

  test('how many is said in words', () => {
    const picture = { kind: 'picture' } as const;
    const recording = { kind: 'recording' } as const;
    assert.equal(capturesText([picture]), '1 screenshot');
    assert.equal(capturesText([picture, picture]), '2 screenshots');
    assert.equal(capturesText([recording]), '1 recording');
    assert.equal(capturesText([recording, recording]), '2 recordings');
    assert.equal(
      capturesText([picture, recording]),
      '2 screenshots and recordings',
    );
    assert.equal(
      capturesText(Array.from({ length: 1320 }, () => picture)),
      '1,320 screenshots',
    );
    assert.equal(
      clearOutQuestion([picture, picture]),
      'Move 2 screenshots to the Trash? ↵ again',
    );
  });

  test('what happened is said, with those that couldn’t be moved', () => {
    assert.equal(clearedOutText(1, 0), '1 was moved to the Trash.');
    assert.equal(clearedOutText(132, 0), '132 were moved to the Trash.');
    assert.equal(
      clearedOutText(130, 2),
      '130 were moved to the Trash. 2 couldn’t be.',
    );
    assert.equal(clearedOutText(0, 1), '1 couldn’t be moved to the Trash.');
    assert.equal(clearedOutText(0, 0), '0 were moved to the Trash.');
  });
});

describe('a page of captures by when they were taken', () => {
  test('times are whole and not negative, or refused', () => {
    assert.deepEqual(checkPageRequest({ since: 5, before: 9 }), {
      query: '',
      kind: null,
      since: 5,
      before: 9,
      after: null,
      limit: 60,
    });
    assert.equal(checkPageRequest({}).since, null);
    for (const bad of [-1, 1.5, '5', Number.NaN, Infinity, null, {}]) {
      assert.throws(() => checkPageRequest({ since: bad }), /Not a time/);
      assert.throws(() => checkPageRequest({ before: bad }), /Not a time/);
    }
  });

  test('the index lists those at or after a time, and before another', async () => {
    const opened = await openLauncherDb(newDir(), sealer);
    assert.ok(opened.ok);
    const index = new ScreenshotIndex(opened.db);
    index.apply({
      added: [1, 2, 3, 4].map((n) => ({
        path: `/d/${n}.png`,
        kind: 'picture' as const,
        created: n * 10,
        modified: n * 10,
        size: n,
      })),
      moved: [],
      changed: [],
      removed: [],
    });
    const names = (request: unknown) =>
      index.page(request).items.map(({ name }) => name);
    assert.deepEqual(names({ since: 20 }), ['4.png', '3.png', '2.png']);
    assert.deepEqual(names({ before: 20 }), ['1.png']);
    assert.deepEqual(names({ since: 20, before: 40 }), ['3.png', '2.png']);
    assert.deepEqual(names({ since: 41 }), []);
    // Paged within the times.
    const first = index.page({ since: 20, limit: 2 });
    assert.deepEqual(
      first.items.map(({ name }) => name),
      ['4.png', '3.png'],
    );
    assert.deepEqual(names({ since: 20, limit: 2, cursor: first.next }), [
      '2.png',
    ]);
    // One by its number, and those before a time, oldest first.
    const three = index.page({ since: 30, before: 40 }).items[0];
    assert.equal(index.get(three.id)?.path, '/d/3.png');
    assert.equal(index.get(999), null);
    assert.equal(index.get(1.5), null);
    assert.deepEqual(
      index.olderThan(30).map((one) => one.path),
      ['/d/1.png', '/d/2.png'],
    );
    assert.deepEqual(index.olderThan(Number.NaN), []);
    index.close();
    opened.db.close();
  });
});

// ---- The feature, on a real index with a made-up disk

/** A Mac's disk and Spotlight, as far as the indexer sees them. */
class FakeMac {
  readonly files = new Map<string, FoundCapture>();
  /** Paths Spotlight doesn't list although they are there. */
  readonly unlisted = new Set<string>();

  put(file: string, over: Partial<FoundCapture> = {}): void {
    this.files.set(file, {
      path: file,
      kind: captureKind(file) ?? 'picture',
      created: NOW - HOUR,
      modified: NOW - HOUR,
      size: 100,
      ...over,
    });
  }

  find = async () =>
    [...this.files.keys()].filter((file) => !this.unlisted.has(file));

  stat = async (file: string) => this.files.get(file) ?? null;
}

/** A clock whose waits never come due: nothing looks again by itself. */
const still: Clock = { now: () => NOW, wait: () => () => {} };

const TOOLS = [
  { id: 'compress-images', name: 'Compress Images', accepts: ['image'] },
  { id: 'convert-images', name: 'Convert Images', accepts: ['image'] },
  { id: 'resize-images', name: 'Resize Images', accepts: ['image'] },
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'convert-video', name: 'Convert Video', accepts: ['video'] },
];

async function setUp(over: Partial<ScreenshotFinderDeps> = {}) {
  const mac = new FakeMac();
  const queue = new ReadQueue({
    pauseMs: 0,
    read: async (file) => ({
      ok: true,
      text: `words in ${path.basename(file, path.extname(file))}`,
      engine: 'macos',
    }),
  });
  queue.start();
  const database = new LauncherDatabase({ dir: newDir(), sealer });
  const indexer = new ScreenshotIndexer({
    database,
    queue,
    clock: still,
    find: mac.find,
    stat: mac.stat,
    folder: async () => '/Users/someone/Desktop',
    watch: () => () => {},
  });
  const state = { on: true, ready: TOOLS.map(({ id }) => id) };
  const patches: ViewPatch[] = [];
  const effects: Effect[] = [];
  const told: [string, string][] = [];
  const trashed: string[] = [];
  const thumbnailed: string[] = [];
  const opened: [string, string][] = [];
  const views = new Views((patch) => patches.push(patch));
  const finder = new ScreenshotFinder({
    index: indexer,
    enabled: () => state.on,
    views,
    effects: (...some) => effects.push(...some),
    thumbnail: async (file, px) => {
      thumbnailed.push(file);
      return `data:image/png;base64,${px}-${path.basename(file)}`;
    },
    tools: (name) =>
      TOOLS.filter(
        ({ id, accepts }) =>
          state.ready.includes(id) &&
          accepts.includes(
            captureKind(name) === 'recording' ? 'video' : 'image',
          ),
      ),
    openIn: async (toolId, file) => {
      opened.push([toolId, file]);
      return { kind: 'done', hide: true };
    },
    trash: async (file) => {
      trashed.push(file);
      mac.files.delete(file);
    },
    tell: (title, body) => told.push([title, body]),
    locale: () => 'en-GB',
    stat: mac.stat,
    now: () => NOW,
    ...over,
  });
  /** Turns it on, with what is on the disk found and read. */
  const start = async () => {
    assert.equal(await indexer.start(), true);
    await queue.idle();
  };
  const stop = async () => {
    await indexer.stop();
    queue.stop();
  };
  const grid = (result: RunResult): { viewId: string; view: GridView } => {
    assert.equal(result.kind, 'push');
    assert.ok(result.kind === 'push' && result.view.type === 'grid');
    return { viewId: result.viewId, view: result.view };
  };
  /** The id of the cell for a file, by its name. */
  const cellOf = (sections: GridSection[], name: string) => {
    const cell = sections
      .flatMap(({ cells }) => cells)
      .find(({ title }) => title === name);
    assert.ok(cell, `no cell for ${name}`);
    return cell;
  };
  const run = (itemId: string, action: ActionId, inTool?: string) => {
    const id = captureOf(itemId);
    assert.notEqual(id, null);
    return finder.run({
      kind: 'capture',
      itemId,
      id,
      action,
      query: '',
      ...(inTool && { inTool }),
    } as Extract<CheckedRun, { kind: 'capture' }>);
  };
  return {
    mac,
    queue,
    indexer,
    state,
    patches,
    effects,
    told,
    trashed,
    thumbnailed,
    opened,
    views,
    finder,
    start,
    stop,
    grid,
    cellOf,
    run,
  };
}

/** Lets promises that are ready run. */
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

describe('Screenshot Finder’s grid', () => {
  test('off, it opens nothing and knows no cell', async () => {
    const { finder, state, start, stop } = await setUp();
    await start();
    state.on = false;
    assert.throws(() => finder.open(), /Screenshot Finder is off/);
    assert.throws(() => finder.clearOutForm(), /Screenshot Finder is off/);
    assert.equal(finder.has('capture:1'), false);
    assert.deepEqual(await finder.thumbnailsFor(['capture-picture:1.100']), {});
    await stop();
  });

  test('turned on but its index not open yet, it says to try again', async () => {
    const { finder, stop } = await setUp();
    assert.throws(() => finder.open(), /still getting ready/);
    await stop();
  });

  test('it lists every capture, newest first, under how long ago', async () => {
    const { mac, finder, start, stop, grid } = await setUp();
    mac.put('/Users/someone/Desktop/Shot today.png', { created: NOW - HOUR });
    mac.put('/Users/someone/Desktop/Recording.mov', {
      created: NOW - 2 * HOUR,
    });
    mac.put('/Volumes/Work/renamed.png', { created: at(2026, 11, 8, 9) });
    mac.put('/Users/someone/Desktop/Old.png', { created: at(2026, 5, 1) });
    await start();
    const { view } = grid(finder.open());
    assert.equal(view.title, 'Screenshot Finder');
    assert.equal(view.columns, CAPTURE_COLUMNS);
    assert.equal(view.search, 'main');
    assert.equal(view.empty, 'No Screenshots Found');
    assert.deepEqual(
      view.filter?.options.map(({ value }) => value),
      ['all', 'today', 'week', 'older', 'picture', 'recording'],
    );
    assert.deepEqual(
      view.keys.map(({ keys, action }) => [keys.join(''), action]),
      [
        ['↵', 'open'],
        ['⌘↵', 'reveal'],
        ['⌘C', 'copy-file'],
        ['⌘Y', 'quick-look'],
      ],
    );
    assert.deepEqual(
      view.sections.map(({ title, cells }) => [
        title,
        cells.map((cell) => cell.title),
      ]),
      [
        ['Today', ['Shot today.png', 'Recording.mov']],
        ['Earlier This Week', ['renamed.png']],
        ['Older', ['Old.png']],
      ],
    );
    // Nothing of where they are is in the view.
    assert.ok(!JSON.stringify(view).includes('/Users/someone'));
    for (const id of ids(view.sections)) assert.equal(finder.has(id), true);
    assert.equal(finder.has('capture:999'), false);
    assert.equal(finder.has(MORE_CAPTURES_ID), false);
    await stop();
  });

  test('it is searched by the text in a picture, and by name', async () => {
    const { mac, finder, views, start, stop, grid } = await setUp();
    mac.put('/d/invoice.png');
    mac.put('/d/holiday.png');
    mac.put('/d/meeting.mov');
    await start();
    const { viewId } = grid(finder.open());
    assert.deepEqual(titles(await views.searchGrid(viewId, 'words invoice')), [
      'invoice.png',
    ]);
    assert.deepEqual(titles(await views.searchGrid(viewId, 'meeting')), [
      'meeting.mov',
    ]);
    assert.deepEqual(await views.searchGrid(viewId, 'nothing has this'), []);
    assert.equal(
      (await views.searchGrid(viewId, '')).flatMap((s) => s.cells).length,
      3,
    );
    await stop();
  });

  test('the filter shows one kind, or those of a time', async () => {
    const { mac, finder, views, start, stop, grid } = await setUp();
    mac.put('/d/today.png', { created: NOW - HOUR });
    mac.put('/d/today.mov', { created: NOW - 2 * HOUR });
    mac.put('/d/monday.png', { created: at(2026, 11, 7, 9) });
    mac.put('/d/sunday.png', { created: at(2026, 11, 6, 9) });
    mac.put('/d/old.mov', { created: at(2026, 0, 1) });
    await start();
    const { viewId } = grid(finder.open());
    const shown = async (filter: string, query = '') =>
      titles(await views.searchGrid(viewId, query, filter));
    assert.deepEqual(await shown('today'), ['today.png', 'today.mov']);
    assert.deepEqual(await shown('week'), [
      'today.png',
      'today.mov',
      'monday.png',
    ]);
    assert.deepEqual(await shown('older'), ['sunday.png', 'old.mov']);
    assert.deepEqual(await shown('picture'), [
      'today.png',
      'monday.png',
      'sunday.png',
    ]);
    assert.deepEqual(await shown('recording'), ['today.mov', 'old.mov']);
    assert.equal((await shown('all')).length, 5);
    // A search stays within the choice.
    assert.deepEqual(await shown('older', 'old'), ['old.mov']);
    assert.deepEqual(await shown('today', 'old'), []);
    await assert.rejects(views.searchGrid(viewId, '', 'yesterday'), /filters/);
    await stop();
  });

  test('where weeks start on Sunday, Sunday is this week’s', async () => {
    const { mac, finder, views, start, stop, grid } = await setUp({
      locale: () => 'en-US',
    });
    mac.put('/d/sunday.png', { created: at(2026, 11, 6, 9) });
    mac.put('/d/saturday.png', { created: at(2026, 11, 5, 9) });
    await start();
    const { viewId } = grid(finder.open());
    assert.deepEqual(titles(await views.searchGrid(viewId, '', 'week')), [
      'sunday.png',
    ]);
    assert.deepEqual(titles(await views.searchGrid(viewId, '', 'older')), [
      'saturday.png',
    ]);
    await stop();
  });

  test('more are shown a page at a time, by its last cell', async () => {
    const { mac, finder, patches, start, stop, grid, run } = await setUp();
    const count = CAPTURE_PAGE + 10;
    for (let n = 1; n <= count; n += 1) {
      mac.put(`/d/${String(n).padStart(4, '0')}.mov`, {
        created: NOW - n * 1000,
      });
    }
    await start();
    const { viewId, view } = grid(finder.open());
    const first = ids(view.sections);
    assert.equal(first.length, CAPTURE_PAGE + 1);
    assert.equal(first.at(-1), MORE_CAPTURES_ID);
    assert.equal(finder.has(MORE_CAPTURES_ID), true);
    assert.deepEqual(
      finder.actions({ kind: 'capture', itemId: MORE_CAPTURES_ID, id: 'more' }),
      [{ id: 'open', title: 'Show More', group: 'main', shortcut: '↵' }],
    );
    assert.deepEqual(await run(MORE_CAPTURES_ID, 'open'), {
      kind: 'done',
      hide: false,
    });
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-cells' && patch.viewId === viewId);
    const all = ids(patch.payload);
    assert.equal(all.length, count);
    assert.equal(new Set(all).size, count);
    assert.deepEqual(all.slice(0, CAPTURE_PAGE), first.slice(0, -1));
    // There are no more: its cell has gone, and can't be run.
    assert.equal(finder.has(MORE_CAPTURES_ID), false);
    await assert.rejects(run(MORE_CAPTURES_ID, 'open'), /no more/);
    await stop();
  });

  test('once the panel has hidden, no cell of it can be run', async () => {
    const { mac, finder, start, stop, grid, run } = await setUp();
    mac.put('/d/a.png');
    await start();
    const [id] = ids(grid(finder.open()).view.sections);
    assert.equal(finder.has(id), true);
    finder.clear();
    assert.equal(finder.has(id), false);
    assert.equal(finder.fileOf(id), null);
    await assert.rejects(run(id, 'open'), /no longer there/);
    await stop();
  });
});

describe('what is done to a screenshot', () => {
  test('it is opened, shown in Finder, previewed and copied', async () => {
    const { mac, finder, effects, start, stop, grid, run } = await setUp();
    mac.put('/d/a.png');
    await start();
    const [id] = ids(grid(finder.open()).view.sections);
    assert.deepEqual(await run(id, 'open'), { kind: 'done', hide: true });
    assert.deepEqual(effects.splice(0), [
      { kind: 'hide' },
      { kind: 'open', path: '/d/a.png' },
    ]);
    assert.deepEqual(await run(id, 'reveal'), { kind: 'done', hide: true });
    assert.deepEqual(effects.splice(0), [
      { kind: 'hide' },
      { kind: 'reveal', paths: ['/d/a.png'] },
    ]);
    // The panel stays behind a preview.
    assert.deepEqual(await run(id, 'quick-look'), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(effects.splice(0), [
      { kind: 'quickLook', path: '/d/a.png' },
    ]);
    // Copied before the panel goes.
    assert.deepEqual(await run(id, 'copy-file'), { kind: 'done', hide: true });
    assert.deepEqual(effects.splice(0), [
      { kind: 'copy', files: ['/d/a.png'] },
      { kind: 'hide' },
    ]);
    await assert.rejects(run(id, 'trash'), /Not an action for a screenshot/);
    assert.equal(mac.files.has('/d/a.png'), true);
    await stop();
  });

  test('it is dragged out as its file, if it was listed', async () => {
    const { mac, finder, start, stop, grid } = await setUp();
    mac.put('/d/a.png');
    await start();
    assert.equal(finder.fileOf('capture:1'), null);
    const [id] = ids(grid(finder.open()).view.sections);
    assert.equal(finder.fileOf(id), '/d/a.png');
    assert.equal(finder.fileOf(MORE_CAPTURES_ID), null);
    assert.equal(finder.fileOf('file:/d/a.png'), null);
    await stop();
  });

  test('a picture goes to the picture tools, a recording to the video ones', async () => {
    const { mac, finder, opened, start, stop, grid, cellOf, run } =
      await setUp();
    mac.put('/d/a.png');
    mac.put('/d/b.mov');
    await start();
    const { view } = grid(finder.open());
    const picture = cellOf(view.sections, 'a.png').id;
    const recording = cellOf(view.sections, 'b.mov').id;
    const listed = (itemId: string) =>
      finder
        .actions({ kind: 'capture', itemId, id: captureOf(itemId) as number })
        .map(({ id, title, shortcut, toolId }) => [
          id,
          title,
          shortcut,
          toolId,
        ]);
    assert.deepEqual(listed(picture), [
      ['open', 'Open', '↵', undefined],
      ['reveal', 'Show in Finder', '⌘↵', undefined],
      ['quick-look', 'Quick Look', '⌘Y', undefined],
      ['copy-file', 'Copy File', '⌘C', undefined],
      ['open-in-tool', 'Open in Compress Images', undefined, 'compress-images'],
      ['open-in-tool', 'Open in Convert Images', undefined, 'convert-images'],
    ]);
    assert.deepEqual(
      listed(recording)
        .filter(([id]) => id === 'open-in-tool')
        .map(([, , , tool]) => tool),
      ['compress-video', 'convert-video'],
    );
    assert.deepEqual(await run(picture, 'open-in-tool', 'convert-images'), {
      kind: 'done',
      hide: true,
    });
    await run(recording, 'open-in-tool', 'compress-video');
    assert.deepEqual(opened, [
      ['convert-images', '/d/a.png'],
      ['compress-video', '/d/b.mov'],
    ]);
    // Not a tool for its kind, nor one that isn't for captures at all.
    await assert.rejects(
      run(picture, 'open-in-tool', 'compress-video'),
      /doesn’t take/,
    );
    await assert.rejects(
      run(recording, 'open-in-tool', 'convert-images'),
      /doesn’t take/,
    );
    await assert.rejects(
      run(picture, 'open-in-tool', 'resize-images'),
      /doesn’t take/,
    );
    await assert.rejects(run(picture, 'open-in-tool'), /doesn’t take/);
    assert.equal(opened.length, 2);
    await stop();
  });

  test('a tool that isn’t ready isn’t offered, and can’t be asked for', async () => {
    const { mac, finder, state, opened, start, stop, grid, run } =
      await setUp();
    mac.put('/d/a.png');
    await start();
    state.ready = ['convert-images'];
    const [id] = ids(grid(finder.open()).view.sections);
    assert.deepEqual(
      finder
        .actions({ kind: 'capture', itemId: id, id: captureOf(id) as number })
        .flatMap(({ toolId }) => toolId ?? []),
      ['convert-images'],
    );
    await assert.rejects(
      run(id, 'open-in-tool', 'compress-images'),
      /doesn’t take/,
    );
    assert.deepEqual(opened, []);
    await stop();
  });

  test('one deleted since it was listed is said to be gone, and leaves', async () => {
    const { mac, finder, indexer, effects, start, stop, grid, run } =
      await setUp();
    mac.put('/d/a.png');
    await start();
    const [id] = ids(grid(finder.open()).view.sections);
    mac.files.delete('/d/a.png');
    await assert.rejects(run(id, 'open'), /moved or deleted/);
    assert.deepEqual(effects, []);
    await settle();
    assert.deepEqual(indexer.page({}).items, []);
    await stop();
  });

  test('a capture that was never listed is refused', async () => {
    const { mac, finder, indexer, effects, start, stop, run } = await setUp();
    mac.put('/d/a.png');
    await start();
    const [{ id }] = indexer.page({}).items;
    // The index has it, but no grid handed it out.
    await assert.rejects(run(captureItemId(id), 'open'), /no longer there/);
    assert.throws(
      () => finder.actions({ kind: 'capture', itemId: captureItemId(id), id }),
      /no longer there/,
    );
    assert.deepEqual(effects, []);
    await stop();
  });
});

describe('thumbnails', () => {
  test('one is made for a listed cell, and kept to show again', async () => {
    const { mac, finder, thumbnailed, start, stop, grid } = await setUp();
    mac.put('/d/a.png');
    await start();
    const [cell] = grid(finder.open()).view.sections[0].cells;
    const key = cell.icon?.key ?? '';
    assert.equal(ScreenshotFinder.owns(key), true);
    assert.equal(ScreenshotFinder.owns('app:com.example'), false);
    const made = await finder.thumbnailsFor([key]);
    assert.deepEqual(made, {
      [key]: `data:image/png;base64,${CAPTURE_THUMBNAIL_PX}-a.png`,
    });
    assert.deepEqual(await finder.thumbnailsFor([key]), made);
    assert.deepEqual(thumbnailed, ['/d/a.png']);
    // Turned off, none is kept: it is made again.
    finder.forget();
    grid(finder.open());
    await finder.thumbnailsFor([key]);
    assert.deepEqual(thumbnailed, ['/d/a.png', '/d/a.png']);
    await stop();
  });

  test('none is made for a cell that wasn’t listed, or a key of another kind', async () => {
    const { mac, finder, indexer, thumbnailed, start, stop } = await setUp();
    mac.put('/d/a.png');
    await start();
    const [one] = indexer.page({}).items;
    assert.deepEqual(
      await finder.thumbnailsFor([
        captureThumbnailKey(one),
        'capture-picture:999.1',
        'app:x',
        7,
        null,
      ]),
      {},
    );
    assert.deepEqual(thumbnailed, []);
    await stop();
  });

  test('a key from before the file was written again names nothing', async () => {
    const { mac, finder, thumbnailed, start, stop, grid } = await setUp();
    mac.put('/d/a.png', { size: 100 });
    await start();
    const [cell] = grid(finder.open()).view.sections[0].cells;
    const id = captureOf(cell.id) as number;
    assert.deepEqual(
      await finder.thumbnailsFor([captureThumbnailKey({ id, size: 999 })]),
      {},
    );
    assert.deepEqual(thumbnailed, []);
    await stop();
  });

  test('one that can’t be made, or isn’t a picture, is left out', async () => {
    const { mac, finder, start, stop, grid } = await setUp({
      thumbnail: async (file) => {
        if (file.endsWith('bad.png')) throw new Error('no preview');
        if (file.endsWith('odd.png')) return 'file:///etc/passwd';
        if (file.endsWith('huge.png'))
          return `data:image/png;base64,${'A'.repeat(300_000)}`;
        return 'data:image/png;base64,ok';
      },
    });
    for (const name of ['bad', 'odd', 'huge', 'good'])
      mac.put(`/d/${name}.png`);
    await start();
    const { view } = grid(finder.open());
    const keys = view.sections.flatMap(({ cells }) =>
      cells.map((cell) => cell.icon?.key ?? ''),
    );
    const made = await finder.thumbnailsFor(keys);
    assert.deepEqual(Object.values(made), ['data:image/png;base64,ok']);
    await stop();
  });

  test('an answer stays under what the socket takes: the rest is asked for again', async () => {
    const big = `data:image/png;base64,${'A'.repeat(150_000)}`;
    const { mac, finder, start, stop, grid } = await setUp({
      thumbnail: async () => big,
    });
    for (let n = 0; n < 12; n += 1) mac.put(`/d/${n}.png`);
    await start();
    const { view } = grid(finder.open());
    const keys = view.sections.flatMap(({ cells }) =>
      cells.map((cell) => cell.icon?.key ?? ''),
    );
    const first = await finder.thumbnailsFor(keys);
    const got = Object.keys(first);
    assert.ok(got.length >= 1 && got.length < keys.length);
    assert.ok(JSON.stringify(first).length <= THUMBNAILS_ANSWER + 1000);
    assert.ok(JSON.stringify(first).length < FRAME_LIMITS[FrameKind.json]);
    // In the order asked for, so that what is left out is the end.
    assert.deepEqual(got, keys.slice(0, got.length));
    const rest = await finder.thumbnailsFor(keys.slice(got.length));
    assert.ok(Object.keys(rest).length >= 1);
    await stop();
  });
});

describe('Clear Out Old Screenshots', () => {
  const OLD = NOW - 100 * DAY;

  /** Its form, opened, with a way to send it through the views. */
  async function form(set: Awaited<ReturnType<typeof setUp>>) {
    const pushed = set.finder.clearOutForm();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'form');
    const send = (values: Record<string, string | boolean>) =>
      set.views.submit(pushed.viewId, values) as Promise<FormResult>;
    return { view: pushed.view as FormView, send };
  }

  test('its form asks how old, and whether recordings go too', async () => {
    const set = await setUp();
    await set.start();
    const { view, send } = await form(set);
    assert.equal(view.title, 'Clear Out Old Screenshots');
    assert.equal(view.submit, 'Move to Trash');
    assert.deepEqual(
      view.fields.map(({ id, kind, value }) => [id, kind, value]),
      [
        ['age', 'dropdown', '30'],
        ['recordings', 'checkbox', false],
      ],
    );
    // An age that wasn't offered never reaches it.
    await assert.rejects(
      send({ age: '1', recordings: false }),
      /form asks for/,
    );
    await set.stop();
  });

  test('it shows the count first, and moves them only on ↵ again', async () => {
    const set = await setUp();
    set.mac.put('/d/old 1.png', { created: OLD });
    set.mac.put('/d/old 2.png', { created: OLD - DAY });
    set.mac.put('/d/new.png', { created: NOW - DAY });
    set.mac.put('/d/old.mov', { created: OLD });
    await set.start();
    const { send } = await form(set);
    assert.deepEqual(await send({ age: '30', recordings: false }), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Move 2 screenshots to the Trash? ↵ again',
    });
    assert.deepEqual(set.trashed, []);
    assert.deepEqual(set.effects, []);
    // The same again: they go, with the panel, and it is said when done.
    assert.deepEqual(await send({ age: '30', recordings: false }), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(set.effects, [{ kind: 'hide' }]);
    await settle();
    assert.deepEqual(set.trashed.sort(), ['/d/old 1.png', '/d/old 2.png']);
    assert.deepEqual(set.told, [
      ['Old Screenshots Cleared Out', '2 were moved to the Trash.'],
    ]);
    // Those that went have left the index too; the rest stay.
    assert.deepEqual(
      set.indexer
        .page({})
        .items.map(({ name }) => name)
        .sort(),
      ['new.png', 'old.mov'],
    );
    assert.deepEqual([...set.mac.files.keys()].sort(), [
      '/d/new.png',
      '/d/old.mov',
    ]);
    await set.stop();
  });

  test('recordings go only when asked for too', async () => {
    const set = await setUp();
    set.mac.put('/d/old.png', { created: OLD });
    set.mac.put('/d/old.mov', { created: OLD });
    set.mac.put('/d/new.mov', { created: NOW - DAY });
    await set.start();
    const { send } = await form(set);
    const asked = await send({ age: '30', recordings: true });
    assert.ok(asked.kind === 'done' && asked.confirm);
    assert.equal(
      asked.toast,
      'Move 2 screenshots and recordings to the Trash? ↵ again',
    );
    await send({ age: '30', recordings: true });
    await settle();
    assert.deepEqual(set.trashed.sort(), ['/d/old.mov', '/d/old.png']);
    await set.stop();
  });

  test('another choice is asked about afresh, with its own count', async () => {
    const set = await setUp();
    set.mac.put('/d/a.png', { created: NOW - 40 * DAY });
    set.mac.put('/d/b.png', { created: NOW - 100 * DAY });
    await set.start();
    const { send } = await form(set);
    const first = await send({ age: '30', recordings: false });
    assert.ok(
      first.kind === 'done' && first.toast?.startsWith('Move 2 screenshots'),
    );
    const second = await send({ age: '90', recordings: false });
    assert.ok(second.kind === 'done' && second.confirm);
    assert.equal(second.toast, 'Move 1 screenshot to the Trash? ↵ again');
    assert.deepEqual(set.trashed, []);
    await send({ age: '90', recordings: false });
    await settle();
    assert.deepEqual(set.trashed, ['/d/b.png']);
    await set.stop();
  });

  test('a count that changed is shown again before anything moves', async () => {
    const set = await setUp();
    set.mac.put('/d/a.png', { created: OLD });
    await set.start();
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    set.mac.put('/d/b.png', { created: OLD });
    const again = await send({ age: '30', recordings: false });
    assert.ok(again.kind === 'done' && again.confirm);
    assert.equal(again.toast, 'Move 2 screenshots to the Trash? ↵ again');
    assert.deepEqual(set.trashed, []);
    await set.stop();
  });

  test('↵ again too late asks again', async () => {
    let now = NOW;
    const set = await setUp({ now: () => now });
    set.mac.put('/d/a.png', { created: OLD });
    await set.start();
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    now += 60_000;
    const late = await send({ age: '30', recordings: false });
    assert.ok(late.kind === 'done' && late.confirm);
    assert.deepEqual(set.trashed, []);
    await set.stop();
  });

  test('with none that old, it says so and moves nothing', async () => {
    const set = await setUp();
    set.mac.put('/d/new.png', { created: NOW - DAY });
    set.mac.put('/d/old.mov', { created: OLD });
    await set.start();
    const { send } = await form(set);
    assert.deepEqual(await send({ age: '30', recordings: false }), {
      kind: 'errors',
      errors: { age: 'No screenshots are that old.' },
    });
    assert.deepEqual(await send({ age: '365', recordings: true }), {
      kind: 'errors',
      errors: { age: 'No screenshots or recordings are that old.' },
    });
    assert.deepEqual(set.trashed, []);
    await set.stop();
  });

  test('a file that isn’t a screen capture is never moved, however old', async () => {
    const set = await setUp();
    set.mac.put('/d/shot.png', { created: OLD });
    await set.start();
    // An old file Spotlight doesn't mark as a capture is not in the index.
    set.mac.put('/d/family-photo.png', { created: OLD });
    set.mac.unlisted.add('/d/family-photo.png');
    set.mac.put('/d/notes.txt', { created: OLD });
    set.mac.unlisted.add('/d/notes.txt');
    const { send } = await form(set);
    await send({ age: '30', recordings: true });
    await send({ age: '30', recordings: true });
    await settle();
    assert.deepEqual(set.trashed, ['/d/shot.png']);
    assert.equal(set.mac.files.has('/d/family-photo.png'), true);
    assert.equal(set.mac.files.has('/d/notes.txt'), true);
    await set.stop();
  });

  test('a file put in a capture’s place since it was counted is left alone', async () => {
    const moved: string[] = [];
    const set = await setUp({
      trash: async (file) => {
        moved.push(file);
        set.mac.files.delete(file);
        // While the first goes, another file takes the second's place.
        set.mac.put('/d/b.png', { created: NOW, modified: NOW, size: 5 });
      },
    });
    set.mac.put('/d/a.png', { created: OLD - 1 });
    set.mac.put('/d/b.png', { created: OLD });
    await set.start();
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    await send({ age: '30', recordings: false });
    await settle();
    assert.deepEqual(moved, ['/d/a.png']);
    assert.equal(set.mac.files.has('/d/b.png'), true);
    assert.deepEqual(set.told, [
      [
        'Old Screenshots Cleared Out',
        '1 was moved to the Trash. 1 couldn’t be.',
      ],
    ]);
    await set.stop();
  });

  test('one gone already is passed over, and one that won’t move is counted', async () => {
    const set = await setUp({
      trash: async (file) => {
        // The first to go takes another with it, as if deleted meanwhile.
        set.mac.files.delete('/d/gone.png');
        if (file.endsWith('stuck.png')) throw new Error('EPERM /d/stuck.png');
        set.mac.files.delete(file);
      },
    });
    set.mac.put('/d/a.png', { created: OLD - 2 });
    set.mac.put('/d/gone.png', { created: OLD - 1 });
    set.mac.put('/d/stuck.png', { created: OLD });
    await set.start();
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    await send({ age: '30', recordings: false });
    await settle();
    assert.deepEqual(set.told, [
      [
        'Old Screenshots Cleared Out',
        '1 was moved to the Trash. 1 couldn’t be.',
      ],
    ]);
    // What is said holds no path.
    assert.ok(!JSON.stringify(set.told).includes('/d/'));
    await set.stop();
  });

  test('one clear-out at a time', async () => {
    let finish = () => {};
    const set = await setUp({
      trash: () => new Promise<void>((resolve) => (finish = resolve)),
    });
    set.mac.put('/d/a.png', { created: OLD });
    await set.start();
    const first = await form(set);
    const second = await form(set);
    await first.send({ age: '30', recordings: false });
    await first.send({ age: '30', recordings: false });
    await settle();
    assert.deepEqual(await second.send({ age: '30', recordings: false }), {
      kind: 'errors',
      errors: { age: 'Screenshots are still being cleared out.' },
    });
    finish();
    await settle();
    assert.equal(set.told.length, 1);
    await set.stop();
  });

  test('an open grid loses the cells of those that went', async () => {
    const set = await setUp();
    set.mac.put('/d/old.png', { created: OLD });
    set.mac.put('/d/new.png', { created: NOW - HOUR });
    await set.start();
    const { viewId, view } = set.grid(set.finder.open());
    assert.equal(ids(view.sections).length, 2);
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    await send({ age: '30', recordings: false });
    await settle();
    const patch = set.patches.at(-1);
    assert.ok(patch?.op === 'set-cells' && patch.viewId === viewId);
    assert.deepEqual(titles(patch.payload), ['new.png']);
    await set.stop();
  });

  test('turned off between the two ↵, nothing is moved', async () => {
    const set = await setUp();
    set.mac.put('/d/a.png', { created: OLD });
    await set.start();
    const { send } = await form(set);
    await send({ age: '30', recordings: false });
    set.state.on = false;
    await assert.rejects(send({ age: '30', recordings: false }), /is off/);
    await settle();
    assert.deepEqual(set.trashed, []);
    await set.stop();
  });
});
