// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';

import { contentArgs } from '../../shared/launcher/fileFilters';
import type {
  ListView,
  ViewPatch,
  ViewSection,
} from '../../shared/launcher/views';
import {
  CONTENTS_PAGE,
  FileContents,
  MORE_CONTENTS_ID,
} from '../../src/launcher/providers/fileContents';
import {
  FileSearch,
  type FileSearchOptions,
} from '../../src/launcher/providers/files';
import { Views } from '../../src/launcher/views';

const home = '/Users/me';
const now = Date.UTC(2026, 10, 30);

const day = (ago: number) =>
  new Date(now - ago * 86_400_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\..*/, ' +0000');

const record = (filePath: string, ago = 0, type = 'public.plain-text') =>
  `${filePath}   kMDItemFSContentChangeDate = ${day(ago)}   kMDItemContentType = ${type}\0`;

/** The view with mdfind stood in for: it prints `out`, and each list of
 *  arguments it was started with is kept. */
function contents(out: string, extra: FileSearchOptions = {}) {
  const asked: string[][] = [];
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const options: FileSearchOptions = {
    home,
    now: () => now,
    debounceMs: 0,
    spawn: (args) => {
      asked.push(args);
      return spawn(
        process.execPath,
        [
          '-e',
          `process.stdout.write(Buffer.from('${Buffer.from(out).toString('base64')}', 'base64'))`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
    },
    ...extra,
  };
  const files = new FileSearch(() => {}, options);
  const view = new FileContents({ views, files, options });
  return { asked, patches, views, files, view };
}

const titles = (sections: ViewSection[]) =>
  sections.flatMap(({ items }) => items.map(({ title }) => title));

/** Opens the view; what searching it gives. */
function opened(out: string, extra?: FileSearchOptions) {
  const made = contents(out, extra);
  const pushed = made.view.open();
  assert.equal(pushed.kind, 'push');
  if (pushed.kind !== 'push') throw new Error('Not pushed');
  const search = (query: string, filter?: string) =>
    made.views.search(pushed.viewId, query, filter);
  return { ...made, pushed, search };
}

describe('Search File Contents', () => {
  test('opens as a list main searches, with a choice of kind, and empty', () => {
    const { pushed, asked } = opened('');
    const view = pushed.view as ListView;
    assert.equal(view.type, 'list');
    assert.equal(view.title, 'Search File Contents');
    assert.equal(view.search, 'main');
    assert.equal(view.filter?.label, 'Kind');
    assert.equal(view.filter?.value, 'all');
    assert.deepEqual(view.sections, []);
    assert.deepEqual(asked, []);
  });

  test('asks mdfind for the words inside files, and lists those changed last first', async () => {
    const { search, asked, files } = opened(
      [
        record('/Users/me/Documents/old.txt', 9),
        record('/Users/me/Documents/new.txt', 1),
        record('/Users/me/Library/Mail/hidden.txt', 0),
        record('/Users/me/Code/node_modules/x/readme.md', 0),
      ].join(''),
    );
    const sections = await search('tax return');
    assert.deepEqual(asked, [contentArgs('tax return', home)]);
    assert.deepEqual(titles(sections), ['new.txt', 'old.txt']);
    assert.equal(sections[0].items[0].id, 'file:/Users/me/Documents/new.txt');
    assert.equal(sections[0].items[0].subtitle, '~/Documents');
    // Its rows are files like any other: main knows what each is.
    assert.equal(
      files.lookup('file:/Users/me/Documents/new.txt')?.path,
      '/Users/me/Documents/new.txt',
    );
    assert.equal(files.has('file:/Users/me/Library/Mail/hidden.txt'), false);
  });

  test('too little to look for asks nothing of Spotlight', async () => {
    const { search, asked } = opened(record('/Users/me/a.txt'));
    for (const query of ['', ' ', 'a', '""', 'kind:pdf']) {
      assert.deepEqual(titles(await search(query)), [], query);
    }
    assert.deepEqual(asked, []);
  });

  test('the view’s choice of kind narrows it, and a kind typed wins', async () => {
    const out = [
      record('/Users/me/a.pdf', 1, 'com.adobe.pdf'),
      record('/Users/me/b.txt', 2),
      record('/Users/me/c.png', 3, 'public.png'),
      record('/Users/me/d.zip', 4, 'public.zip-archive'),
    ].join('');
    const { search } = opened(out);
    assert.deepEqual(titles(await search('tax', 'all')), [
      'a.pdf',
      'b.txt',
      'c.png',
      'd.zip',
    ]);
    assert.deepEqual(titles(await search('tax', 'pdf')), ['a.pdf']);
    assert.deepEqual(titles(await search('tax', 'document')), ['b.txt']);
    assert.deepEqual(titles(await search('tax', 'file')), ['d.zip']);
    assert.deepEqual(titles(await search('tax kind:image', 'pdf')), ['c.png']);
  });

  test('a date and a folder typed go to mdfind', async () => {
    const { search, asked } = opened('');
    await search('tax date:month in:Documents');
    assert.deepEqual(asked, [
      contentArgs('tax', '/Users/me/Documents', { date: 'month' }),
    ]);
  });

  test('a filter the view never offered is refused', async () => {
    const { search, asked } = opened(record('/Users/me/a.txt'));
    await assert.rejects(
      () => search('tax', 'folder'),
      /Not one of its filters/,
    );
    await assert.rejects(() => search('tax', '../x'), /Not one of its filters/);
    assert.deepEqual(asked, []);
  });

  test('what the ignore file names is neither listed nor known', async () => {
    const { search, files } = opened(
      [record('/Users/me/Private/a.txt'), record('/Users/me/b.txt')].join(''),
      { ignore: async () => (file) => !file.path.includes('/Private/') },
    );
    assert.deepEqual(titles(await search('tax')), ['b.txt']);
    assert.equal(files.has('file:/Users/me/Private/a.txt'), false);
  });

  test('a file moved to the Trash this show isn’t listed again', async () => {
    const { search, files } = opened(record('/Users/me/a.txt'));
    assert.deepEqual(titles(await search('tax')), ['a.txt']);
    files.forget('/Users/me/a.txt');
    assert.deepEqual(titles(await search('tax')), []);
  });

  test('mdfind missing: an empty answer, not an error', async () => {
    const { search } = opened('', {
      spawn: () => spawn('/no/such/mdfind', [], { stdio: 'ignore' }),
    });
    assert.deepEqual(titles(await search('tax')), []);
  });
});

describe('pages of what was found inside files', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, at) =>
      record(`/Users/me/Notes/n${String(at).padStart(3, '0')}.txt`, at),
    ).join('');
  const names = (from: number, to: number) =>
    Array.from(
      { length: to - from },
      (_, at) => `n${String(from + at).padStart(3, '0')}.txt`,
    );

  test('the first page, with a row for more that says how many', async () => {
    const { search, files } = opened(many(120));
    const sections = await search('tax');
    assert.deepEqual(titles([sections[0]]), names(0, CONTENTS_PAGE));
    assert.deepEqual(
      sections[1].items.map(({ id, title, subtitle, actions }) => ({
        id,
        title,
        subtitle,
        actions,
      })),
      [
        {
          id: MORE_CONTENTS_ID,
          title: 'Show More Results',
          subtitle: '70 more',
          actions: ['run'],
        },
      ],
    );
    // Only what is shown is known to main.
    assert.equal(files.has('file:/Users/me/Notes/n049.txt'), true);
    assert.equal(files.has('file:/Users/me/Notes/n050.txt'), false);
  });

  test('each ↵ on it shows a page more, without asking Spotlight again, until all are shown', async () => {
    const { search, view, patches, pushed, asked, files } = opened(many(120));
    await search('tax');
    assert.deepEqual(view.more(), { kind: 'done', hide: false });
    assert.equal(patches.length, 1);
    const [second] = patches;
    assert.equal(second.viewId, pushed.viewId);
    assert.ok(second.op === 'set-items');
    assert.deepEqual(titles([second.payload[0]]), names(0, 100));
    assert.equal(second.payload[1].items[0].subtitle, '20 more');
    assert.equal(files.has('file:/Users/me/Notes/n099.txt'), true);

    view.more();
    const third = patches[1];
    assert.ok(third.op === 'set-items');
    assert.deepEqual(titles(third.payload), names(0, 120));
    assert.equal(third.payload.length, 1);
    assert.equal(asked.length, 1);
  });

  test('exactly a page has no row for more; a new search starts at the first page', async () => {
    const { search } = opened(many(CONTENTS_PAGE));
    assert.equal((await search('tax')).length, 1);
    const more = opened(many(120));
    await more.search('tax');
    more.view.more();
    assert.equal(
      titles([(await more.search('taxes'))[0]]).length,
      CONTENTS_PAGE,
    );
  });

  test('with no view open, or once the panel has hidden, more does nothing', async () => {
    const closed = contents(many(120));
    assert.deepEqual(closed.view.more(), { kind: 'done', hide: false });
    assert.deepEqual(closed.patches, []);

    const { search, view, views, patches } = opened(many(120));
    await search('tax');
    view.clear();
    views.clear();
    view.more();
    assert.deepEqual(patches, []);
  });

  test('a newer search ends the one before, whose answer is empty', async () => {
    const { search } = opened(many(3), { debounceMs: 20 });
    const [first, second] = await Promise.all([search('tax'), search('taxes')]);
    assert.deepEqual(titles(first), []);
    assert.equal(titles(second).length, 3);
  });
});
