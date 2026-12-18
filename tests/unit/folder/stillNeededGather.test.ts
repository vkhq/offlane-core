// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac still needs, gathered from the parts that own each piece:
// faked here, apart from the folders looked for, which are real ones in a
// temporary folder. Nothing is ever done by asking: the parts are given
// only what reads.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { scriptNamesIn } from '../../../src/folder/scripts';
import { gatherStillNeeded } from '../../../src/folder/stillNeeded';
import { scriptsFolderIn } from '../../../shared/folder/scripts';
import {
  MAX_OF_A_KIND,
  mayLookFor,
  stillNeededPage,
} from '../../../shared/folder/stillNeeded';
import {
  type LauncherStillNeededDeps,
  launcherStillNeeded,
} from '../../../src/launcher/stillNeeded';
import { targetPath } from '../../../shared/folder/launcherItems';
import type { BindingRow } from '../../../shared/launcher/bindings';
import type { Quicklink } from '../../../shared/launcher/quicklinks';
import type { Recipe } from '../../../shared/recipes/types';
import type { RuleView } from '../../../shared/rules/types';
import type { ToolkitStatus } from '../../../shared/toolkits';
import type { TweakRow } from '../../../shared/tweaks/types';

// As it really is: macOS's temporary folder is reached through a link.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'still-needed-')));
after(() => rmSync(root, { recursive: true, force: true }));
const home = path.join(root, 'home');
const here = path.join(home, 'Pictures');
const gone = path.join(home, 'Gone');
mkdirSync(here, { recursive: true });
writeFileSync(path.join(home, 'notes.txt'), 'notes');

const status = (
  id: ToolkitStatus['id'],
  over: Partial<ToolkitStatus> = {},
): ToolkitStatus => ({
  id,
  name: id === 'media' ? 'Media' : id.toUpperCase(),
  description: '',
  contents: [],
  planned: false,
  installed: null,
  offers: [
    {
      id: 'standard',
      name: 'Standard',
      note: '',
      version: '1',
      size: 1000,
      host: 'example.org',
      default: true,
    },
  ],
  updateAvailable: false,
  install: { state: 'idle' },
  ...over,
});

const tweak = (over: Partial<TweakRow>): TweakRow => ({
  id: 'hold-to-quit',
  group: 'keyboard',
  title: 'Hold to Quit',
  detail: '',
  needs: ['accessibility'],
  on: true,
  running: false,
  missing: ['accessibility'],
  values: {},
  ...over,
});

const recipe = (id: string, name: string, over: Partial<Recipe> = {}) =>
  ({
    v: 1,
    id,
    name,
    accepts: ['image'],
    steps: [{ toolId: 'compress-video', values: {} }],
    end: { save: 'settings' },
    ...over,
  }) as Recipe;

const ruleView = (
  id: string,
  over: Partial<RuleView['rule']> = {},
  view: Partial<RuleView> = {},
): RuleView => ({
  rule: {
    v: 1,
    id,
    on: false,
    folder: here,
    match: {},
    recipeId: 'r-photos',
    original: 'keep',
    ...over,
  },
  state: 'off',
  pending: 0,
  running: 0,
  ...view,
});

const link = (id: string, over: Partial<Quicklink> = {}): Quicklink => ({
  id,
  name: `Link ${id}`,
  template: 'https://example.org',
  ...over,
});

/** The launcher's parts, faked: only what reads is given. */
function launcherParts(
  over: Partial<LauncherStillNeededDeps> = {},
): LauncherStillNeededDeps {
  return {
    unapproved: async () => [{ itemId: 'script:new', title: 'New Script' }],
    bindings: (): BindingRow[] => [
      {
        itemId: 'app:com.example.held',
        title: 'Held',
        hotkey: 'Alt+H',
        hotkeyOk: false,
      },
      {
        itemId: 'app:com.example.fine',
        title: 'Fine',
        hotkey: 'Alt+F',
        hotkeyOk: true,
      },
      // Its item is off: no fault of macOS.
      { itemId: 'tool:x', title: 'X', hotkey: 'Alt+X', off: true },
      { itemId: 'app:com.example.gone', title: 'Gone (not found)', alias: 'g' },
    ],
    pinned: () => ['app:com.example.pinned', 'app:com.example.fine', 'tool:y'],
    installed: () =>
      new Set(['com.example.fine', 'com.example.held', 'com.example.there']),
    appAt: async () => false,
    quicklinks: () => [
      link('q-here', { template: `${here}/{name}` }),
      link('q-gone', { template: `${gone}/report.pdf` }),
      link('q-file', { template: path.join(home, 'notes.txt') }),
      link('q-web', {
        openWith: '/Applications/Browse.app',
        openWithBundleId: 'com.example.browse',
      }),
      link('q-there', {
        openWith: '/Applications/There.app',
        openWithBundleId: 'com.example.there',
      }),
    ],
    targetOf: (template) => {
      const where = targetPath(template, { home, folder: null });
      if (typeof where === 'string') return null;
      return where.partial ? path.dirname(where.path) : where.path;
    },
    recipes: async () => [
      recipe('r-photos', 'Shrink Photos', {
        steps: [{ toolId: 'compress-image', values: {} }],
      }),
      recipe('r-gone', 'Archive Scans', {
        steps: [{ toolId: 'pdf-merge', values: {} }],
        end: { save: { folder: gone } },
      }),
    ],
    rules: async () => ({
      paused: false,
      rules: [
        ruleView('a'.repeat(32)),
        ruleView('b'.repeat(32), { folder: gone }),
        ruleView('c'.repeat(32), { original: { moveTo: gone } }),
        ruleView('d'.repeat(32), {}, { onAt: 5 }),
      ],
    }),
    ...over,
  };
}

const requires = (toolId: string) =>
  toolId === 'pdf-merge'
    ? (['pdf'] as const)
    : toolId === 'compress-video'
      ? (['media'] as const)
      : ([] as const);

describe('gathering what this Mac still needs', () => {
  test('from every part, with the folders looked for here', async () => {
    const { items } = await gatherStillNeeded({
      toolkits: () => [
        status('media'),
        status('pdf'),
        status('ocr'),
        status('documents', { installed: null, offers: [] }),
      ],
      requires,
      // A tool last used with its settings kept, though no recipe has it.
      toolsUsed: () => ['compress-video'],
      tweaks: async () => [
        tweak({}),
        tweak({ id: 'split-scroll', title: 'Split Scroll', on: false }),
      ],
      launcher: () => launcherStillNeeded(launcherParts()),
    });
    assert.deepEqual(
      items.map((item) => [item.key, item.title]),
      [
        ['toolkit:media', 'Media Toolkit'],
        ['toolkit:pdf', 'PDF Toolkit'],
        ['permission:accessibility', 'Accessibility'],
        ['script:script:new', 'New Script'],
        [`rule:${'a'.repeat(32)}`, 'Shrink Photos'],
        ['hotkey:app:com.example.held', 'Held'],
        ['app:com.example.browse', 'Browse'],
        ['app:com.example.gone', 'com.example.gone'],
        ['app:com.example.pinned', 'com.example.pinned'],
        ['folder:recipe:r-gone', 'Archive Scans'],
        ['folder:quicklink:q-gone', 'Link q-gone'],
        [`folder:rule:${'b'.repeat(32)}`, 'Shrink Photos'],
        [`folder:rule:${'c'.repeat(32)}`, 'Shrink Photos'],
      ],
    );
    assert.equal(items[0]!.size, 1000);
  });

  test('a part that fails leaves its kind out, and the rest is listed', async () => {
    const lines: string[] = [];
    const { items } = await gatherStillNeeded({
      toolkits: () => {
        throw new Error('toolkits at /Users/someone');
      },
      requires,
      tweaks: async () => {
        throw new Error('no');
      },
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            unapproved: async () => {
              throw new Error('no');
            },
            recipes: async () => {
              throw new Error('no');
            },
            bindings: () => {
              throw new Error('no');
            },
          }),
        ),
      log: (line) => lines.push(line),
    });
    assert.deepEqual(
      [...new Set(items.map((item) => item.kind))],
      ['rule', 'app', 'folder'],
    );
    // Rules without their recipes are still listed, named plainly.
    assert.equal(
      items.find((item) => item.kind === 'rule')?.title,
      'A folder rule',
    );
    // Said in the log, never with what the part threw.
    assert.ok(lines.length >= 2);
    for (const line of lines) assert.doesNotMatch(line, /Users|no/);
  });

  test('no launcher, and no parts at all, list nothing of theirs', async () => {
    assert.deepEqual(await gatherStillNeeded({}), { items: [] });
    assert.deepEqual(await gatherStillNeeded({ launcher: () => null }), {
      items: [],
    });
  });

  test('a missing app isn’t said while the installed apps aren’t known', async () => {
    const said = await launcherStillNeeded(
      launcherParts({ installed: () => null }),
    );
    assert.deepEqual(said.apps, []);
    const none = await launcherStillNeeded(
      launcherParts({ installed: () => new Set() }),
    );
    assert.deepEqual(none.apps, []);
    // Found where a quicklink's path says, though not listed yet.
    const atPath = await launcherStillNeeded(
      launcherParts({ appAt: async (where) => where.endsWith('Browse.app') }),
    );
    assert.ok(
      !atPath.apps.some((app) => app.bundleId === 'com.example.browse'),
    );
  });

  test('a link, or a file, in place of a folder isn’t taken for it', async () => {
    const linked = path.join(root, 'linked');
    symlinkSync(here, linked);
    const file = path.join(root, 'a-file');
    writeFileSync(file, '');
    const looked: string[] = [];
    const { items } = await gatherStillNeeded({
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            unapproved: async () => [],
            rules: async () => ({
              paused: false,
              rules: [ruleView('e'.repeat(32), { folder: file })],
            }),
            recipes: async () => [
              recipe('r-file', 'To a File', {
                end: { save: { folder: file } },
              }),
              recipe('r-relative', 'Relative', {
                end: { save: { folder: 'Pictures' } },
              }),
            ],
            quicklinks: () => [],
          }),
        ),
      isThere: async (where, folder) => {
        looked.push(where);
        const { stat } = await import('node:fs/promises');
        const info = await stat(where).catch(() => null);
        return info !== null && (!folder || info.isDirectory());
      },
    });
    assert.deepEqual(
      items.filter((item) => item.kind === 'folder').map((item) => item.key),
      [
        'folder:recipe:r-relative',
        'folder:recipe:r-file',
        `folder:rule:${'e'.repeat(32)}`,
      ],
    );
    // A path that isn't absolute is never looked for, and each once.
    assert.ok(!looked.includes('Pictures'));
    assert.equal(new Set(looked).size, looked.length);
  });

  test('a folder the disk can’t answer for is said not to be here', async () => {
    const { items } = await gatherStillNeeded({
      isThere: async () => {
        throw new Error('EACCES');
      },
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            rules: async () => ({ paused: false, rules: [] }),
            quicklinks: () => [],
            recipes: async () => [
              recipe('r-locked', 'Locked', {
                end: { save: { folder: path.join(root, 'locked') } },
              }),
            ],
          }),
        ),
    });
    assert.ok(items.some((item) => item.key === 'folder:recipe:r-locked'));
  });

  test('10,000 rules and quicklinks: each kind is cut, and the disk asked a bounded number of times', async () => {
    let asked = 0;
    const many = Array.from({ length: 10_000 }, (_, i) =>
      link(`q${i}`, { template: path.join(gone, String(i)) }),
    );
    const { items } = await gatherStillNeeded({
      isThere: async () => {
        asked += 1;
        return false;
      },
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            quicklinks: () => many,
            rules: async () => ({
              paused: false,
              rules: Array.from({ length: 10_000 }, (_, i) =>
                ruleView(i.toString(16).padStart(32, '0')),
              ),
            }),
          }),
        ),
    });
    assert.ok(asked <= 1_000, String(asked));
    assert.ok(items.filter((item) => item.kind === 'folder').length <= 500);
    assert.ok(items.filter((item) => item.kind === 'rule').length <= 500);
  });

  test('nothing named makes this Mac reach over the network', async () => {
    for (const file of [
      '/net/host/share',
      '/Network/Servers/x',
      '/home/x',
      '/System/Volumes/Data/net/host/x',
      '/system/volumes/data/Home/x',
      '/./net/x',
      '/Users/../net/x',
      '//NET/x',
      '/Home',
    ]) {
      assert.equal(mayLookFor(file), false, file);
    }
    for (const file of [
      '/Users/x',
      '/Volumes/Work',
      '/network-notes',
      '/System/Volumes/Data/Users/x',
      '/',
    ]) {
      assert.equal(mayLookFor(file), true, file);
    }
    const looked: string[] = [];
    const { items } = await gatherStillNeeded({
      isThere: async (where) => {
        looked.push(where);
        return false;
      },
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            rules: async () => ({ paused: false, rules: [] }),
            quicklinks: () => [link('q-net', { template: '/net/evil/x' })],
            recipes: async () => [
              recipe('r-net', 'Over the Network', {
                end: { save: { folder: '/Network/Servers/evil' } },
              }),
            ],
          }),
        ),
    });
    assert.deepEqual(looked, []);
    assert.ok(!items.some((item) => item.kind === 'folder'));
  });

  test('a disk that stops answering isn’t waited for', async () => {
    let looks = 0;
    const started = Date.now();
    const { items } = await gatherStillNeeded({
      lookMs: 20,
      isThere: (where) => {
        looks += 1;
        // The first answers; the next never does.
        return where.endsWith('0')
          ? Promise.resolve(false)
          : new Promise(() => {});
      },
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            rules: async () => ({ paused: false, rules: [] }),
            recipes: async () => [],
            quicklinks: () =>
              Array.from({ length: 50 }, (_, i) =>
                link(`q${i}`, { template: path.join(gone, String(i)) }),
              ),
          }),
        ),
    });
    // One said missing, one waited for briefly, and none looked at after.
    assert.equal(looks, 2);
    assert.deepEqual(
      items.filter((item) => item.kind === 'folder').map((item) => item.key),
      ['folder:quicklink:q0'],
    );
    assert.ok(Date.now() - started < 2_000);
  });

  test('a rule whose folder is gone isn’t offered to turn on, however many other folders are missing', async () => {
    const lost = 'e'.repeat(32);
    const { items } = await gatherStillNeeded({
      launcher: () =>
        launcherStillNeeded(
          launcherParts({
            quicklinks: () =>
              Array.from({ length: 500 }, (_, i) =>
                link(`q${i}`, { template: path.join(gone, String(i)) }),
              ),
            recipes: async () => [],
            rules: async () => ({
              paused: false,
              rules: [ruleView(lost, { folder: gone })],
            }),
          }),
        ),
    });
    assert.ok(!items.some((item) => item.key === `rule:${lost}`));
    assert.equal(items.filter((item) => item.kind === 'folder').length, 500);
  });
});

// An Offlane folder in use, real, with what its scripts folder may hold: the
// folder's own code names them, as it does on a Mac.
const uid = process.getuid?.() ?? 0;
const offlane = path.join(root, 'Offlane');
const scriptsHere = scriptsFolderIn(offlane);
mkdirSync(scriptsHere, { recursive: true, mode: 0o700 });
const writeScript = (name: string, text: string, mode = 0o700) => {
  const file = path.join(scriptsHere, name);
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
};
const command = (title: string) =>
  `#!/bin/sh\n# @offlane.title ${title}\necho secret-content\n`;
writeScript('tidy-desktop.sh', command('Tidy Desktop'));
// Not executable, as a folder kept in step may leave it: still the folder's.
writeScript('say-hello.py', command('Say Hello'), 0o600);
// Not a command: it says nothing of itself.
writeScript('notes.txt', 'Just notes.\n');
// Hidden, a link and a folder are never named.
writeScript('.hidden.sh', command('Hidden'));
symlinkSync(path.join(home, 'notes.txt'), path.join(scriptsHere, 'linked.sh'));
mkdirSync(path.join(scriptsHere, 'more.sh'));
// Too big to be a script.
writeScript('huge.sh', command('Huge') + 'x'.repeat(1024 * 1024 + 1));

/** The launcher with Script Commands off, or on. */
const launcherWithScripts = (off: boolean) => () =>
  launcherStillNeeded(
    launcherParts({
      scriptsOff: () => off,
      quicklinks: () => [],
      recipes: async () => [],
      rules: async () => ({ paused: false, rules: [] }),
    }),
  );

describe('the scripts an Offlane folder holds that stay off here', () => {
  test('named from the real folder while Script Commands are off, by name only', async () => {
    const asked: number[] = [];
    const gathered = await gatherStillNeeded({
      launcher: launcherWithScripts(true),
      folderScripts: (max) => {
        asked.push(max);
        return scriptNamesIn(scriptsHere, uid, max);
      },
    });
    assert.deepEqual(asked, [MAX_OF_A_KIND]);
    assert.deepEqual(gathered.scriptsOff, ['say-hello.py', 'tidy-desktop.sh']);
    // The list itself is as it was.
    assert.ok(gathered.items.some((item) => item.kind === 'script'));
    const page = stillNeededPage(gathered.items, 0, 1, gathered.scriptsOff);
    assert.deepEqual(page.scriptsOff, ['say-hello.py', 'tidy-desktop.sh']);
    // Neither a path nor anything a script holds is given.
    const said = JSON.stringify(page);
    assert.doesNotMatch(said, new RegExp(root.replace(/\W/g, '.')));
    assert.doesNotMatch(said, /secret-content|Tidy Desktop/);
  });

  test('nothing is said, or read, while Script Commands are on', async () => {
    let asked = 0;
    const gathered = await gatherStillNeeded({
      launcher: launcherWithScripts(false),
      folderScripts: (max) => {
        asked += 1;
        return scriptNamesIn(scriptsHere, uid, max);
      },
    });
    assert.equal(asked, 0);
    assert.equal('scriptsOff' in gathered, false);
    assert.equal('scriptsOff' in stillNeededPage(gathered.items, 0), false);
  });

  test('nothing is said with no folder in use, no scripts in it, or no launcher', async () => {
    for (const folderScripts of [
      () => null,
      () => Promise.resolve([]),
      (max: number) => scriptNamesIn(path.join(root, 'Nowhere'), uid, max),
    ]) {
      const gathered = await gatherStillNeeded({
        launcher: launcherWithScripts(true),
        folderScripts,
      });
      assert.equal('scriptsOff' in gathered, false);
    }
    const gathered = await gatherStillNeeded({
      launcher: () => null,
      folderScripts: (max) => scriptNamesIn(scriptsHere, uid, max),
    });
    assert.deepEqual(gathered, { items: [] });
  });

  test('a folder that can’t be read leaves them out, said plainly, and the rest is listed', async () => {
    const lines: string[] = [];
    const gathered = await gatherStillNeeded({
      launcher: launcherWithScripts(true),
      folderScripts: () => {
        throw new Error(`EACCES at ${scriptsHere}`);
      },
      log: (line) => lines.push(line),
    });
    assert.equal('scriptsOff' in gathered, false);
    assert.ok(gathered.items.length > 0);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /EACCES|\//);
  });

  test('a launcher that can’t say whether they are off is taken to have them on', async () => {
    const said = await launcherStillNeeded(
      launcherParts({
        scriptsOff: () => {
          throw new Error('No store');
        },
      }),
    );
    assert.equal('scriptsOff' in said, false);
    assert.equal(
      (await launcherStillNeeded(launcherParts({ scriptsOff: () => true })))
        .scriptsOff,
      true,
    );
    assert.equal(
      'scriptsOff' in (await launcherStillNeeded(launcherParts())),
      false,
    );
  });

  test('the names are read from the folder, at most as many as asked', async () => {
    assert.deepEqual(await scriptNamesIn(scriptsHere, uid, 1), [
      'say-hello.py',
    ]);
    // Another's scripts aren't named.
    assert.deepEqual(await scriptNamesIn(scriptsHere, uid + 1, 10), []);
    // A file where the folder should be is no folder.
    assert.deepEqual(
      await scriptNamesIn(path.join(scriptsHere, 'notes.txt'), uid, 10),
      [],
    );
    // A link to the folder is followed, as the folder may be reached so.
    const linked = path.join(root, 'linked-scripts');
    symlinkSync(scriptsHere, linked);
    assert.deepEqual(await scriptNamesIn(linked, uid, 10), [
      'say-hello.py',
      'tidy-desktop.sh',
    ]);
  });
});
