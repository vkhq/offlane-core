// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Described } from '../../src/launcher/facts';
import { Confirm, CONFIRM_MS } from '../../shared/launcher/confirm';
import type { QuickStart } from '../../src/launcher/features/quickrun';
import { Held } from '../../src/launcher/held';
import { type HeldRunDeps, runHeldRow } from '../../src/launcher/heldRun';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import type { HeldState } from '../../shared/launcher/held';
import { heldRows, NEVER_RUN } from '../../shared/launcher/heldRows';
import type { Launch, Values } from '../../shared/launcher/launch';
import { scannedWords } from '../../tools/documents/convert-pdf/words';

const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
  { id: 'trim-video', name: 'Trim Video', accepts: ['video'], oneFile: true },
  { id: 'compress-images', name: 'Compress Images', accepts: ['image'] },
];
const launches = new Map<string, Launch>([
  [
    'compress-video',
    {
      kind: 'instant',
      action: 'Compress',
      words: { doing: 'Compressing', done: 'Compressed' },
    },
  ],
  [
    'compress-images',
    {
      kind: 'instant',
      action: 'Compress',
      words: { doing: 'Compressing', done: 'Compressed' },
    },
  ],
  [
    'convert-audio',
    {
      kind: 'choice',
      action: 'Convert',
      words: { doing: 'Converting', done: 'Converted' },
      choices: ['MP3', 'WAV'].map((format) => ({
        id: format.toLowerCase(),
        title: `Convert to ${format}`,
        values: { format },
      })),
    },
  ],
  ['trim-video', { kind: 'editor', action: 'Trim' }],
]);
const toolsFor = (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0);

/** A Held with these files, and the deps a row is run with, noting what
 *  was asked of each. */
function setup(
  paths: string[],
  {
    gone = [] as string[],
    fails = null as string | null,
    slowStat = false,
    bytes = 1000,
  } = {},
) {
  let now = 0;
  const confirm = new Confirm(() => now);
  const pushed: (HeldState | null)[] = [];
  let tell: ((found: Described) => void) | undefined;
  let next = 0;
  let release: (() => void) | undefined;
  const held = new Held({
    toolsFor,
    launchOf: (id) => launches.get(id),
    push: (state) => pushed.push(state),
    newId: () => `h${++next}`,
    look: (_files, _signal, told) => {
      tell = told;
    },
    stat: async (file) => {
      if (slowStat) await new Promise<void>((resolve) => (release = resolve));
      if (gone.includes(file)) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
    },
  });
  held.hold(paths, 'drop');
  const started: QuickStart[] = [];
  const opened: { tool: string; paths: readonly string[]; values?: Values }[] =
    [];
  const learnt: unknown[][] = [];
  const workers: (() => void)[] = [];
  let dropped = 0;
  const deps: HeldRunDeps = {
    held,
    quickRuns: {
      can: (id) => launches.get(id)?.kind !== 'editor',
      start: (start, then) => {
        if (fails) throw new Error(fails);
        started.push(start);
        if (then?.worked) workers.push(then.worked);
        return `run${started.length}`;
      },
      valuesFor: ({ choice }) => ({ format: choice ?? 'default', quality: 60 }),
    },
    finder: { drop: () => void (dropped += 1) },
    store: { recordKind: (...args) => void learnt.push(args) },
    launches,
    toolsFor,
    openInTool: async (tool, files, _kinds, { values }) => {
      opened.push({ tool: tool.id, paths: files, values });
      return { kind: 'done', hide: true };
    },
    fileAction: async () => ({ kind: 'done', hide: true }),
    linkAction: async () => ({ kind: 'done', hide: true }),
    privacy: async () => ({ kind: 'done', hide: true }),
    confirm,
    sizeOf: async (files) => files.length * bytes,
  };
  const row = (title: string) => {
    const found = held.state()?.rows.find((one) => one.title === title);
    assert.ok(found, title);
    return found.id;
  };
  return {
    held,
    deps,
    row,
    started,
    opened,
    learnt,
    /** Each run started has ended, and worked. */
    worked: () => workers.forEach((worked) => worked()),
    pushed,
    dropped: () => dropped,
    tell: (found: Described) => tell?.(found),
    finishStat: () => release?.(),
    wait: (ms: number) => void (now += ms),
  };
}

describe('↵ on a row that runs', () => {
  test('asks for its tool by the files’ names, as well as their kinds', async () => {
    const { deps, row } = setup(['/v/a.mov', '/v/b.mov']);
    const asked: (readonly string[])[] = [];
    const id = row('Compress Video');
    await runHeldRow(id, 'do', {
      ...deps,
      toolsFor: (kinds, names) => {
        asked.push(names);
        return toolsFor(kinds);
      },
    });
    assert.deepEqual(asked, [['a.mov', 'b.mov']]);
  });

  test('runs it once, on the files held, and lets them go', async () => {
    const { deps, row, started, learnt, held, dropped, worked } = setup([
      '/v/a.mov',
      '/v/b.mov',
    ]);
    const id = row('Compress Video');
    const result = await runHeldRow(id, 'do', deps);
    assert.deepEqual(result, { kind: 'done', hide: false, job: 'run1' });
    assert.deepEqual(started, [
      {
        toolId: 'compress-video',
        choice: undefined,
        paths: ['/v/a.mov', '/v/b.mov'],
        facts: undefined,
        label: '2 videos',
      },
    ]);
    // Learnt for videos only once it has worked: a refused run isn't a use.
    assert.deepEqual(learnt, []);
    worked();
    assert.deepEqual(learnt, [['video', 'compress-video', undefined]]);
    // Let go: nothing it offered can be run again.
    assert.equal(held.state(), null);
    assert.equal(dropped(), 1);
    await assert.rejects(runHeldRow(id, 'do', deps), /isn’t offered/);
    assert.equal(started.length, 1);
  });

  test('⌘K can save the other way, this once', async () => {
    const { deps, row, started } = setup(['/v/a.mov']);
    await runHeldRow(row('Compress Video'), 'save-elsewhere', {
      ...deps,
      elsewhere: 'beside',
    });
    assert.equal(started[0]?.place, 'beside');
    const plain = setup(['/v/b.mov']);
    await runHeldRow(plain.row('Compress Video'), 'do', plain.deps);
    assert.equal('place' in (plain.started[0] ?? {}), false);
  });

  test('a choice runs with its own choice, and one file’s facts', async () => {
    const { deps, row, started, tell } = setup(['/m/song.wav']);
    tell({
      facts: [
        { name: 'song.wav', ext: 'wav', kind: 'audio', count: 1, duration: 3 },
      ],
    });
    await runHeldRow(row('Convert to MP3'), 'do', deps);
    assert.equal(started[0].choice, 'mp3');
    assert.equal(started[0].facts?.duration, 3);
    assert.equal(started[0].label, 'song.wav');
  });

  test('one that can’t start says why, and the files stay held', async () => {
    const { deps, row, held } = setup(['/v/a.mov'], {
      fails: 'Can’t read a.mov.',
    });
    const before = held.state();
    await assert.rejects(
      runHeldRow(row('Compress Video'), 'do', deps),
      /Can’t read a.mov/,
    );
    assert.equal(held.state(), before);
    assert.deepEqual(held.paths(), ['/v/a.mov']);
  });

  test('a file gone is said first, and nothing runs until ↵ again', async () => {
    const { deps, row, started, held } = setup(['/v/a.mov', '/v/b.mov'], {
      gone: ['/v/b.mov'],
    });
    const result = await runHeldRow(row('Compress Video'), 'do', deps);
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'Couldn’t find b.mov',
    });
    assert.deepEqual(started, []);
    assert.deepEqual(held.paths(), ['/v/a.mov']);
  });

  test('pressed twice before the first is done, it runs once', async () => {
    const { deps, row, started, finishStat } = setup(['/v/a.mov'], {
      slowStat: true,
    });
    const id = row('Compress Video');
    const first = runHeldRow(id, 'do', deps);
    const second = runHeldRow(id, 'do', deps);
    await assert.rejects(second, /isn’t offered/);
    finishStat();
    await first;
    assert.equal(started.length, 1);
  });

  test('a row of an earlier hold, or never handed out, is refused', async () => {
    const { deps, row, held, started } = setup(['/v/a.mov']);
    const old = row('Compress Video');
    held.hold(['/v/b.mov'], 'drop');
    for (const id of [old, 'held:h2:compress-video:x', 'held:h2:rm-rf', '']) {
      await assert.rejects(runHeldRow(id, 'do', deps), /isn’t offered/, id);
    }
    assert.equal(started.length, 0);
  });
});

describe('⌘↵, and rows that open', () => {
  test('⌘↵ opens the tool with the files and the values a run would use', async () => {
    const { deps, row, started, opened, held } = setup(['/m/song.wav']);
    await runHeldRow(row('Convert to WAV'), 'adjust', deps);
    assert.deepEqual(started, []);
    assert.deepEqual(opened, [
      {
        tool: 'convert-audio',
        paths: ['/m/song.wav'],
        values: { format: 'wav', quality: 60 },
      },
    ]);
    // Used: what is held goes once the panel hides.
    held.suspend();
    assert.equal(held.state(), null);
  });

  test('an editor opens as it is, with nothing run', async () => {
    const { deps, row, started, opened } = setup(['/v/a.mov']);
    await runHeldRow(row('Trim Video'), 'do', deps);
    assert.deepEqual(started, []);
    assert.deepEqual(opened, [
      { tool: 'trim-video', paths: ['/v/a.mov'], values: undefined },
    ]);
  });

  test('⌘↵ on a row refused for the files says why, and opens nothing', async () => {
    const { deps, held, started, opened } = setup(['/v/a.mov']);
    const state = held.state();
    assert.ok(state);
    const dimmed = state.rows.find(({ toolId }) => toolId === 'compress-video');
    assert.ok(dimmed);
    Object.assign(dimmed, {
      blocked: { reason: 'HEVC video can’t be converted yet' },
    });
    const result = await runHeldRow(dimmed.id, 'adjust', deps);
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'HEVC video can’t be converted yet',
      slow: true,
      whole: true,
    });
    assert.deepEqual([started, opened], [[], []]);
  });

  test('a dimmed row only says why on ↵', async () => {
    const { deps, held, started, opened, learnt } = setup(['/v/a.mov']);
    const state = held.state();
    assert.ok(state);
    const dimmed = state.rows.find(({ toolId }) => toolId === 'compress-video');
    assert.ok(dimmed);
    // As when what is learnt of the file dims it.
    Object.assign(dimmed, {
      blocked: { reason: 'HEVC video can’t be converted yet' },
    });
    const result = await runHeldRow(dimmed.id, 'do', deps);
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'HEVC video can’t be converted yet',
      slow: true,
      whole: true,
    });
    assert.deepEqual([started, opened], [[], []]);
    // Refused, it is no use of the tool.
    assert.deepEqual(learnt, []);
  });

  test('says the whole of a long reason, to be shown uncut', async () => {
    const { deps, held } = setup(['/v/a.mov']);
    const state = held.state();
    assert.ok(state);
    const dimmed = state.rows.find(({ toolId }) => toolId === 'compress-video');
    assert.ok(dimmed);
    const reason = scannedWords('Lease.pdf');
    Object.assign(dimmed, { blocked: { reason } });
    const result = await runHeldRow(dimmed.id, 'do', deps);
    assert.ok(result.kind === 'done');
    assert.equal(result.toast, reason);
    assert.ok(result.toast?.endsWith('then convert that.'));
    assert.equal(result.whole, true);
  });
});

describe('several kinds', () => {
  test('a row for one kind runs on those files alone', async () => {
    const { deps, row, started } = setup(['/x/a.mov', '/x/p.png', '/x/b.mov']);
    await runHeldRow(row('Compress the 2 videos'), 'do', deps);
    assert.deepEqual(started[0].paths, ['/x/a.mov', '/x/b.mov']);
    assert.equal(started[0].label, '2 videos');
  });
});

test('what changes the files themselves, or asks a secret, never runs on ↵', () => {
  assert.deepEqual(NEVER_RUN, [
    'batch-rename',
    'add-password',
    'remove-password',
    'sign-pdf',
  ]);
  const rows = heldRows({
    holdId: 'h1',
    kind: 'file',
    count: 1,
    tools: [{ id: 'batch-rename', name: 'Batch Rename', accepts: ['file'] }],
    launchOf: () => ({
      kind: 'instant',
      action: 'Rename',
      words: { doing: 'Renaming', done: 'Renamed' },
    }),
  });
  assert.deepEqual(
    rows.map(({ does }) => does),
    ['open'],
  );
});

describe('a heavy run asks first', () => {
  const many = (count: number, ext = 'mov') =>
    Array.from({ length: count }, (_, at) => `/v/clip ${at}.${ext}`);

  test('twenty files run at once; twenty-one ask, then run on ↵ again', async () => {
    const twenty = setup(many(20));
    await runHeldRow(twenty.row('Compress Video'), 'do', twenty.deps);
    assert.equal(twenty.started.length, 1);

    const more = setup(many(21));
    const id = more.row('Compress Video');
    assert.deepEqual(await runHeldRow(id, 'do', more.deps), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Compress 21 videos, 21 KB? ↵ again',
    });
    assert.equal(more.started.length, 0);
    assert.deepEqual(more.held.paths(), many(21));
    await runHeldRow(id, 'do', more.deps);
    assert.equal(more.started.length, 1);
  });

  test('by the sizes read in main: one file over 10 GB asks', async () => {
    const big = setup(['/v/film.mov'], { bytes: 18_000_000_000 });
    const result = await runHeldRow(big.row('Compress Video'), 'do', big.deps);
    assert.equal(
      result.kind === 'done' && result.toast,
      'Compress 1 video, 18 GB? ↵ again',
    );
    assert.equal(big.started.length, 0);
  });

  test('a choice says what it will do', async () => {
    const songs = setup(many(25, 'wav'));
    const result = await runHeldRow(
      songs.row('Convert to MP3'),
      'do',
      songs.deps,
    );
    assert.equal(
      result.kind === 'done' && result.toast,
      'Convert 25 audio files to MP3, 25 KB? ↵ again',
    );
  });

  test('the second ↵ is for the same row, and soon', async () => {
    const songs = setup(many(25, 'wav'));
    const mp3 = songs.row('Convert to MP3');
    const wav = songs.row('Convert to WAV');
    await runHeldRow(mp3, 'do', songs.deps);
    // Another row asks for itself.
    const other = await runHeldRow(wav, 'do', songs.deps);
    assert.equal(other.kind === 'done' && other.confirm, true);
    // Too late: asked again.
    songs.wait(CONFIRM_MS + 1);
    const late = await runHeldRow(wav, 'do', songs.deps);
    assert.equal(late.kind === 'done' && late.confirm, true);
    assert.equal(songs.started.length, 0);
    await runHeldRow(wav, 'do', songs.deps);
    assert.deepEqual(
      songs.started.map(({ choice }) => choice),
      ['wav'],
    );
  });
});

test('nothing shown to the page, learnt or run names a path', async () => {
  /** Every string in what was pushed, but a picture. */
  const strings = (value: unknown): string[] =>
    typeof value === 'string'
      ? value.startsWith('data:')
        ? []
        : [value]
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];
  const { deps, row, pushed, learnt, tell } = setup([
    '/Users/me/Movies/a.mov',
    '/Users/me/Pictures/p.png',
    '/Users/me/Movies/b.mov',
  ]);
  tell({
    details: '2 files',
    facts: [
      {
        name: 'a.mov',
        ext: 'mov',
        kind: 'video',
        count: 1,
        width: 1280,
        height: 720,
      },
    ],
    thumbnail: 'data:image/jpeg;base64,/9j/',
  });
  await runHeldRow(row('Compress the 2 videos'), 'do', deps);
  assert.ok(pushed.length > 2);
  for (const text of strings(pushed)) assert.ok(!text.includes('/'), text);
  for (const text of strings(learnt)) assert.ok(!text.includes('/'), text);
});
