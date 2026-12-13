// SPDX-License-Identifier: GPL-3.0-or-later
// Open Terminal Here: Terminal opens in a folder held, the folder a held
// file is in, the folder Finder shows, one chosen, or one named, and only
// in a folder that is there, by its whole path as one argument. Nothing is
// run: Terminal, Finder and the file system are fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FileCandidate } from '../../../shared/launcher/fileRank';
import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import type { LauncherItem } from '../../../shared/launcher/types';
import {
  folderFor,
  foldersNamed,
  parentOf,
  readFinderFolder,
  terminalCommand,
  terminalProgram,
  whereShown,
} from '../../../shared/system/terminalHere';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import {
  type TerminalHereDeps,
  terminalHereFeature,
} from '../../../src/launcher/system/terminalHere';

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

describe('the phrases', () => {
  test('here, and in a folder by its name', () => {
    for (const text of [
      'terminal here',
      'Open Terminal Here',
      'open terminal in this folder',
      'terminal in projects',
      'cd offlane-web',
    ]) {
      assert.equal(read(text).card, 'terminal-here', text);
    }
    assert.deepEqual(read('terminal in My Site').blanks, { name: 'My Site' });
  });

  test('never a path, an option or anything a shell reads', () => {
    for (const text of [
      'terminal',
      'terminal in /tmp',
      'terminal in -e',
      'terminal in a; rm b',
      'cd ..',
      'cd ~/projects',
    ]) {
      assert.notEqual(readPhrase(CARDS, text)?.card, 'terminal-here', text);
    }
  });
});

describe('the folder', () => {
  test('open by its full path, the folder last, as one argument', () => {
    assert.deepEqual(terminalProgram('/Users/sam/My Projects'), {
      file: '/usr/bin/open',
      args: ['-a', 'Terminal', '/Users/sam/My Projects'],
    });
    for (const bad of ['projects', '-a', '', '/tmp/a\nb']) {
      assert.throws(() => terminalProgram(bad), bad);
    }
  });

  test('a file’s folder, and a folder itself', () => {
    assert.equal(parentOf('/Users/sam/notes.txt'), '/Users/sam');
    assert.equal(parentOf('/notes.txt'), '/');
    assert.equal(folderFor('/Users/sam/site/', true), '/Users/sam/site');
    assert.equal(folderFor('/Users/sam/site/a.js', false), '/Users/sam/site');
    assert.equal(folderFor('/', true), '/');
  });

  test('what Finder says is taken only as one whole path', () => {
    assert.deepEqual(readFinderFolder('/Users/sam/site/\n'), {
      path: '/Users/sam/site',
      folder: true,
    });
    assert.deepEqual(readFinderFolder('/Users/sam/a.txt\n'), {
      path: '/Users/sam/a.txt',
      folder: false,
    });
    assert.equal(readFinderFolder(''), null);
    assert.equal(readFinderFolder('Macintosh HD:Users:'), null);
    assert.equal(readFinderFolder('/a\n/b\n'), null);
  });

  test('the folders a name names, lately changed first', () => {
    const one = (path: string, folder: boolean, mtime: number) =>
      ({
        path,
        name: path.split('/').at(-1) ?? '',
        key: (path.split('/').at(-1) ?? '').toLowerCase(),
        dir: parentOf(path),
        folder,
        mtime,
      }) satisfies FileCandidate;
    const found = [
      one('/Users/sam/old/site', true, 1),
      one('/Users/sam/site', true, 5),
      one('/Users/sam/site.txt', false, 9),
      one('/Users/sam/website', true, 9),
    ];
    assert.deepEqual(foldersNamed(found, 'Site'), [
      '/Users/sam/site',
      '/Users/sam/old/site',
    ]);
    assert.deepEqual(foldersNamed(found, 'site', 1), ['/Users/sam/site']);
  });

  test('shown from the home folder, and as a shell would need it', () => {
    assert.equal(whereShown('/Users/sam/site', '/Users/sam'), '~/site');
    assert.equal(whereShown('/Users/sam', '/Users/sam/'), '~');
    assert.equal(whereShown('/Volumes/Disk', '/Users/sam'), '/Volumes/Disk');
    assert.equal(terminalCommand(), 'open -a Terminal .');
    assert.equal(
      terminalCommand('/Users/sam/My Site'),
      "open -a Terminal '/Users/sam/My Site'",
    );
  });
});

describe('the rows', () => {
  const FOLDERS = new Set(['/Users/sam/site', '/Users/sam/docs', '/Volumes/X']);
  const setUp = (over: Partial<TerminalHereDeps> = {}) => {
    const opened: string[] = [];
    const deps: TerminalHereDeps = {
      held: () => [],
      isFolder: (path) => FOLDERS.has(path),
      named: () => [],
      finderFolder: async () => null,
      choose: async () => null,
      open: async (folder) => {
        opened.push(folder);
        return { kind: 'done', hide: true };
      },
      home: '/Users/sam',
      ...over,
    };
    return { feature: terminalHereFeature(deps), opened };
  };
  const runRow = (
    feature: ReturnType<typeof setUp>['feature'],
    text: string,
    row: LauncherItem,
  ) => feature.run({ action: 'run' } as PhraseRun, read(text), row);

  test('a row for each folder held, and the folder each file is in, once', async () => {
    const { feature, opened } = setUp({
      held: () => [
        '/Users/sam/site',
        '/Users/sam/site/index.html',
        '/Users/sam/docs/a.txt',
      ],
    });
    const rows = feature.rows(read('terminal here'));
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['Open Terminal in site', 'Open Terminal in docs', 'Open Terminal Here'],
    );
    assert.equal(rows[1].subtitle, 'Where a.txt is');
    assert.ok(
      rows.every(({ id }) => !id.includes('/')),
      'no path in an id',
    );
    await runRow(feature, 'terminal here', rows[1]);
    assert.deepEqual(opened, ['/Users/sam/docs']);
  });

  test('here is the folder Finder shows, or else one chosen', async () => {
    const shown = setUp({ finderFolder: async () => '/Users/sam/site' });
    const [here] = shown.feature.rows(read('terminal here'));
    await runRow(shown.feature, 'terminal here', here);
    assert.deepEqual(shown.opened, ['/Users/sam/site']);

    const chosen = setUp({ choose: async () => '/Users/sam/docs/a.txt' });
    await runRow(chosen.feature, 'terminal here', here);
    assert.deepEqual(chosen.opened, ['/Users/sam/docs']);

    const none = setUp();
    assert.deepEqual(await runRow(none.feature, 'terminal here', here), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(none.opened, []);
  });

  test('a folder that has gone isn’t opened', async () => {
    const { feature, opened } = setUp({
      finderFolder: async () => '/Users/sam/gone',
    });
    const [here] = feature.rows(read('terminal here'));
    const said = await runRow(feature, 'terminal here', here);
    assert.equal(
      said.kind === 'done' && said.toast,
      'That folder isn’t there any more',
    );
    assert.deepEqual(opened, []);
  });

  test('a name offers the folders of that name, and runs only those', async () => {
    const { feature, opened } = setUp({
      named: (name) => (name === 'site' ? ['/Users/sam/site'] : []),
    });
    const rows = feature.rows(read('terminal in site'));
    assert.deepEqual(
      rows.map(({ title, subtitle }) => [title, subtitle]),
      [['Open Terminal in site', '~/site']],
    );
    await runRow(feature, 'terminal in site', rows[0]);
    assert.deepEqual(opened, ['/Users/sam/site']);
    await assert.rejects(async () =>
      runRow(feature, 'terminal in docs', rows[0]),
    );

    const [none] = feature.rows(read('terminal in nowhere'));
    assert.equal(none.subtitle, 'No folder called nowhere was found');
  });
});
