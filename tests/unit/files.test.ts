// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type EmitFiles,
  type FileIndexSource,
  FileSearch,
  fileItem,
  type FileSearchOptions,
  isListed,
  MAX_FILES,
  NulSplitter,
  parseFileQuery,
  parseRecord,
  searchFiles,
} from '../../src/launcher/providers/files';
import { RecentFiles } from '../../src/launcher/providers/recent';
import { CAPPED_NOTE } from '../../shared/launcher/fileIndex';
import { type FileCandidate, foldName } from '../../shared/launcher/fileRank';
import type { ResultsChunk } from '../../shared/launcher/types';

const home = '/Users/me';
const now = Date.UTC(2026, 10, 30);
const DAY = 86_400_000;

const record = (
  filePath: string,
  date = '(null)',
  type = 'public.plain-text',
) =>
  `${filePath}   kMDItemFSContentChangeDate = ${date}   kMDItemContentType = ${type}\0`;

/** A file as the index lists it; a path ending in "/" is a folder. */
function listed(filePath: string, mtime: number | null = null): FileCandidate {
  const folder = filePath.endsWith('/');
  const full = folder ? filePath.slice(0, -1) : filePath;
  const name = full.slice(full.lastIndexOf('/') + 1);
  return {
    path: full,
    name,
    key: foldName(name),
    dir: full.slice(0, full.lastIndexOf('/')) || '/',
    folder,
    mtime,
  };
}

/** An index that lists `files`: every one a candidate for any search, as
 *  the index's own search may find more than every word asks. Each place
 *  it was asked to look inside is kept. */
function fakeIndex(
  files: FileCandidate[],
  { capped = false, note }: { capped?: boolean; note?: string } = {},
) {
  const asked: (string | null)[] = [];
  const index: FileIndexSource = {
    search: (_text, within) => {
      asked.push(within);
      return {
        found: files.filter(
          (file) =>
            within === null ||
            file.dir === within ||
            file.dir.startsWith(`${within}/`),
        ),
        capped,
      };
    },
    newest: (limit, within) => {
      asked.push(within);
      return files
        .filter((file) => !file.folder && file.mtime !== null)
        .filter((file) => within === null || file.path.startsWith(`${within}/`))
        .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
        .slice(0, limit);
    },
    note: (wasCapped) => note ?? (wasCapped ? CAPPED_NOTE : undefined),
  };
  return { index, asked };
}

/** Options for a search of `files`; mdfind is never started for names. */
const options = (
  files: FileCandidate[],
  extra: FileSearchOptions = {},
): FileSearchOptions => ({
  home,
  now: () => now,
  index: fakeIndex(files).index,
  spawn: () => {
    throw new Error('Spotlight was asked');
  },
  ...extra,
});

/** Runs a search to its end: the titles of each answer, and the note. */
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

/** The last answer a FileSearch sends for a query typed after "f ". */
const inFilesView = (query: string, opts: FileSearchOptions) =>
  new Promise<ResultsChunk>((resolve) => {
    const search = new FileSearch((chunk) => {
      if (chunk.done) resolve(chunk);
    }, opts);
    search.search({ requestId: 1, query }, true);
  });

const titles = (chunk: ResultsChunk) =>
  chunk.items.map(({ item }) => item.title);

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

  test('leading dashes, slashes and spaces are dropped', () => {
    assert.equal(name('-onlyin'), 'onlyin');
    assert.equal(name(' -live'), 'live');
    assert.equal(name('--count x'), 'count x');
    assert.equal(name('/tax'), 'tax');
  });

  test('odd characters are kept as typed', () => {
    const odd = 'a"b; rm -rf ~ $(x) NEAR(x*';
    assert.equal(name(odd), odd);
  });

  test('with no letter or digit: not searched; one letter is', () => {
    for (const query of ['', '"', '""', '__', '*', '-', '..', 'a\0b']) {
      assert.equal(name(query), null, JSON.stringify(query));
    }
    assert.equal(name('a'), 'a');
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

describe('searchFiles, from the index only', () => {
  test('best name first, then the one changed lately; answered once, whole', async () => {
    const answers = await collect(
      'report',
      options([
        listed('/Users/me/old/report.txt', Date.UTC(2020, 0, 1)),
        listed('/Users/me/my-report-final.txt', Date.UTC(2020, 0, 1)),
        listed('/Users/me/new/report.pdf', Date.UTC(2026, 10, 29)),
        listed('/Users/me/Library/report.txt'),
        listed('/Users/me/Reports/notes.txt'),
      ]),
    );
    assert.deepEqual(answers, [
      {
        titles: ['report.pdf', 'report.txt', 'my-report-final.txt'],
        done: true,
        note: undefined,
      },
    ]);
  });

  test(`ranks every candidate for the best ${MAX_FILES}`, async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      listed(`/Users/me/a-report-${i}.txt`, i),
    );
    const answers = await collect(
      'report',
      options([...many, listed('/Users/me/report.txt', 1)]),
    );
    const last = answers.at(-1);
    assert.equal(last?.titles.length, MAX_FILES);
    assert.equal(last?.titles[0], 'report.txt');
  });

  test('Spotlight is never asked for names', async () => {
    let spotlight = 0;
    await collect(
      'report',
      options([listed('/Users/me/report.txt')], {
        spawn: () => {
          spotlight += 1;
          throw new Error('asked');
        },
      }),
    );
    assert.equal(spotlight, 0);
  });

  test('without an index nothing is found, and nothing else is asked', async () => {
    const answers = await collect('report', {
      home,
      spawn: () => {
        throw new Error('asked');
      },
    });
    assert.deepEqual(answers, [{ titles: [], done: true, note: undefined }]);
  });

  test('the index’s line goes with the answer: so far, or too many', async () => {
    const files = [listed('/Users/me/report.txt')];
    const sofar = fakeIndex(files, { note: 'Listing your files… 12 so far' });
    assert.equal(
      (await collect('report', options(files, { index: sofar.index }))).at(-1)
        ?.note,
      'Listing your files… 12 so far',
    );
    const many = fakeIndex(files, { capped: true });
    assert.equal(
      (await collect('report', options(files, { index: many.index }))).at(-1)
        ?.note,
      CAPPED_NOTE,
    );
  });

  test('aborted before it answers, nothing is sent', async () => {
    const controller = new AbortController();
    controller.abort();
    let sent = 0;
    await searchFiles(
      'report',
      controller.signal,
      () => (sent += 1),
      options([listed('/Users/me/report.txt')]),
    );
    assert.equal(sent, 0);
  });

  test('ended after the index is read, it ranks nothing', async () => {
    const controller = new AbortController();
    const files = Array.from({ length: 2000 }, (_, i) =>
      listed(`/Users/me/report ${i}.txt`),
    );
    const { index } = fakeIndex(files);
    let ranked = 0;
    const counting: FileIndexSource = {
      ...index,
      search: (text, within) => {
        const found = index.search(text, within);
        // Ended as the next key comes, in the turn after the read.
        setImmediate(() => controller.abort());
        return {
          ...found,
          found: found.found.map((file) => ({
            ...file,
            get key() {
              ranked += 1;
              return file.key;
            },
          })),
        };
      },
    };
    let sent = 0;
    await searchFiles(
      'report',
      controller.signal,
      () => (sent += 1),
      options(files, { index: counting }),
    );
    assert.equal(sent, 0);
    assert.equal(ranked, 0);
  });

  test('ended part way through ranking, it stops there and sends nothing', async () => {
    const controller = new AbortController();
    const files = Array.from({ length: 4000 }, (_, i) =>
      listed(`/Users/me/report ${i}.txt`),
    );
    let ranked = 0;
    const counting: FileIndexSource = {
      ...fakeIndex(files).index,
      search: () => ({
        found: files.map((file) => ({
          ...file,
          get key() {
            ranked += 1;
            // Ended as the next key comes, while the first few hundred
            // are ranked.
            if (ranked === 10) setImmediate(() => controller.abort());
            return file.key;
          },
        })),
        capped: false,
      }),
    };
    let sent = 0;
    await searchFiles(
      'report',
      controller.signal,
      () => (sent += 1),
      options(files, { index: counting }),
    );
    assert.equal(sent, 0);
    assert.ok(ranked > 0 && ranked < files.length, `${ranked} ranked`);
  });

  test('ended part way through the filters, it stops there and sends nothing', async () => {
    const controller = new AbortController();
    // Every one is ranked, and every one is then filtered out (only
    // folders were asked for), so the filters see them all unless stopped.
    const files = Array.from({ length: 3000 }, (_, i) =>
      listed(`/Users/me/report ${i}.txt`),
    );
    let filtered = 0;
    let sent = 0;
    await searchFiles(
      'report',
      controller.signal,
      () => (sent += 1),
      options(files, {
        filters: { kind: 'folder' },
        // Asked once for each file the filters look at.
        now: () => {
          filtered += 1;
          if (filtered === 10) setImmediate(() => controller.abort());
          return now;
        },
      }),
    );
    assert.equal(sent, 0);
    assert.ok(filtered < files.length, `${filtered} filtered`);
  });

  test('it is asked inside a folder only where the search is', async () => {
    const { index, asked } = fakeIndex([]);
    await collect('plan', options([], { index }));
    await collect('~/Library plan', options([], { index }));
    assert.deepEqual(asked, [null, `${home}/Library`]);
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
        options([listed('/Users/me/report.txt')]),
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
        options([listed('/Users/me/report.txt')]),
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
        options([listed('/Users/me/report.txt')]),
      );
      search.search({ requestId: 1, query: 'repo' });
      search.search({ requestId: 2, query: 'report' });
    });
    assert.deepEqual([...ids], [2]);
  });

  test('one connection’s cancel never ends another connection’s search', async () => {
    const done = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch(
        (chunk) => chunk.done && resolve(chunk),
        options([listed('/Users/me/report.txt')]),
      );
      search.search({ requestId: 7, query: 'report' }, false, 'one');
      search.cancel('two');
    });
    assert.equal(done.requestId, 7);
    const sent: ResultsChunk[] = [];
    const search = new FileSearch(
      (chunk) => void sent.push(chunk),
      options([listed('/Users/me/report.txt')]),
    );
    search.search({ requestId: 8, query: 'report' }, false, 'one');
    search.cancel('one');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(sent, []);
  });

  test('the index’s line is shown only in the files view', async () => {
    const files = [listed('/Users/me/report.txt')];
    const { index } = fakeIndex(files, {
      note: 'Listing your files… 3 so far',
    });
    const outside = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch(
        (chunk) => chunk.done && resolve(chunk),
        options(files, { index }),
      );
      search.search({ requestId: 1, query: 'report', kinds: ['file'] });
    });
    assert.equal(outside.note, undefined);
    const inside = await inFilesView('report', options(files, { index }));
    assert.equal(inside.note, 'Listing your files… 3 so far');
  });
});

describe('a tool picked first', () => {
  test('only files of its kinds are listed or known; never a folder', async () => {
    const files = [
      listed('/Users/me/clip.mov'),
      listed('/Users/me/clip.ts'),
      listed('/Users/me/clip.mp3'),
      listed('/Users/me/clips/'),
    ];
    const chunk = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch((sent) => {
        if (!sent.done) return;
        assert.equal(search.has('file:/Users/me/clip.mp3'), false);
        resolve(sent);
      }, options(files));
      search.search({ requestId: 1, query: 'clip', kinds: ['video'] });
    });
    // A ".ts" can't be told a video by its name: it isn't offered.
    assert.deepEqual(
      chunk.items.map(({ item }) => item.title),
      ['clip.mov'],
    );
  });
});

describe('the ignore file and file search', () => {
  const files = [
    listed('/Users/me/Documents/report.txt'),
    listed('/Users/me/Private/report-secret.txt'),
    listed('/Users/me/Documents/report.log'),
  ];
  const ignore: FileSearchOptions['ignore'] = async () => (file) =>
    !file.path.includes('/Private/') && !file.path.endsWith('.log');

  test('what it names is left out of the files found by name', async () => {
    const answers = await collect('report', options(files, { ignore }));
    assert.deepEqual(answers.at(-1)?.titles, ['report.txt']);
  });

  test('one that can’t be read stops no search', async () => {
    const answers = await collect(
      'report',
      options(files, {
        ignore: async () => {
          throw new Error('EACCES');
        },
      }),
    );
    assert.equal(answers.at(-1)?.titles.length, 3);
  });

  test('a file it names is neither listed nor known to main', async () => {
    const chunk = await new Promise<{ sent: ResultsChunk; known: boolean }>(
      (resolve) => {
        const search = new FileSearch(
          (sent) => {
            if (!sent.done) return;
            resolve({
              sent,
              known: search.has('file:/Users/me/Private/report-secret.txt'),
            });
          },
          options(files, { ignore }),
        );
        search.search({ requestId: 1, query: 'report' });
      },
    );
    assert.deepEqual(titles(chunk.sent), ['report.txt']);
    assert.equal(chunk.known, false);
  });

  test('Just Now’s file is left out too', async () => {
    const dir = '/Users/me/Downloads';
    const at = new Date(now - 1000)
      .toISOString()
      .replace('T', ' ')
      .replace(/\..*/, ' +0000');
    const look = (keeps: boolean) =>
      new RecentFiles({
        on: () => true,
        dirs: async () => [dir],
        run: async () => Buffer.from(record(`${dir}/new.txt`, at).slice(0, -1)),
        ignore: async () => () => keeps,
        now: () => now,
      }).look();
    assert.equal((await look(true))?.title, 'Just now: new.txt');
    assert.equal(await look(false), null);
  });
});

describe('filters typed after "f "', () => {
  const files = [
    listed('/Users/me/Documents/tax 2026.pdf', now - 2 * DAY),
    listed('/Users/me/Documents/tax 2019.pdf', now - 900 * DAY),
    listed('/Users/me/Pictures/tax scan.png', now - 2 * DAY),
    listed('/Users/me/tax/', now - 2 * DAY),
  ];

  test('a kind and a date narrow what is found by name', async () => {
    assert.deepEqual(
      titles(await inFilesView('tax kind:pdf', options(files))),
      ['tax 2026.pdf', 'tax 2019.pdf'],
    );
    assert.deepEqual(
      titles(await inFilesView('tax kind:pdf date:week', options(files))),
      ['tax 2026.pdf'],
    );
    assert.deepEqual(
      titles(await inFilesView('tax kind:folder', options(files))),
      ['tax'],
    );
  });

  test('a folder is where the index looks, and the name goes alone', async () => {
    const { index, asked } = fakeIndex(files);
    const chunk = await inFilesView(
      'tax in:Documents',
      options(files, { index }),
    );
    assert.deepEqual(asked, ['/Users/me/Documents']);
    assert.deepEqual(titles(chunk), ['tax 2026.pdf', 'tax 2019.pdf']);
  });

  test('~/Library’s files are listed when the folder asked for is there', async () => {
    const inLibrary = [listed('/Users/me/Library/Fonts/tax.ttf')];
    assert.deepEqual(titles(await inFilesView('tax', options(inLibrary))), []);
    assert.deepEqual(
      titles(await inFilesView('tax in:~/Library/Fonts', options(inLibrary))),
      ['tax.ttf'],
    );
  });

  test('outside the files view the same words are only a name', async () => {
    const chunk = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch(
        (sent) => sent.done && resolve(sent),
        options(files),
      );
      search.search({ requestId: 1, query: 'tax kind:pdf', kinds: ['pdf'] });
    });
    assert.deepEqual(titles(chunk), []);
  });
});

describe('the files view with nothing typed', () => {
  const minutes = (ago: number) => now - ago * 60_000;
  const files = [
    listed('/Users/me/Documents/notes.txt', minutes(30)),
    listed('/Users/me/Documents/plan.pdf', minutes(5)),
    listed('/Users/me/Library/Caches/x.db', minutes(1)),
    listed('/Users/me/Documents/', minutes(1)),
    listed('/Users/me/Downloads/setup.dmg', minutes(10)),
    listed('/Users/me/Downloads/plan.pdf', minutes(60)),
  ];

  test('lists the index’s newest files, newest first, never a folder', async () => {
    const chunk = await inFilesView('', options(files));
    assert.deepEqual(titles(chunk), [
      'plan.pdf',
      'setup.dmg',
      'notes.txt',
      'plan.pdf',
    ]);
    assert.deepEqual(
      chunk.items.map(({ item }) => item.subtitle),
      ['~/Documents', '~/Downloads', '~/Documents', '~/Downloads'],
    );
    // Scored in that order, for a face that sorts by score.
    const scores = chunk.items.map(({ score }) => score);
    assert.deepEqual(
      scores,
      [...scores].sort((a, b) => b - a),
    );
  });

  test('its rows are known to main, as a search’s are', async () => {
    const known = await new Promise<boolean>((resolve) => {
      const search = new FileSearch((chunk) => {
        if (chunk.done)
          resolve(search.has('file:/Users/me/Downloads/setup.dmg'));
      }, options(files));
      search.search({ requestId: 1, query: '' }, true);
    });
    assert.equal(known, true);
  });

  test('filters and the ignore file narrow it', async () => {
    assert.deepEqual(titles(await inFilesView('kind:pdf', options(files))), [
      'plan.pdf',
      'plan.pdf',
    ]);
    assert.deepEqual(
      titles(
        await inFilesView(
          '',
          options(files, {
            ignore: async () => (file) => !file.path.endsWith('.pdf'),
          }),
        ),
      ),
      ['setup.dmg', 'notes.txt'],
    );
  });

  test('a folder asked for is where the index looks', async () => {
    const { index, asked } = fakeIndex(files);
    const chunk = await inFilesView('in:Documents', options(files, { index }));
    assert.deepEqual(asked, ['/Users/me/Documents']);
    assert.deepEqual(titles(chunk), ['plan.pdf', 'notes.txt']);
  });

  test('outside the files view nothing typed finds nothing, and asks nothing', async () => {
    const { index, asked } = fakeIndex(files);
    const chunk = await new Promise<ResultsChunk>((resolve) => {
      const search = new FileSearch(
        (sent) => sent.done && resolve(sent),
        options(files, { index }),
      );
      search.search({ requestId: 1, query: '' });
    });
    assert.deepEqual(chunk.items, []);
    assert.deepEqual(asked, []);
  });

  test('with no index, the view says how to turn it on', async () => {
    const chunk = await inFilesView(
      '',
      options([], {
        index: {
          ...fakeIndex([]).index,
          note: () => 'Turn on File Search in Settings › Launcher',
        },
      }),
    );
    assert.deepEqual(chunk.items, []);
    assert.equal(chunk.note, 'Turn on File Search in Settings › Launcher');
  });
});
