// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's own things as files in the Offlane folder, and back: what
// another Mac can use of them, and what is refused, as anything read from
// the folder is untrusted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  choiceFile,
  choiceFiles,
  choiceOf,
  type LauncherPlace,
  quicklinkFile,
  quicklinkOf,
  schemeFile,
  schemeOf,
  windowSetFile,
  windowSetOf,
  workListFile,
  workListOf,
} from '../../../shared/folder/launcherItems';
import {
  CHARACTER_BASE,
  characterSet,
} from '../../../shared/launcher/characters/set';
import type { Quicklink } from '../../../shared/launcher/quicklinks';
import { BUILT_IN_SCHEMES } from '../../../shared/launcher/schemeBuiltIns';

const apps = (list: { bundleId: string; path: string }[]) => ({
  appPath: (bundleId: string) =>
    list.find((app) => app.bundleId === bundleId)?.path ?? null,
  bundleOf: (path: string) =>
    list.find((app) => app.path === path)?.bundleId ?? null,
});

const ann: LauncherPlace = {
  roots: { home: '/Users/ann', folder: '/Users/ann/Offlane' },
  ...apps([
    { bundleId: 'com.example.Editor', path: '/Applications/Editor.app' },
  ]),
};

const bob: LauncherPlace = {
  roots: { home: '/Users/bob', folder: '/Volumes/Work/Offlane' },
  ...apps([
    {
      bundleId: 'com.example.Editor',
      path: '/Users/bob/Applications/Editor.app',
    },
  ]),
};

const set = () => characterSet(CHARACTER_BASE, []);

describe('a quicklink in the folder', () => {
  const link: Quicklink = {
    id: 'a1b2c3d4',
    name: 'Notes',
    template: '/Users/ann/Documents/{query}.txt',
    openWith: '/Applications/Editor.app',
    alias: 'nt',
    icon: 'folder',
    tags: ['work'],
  };

  test('keeps its path as a place, and its app by bundle id as well', () => {
    assert.deepEqual(quicklinkFile(link, ann), {
      name: 'Notes',
      path: 'home:/Documents/{query}.txt',
      openWith: 'disk:/Applications/Editor.app',
      openWithApp: 'com.example.Editor',
      alias: 'nt',
      icon: 'folder',
      tags: ['work'],
    });
  });

  test('on a Mac with another user name, finds both again', () => {
    const read = quicklinkOf(link.id, quicklinkFile(link, ann), bob);
    assert.deepEqual(read, {
      id: 'a1b2c3d4',
      name: 'Notes',
      template: '/Users/bob/Documents/{query}.txt',
      openWith: '/Users/bob/Applications/Editor.app',
      openWithBundleId: 'com.example.Editor',
      alias: 'nt',
      icon: 'folder',
      tags: ['work'],
    });
  });

  test('an app not installed here is left out', () => {
    const none: LauncherPlace = { ...bob, ...apps([]) };
    const read = quicklinkOf(link.id, quicklinkFile(link, ann), none);
    assert.ok(read);
    assert.equal(read.openWith, undefined);
    assert.equal(read.openWithBundleId, undefined);
  });

  test('an app found by its path here is used, with its bundle id', () => {
    const read = quicklinkOf(
      'x1',
      {
        name: 'X',
        template: 'https://x.test',
        openWith: 'home:/Applications/Editor.app',
      },
      bob,
    );
    assert.equal(read?.openWith, '/Users/bob/Applications/Editor.app');
    assert.equal(read?.openWithBundleId, 'com.example.Editor');
  });

  test('nothing in the folder’s support part is opened, nor an app in it', () => {
    assert.equal(
      quicklinkOf('x1', { name: 'X', path: 'offlane:/support/x.command' }, bob),
      null,
    );
    const read = quicklinkOf(
      'x1',
      {
        name: 'X',
        template: 'https://x.test',
        openWith: 'offlane:/data/Search.app',
        openWithApp: 'com.example.Unknown',
      },
      bob,
    );
    assert.equal(read?.openWith, undefined);
  });

  test('a link is kept as it is', () => {
    const web = { id: 'web1', name: 'Search', template: 'https://x.test/{q}' };
    assert.deepEqual(quicklinkFile(web, ann), {
      name: 'Search',
      template: 'https://x.test/{q}',
    });
    assert.deepEqual(quicklinkOf('web1', quicklinkFile(web, ann), bob), web);
  });

  test('a path that tries to leave its place is refused', () => {
    for (const path of [
      'home:/../../etc/passwd',
      'home:/Documents/../../x',
      'offlane:/./x',
      'nowhere:/x',
      '/etc/passwd',
      42,
    ]) {
      assert.equal(
        quicklinkOf('x1', { name: 'X', path }, bob),
        null,
        path as string,
      );
    }
  });

  test('a path inside the Offlane folder needs one in use', () => {
    const file = { name: 'Results', path: 'offlane:/data' };
    assert.equal(
      quicklinkOf('r1', file, bob)?.template,
      '/Volumes/Work/Offlane/data',
    );
    const without = { ...bob, roots: { home: '/Users/bob', folder: null } };
    assert.equal(quicklinkOf('r1', file, without), null);
  });

  test('what the launcher would refuse is refused', () => {
    const bad = [
      { name: 'X', template: 'javascript:alert(1)' },
      { name: '', template: 'https://x.test' },
      { name: 'X', template: 'https://x.test\nnext' },
      { name: 'X' },
      { name: 'X'.repeat(500), template: 'https://x.test' },
    ];
    for (const value of bad) assert.equal(quicklinkOf('x1', value, bob), null);
    assert.equal(
      quicklinkOf('BAD ID', { name: 'X', template: 'https://x.test' }, bob),
      null,
    );
  });

  test('an app named by a path that leaves its place is left out', () => {
    const read = quicklinkOf(
      'x1',
      { name: 'X', template: 'https://x.test', openWith: 'home:/../x.app' },
      { ...bob, ...apps([]) },
    );
    assert.equal(read?.openWith, undefined);
    // Nor is anything but an app.
    const script = quicklinkOf(
      'x1',
      {
        name: 'X',
        template: 'https://x.test',
        openWith: 'home:/Downloads/run.command',
      },
      { ...bob, ...apps([]) },
    );
    assert.ok(script);
    assert.equal(script.openWith, undefined);
  });
});

describe('a colour scheme in the folder', () => {
  // Every colour a scheme has, as Offlane's own has them.
  const { light, dark } = BUILT_IN_SCHEMES[0]!;
  const body = { name: 'Mine', light, dark };

  test('reads back as it was', () => {
    const scheme = schemeOf('custom-1', body);
    assert.ok(scheme);
    assert.deepEqual(schemeOf('custom-1', schemeFile(scheme)), scheme);
  });

  test('one of Offlane’s own, or a broken one, is refused', () => {
    assert.equal(schemeOf('offlane', body), null);
    assert.equal(schemeOf('custom-1', { name: 'Mine' }), null);
    assert.equal(schemeOf('Custom 1', body), null);
  });
});

describe('window layouts and commands in the folder', () => {
  const layout = {
    id: 'abcd1234',
    name: 'Desk',
    windows: [
      {
        bundleId: 'com.example.Editor',
        app: 'Editor',
        title: 'Notes',
        frame: { x: 0, y: 0, width: 800, height: 600 },
      },
    ],
  };
  const command = {
    id: 'efgh5678',
    name: 'Left Third',
    part: { x: 0, y: 0, width: 1 / 3, height: 1 },
  };

  test('each reads back as it was', () => {
    const one = windowSetFile({ of: 'layout', layout });
    assert.equal(one.of, 'layout');
    assert.deepEqual(windowSetOf('abcd1234', one), { of: 'layout', layout });
    const two = windowSetFile({ of: 'command', command });
    assert.deepEqual(windowSetOf('efgh5678', two), { of: 'command', command });
  });

  test('a sort this Offlane doesn’t know, or a broken one, is refused', () => {
    const { id: _id, ...rest } = layout;
    assert.equal(windowSetOf('abcd1234', { ...rest, of: 'stack' }), null);
    assert.equal(windowSetOf('abcd1234', { ...rest }), null);
    assert.equal(
      windowSetOf('abcd1234', { of: 'command', name: 'X', part: { x: 2 } }),
      null,
    );
  });
});

describe('a work session list in the folder', () => {
  const idOf = (name: string) => `id-${name.toLowerCase()}`;
  const list = {
    name: 'Focus',
    mode: 'block' as const,
    apps: [{ bundleId: 'com.example.Chat', name: 'Chat' }],
    sites: ['example.com'],
  };

  test('reads back as it was', () => {
    assert.deepEqual(workListOf('id-focus', workListFile(list), idOf), list);
  });

  test('a file whose id isn’t its name’s is refused', () => {
    assert.equal(workListOf('id-other', workListFile(list), idOf), null);
    assert.equal(workListOf('id-focus', { name: 'Focus' }, idOf), null);
  });
});

describe('choices that are one thing each', () => {
  const nothing = {
    translate: { pairs: [] },
    characters: { recents: [], own: {}, tone: null },
    words: [],
    schemes: { chosen: 'offlane', appearance: 'dark' as const },
  };

  test('none has a file while it is as it starts', () => {
    assert.equal(choiceFiles(nothing).size, 0);
  });

  test('each that holds something has one, and reads back as it was', () => {
    const files = choiceFiles({
      translate: { to: 'fr', pairs: [{ from: 'en', to: 'de' }] },
      characters: { recents: [], own: {}, tone: 'medium' },
      words: ['Offlane'],
      schemes: { chosen: 'offlane', appearance: 'light' },
    });
    assert.deepEqual([...files.keys()].sort(), [
      'characters',
      'dictation-words',
      'scheme-in-use',
      'translate',
    ]);
    for (const [id, value] of files) {
      const read = choiceOf(id, value, set);
      assert.ok(read, id);
      assert.deepEqual(choiceFile(read), value, id);
    }
  });

  test('what isn’t sound is left out or refused', () => {
    assert.deepEqual(
      choiceOf('translate', { pairs: [{ from: 'en', to: 'en' }, 'x'] }, set),
      { id: 'translate', kept: { pairs: [] } },
    );
    assert.equal(choiceOf('dictation-words', { words: 'x' }, set), null);
    assert.equal(choiceOf('scheme-in-use', { chosen: '../x' }, set), null);
  });

  test('a set this Offlane doesn’t know is shown as the usual one', () => {
    assert.deepEqual(
      choiceOf('scheme-in-use', { chosen: 'offlane', appearance: 'dim' }, set),
      { id: 'scheme-in-use', kept: { chosen: 'offlane', appearance: 'dark' } },
    );
  });
});
