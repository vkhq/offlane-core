// SPDX-License-Identifier: GPL-3.0-or-later
// The folders everyone has, as rows of the main search: found by name and
// by a few other words, offered only where they are on this Mac and only
// for something typed, kept by ids that name the folder rather than its
// path, and opened in Finder. The disk is faked, except where a drag needs
// a real folder, which is made in a temporary one.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  checkItemId,
  checkRunRequest,
  describeActions,
} from '../../../shared/launcher/commands';
import {
  COMMON_FOLDERS,
  type CommonFolderSearch,
  commonFolderItem,
  commonFolderOf,
  searchCommonFolders,
  shortPath,
  withoutSameFolders,
} from '../../../shared/launcher/commonFolders';
import { deepLinkFor } from '../../../shared/launcher/deepLink';
import type { Effect } from '../../../shared/launcher/effects';
import { pinnable, readItemIds } from '../../../shared/launcher/pins';
import type { LauncherItem, ScoredItem } from '../../../shared/launcher/types';
import {
  type ActionDeps,
  deepLinkItem,
  filesToDrag,
  listActions,
  nameOfItem,
  runHotkey,
  runItem,
} from '../../../src/launcher/actions';
import { Effects } from '../../../src/launcher/effects';
import {
  NO_CONTEXT,
  type OrderedInput,
  orderedAnswer,
} from '../../../src/launcher/ordered';
import { countedItem } from '../../../src/launcher/usage';

const HOME = '/Users/someone';
const NOW = Date.UTC(2026, 11, 12);

/** Every folder there but those named. */
const allBut =
  (...missing: string[]) =>
  (where: string) =>
    !missing.includes(where);

const ICLOUD = `${HOME}/Library/Mobile Documents/com~apple~CloudDocs`;

function search(
  text: string,
  given: Partial<CommonFolderSearch> = {},
): ScoredItem[] {
  return searchCommonFolders(text, {
    home: HOME,
    learnt: { frecency: {}, affinity: {}, now: NOW },
    pinned: [],
    hidden: [],
    exists: () => true,
    ...given,
  });
}

const ids = (found: readonly ScoredItem[]) => found.map(({ item }) => item.id);

describe('finding the folders everyone has', () => {
  test('"down" and "dl" find Downloads', () => {
    assert.equal(ids(search('down'))[0], 'folder:downloads');
    assert.equal(ids(search('dl'))[0], 'folder:downloads');
    assert.equal(ids(search('download'))[0], 'folder:downloads');
  });

  test('each is found by its other words', () => {
    const first = (text: string) => ids(search(text))[0];
    assert.equal(first('bin'), 'folder:trash');
    assert.equal(first('recycle'), 'folder:trash');
    assert.equal(first('docs'), 'folder:documents');
    assert.equal(first('photos'), 'folder:pictures');
    assert.equal(first('images'), 'folder:pictures');
    assert.equal(first('videos'), 'folder:movies');
    assert.equal(first('apps'), 'folder:applications');
    assert.equal(first('user'), 'folder:home');
    assert.equal(first('~'), 'folder:home');
    assert.equal(first('cloud'), 'folder:icloud-drive');
    assert.equal(first('desk'), 'folder:desktop');
    assert.equal(first('music'), 'folder:music');
  });

  test('iCloud Drive only when it is on this Mac', () => {
    assert.equal(ids(search('icloud'))[0], 'folder:icloud-drive');
    assert.deepEqual(ids(search('icloud', { exists: allBut(ICLOUD) })), []);
  });

  test('a folder that isn’t on this Mac isn’t offered', () => {
    const found = search('down', { exists: allBut(`${HOME}/Downloads`) });
    assert.ok(!ids(found).includes('folder:downloads'));
  });

  test('only the folders that match are looked for on the disk', () => {
    const asked: string[] = [];
    search('down', {
      exists: (where) => {
        asked.push(where);
        return true;
      },
    });
    assert.deepEqual(asked, [`${HOME}/Downloads`]);
  });

  test('nothing shows with nothing typed, and nothing is looked at', () => {
    const asked: string[] = [];
    const exists = (where: string) => {
      asked.push(where);
      return true;
    };
    assert.deepEqual(search('', { exists }), []);
    assert.deepEqual(search('   ', { exists }), []);
    assert.deepEqual(asked, []);
  });

  test('a pinned folder is given with nothing typed, for the Pinned section', () => {
    const pinned = ['folder:downloads', 'tool:compress-video'];
    assert.deepEqual(ids(search('', { pinned })), ['folder:downloads']);
    // Not when it is gone from this Mac, nor when it is hidden.
    assert.deepEqual(
      ids(search('', { pinned, exists: allBut(`${HOME}/Downloads`) })),
      [],
    );
    assert.deepEqual(
      ids(search('', { pinned, hidden: ['folder:downloads'] })),
      [],
    );
  });

  test('a hidden folder is never listed', () => {
    const found = search('down', { hidden: ['folder:downloads'] });
    assert.ok(!ids(found).includes('folder:downloads'));
  });

  test('use lifts a folder, as for apps', () => {
    const plain = ids(search('d'));
    assert.notEqual(plain[0], 'folder:documents');
    const used = ids(
      search('d', {
        learnt: {
          frecency: { 'folder:documents': [5, NOW] },
          affinity: {},
          now: NOW,
        },
      }),
    );
    assert.equal(used[0], 'folder:documents');
  });

  test('an alias typed whole finds it', () => {
    const found = search('stuff', {
      learnt: {
        frecency: {},
        affinity: {},
        aliases: { 'folder:downloads': 'stuff' },
        now: NOW,
      },
    });
    assert.equal(ids(found)[0], 'folder:downloads');
  });
});

describe('a folder’s row', () => {
  test('is a file row of a folder, with ~ for home', () => {
    const downloads = COMMON_FOLDERS.find(({ key }) => key === 'downloads');
    assert.ok(downloads);
    const item = commonFolderItem(downloads, HOME);
    assert.equal(item.id, 'folder:downloads');
    assert.equal(item.source, 'file');
    assert.equal(item.folder, true);
    assert.equal(item.kind, undefined);
    assert.equal(item.title, 'Downloads');
    assert.equal(item.subtitle, '~/Downloads');
    assert.equal(item.actions[0], 'open');
    assert.ok(!item.actions.includes('trash'));
    const rows = new Map(
      COMMON_FOLDERS.map((one) => [one.key, commonFolderItem(one, HOME)]),
    );
    assert.equal(rows.get('home')?.subtitle, '~');
    assert.equal(rows.get('applications')?.subtitle, '/Applications');
    assert.equal(rows.get('trash')?.subtitle, '~/.Trash');
    assert.equal(
      rows.get('icloud-drive')?.subtitle,
      '~/Library/Mobile Documents/com~apple~CloudDocs',
    );
    assert.equal(shortPath('/Users/someoneelse', HOME), '/Users/someoneelse');
  });

  test('ids are the same on every Mac and name no path', () => {
    const one = commonFolderItem(COMMON_FOLDERS[3]!, '/Users/a');
    const other = commonFolderItem(COMMON_FOLDERS[3]!, '/Users/b/');
    assert.equal(one.id, other.id);
    for (const folder of COMMON_FOLDERS) {
      const { id } = commonFolderItem(folder, HOME);
      assert.match(id, /^folder:[a-z-]+$/);
      assert.equal(commonFolderOf(id), folder);
    }
    assert.equal(commonFolderOf('folder:nowhere'), null);
    assert.equal(commonFolderOf(`folder:${HOME}`), null);
    assert.equal(commonFolderOf(42), null);
  });

  test('pins, hides, aliases and links keep it by its id', () => {
    assert.equal(pinnable('folder:downloads'), true);
    // Never a path.
    assert.equal(pinnable(`folder:${HOME}/Downloads`), false);
    assert.equal(pinnable(`file:${HOME}/Downloads`), false);
    assert.deepEqual(
      readItemIds(['folder:downloads', 'folder:/etc', 'app:x'], 5),
      ['folder:downloads', 'app:x'],
    );
  });

  test('is never listed twice for the same folder', () => {
    const folders = search('down').map(({ item }) => item);
    const byPath: ScoredItem = {
      item: {
        id: `file:${HOME}/Downloads`,
        source: 'file',
        title: 'Downloads',
        folder: true,
        actions: ['open'],
      },
      score: 1,
    };
    const other: ScoredItem = {
      item: { ...byPath.item, id: `file:${HOME}/Downloads/Old` },
      score: 1,
    };
    assert.deepEqual(
      withoutSameFolders([byPath, other], folders, HOME).map(
        ({ item }) => item.id,
      ),
      [other.item.id],
    );
    assert.equal(withoutSameFolders([byPath], [], HOME).length, 1);
  });

  test('its use is counted as a file’s, without its id', () => {
    assert.deepEqual(countedItem('folder:downloads'), { item_kind: 'file' });
  });
});

describe('the page naming a folder', () => {
  test('one of the folders is taken by id from any show, nothing else', () => {
    const item = checkItemId('folder:downloads', new Set());
    assert.equal(item?.kind, 'folder');
    assert.equal(checkItemId('folder:nowhere', new Set()), null);
    assert.equal(checkItemId('folder:../../etc', new Set()), null);
    assert.equal(checkItemId(`folder:${HOME}/Downloads`, new Set()), null);
  });

  test('only its own actions: never Move to Trash, nor a tool', () => {
    const run = (action: string, more: object = {}) =>
      checkRunRequest(
        { itemId: 'folder:trash', action, query: 'bin', ...more },
        new Set(['compress-video']),
      );
    assert.equal(run('open')?.kind, 'folder');
    assert.equal(run('copy-path')?.action, 'copy-path');
    assert.equal(run('trash'), null);
    assert.equal(run('open-in-tool', { toolId: 'compress-video' }), null);
    assert.equal(run('remove-app'), null);
  });

  test('⌘K lists what a folder offers, named as for a file', () => {
    const item = checkItemId('folder:downloads', new Set());
    assert.ok(item);
    const actions = describeActions(item);
    assert.equal(actions[0]?.title, 'Open');
    assert.equal(actions[0]?.shortcut, '↵');
    const reveal = actions.find(({ id }) => id === 'reveal');
    assert.equal(reveal?.shortcut, '⌘↵');
    assert.ok(actions.some(({ id }) => id === 'pin'));
    assert.ok(actions.some(({ id }) => id === 'set-alias'));
    assert.ok(actions.every(({ id }) => id !== 'trash'));
    assert.ok(actions.every(({ destructive }) => !destructive));
  });
});

/** The launcher's deps, with the folders on the disk as `exists` says. */
function fakeDeps(
  home: string,
  exists: (where: string) => boolean = () => true,
  overrides: Partial<ActionDeps> = {},
) {
  const used: string[] = [];
  const batches: Effect[][] = [];
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    return true;
  });
  const none = { has: () => false, lookup: () => null };
  const deps = {
    fx,
    catalog: {
      ids: new Set<string>(),
      names: new Map(),
      launches: () => new Map(),
    },
    store: {
      recordUse: (itemId: string) => used.push(itemId),
      forget: () => {},
      calcEntry: () => undefined,
      getSettings: () => ({ useFinderSelection: false }),
    },
    apps: {
      has: () => false,
      lookup: () => undefined,
      find: () => undefined,
      admit: () => {},
    },
    files: { has: () => false, lookup: () => undefined },
    outputs: { has: () => false, lookup: () => undefined },
    copiedLink: { lookup: () => null },
    finder: { lookup: () => null },
    held: { ...none, state: () => null, paths: () => [] },
    quickRuns: { offers: () => false, can: () => false },
    system: { refused: () => false },
    timers: { has: () => false },
    clipboard: { has: () => false },
    snippets: { has: () => false },
    scripts: { has: () => false, admit: () => {}, titleOf: () => null },
    quicklinks: { get: () => undefined },
    bindings: { hotkeyMode: () => 'open' },
    commonFolders: {
      pathOf: (folder: (typeof COMMON_FOLDERS)[number]) => {
        const where = folder.where(home);
        return exists(where) ? where : null;
      },
    },
    ...overrides,
  } as unknown as ActionDeps;
  return { deps, used, batches };
}

async function act(
  itemId: string,
  action: string,
  fake: ReturnType<typeof fakeDeps>,
) {
  const acted = await fake.deps.fx.collect(() =>
    runItem({ itemId, action, query: 'd' }, fake.deps),
  );
  return {
    result: acted.value,
    all: [...fake.batches.flat(), ...acted.effects],
  };
}

describe('running a folder', () => {
  test('↵ opens it, and its use is learnt', async () => {
    const fake = fakeDeps(HOME);
    const { result, all } = await act('folder:downloads', 'open', fake);
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual(all, [
      { kind: 'hide' },
      { kind: 'open', path: `${HOME}/Downloads` },
    ]);
    assert.deepEqual(fake.used, ['folder:downloads']);
  });

  test('the Trash opens as Finder’s own Trash folder', async () => {
    const { all } = await act('folder:trash', 'open', fakeDeps(HOME));
    assert.deepEqual(all.at(-1), { kind: 'open', path: `${HOME}/.Trash` });
  });

  test('Applications is the Mac’s, not the home folder’s', async () => {
    const { all } = await act('folder:applications', 'open', fakeDeps(HOME));
    assert.deepEqual(all.at(-1), { kind: 'open', path: '/Applications' });
  });

  test('⌘↵ shows it in Finder; its path and name are copied', async () => {
    const reveal = await act('folder:documents', 'reveal', fakeDeps(HOME));
    assert.deepEqual(reveal.all.at(-1), {
      kind: 'reveal',
      paths: [`${HOME}/Documents`],
    });
    const copied = await act('folder:documents', 'copy-path', fakeDeps(HOME));
    assert.deepEqual(copied.all[0], {
      kind: 'copy',
      text: `${HOME}/Documents`,
    });
    const named = await act('folder:icloud-drive', 'copy-name', fakeDeps(HOME));
    assert.deepEqual(named.all[0], { kind: 'copy', text: 'iCloud Drive' });
  });

  test('one gone since it was listed says so, and opens nothing', async () => {
    const fake = fakeDeps(HOME, allBut(`${HOME}/Movies`));
    await assert.rejects(
      act('folder:movies', 'open', fake),
      /That folder isn’t on this Mac/,
    );
    assert.deepEqual(fake.batches.flat(), []);
    assert.deepEqual(fake.used, []);
  });

  test('without the folders, none opens', async () => {
    const fake = fakeDeps(HOME, () => true, { commonFolders: undefined });
    await assert.rejects(act('folder:music', 'open', fake));
  });

  test('Move to Trash is refused', async () => {
    const fake = fakeDeps(HOME);
    await assert.rejects(
      act('folder:downloads', 'trash', fake),
      /Unknown item or action/,
    );
    assert.deepEqual(fake.batches.flat(), []);
  });

  test('a hotkey and a link open it with no panel', async () => {
    const fake = fakeDeps(HOME);
    const acted = await fake.deps.fx.collect(() =>
      runHotkey('folder:pictures', fake.deps),
    );
    // Carried out before the use is learnt, so it is among those done.
    assert.deepEqual([...fake.batches.flat(), ...acted.effects].at(-1), {
      kind: 'open',
      path: `${HOME}/Pictures`,
    });
    assert.equal(
      deepLinkItem(deepLinkFor('folder:pictures'), fake.deps),
      'folder:pictures',
    );
    assert.equal(deepLinkItem(deepLinkFor('folder:nowhere'), fake.deps), null);
  });

  test('a hotkey for one that was hidden runs nothing', async () => {
    const fake = fakeDeps(HOME, () => true, {
      pins: { isOff: () => true } as unknown as ActionDeps['pins'],
    });
    await assert.rejects(runHotkey('folder:pictures', fake.deps), /turned off/);
  });

  test('it is named for Keys and Names', () => {
    const { deps } = fakeDeps(HOME);
    assert.equal(nameOfItem('folder:icloud-drive', deps), 'iCloud Drive');
  });

  test('⌘K lists its actions', () => {
    const { deps } = fakeDeps(HOME);
    const actions = listActions({ itemId: 'folder:home' }, deps);
    assert.deepEqual(
      actions.slice(0, 2).map(({ id }) => id),
      ['open', 'reveal'],
    );
  });
});

describe('dragging a folder out', () => {
  let home = '';
  before(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folders-')));
    mkdirSync(path.join(home, 'Downloads'));
  });
  after(() => rm(home, { recursive: true, force: true }));

  test('drags the folder itself, only while it is there', () => {
    const { deps } = fakeDeps(home);
    assert.deepEqual(filesToDrag('folder:downloads', deps), [
      path.join(home, 'Downloads'),
    ]);
    // Not made here, so not there.
    assert.deepEqual(filesToDrag('folder:movies', deps), []);
  });
});

/** The answer a face draws for `query`, given what the core found. */
function answer(
  query: string,
  items: readonly ScoredItem[],
  pinned: string[] = [],
  settings: LauncherItem[] = [],
) {
  const input: OrderedInput = {
    query,
    now: NOW,
    state: {
      enabledExternal: [],
      ready: [],
      cantRun: {},
      frecency: {},
      affinity: {},
      aliases: {},
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: false,
      pins: { pinned, hidden: [] },
      returnOnFile: 'actions',
      hints: [],
    },
    tools: [],
    main: { items, settings },
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  };
  return orderedAnswer(input);
}

describe('where a folder shows', () => {
  const app: ScoredItem = {
    item: {
      id: 'app:com.example.downloader',
      source: 'app',
      title: 'Downloader',
      actions: ['open'],
    },
    score: 0,
  };
  const option: LauncherItem = {
    id: 'setting:com.apple.Desktop-Settings.extension?downloads',
    source: 'setting',
    title: 'Downloads stacks',
    actions: ['open'],
  };

  test('among the results, first, and before System Settings', () => {
    const folders = search('down');
    const found = answer(
      'down',
      [{ ...app, score: folders[0]!.score }, ...folders],
      [],
      [option],
    );
    const headings = found.sections.map(({ heading }) => heading);
    assert.ok(
      headings.indexOf('Results') < headings.indexOf('System Settings'),
    );
    const results = found.sections.find(({ heading }) => heading === 'Results');
    const ids = (results?.items ?? []).map(({ id }) => id);
    // The launcher's own folder leads the rows named as surely; the app
    // that starts with it comes next, then commands with a word starting
    // with it.
    assert.equal(ids[0], 'folder:downloads');
    assert.ok(
      ids.indexOf('app:com.example.downloader') <
        ids.indexOf('command:system-shut-down'),
    );
  });

  test('↵ opens it, even when ↵ on a file shows what can be done', () => {
    const found = answer('down', search('down'));
    const footer = found.footers['folder:downloads'] ?? [];
    assert.deepEqual(footer[0], { label: 'Open', keys: ['↵'] });
    assert.deepEqual(footer[1], {
      label: 'Reveal in Finder',
      keys: ['⌘', '↵'],
    });
    // A folder isn't held with ⇥.
    assert.ok(footer.every(({ label }) => label !== 'Hold'));
    assert.equal(found.secondary['folder:downloads'], 'reveal');
  });

  test('pinned, it is at the top of the empty launcher, and nowhere else', () => {
    const pinned = ['folder:downloads'];
    const found = answer('', search('', { pinned }), pinned);
    const all = found.sections.flatMap(({ heading, items }) =>
      items.map(({ id }) => `${heading}:${id}`),
    );
    assert.deepEqual(
      all.filter((one) => one.endsWith('folder:downloads')),
      ['Pinned:folder:downloads'],
    );
  });

  test('not pinned, the empty launcher doesn’t suggest it', () => {
    const found = answer('', search(''));
    assert.ok(
      found.sections.every(({ items }) =>
        items.every(({ id }) => !id.startsWith('folder:')),
      ),
    );
  });
});
