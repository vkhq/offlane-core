import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { aliasProblem, MAX_HOTKEYS } from '../../shared/launcher/bindings';
import { mayHaveHotkey } from '../../shared/launcher/commands';
import type { KeysPage } from '../../shared/launcher/keysPage';
import { snippetItemId } from '../../shared/launcher/snippets';
import {
  ItemBindings,
  ItemHotkeys,
} from '../../src/launcher/features/bindings';
import { KeysAndNames } from '../../src/launcher/features/keys';
import { SystemHotkeys } from '../../src/launcher/features/systemHotkeys';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';

const dir = mkdtempSync(path.join(tmpdir(), 'keys-'));
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(dir, { recursive: true, force: true });
});

const stock = readFileSync(
  path.join(__dirname, 'fixtures', 'symbolichotkeys', 'stock.plist'),
  'utf8',
);

const NOW = 1_800_000_000_000;
const SNIPPET = '0'.repeat(32);
const ASKS_TWICE = 'command:system-empty-trash';

/** The page, over a real store and real bindings, with hotkeys macOS gives
 *  unless another app has them, and snippets kept in a list. */
function setup({
  taken = [] as string[],
  shortcuts = stock as string | null,
  hidden = [] as string[],
} = {}) {
  const store = new LauncherStore(path.join(dir, `${stores.length}.json`));
  stores.push(store);
  const held = new Map<string, () => void>();
  const state = {
    gone: new Set<string>(),
    off: new Set<string>(),
    launcherOk: true,
    reads: 0,
    settingsKnown: false,
  };
  const nameOf = (itemId: string) =>
    state.gone.has(itemId)
      ? null
      : itemId.startsWith('quicklink:')
        ? (store.quicklinks().find(({ id }) => `quicklink:${id}` === itemId)
            ?.name ?? null)
        : itemId
            .replace(/^\w+:/, '')
            .replace(/^.*\//, '')
            .replace(/\.app$/, '');
  const snippetList = [
    { id: SNIPPET, name: 'Signature', keyword: 'sig' as string | null },
    { id: '1'.repeat(32), name: 'No Keyword', keyword: null },
  ];
  // The quicklinks as listed: those still being taken in aren't.
  const shown = () =>
    store.quicklinks().filter(({ id }) => !hidden.includes(id));
  const bindings: ItemBindings = new ItemBindings({
    store,
    quicklinks: shown,
    views: new Views(() => {}),
    hotkeys: new ItemHotkeys({
      register: (accelerator, onPress) => {
        if (taken.includes(accelerator) || held.has(accelerator)) {
          return { ok: false };
        }
        held.set(accelerator, onPress);
        return { ok: true };
      },
      unregister: (accelerator) => void held.delete(accelerator),
      onPress: () => {},
    }),
    on: () => true,
    nameOf,
    keywordOwner: (alias) => {
      const owner = snippetList.find(
        ({ keyword }) => keyword?.toLowerCase() === alias.toLowerCase(),
      );
      return owner ? `The snippet “${owner.name}”` : null;
    },
    off: (itemId) => state.off.has(itemId),
  });
  const keys = new KeysAndNames({
    store,
    quicklinks: shown,
    bindings,
    snippets: {
      keywords: () =>
        snippetList.flatMap(({ id, name, keyword }) =>
          keyword ? [{ id, name, keyword }] : [],
        ),
      setKeyword: async (id, keyword) => {
        const one = snippetList.find((entry) => entry.id === id);
        if (!one) throw new Error('That snippet isn’t there any more');
        if (keyword) {
          const problem =
            aliasProblem(keyword) ??
            (bindings.aliasTaken(keyword, '') ? 'Something has that' : null);
          if (problem) return problem;
        }
        one.keyword = keyword || null;
        return null;
      },
    },
    system: new SystemHotkeys(async () => {
      state.reads += 1;
      if (shortcuts === 'fail') throw new Error('unreadable');
      return shortcuts;
    }),
    nameOf,
    off: (itemId) => state.off.has(itemId),
    settingsKnown: () => state.settingsKnown,
    launcherHotkeyOk: () => state.launcherOk,
    setLauncherHotkey: async (hotkey) => {
      if (taken.includes(hotkey)) return false;
      store.setSettings({ hotkey });
      return true;
    },
    now: () => NOW,
  });
  return { store, bindings, keys, held, state, snippetList };
}

/** A page's rows as "kind title alias hotkey", with a mark when off. */
const listed = (page: KeysPage) =>
  page.rows.map(({ kind, title, alias, hotkey, off }) =>
    [kind, title, alias ?? '-', hotkey ?? '-', ...(off ? ['off'] : [])].join(
      ' | ',
    ),
  );

const rowOf = (page: KeysPage, itemId: string) => {
  const row = page.rows.find((one) => one.itemId === itemId);
  assert.ok(row, `no row ${itemId}`);
  return row;
};

describe('the page of keys and names', () => {
  test('every short name and hotkey, by kind: the launcher’s, items’, quicklinks’ and snippets’', async () => {
    const { store, keys } = setup();
    store.saveQuicklink({
      id: 'yt',
      name: 'YouTube',
      template: 'https://example.com/?q={query}',
      alias: 'yt',
    });
    store.saveQuicklink({
      id: 'plain',
      name: 'Plain',
      template: 'https://example.com/',
    });
    await keys.set({ itemId: 'tool:compress-video', alias: 'cv' });
    await keys.set({ itemId: 'tool:trim-video', hotkey: 'Control+Alt+T' });
    await keys.set({
      itemId: 'app:/Applications/Notes.app',
      alias: 'nn',
      hotkey: 'Control+Alt+N',
    });
    await keys.set({ itemId: 'quicklink:yt', hotkey: 'Control+Alt+Y' });
    const page = await keys.page();
    assert.deepEqual(listed(page), [
      'launcher | Show Launcher | - | Alt+Space',
      'tool | compress-video | cv | -',
      'tool | trim-video | - | Control+Alt+T',
      'app | Notes | nn | Control+Alt+N',
      'quicklink | YouTube | yt | Control+Alt+Y',
      'snippet | Signature | sig | -',
    ]);
    assert.equal(page.total, 6);
    assert.equal(page.next, undefined);
    assert.equal(page.systemKnown, true);
    assert.ok(page.rows.every(({ problems }) => problems.length === 0));
    assert.deepEqual(rowOf(page, 'launcher').can, {
      alias: false,
      hotkey: true,
      remove: false,
    });
    assert.deepEqual(rowOf(page, snippetItemId(SNIPPET)).can, {
      alias: true,
      hotkey: false,
      remove: true,
    });
  });

  test('each part is changed alone, and removed alone', async () => {
    const { keys, store, held } = setup();
    const itemId = 'tool:compress-video';
    await keys.set({ itemId, alias: ' cv ', hotkey: 'Control+Alt+C' });
    assert.deepEqual(store.bindings()[itemId], {
      alias: 'cv',
      hotkey: 'Control+Alt+C',
    });
    await keys.set({ itemId, hotkey: 'Control+Alt+V' });
    assert.deepEqual(store.bindings()[itemId], {
      alias: 'cv',
      hotkey: 'Control+Alt+V',
    });
    // The one before is let go of, and the new one held.
    assert.deepEqual([...held.keys()], ['Control+Alt+V']);
    await keys.set({ itemId, alias: null });
    assert.deepEqual(store.bindings()[itemId], { hotkey: 'Control+Alt+V' });
    const { page, errors } = await keys.set({ itemId, hotkey: '' });
    assert.equal(errors, undefined);
    assert.deepEqual(store.bindings(), {});
    assert.deepEqual([...held.keys()], []);
    assert.deepEqual(listed(page), [
      'launcher | Show Launcher | - | Alt+Space',
      'snippet | Signature | sig | -',
    ]);
  });

  test('a quicklink not listed yet has no row, nor its short name', async () => {
    const { keys, store, bindings } = setup({ hidden: ['theirs'] });
    store.saveQuicklink({
      id: 'theirs',
      name: 'Theirs',
      template: 'https://t.example/',
      alias: 'th',
    });
    const page = await keys.page();
    assert.ok(!page.rows.some((row) => row.itemId === 'quicklink:theirs'));
    assert.equal(bindings.aliasTaken('th', ''), false);
    assert.deepEqual(bindings.aliases(), {});
    await assert.rejects(
      keys.set({ itemId: 'quicklink:theirs', alias: 'x' }),
      /isn’t there any more/,
    );
  });

  test('a quicklink’s short name is kept with the link, and removed there', async () => {
    const { keys, store } = setup();
    store.saveQuicklink({
      id: 'yt',
      name: 'YouTube',
      template: 'https://example.com/',
    });
    await keys.set({ itemId: 'quicklink:yt', alias: 'yt' });
    assert.equal(store.quicklinks()[0].alias, 'yt');
    assert.deepEqual(store.bindings(), {});
    await keys.set({ itemId: 'quicklink:yt', alias: '' });
    assert.equal(store.quicklinks()[0].alias, undefined);
    assert.equal(store.quicklinks()[0].name, 'YouTube');
  });

  test('a snippet’s keyword is the snippet’s to keep', async () => {
    const { keys, store, snippetList } = setup();
    const itemId = snippetItemId(SNIPPET);
    await keys.set({ itemId, alias: 'sign' });
    assert.equal(snippetList[0].keyword, 'sign');
    assert.deepEqual(store.bindings(), {});
    const { page } = await keys.set({ itemId, alias: null });
    assert.equal(snippetList[0].keyword, null);
    assert.equal(
      page.rows.some((row) => row.kind === 'snippet'),
      false,
    );
  });

  test('the launcher’s own hotkey is changed in its settings', async () => {
    const { keys, store } = setup();
    const { errors } = await keys.set({
      itemId: 'launcher',
      hotkey: 'Control+Alt+Space',
    });
    assert.equal(errors, undefined);
    assert.equal(store.getSettings().hotkey, 'Control+Alt+Space');
  });
});

describe('what the page refuses', () => {
  test('a short name or hotkey something else has', async () => {
    const { keys, store } = setup();
    await keys.set({
      itemId: 'tool:compress-video',
      alias: 'cv',
      hotkey: 'Control+Alt+C',
    });
    const { errors } = await keys.set({
      itemId: 'tool:trim-video',
      alias: 'CV',
      hotkey: 'Control+Alt+C',
    });
    assert.deepEqual(errors, {
      alias: 'Something else has that alias',
      hotkey: 'Another item has that one',
    });
    assert.equal(store.bindings()['tool:trim-video'], undefined);
    assert.deepEqual(
      (await keys.set({ itemId: 'tool:trim-video', alias: 'SIG' })).errors,
      { alias: 'The snippet “Signature” has that as its keyword' },
    );
    assert.deepEqual(
      (await keys.set({ itemId: 'tool:trim-video', hotkey: 'Alt+Space' }))
        .errors,
      { hotkey: 'The launcher itself has that one' },
    );
    assert.deepEqual(
      (await keys.set({ itemId: 'launcher', hotkey: 'Control+Alt+C' })).errors,
      { hotkey: 'An item has that one' },
    );
    assert.equal(store.getSettings().hotkey, 'Alt+Space');
  });

  test('a part that is fine is still kept when the other is refused', async () => {
    const { keys, store } = setup();
    const { errors } = await keys.set({
      itemId: 'tool:compress-video',
      alias: 'cv',
      hotkey: 'Command+C',
    });
    assert.deepEqual(errors, { hotkey: 'Every app uses that one' });
    assert.deepEqual(store.bindings()['tool:compress-video'], { alias: 'cv' });
  });

  test('a hotkey another app has: the one before stays', async () => {
    const { keys, store, held } = setup({
      taken: ['Control+Alt+X', 'Control+Alt+L'],
    });
    const itemId = 'tool:compress-video';
    await keys.set({ itemId, hotkey: 'Control+Alt+C' });
    const { errors } = await keys.set({ itemId, hotkey: 'Control+Alt+X' });
    assert.deepEqual(errors, {
      hotkey: 'Another app is using it, or macOS refused it',
    });
    assert.deepEqual(store.bindings()[itemId], { hotkey: 'Control+Alt+C' });
    assert.deepEqual([...held.keys()], ['Control+Alt+C']);
    assert.deepEqual(
      (await keys.set({ itemId: 'launcher', hotkey: 'Control+Alt+L' })).errors,
      { hotkey: 'Another app is using it, or macOS refused it' },
    );
    assert.equal(store.getSettings().hotkey, 'Alt+Space');
  });

  test('what isn’t a hotkey, or a name', async () => {
    const { keys, store } = setup();
    for (const hotkey of ['G', 'Shift+G', 'rm -rf', 'Command+']) {
      const { errors } = await keys.set({ itemId: 'tool:a', hotkey });
      assert.deepEqual(
        errors,
        { hotkey: 'Use ⌘, ⌃ or ⌥ with another key' },
        hotkey,
      );
    }
    assert.deepEqual(
      (await keys.set({ itemId: 'tool:a', alias: ';x' })).errors,
      {
        alias: 'Start with a letter or a digit',
      },
    );
    assert.deepEqual(store.bindings(), {});
  });

  test('a hotkey for a snippet, or for what asks before it runs', async () => {
    const { keys, store } = setup();
    assert.equal(mayHaveHotkey(ASKS_TWICE), false);
    assert.deepEqual(
      (await keys.set({ itemId: ASKS_TWICE, hotkey: 'Control+Alt+E' })).errors,
      { hotkey: 'It asks before it runs, so it can’t have a hotkey' },
    );
    assert.deepEqual(
      (
        await keys.set({
          itemId: snippetItemId(SNIPPET),
          hotkey: 'Control+Alt+S',
        })
      ).errors,
      { hotkey: 'A snippet can’t have a hotkey' },
    );
    assert.deepEqual(store.bindings(), {});
    // It may still have a short name.
    await keys.set({ itemId: ASKS_TWICE, alias: 'bin' });
    const row = rowOf(await keys.page(), ASKS_TWICE);
    assert.deepEqual(row.can, { alias: true, hotkey: false, remove: true });
  });

  test('a short name for the launcher, or no hotkey for it', async () => {
    const { keys, store } = setup();
    assert.deepEqual(
      (await keys.set({ itemId: 'launcher', alias: 'll', hotkey: null }))
        .errors,
      {
        alias: 'The launcher has no short name',
        hotkey: 'The launcher needs a hotkey',
      },
    );
    assert.equal(store.getSettings().hotkey, 'Alt+Space');
  });

  test('more hotkeys than may be had', async () => {
    const { keys } = setup();
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    for (let at = 0; at < MAX_HOTKEYS; at += 1) {
      const { errors } = await keys.set({
        itemId: `tool:t${at}`,
        hotkey: `Control+Alt+Shift+${letters[at]}`,
      });
      assert.equal(errors, undefined);
    }
    assert.deepEqual(
      (await keys.set({ itemId: 'tool:more', hotkey: 'Control+Alt+Shift+Z' }))
        .errors,
      { hotkey: `${MAX_HOTKEYS} items can have a hotkey at most` },
    );
  });

  test('anything for an item that isn’t there, but removing what it had', async () => {
    const { keys, store, state, held } = setup();
    const itemId = 'app:/Applications/Old Notes.app';
    await keys.set({ itemId, alias: 'on', hotkey: 'Control+Alt+O' });
    state.gone.add(itemId);
    const row = rowOf(await keys.page(), itemId);
    // Named by its file, never by where it was.
    assert.equal(row.title, 'Old Notes');
    assert.equal(row.kind, 'app');
    assert.equal(row.off, true);
    assert.deepEqual(row.can, { alias: false, hotkey: false, remove: true });
    await assert.rejects(
      keys.set({ itemId, alias: 'new' }),
      /That isn’t there any more/,
    );
    await assert.rejects(
      keys.set({ itemId, hotkey: 'Control+Alt+P' }),
      /That isn’t there any more/,
    );
    await keys.set({ itemId, alias: null });
    assert.deepEqual(store.bindings()[itemId], { hotkey: 'Control+Alt+O' });
    await keys.set({ itemId, hotkey: null });
    assert.deepEqual(store.bindings(), {});
    assert.deepEqual([...held.keys()], []);
    // One with an id that names nothing is listed last, with no name.
    state.gone.add('file:/Users/someone/secret.txt');
    store.saveBinding('file:/Users/someone/secret.txt', { alias: 'zz' });
    const odd = rowOf(await keys.page(), 'file:/Users/someone/secret.txt');
    assert.equal(odd.kind, 'gone');
    assert.equal(odd.title, 'No Longer There');
  });
});

describe('a System Settings row an update took away', () => {
  const OPTION =
    'setting:com.apple.ControlCenter-Settings.extension/show-menu-bar-background';

  test('is marked missing once the Mac’s settings are known, and may still be removed', async () => {
    const { keys, store, state } = setup();
    await keys.set({ itemId: OPTION, alias: 'mbb' });
    assert.equal(rowOf(await keys.page(), OPTION).kind, 'setting');
    state.gone.add(OPTION);

    // Not yet read: it may only not be there yet, so nothing is said.
    const early = rowOf(await keys.page(), OPTION);
    assert.equal(early.missing, undefined);
    assert.equal(early.kind, 'setting');
    assert.equal(early.title, 'Show menu bar background');

    state.settingsKnown = true;
    const row = rowOf(await keys.page(), OPTION);
    assert.equal(row.missing, true);
    assert.equal(row.kind, 'setting');
    assert.equal(row.title, 'Show menu bar background');
    assert.deepEqual(row.can, { alias: false, hotkey: false, remove: true });
    // Kept, in case a later update brings it back.
    assert.deepEqual(store.bindings()[OPTION], { alias: 'mbb' });
    await assert.rejects(
      keys.set({ itemId: OPTION, alias: 'other' }),
      /That isn’t there any more/,
    );

    // Back again: no longer marked.
    state.gone.delete(OPTION);
    assert.equal(rowOf(await keys.page(), OPTION).missing, undefined);

    // Gone again, and removed.
    state.gone.add(OPTION);
    await keys.set({ itemId: OPTION, alias: null });
    assert.equal(store.bindings()[OPTION], undefined);
  });

  test('only a settings row is marked so', async () => {
    const { keys, state } = setup();
    const app = 'app:/Applications/Old Notes.app';
    await keys.set({ itemId: app, alias: 'on' });
    state.gone.add(app);
    state.settingsKnown = true;
    assert.equal(rowOf(await keys.page(), app).missing, undefined);
  });
});

describe('what is wrong, on the page', () => {
  test('a hotkey macOS has for itself is said, and still kept', async () => {
    const { keys, store } = setup();
    const { errors, page } = await keys.set({
      itemId: 'tool:compress-video',
      hotkey: 'Control+Up',
    });
    assert.equal(errors, undefined);
    assert.equal(store.bindings()['tool:compress-video'].hotkey, 'Control+Up');
    assert.deepEqual(rowOf(page, 'tool:compress-video').problems, [
      {
        on: 'hotkey',
        why: 'system',
        text: 'macOS uses it for Mission Control',
      },
    ]);
    await keys.set({ itemId: 'launcher', hotkey: 'Command+Space' });
    assert.deepEqual(rowOf(await keys.page(), 'launcher').problems, [
      {
        on: 'hotkey',
        why: 'system',
        text: 'macOS uses it for Show Spotlight Search',
      },
    ]);
  });

  test('macOS’s shortcuts are read again for each first part, and not for later ones', async () => {
    const { keys, state } = setup();
    await keys.page();
    await keys.page(0);
    assert.equal(state.reads, 2);
    await keys.page(200);
    assert.equal(state.reads, 2);
  });

  test('where they can’t be read, nothing is checked against them', async () => {
    const { keys } = setup({ shortcuts: 'fail' });
    const { page } = await keys.set({ itemId: 'tool:a', hotkey: 'Control+Up' });
    assert.equal(page.systemKnown, false);
    assert.deepEqual(rowOf(page, 'tool:a').problems, []);
  });

  test('the launcher’s hotkey macOS didn’t give, and nothing of it while it is off', async () => {
    const { keys, state, store } = setup();
    state.launcherOk = false;
    assert.deepEqual(rowOf(await keys.page(), 'launcher').problems, [
      {
        on: 'hotkey',
        why: 'refused',
        text: 'Another app is using it, or macOS refused it',
      },
    ]);
    store.setSettings({ enabled: false });
    const row = rowOf(await keys.page(), 'launcher');
    assert.equal(row.off, true);
    assert.deepEqual(row.problems, []);
  });

  test('a hidden item’s row is marked off, and its hotkey may still be changed', async () => {
    const { keys, state, held, store } = setup();
    const itemId = 'tool:compress-video';
    state.off.add(itemId);
    const { errors, page } = await keys.set({
      itemId,
      hotkey: 'Control+Alt+C',
    });
    assert.equal(errors, undefined);
    assert.equal(rowOf(page, itemId).off, true);
    assert.equal(store.bindings()[itemId].hotkey, 'Control+Alt+C');
    // Not held while its item is off.
    assert.deepEqual([...held.keys()], []);
  });
});

describe('hotkeys offered', () => {
  test('for the five used most that have none, skipping what is taken', async () => {
    const { keys, store, state } = setup();
    const use = (itemId: string, times: number) => {
      for (let at = 0; at < times; at += 1) store.recordUse(itemId, '', 1);
    };
    use('tool:compress-video', 9);
    use('tool:convert-video', 8);
    use('app:/Applications/Up.app', 7);
    use('tool:keyed', 20);
    use('tool:gone', 20);
    use('tool:hidden', 20);
    use(ASKS_TWICE, 20);
    use('file:/Users/someone/a.mp4', 20);
    use(snippetItemId(SNIPPET), 20);
    use('tool:trim-video', 3);
    use('tool:mute-video', 2);
    use('tool:least', 1);
    await keys.set({ itemId: 'tool:keyed', hotkey: 'Control+Alt+C' });
    state.gone.add('tool:gone');
    state.off.add('tool:hidden');
    const { suggestions } = await keys.page();
    assert.deepEqual(
      suggestions?.map(({ title, hotkey }) => `${title} ${hotkey}`),
      [
        // ⌃⌥C is an item's, so the next letter of its name.
        'compress-video Control+Alt+V',
        'convert-video Control+Alt+O',
        'Up Control+Alt+U',
        'trim-video Control+Alt+T',
        'mute-video Control+Alt+M',
      ],
    );
    // Only with the first part.
    assert.equal((await keys.page(200)).suggestions, undefined);
    // One taken up is offered no more, and the next most used is.
    await keys.set({ itemId: 'tool:compress-video', hotkey: 'Control+Alt+V' });
    const next = (await keys.page()).suggestions ?? [];
    assert.equal(next.length, 5);
    assert.equal(
      next.some(({ itemId }) => itemId === 'tool:compress-video'),
      false,
    );
    assert.equal(next.at(-1)?.itemId, 'tool:least');
  });

  test('never one macOS has for itself, nor the launcher’s', async () => {
    const { keys, store } = setup();
    store.setSettings({ hotkey: 'Control+Alt+S' });
    store.recordUse('tool:space', '', 1);
    // ⌃⌥Space is macOS's in these settings, so a name of digits can't
    // be offered it; and "S" is the launcher's.
    const { suggestions } = await keys.page();
    assert.deepEqual(
      suggestions?.map(({ hotkey }) => hotkey),
      ['Control+Alt+P'],
    );
  });

  test('none with nothing used', async () => {
    const { keys } = setup();
    assert.deepEqual((await keys.page()).suggestions, []);
  });
});
