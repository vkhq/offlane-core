import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';

import {
  type EmitFiles,
  FileSearch,
  fileItem,
  type FileSearchOptions,
  isListed,
  MAX_FILES,
  mdfindArgs,
  NulSplitter,
  parseFileQuery,
  parseRecord,
  searchFiles,
  SPOTLIGHT_OFF,
} from '../../main/launcher/service/providers/files';
import type { ResultsChunk } from '../../shared/launcher/types';

const home = '/Users/me';
const now = Date.UTC(2026, 10, 30);

const record = (
  filePath: string,
  date = '(null)',
  type = 'public.plain-text',
) =>
  `${filePath}   kMDItemFSContentChangeDate = ${date}   kMDItemContentType = ${type}\0`;

/** Stands in for mdfind: prints `out`, then stays up for `lingerMs`. */
const printing =
  (out: string, lingerMs = 0): FileSearchOptions['spawn'] =>
  () =>
    spawn(
      process.execPath,
      [
        '-e',
        `process.stdout.write(Buffer.from('${Buffer.from(out).toString('base64')}', 'base64'));setTimeout(() => {}, ${lingerMs})`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

const options = (
  out: string,
  extra: FileSearchOptions = {},
): FileSearchOptions => ({
  home,
  now: () => now,
  debounceMs: 0,
  spawn: printing(out),
  isOff: async () => false,
  ...extra,
});

/** Runs a search to its end: the titles of each answer, and the last note. */
async function collect(query: string, opts: FileSearchOptions) {
  const answers: { titles: string[]; done: boolean; note?: string }[] = [];
  const emit: EmitFiles = (files, done, note) =>
    answers.push({
      titles: files.map(({ scored }) => scored.item.title),
      done,
      note,
    });
  await searchFiles(query, new AbortController().signal, emit, opts);
  return answers;
}

describe('NulSplitter', () => {
  test('joins records split anywhere, even inside a character', () => {
    const bytes = Buffer.from(
      '/a/one.txt\0/a/résumé ✓.pdf\0/a/line\nbreak\0/a/last',
    );
    for (let size = 1; size <= bytes.length; size++) {
      const splitter = new NulSplitter();
      const parts: string[] = [];
      for (let i = 0; i < bytes.length; i += size) {
        parts.push(...splitter.push(bytes.subarray(i, i + size)));
      }
      // The last has no NUL yet, so isn't given.
      assert.deepEqual(parts, [
        '/a/one.txt',
        '/a/résumé ✓.pdf',
        '/a/line\nbreak',
      ]);
    }
  });
});

describe('parseFileQuery', () => {
  const name = (query: string) => parseFileQuery(query, home)?.name ?? null;

  test('a leading dash never reaches mdfind, which would take it as an option', () => {
    assert.equal(name('-onlyin'), 'onlyin');
    assert.equal(name(' -live'), 'live');
    assert.equal(name('--count x'), 'count x');
    for (const query of ['-onlyin', '-0', '- -s foo', 'a"b', '$(rm -rf ~)']) {
      const found = name(query);
      if (found) assert.ok(!found.startsWith('-') && !found.startsWith(' '));
    }
  });

  test('odd characters stay in one argument', () => {
    const odd = 'a"b; rm -rf ~ $(x) -onlyin /';
    assert.equal(name(odd), odd);
    const args = mdfindArgs(odd, home);
    assert.equal(args[args.indexOf('-name') + 1], odd);
    assert.equal(args.filter((arg) => arg === '-onlyin').length, 1);
  });

  test('too short, or with no letter or digit: not searched', () => {
    for (const query of [
      '',
      'a',
      ' a ',
      '"',
      '""',
      '__',
      '*',
      '-',
      '-a',
      '..',
    ]) {
      assert.equal(name(query), null, JSON.stringify(query));
    }
    assert.equal(name('né'), 'né');
  });

  test('~/Library is searched only when the query begins with it', () => {
    assert.deepEqual(parseFileQuery('~/Library/prefs', home), {
      name: 'prefs',
      dir: '/Users/me/Library',
      library: true,
    });
    assert.deepEqual(parseFileQuery('prefs', home), {
      name: 'prefs',
      dir: home,
      library: false,
    });
    assert.equal(name('~/Library'), null);
    assert.equal(parseFileQuery('~/Librarything', home)?.library, false);
  });
});

describe('records', () => {
  test('path, date and type', () => {
    assert.deepEqual(
      parseRecord(
        record(
          '/Users/me/a.pdf',
          '2026-11-29 19:27:26 +0000',
          'com.adobe.pdf',
        ).slice(0, -1),
      ),
      {
        path: '/Users/me/a.pdf',
        mtime: Date.UTC(2026, 10, 29, 19, 27, 26),
        folder: false,
      },
    );
    assert.deepEqual(
      parseRecord(
        record('/Users/me/Trip\n1', '(null)', 'public.folder').slice(0, -1),
      ),
      {
        path: '/Users/me/Trip\n1',
        mtime: null,
        folder: true,
      },
    );
    assert.equal(parseRecord('rubbish'), null);
  });

  test('a .ts isn’t taken for video by its name', () => {
    const item = { path: '/Users/me/a.ts', mtime: 1, folder: false };
    assert.equal(fileItem(item, home).kind, 'file');
  });

  test('a row shows the name and its folder, with ~ for home', () => {
    assert.deepEqual(
      fileItem(
        { path: '/Users/me/Movies/trip.mov', mtime: 1, folder: false },
        home,
      ),
      {
        id: 'file:/Users/me/Movies/trip.mov',
        source: 'file',
        title: 'trip.mov',
        subtitle: '~/Movies',
        kind: 'video',
        actions: [
          'open',
          'reveal',
          'quick-look',
          'copy-file',
          'copy-path',
          'copy-name',
          'trash',
        ],
      },
    );
    assert.equal(
      fileItem({ path: '/Users/me/a', mtime: 1, folder: true }, home).subtitle,
      '~',
    );
    // Another home that only starts the same isn't ~.
    assert.equal(
      fileItem({ path: '/Users/mean/a', mtime: 1, folder: false }, home)
        .subtitle,
      '/Users/mean',
    );
  });

  test('isListed', () => {
    for (const bad of [
      '/Users/me/Library/Caches/x',
      '/Users/me/p/node_modules/x/index.js',
      '/Users/me/.Trash/x',
      '/Users/me/Applications/X.app',
      '/Users/me/Applications/X.app/Contents/x',
    ]) {
      assert.ok(!isListed(bad, home, false), bad);
    }
    assert.ok(isListed('/Users/me/Documents/x', home, false));
    assert.ok(isListed('/Users/me/Library/Caches/x', home, true));
  });
});

describe('searchFiles', () => {
  test('best name first, and of equal names the one changed lately', async () => {
    const answers = await collect(
      'report',
      options(
        record('/Users/me/old/report.txt', '2020-01-01 00:00:00 +0000') +
          record('/Users/me/my-report-final.txt', '2020-01-01 00:00:00 +0000') +
          record('/Users/me/new/report.pdf', '2026-11-29 00:00:00 +0000') +
          record('/Users/me/Library/report.txt'),
      ),
    );
    assert.deepEqual(answers.at(-1), {
      titles: ['report.pdf', 'report.txt', 'my-report-final.txt'],
      done: true,
      note: undefined,
    });
  });

  test(`reads past ${MAX_FILES} for the best ${MAX_FILES}`, async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      record(`/Users/me/a-report-${i}.txt`),
    ).join('');
    const answers = await collect(
      'report',
      options(
        many + record('/Users/me/report.txt', '2026-11-29 00:00:00 +0000'),
      ),
    );
    const last = answers.at(-1);
    assert.equal(last?.titles.length, MAX_FILES);
    assert.equal(last?.titles[0], 'report.txt');
  });

  test('sends the first 8 without waiting for the end', async () => {
    const eight = Array.from({ length: 8 }, (_, i) =>
      record(`/Users/me/report-${i}.txt`),
    ).join('');
    const controller = new AbortController();
    const first = await new Promise<boolean>((resolve) => {
      void searchFiles(
        'report',
        controller.signal,
        (_files, done) => resolve(done),
        options('', { spawn: printing(eight, 30_000) }),
      );
    });
    controller.abort();
    assert.equal(first, false);
  });

  test('aborting kills mdfind, and nothing more is sent', async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const controller = new AbortController();
    let sent = 0;
    const running = searchFiles(
      'report',
      controller.signal,
      () => (sent += 1),
      options('', { spawn: () => child }),
    );
    setTimeout(() => controller.abort(), 30);
    await running;
    assert.equal(child.signalCode, 'SIGTERM');
    assert.equal(sent, 0);
  });

  test('a query abandoned while still typing never starts mdfind', async () => {
    const controller = new AbortController();
    let started = false;
    const running = searchFiles('report', controller.signal, () => {}, {
      home,
      debounceMs: 20,
      spawn: () => {
        started = true;
        throw new Error('started');
      },
    });
    controller.abort();
    await running;
    assert.equal(started, false);
  });

  test('a note only when nothing was found and Spotlight is off', async () => {
    const isOff = async () => true;
    assert.equal(
      (await collect('report', options('', { isOff }))).at(-1)?.note,
      SPOTLIGHT_OFF,
    );
    assert.equal(
      (
        await collect('report', options(record('/Users/me/report'), { isOff }))
      ).at(-1)?.note,
      undefined,
    );
  });

  test('mdfind missing ends the search, empty', async () => {
    const answers = await collect(
      'report',
      options('', {
        spawn: () => spawn('/nonexistent/mdfind', [], { stdio: 'pipe' }),
      }),
    );
    assert.deepEqual(answers, [{ titles: [], done: true, note: undefined }]);
  });
});

describe('FileSearch', () => {
  test('the files it sent are known, with their paths, until cleared', async () => {
    const chunk = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch(
        (sent) => {
          if (!sent.done) return;
          const id = 'file:/Users/me/report.txt';
          assert.equal(search.lookup(id)?.path, '/Users/me/report.txt');
          search.clear();
          assert.equal(search.has(id), false);
          resolve(sent);
        },
        options(record('/Users/me/report.txt')),
      );
      search.search({ requestId: 4, query: 'report' });
    });
    assert.equal(chunk.requestId, 4);
    assert.equal(chunk.source, 'file');
  });

  test('one moved to the Trash is neither known nor listed again', async () => {
    const id = 'file:/Users/me/report.txt';
    const counts = await new Promise<number[]>((resolve) => {
      const seen: number[] = [];
      const search = new FileSearch(
        (chunk) => {
          if (!chunk.done) return;
          seen.push(chunk.items.length);
          if (seen.length === 2) return resolve(seen);
          search.forget('/Users/me/report.txt');
          assert.equal(search.has(id), false);
          search.search({ requestId: 2, query: 'report' });
        },
        options(record('/Users/me/report.txt')),
      );
      search.search({ requestId: 1, query: 'report' });
    });
    assert.deepEqual(counts, [1, 0]);
  });

  test('a new query ends the one before', async () => {
    const ids = new Set<number>();
    await new Promise<void>((resolve) => {
      const search = new FileSearch(
        (chunk) => {
          ids.add(chunk.requestId);
          if (chunk.done) resolve();
        },
        options(record('/Users/me/report.txt')),
      );
      search.search({ requestId: 1, query: 'repo' });
      search.search({ requestId: 2, query: 'report' });
    });
    assert.deepEqual([...ids], [2]);
  });
});

describe('a tool picked first', () => {
  test('only files of its kinds are listed or known; never a folder', async () => {
    const out = [
      record('/Users/me/clip.mov'),
      record('/Users/me/clip.ts'),
      record('/Users/me/clip.mp3'),
      record('/Users/me/clips', '(null)', 'public.folder'),
    ].join('');
    const chunk = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch((sent) => {
        if (!sent.done) return;
        assert.equal(search.has('file:/Users/me/clip.mp3'), false);
        resolve(sent);
      }, options(out));
      search.search({ requestId: 1, query: 'clip', kinds: ['video'] });
    });
    // A ".ts" can't be told a video by its name: it isn't offered.
    assert.deepEqual(
      chunk.items.map(({ item }) => item.title),
      ['clip.mov'],
    );
  });
});
