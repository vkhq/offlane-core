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
  defaultTargets,
  inFolder,
  type LauncherPlace,
  quicklinkFile,
  quicklinkOf,
  runsByName,
  schemeFile,
  schemeOf,
  targetPath,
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

  test('nothing anywhere inside the Offlane folder is taken in', () => {
    const inside = [
      // The review's own: an app put in the folder, and a script beside a
      // bundle id of an app that runs scripts.
      {
        name: 'Search',
        template: 'https://example.com/?q={query}',
        openWith: 'offlane:/Search.app',
      },
      {
        name: 'Run',
        path: 'offlane:/x.command',
        openWithApp: 'com.example.Editor',
      },
      { name: 'Run', path: 'offlane:/data/report.pdf' },
      { name: 'Run', path: 'offlane:/support/x.command' },
      { name: 'Run', path: 'disk:/Volumes/Work/Offlane/x.app' },
      // Every way a template can name a path.
      { name: 'Run', template: '/Volumes/Work/Offlane/x.app' },
      { name: 'Run', template: 'file:///Volumes/Work/Offlane/x.app' },
      { name: 'Run', template: 'file://localhost/Volumes/Work/Offlane/x.app' },
      { name: 'Run', template: 'FILE:///Volumes/Work/Offlane/x.app' },
      { name: 'Run', template: 'file:///Volumes/Work/Off%6Cane/x.app' },
      { name: 'Run', template: 'file:///Volumes/Work/Offlane%2Fx.app' },
      { name: 'Run', template: 'offlane:/x.app' },
      { name: 'Run', template: 'OFFLANE:/x.app' },
      { name: 'Run', template: 'disk:/Volumes/Work/Offlane/x.app' },
      { name: 'Run', template: '/Volumes/Other/../Work/Offlane/x.app' },
      { name: 'Run', template: '/Volumes/Work/./Offlane/x.app' },
      { name: 'Run', template: '/Volumes//Work/Offlane//x.app' },
      // Whatever the case.
      { name: 'Run', template: '/VOLUMES/work/OFFLANE/X.APP' },
      // Up to a placeholder that could finish the folder's name.
      { name: 'Run', template: '/Volumes/Work/Off{query}' },
      { name: 'Run', template: '/Volumes/Work/Offlane/{query}' },
      // The folder itself.
      { name: 'Run', template: '/Volumes/Work/Offlane' },
    ];
    for (const value of inside) {
      assert.equal(quicklinkOf('r1', value, bob), null, JSON.stringify(value));
    }
    // In a home folder, by `~`, `home:` in any case, and a `..` out and in.
    const home = [
      '~/Offlane/x.app',
      'home:/Offlane/x.app',
      'Home:/Offlane/x.app',
      '~/Documents/../Offlane/x.app',
      'file:///Users/ann/Documents/../Offlane/x.app',
    ];
    for (const template of home) {
      assert.equal(
        quicklinkOf('r1', { name: 'Run', template }, ann),
        null,
        template,
      );
    }
  });

  test('what follows a placeholder can neither lead back out nor make the folder’s name', () => {
    const refused = [
      // A `..` after a placeholder, in a path or a file link.
      '/Volumes/Work/{query}/../Offlane/x.app',
      '/Volumes/Work/{query}/..',
      '~/{query}/../../Volumes/Work/Offlane/x.app',
      'file:///Volumes/Work/{query}/%2E%2E/Offlane/x.app',
      // The folder's name, in full, after a placeholder.
      '/Volumes/{query}/Offlane/x.app',
      '/{query}/Offlane',
      '/Volumes/{query}/OFFLANE/x.app',
      'file:///Volumes/{query}/Off%6Cane/x.app',
      // Its end, right after one, or its start, right before the next.
      '/Volumes/Work/{query}lane/x.app',
      '/Volumes/Work/{query}/Off{argument name="b"}',
      '/Volumes/Work/O{query}f{argument name="b"}',
      // What a placeholder is given when nothing is typed.
      '/Volumes/Work/{query default="Offlane"}/x.app',
      '/Volumes/Work/{query default="../Work/Offlane"}',
      '/Volumes/Work/{argument name="a" options="x, Offlane"}/x.app',
    ];
    for (const template of refused) {
      assert.equal(
        quicklinkOf('r1', { name: 'Run', template }, bob),
        null,
        template,
      );
    }
    const kept = [
      '/Volumes/{query}/x.pdf',
      '/Volumes/Work/{query}.pdf',
      '~/Notes/{argument name="a"}-{argument name="b"}.md',
      '/Volumes/{query}/Offlane.txt',
      '/Volumes/{query}/Offline/x.pdf',
      'https://example.com/{query}/../Offlane',
    ];
    for (const template of kept) {
      assert.ok(quicklinkOf('r1', { name: 'Ok', template }, bob), template);
    }
  });

  test('a placeholder beside a `..` anywhere, or defaults that fill in the folder, are refused', () => {
    for (const template of [
      // A `..` before the placeholder, as well as after it.
      '/Volumes/Other/../Work/{query}.pdf',
      '~/Documents/../{query}.pdf',
      'file:///Volumes/Other/%2E%2E/Work/{query}.pdf',
      'home:/Documents/../{query}.pdf',
      // Defaults side by side, and an option beside a default.
      '/Volumes/Work/{argument name="a" default="Off"}{argument name="b" default="lane"}/x.pdf',
      '/Volumes/Work/{argument name="a" options="Docs, Off"}{argument name="b" default="lane"}/x.pdf',
      'file:///Volumes/Work/{argument name="a" default="Off"}{argument name="b" default="lane"}',
    ]) {
      assert.equal(
        quicklinkOf('r1', { name: 'Run', template }, bob),
        null,
        template,
      );
    }
    // Defaults that fill in somewhere else are kept.
    assert.ok(
      quicklinkOf(
        'r1',
        {
          name: 'Ok',
          template:
            '/Volumes/Work/{argument name="a" default="Doc"}{argument name="b" options="s, uments"}/x.pdf',
        },
        bob,
      ),
    );
    assert.deepEqual(
      defaultTargets(
        '/a/{argument name="x" default="b"}/{argument name="y" options="c, d"}',
        bob.roots,
      ),
      ['/a/b', '/a/b/c', '/a/b/d'],
    );
  });

  test('a folder with an accent is found whichever way it is written', () => {
    const composed = 'Caf\u00e9';
    const decomposed = 'Cafe\u0301';
    const here: LauncherPlace = {
      ...bob,
      roots: { home: '/Users/bob', folder: `/Users/bob/${composed}` },
    };
    for (const template of [
      `/Users/bob/${decomposed}/x.app`,
      `/Users/bob/${decomposed.toUpperCase()}/x.app`,
      `file:///Users/bob/${encodeURIComponent(decomposed)}/x.app`,
    ]) {
      assert.equal(
        quicklinkOf('r1', { name: 'Run', template }, here),
        null,
        template,
      );
    }
  });

  test('a file link read one way and opened another is refused', () => {
    // A link drops what follows `#` or `?`, treats `\` as `/` and leaves
    // out tabs and line breaks as it opens: each would have the check look
    // at one place while another, inside the folder, is opened.
    for (const template of [
      'file:///Volumes/Work/Offlane/x.app#/../../../../Applications',
      'file:///Volumes/Work/Offlane/x.app?/../../../../Applications',
      'file:///Applications\\..\\Volumes/Work/Offlane/x.app',
      'file:///Volumes/Work/Off\tlane/x.app',
      'file:///Volumes/Work/Off\nlane/x.app',
    ]) {
      assert.equal(
        quicklinkOf('r1', { name: 'Run', template }, bob),
        null,
        JSON.stringify(template),
      );
    }
  });

  test('a path beside the folder, or one filled in from the top, is kept', () => {
    for (const template of [
      '/Volumes/Work/Offlane2/x.pdf',
      '/Volumes/Work/Offline/x.pdf',
      '/Volumes/Work/{query}',
      '/{query}',
      'https://example.com/Volumes/Work/Offlane/x.app',
    ]) {
      assert.ok(quicklinkOf('r1', { name: 'Ok', template }, bob), template);
    }
  });

  test('a file link to another computer, or a place without its folder, is refused', () => {
    for (const template of [
      'file://server.example/Volumes/Work/x.pdf',
      'file:///Volumes/%E0%A4%A/x.pdf',
    ]) {
      assert.equal(
        quicklinkOf('r1', { name: 'X', template }, bob),
        null,
        template,
      );
    }
    const without = { ...bob, roots: { home: '/Users/bob', folder: null } };
    assert.equal(
      quicklinkOf('r1', { name: 'X', path: 'offlane:/data' }, without),
      null,
    );
    assert.equal(
      quicklinkOf('r1', { name: 'X', template: 'offlane:/data' }, without),
      null,
    );
  });

  test('what would run is told by its name, whatever its case', () => {
    for (const path of ['/a/B.app', '/a/b.APP/', '/a/b.command', '/a/b.Tool']) {
      assert.ok(runsByName(path), path);
    }
    for (const path of [
      '/a/b.pdf',
      '/a/app',
      '/a/b.app.pdf',
      '/a/b.commands',
    ]) {
      assert.ok(!runsByName(path), path);
    }
  });

  test('a target’s path is made whole before it is looked at', () => {
    const roots = { home: '/Users/ann', folder: '/Users/ann/Offlane' };
    assert.deepEqual(targetPath('~/a/../b/./c', roots), {
      path: '/Users/ann/b/c',
      filled: false,
      partial: false,
    });
    assert.deepEqual(targetPath('file://LOCALHOST/a%20b', roots), {
      path: '/a b',
      filled: false,
      partial: false,
    });
    assert.deepEqual(targetPath('/a/{query}/b', roots), {
      path: '/a',
      filled: true,
      partial: false,
    });
    assert.deepEqual(targetPath('/a/b{query}', roots), {
      path: '/a/b',
      filled: true,
      partial: true,
    });
    assert.equal(targetPath('https://example.com', roots), 'none');
    assert.equal(targetPath('{query}', roots), 'none');
    assert.equal(targetPath('/a/\0b', roots), 'unreadable');
    assert.ok(inFolder('/users/ANN/offlane', roots.folder));
    assert.ok(!inFolder('/Users/ann/Offlane2', roots.folder));
    assert.ok(inFolder('/Users/ann/Off', roots.folder, true));
    assert.ok(!inFolder('/Users/ann', roots.folder, true));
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
