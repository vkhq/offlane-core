import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  ItemBindings,
  ItemHotkeys,
} from '../../main/launcher/service/features/bindings';
import { LauncherStore } from '../../main/launcher/service/store';
import { Views } from '../../main/launcher/service/views';
import { aliasProblem, hotkeyProblem } from '../../shared/launcher/bindings';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import { rankScored } from '../../shared/launcher/rank';
import type { LauncherItem } from '../../shared/launcher/types';
import type { FormView } from '../../shared/launcher/views';

const dir = mkdtempSync(path.join(tmpdir(), 'bindings-'));
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(dir, { recursive: true, force: true });
});

/** The feature, with hotkeys macOS gives unless another app has them. */
function setup({
  taken = [] as string[],
  on = true,
  keywords = {} as Record<string, string>,
} = {}) {
  const store = new LauncherStore(path.join(dir, `${stores.length}.json`));
  stores.push(store);
  const views = new Views(() => {});
  const held = new Map<string, () => void>();
  const pressed: string[] = [];
  const log: string[] = [];
  const hotkeys = new ItemHotkeys({
    register: (accelerator, onPress) => {
      if (taken.includes(accelerator) || held.has(accelerator)) {
        return { ok: false };
      }
      held.set(accelerator, onPress);
      return { ok: true };
    },
    unregister: (accelerator) => {
      log.push(`drop ${accelerator}`);
      held.delete(accelerator);
    },
    onPress: (itemId) => void pressed.push(itemId),
  });
  const state = { on };
  const bindings = new ItemBindings({
    store,
    views,
    hotkeys,
    on: () => state.on,
    nameOf: (itemId) =>
      itemId.startsWith('tool:gone') ? null : itemId.replace(/^\w+:/, ''),
    keywordOwner: (alias) => keywords[alias.toLowerCase()] ?? null,
  });
  const submit = (pushed: unknown, values: object) => {
    const { viewId } = pushed as { viewId: string; view: FormView };
    return views.submit(viewId, values);
  };
  const setAlias = (itemId: string, alias: string) =>
    submit(bindings.aliasForm(itemId), { alias });
  const setHotkey = (itemId: string, hotkey: string) =>
    submit(bindings.hotkeyForm(itemId), { hotkey });
  return { store, bindings, held, pressed, log, state, setAlias, setHotkey };
}

const wrong = (result: { kind: string }) =>
  (result as { errors?: Record<string, string> }).errors;

describe('what can be one', () => {
  test('aliases', () => {
    for (const ok of ['dl', 'gif', 'Ü2', 'a-b.c_d', 'my project', 'C++']) {
      assert.equal(aliasProblem(ok), null, ok);
    }
    for (const bad of [
      '',
      ' a',
      'a ',
      'a  b',
      'a\nb',
      'f',
      'O',
      'f x',
      '-x',
      '=2',
      'x'.repeat(41),
    ]) {
      assert.ok(aliasProblem(bad), bad);
    }
  });

  test('hotkeys: not what every app uses', () => {
    for (const ok of ['Control+Alt+G', 'F5', 'Command+Shift+K', 'Alt+1']) {
      assert.equal(hotkeyProblem(ok), null, ok);
    }
    for (const bad of [
      'G',
      'Shift+G',
      'Command+C',
      'Command+Q',
      'nonsense',
      '',
    ]) {
      assert.ok(hotkeyProblem(bad), bad);
    }
  });
});

describe('aliases', () => {
  test('are set, changed and removed', async () => {
    const { bindings, setAlias, store } = setup();
    const result = await setAlias('tool:download-video', ' dl ');
    assert.ok(result.kind === 'done' && result.pop);
    assert.deepEqual(bindings.aliases(), { 'tool:download-video': 'dl' });
    await setAlias('tool:download-video', 'DL');
    assert.deepEqual(bindings.aliases(), { 'tool:download-video': 'DL' });
    await setAlias('tool:download-video', '');
    assert.deepEqual(store.bindings(), {});
  });

  test('are each one item’s, quicklinks among them', async () => {
    const { bindings, setAlias, store } = setup();
    store.saveQuicklink({
      id: 'q',
      name: 'Q',
      template: 'https://e.com/{query}',
      alias: 'yt',
    });
    await setAlias('tool:a', 'dl');
    for (const taken of ['dl', 'DL', 'yt']) {
      assert.ok(wrong(await setAlias('tool:b', taken))?.alias, taken);
    }
    assert.ok(wrong(await setAlias('quicklink:q', 'dl'))?.alias);
    assert.ok(wrong(await setAlias('tool:b', 'f'))?.alias);
    // A quicklink's is kept with it, and goes with it.
    await setAlias('quicklink:q', 'tube');
    assert.equal(store.quicklinks()[0].alias, 'tube');
    assert.deepEqual(bindings.aliases(), {
      'tool:a': 'dl',
      'quicklink:q': 'tube',
    });
    await setAlias('quicklink:q', '');
    assert.equal('alias' in store.quicklinks()[0], false);
    assert.deepEqual(Object.keys(store.bindings()), ['tool:a']);
  });

  test('a snippet’s keyword is refused, saying whose', async () => {
    const { setAlias, store } = setup({
      keywords: { sig: 'The snippet “Signature”' },
    });
    assert.equal(
      wrong(await setAlias('tool:a', 'SIG'))?.alias,
      'The snippet “Signature” has that as its keyword',
    );
    assert.deepEqual(store.bindings(), {});
  });

  test('typed whole, put their item first, whatever else matches', () => {
    const item = (id: string, title: string): LauncherItem => ({
      id,
      source: 'tool',
      title,
      actions: ['open'],
    });
    const items = [
      item('tool:dl', 'DL Manager'),
      item('tool:download-video', 'Download Video'),
      item('tool:zzz', 'Unrelated'),
    ];
    const now = 1;
    const first = (query: string, aliases = {}) =>
      rankScored(
        query,
        items,
        { frecency: { 'tool:dl': [50, 1] }, affinity: {}, aliases, now },
        8,
      )[0]?.item.id;
    const aliases = { 'tool:download-video': 'dl', 'tool:zzz': 'gif' };
    assert.equal(first('dl'), 'tool:dl');
    assert.equal(first('dl', aliases), 'tool:download-video');
    assert.equal(first(' DL ', aliases), 'tool:download-video');
    // Though nothing in its name matches.
    assert.equal(first('gif', aliases), 'tool:zzz');
    assert.equal(first('gi', aliases), undefined);
    assert.equal(first('dl m', aliases), 'tool:dl');
  });
});

describe('hotkeys', () => {
  test('are held once set, and run their item', async () => {
    const { held, pressed, setHotkey, log } = setup();
    await setHotkey('tool:a', 'Control+Alt+G');
    held.get('Control+Alt+G')?.();
    assert.deepEqual(pressed, ['tool:a']);
    await setHotkey('tool:a', 'Control+Alt+H');
    assert.deepEqual([...held.keys()], ['Control+Alt+H']);
    await setHotkey('tool:a', '');
    assert.equal(held.size, 0);
    assert.deepEqual(log, ['drop Control+Alt+G', 'drop Control+Alt+H']);
  });

  test('one that can’t be had is said so, and the one before kept', async () => {
    const { held, setHotkey, store } = setup({ taken: ['Alt+9'] });
    await setHotkey('tool:a', 'Alt+1');
    assert.match(
      wrong(await setHotkey('tool:a', 'Alt+9'))?.hotkey ?? '',
      /Another app/,
    );
    assert.deepEqual([...held.keys()], ['Alt+1']);
    assert.equal(store.bindings()['tool:a'].hotkey, 'Alt+1');
    assert.ok(wrong(await setHotkey('tool:b', 'Alt+9'))?.hotkey);
    assert.equal('tool:b' in store.bindings(), false);
  });

  test('the launcher’s own, another item’s, or every app’s are refused', async () => {
    const { held, setHotkey } = setup();
    await setHotkey('tool:a', 'Alt+1');
    for (const taken of ['Alt+Space', 'Alt+1', 'Command+C', 'rubbish']) {
      assert.ok(wrong(await setHotkey('tool:b', taken))?.hotkey, taken);
    }
    // Its own again is no change.
    assert.equal((await setHotkey('tool:a', 'Alt+1')).kind, 'done');
    assert.deepEqual([...held.keys()], ['Alt+1']);
  });

  test('20 at most', async () => {
    const { setHotkey, held } = setup();
    for (let n = 0; n < 20; n += 1) {
      await setHotkey(
        `tool:t${n}`,
        `Control+Alt+${String.fromCharCode(65 + n)}`,
      );
    }
    assert.equal(held.size, 20);
    assert.match(
      wrong(await setHotkey('tool:more', 'Alt+1'))?.hotkey ?? '',
      /20/,
    );
    assert.equal((await setHotkey('tool:t0', 'Alt+1')).kind, 'done');
  });

  test('are let go while the launcher is off', async () => {
    const { bindings, held, setHotkey, state } = setup();
    await setHotkey('tool:a', 'Alt+1');
    state.on = false;
    bindings.sync();
    assert.equal(held.size, 0);
    // Set meanwhile, one is kept for when it is on.
    assert.equal((await setHotkey('tool:b', 'Alt+2')).kind, 'done');
    state.on = true;
    bindings.sync();
    assert.deepEqual([...held.keys()], ['Alt+1', 'Alt+2']);
  });

  test('one not given is never let go of for its owner', () => {
    const { store, bindings, log } = setup({ taken: ['Alt+9'] });
    store.saveBinding('tool:a', { hotkey: 'Alt+9' });
    bindings.sync();
    store.saveBinding('tool:a', {});
    bindings.sync();
    assert.deepEqual(log, []);
  });
});

describe('in Settings', () => {
  test('lists them, with what macOS refused and what has gone', async () => {
    const { store, bindings, setAlias, setHotkey } = setup({
      taken: ['Alt+9'],
    });
    await setAlias('tool:b', 'bb');
    await setHotkey('tool:b', 'Alt+1');
    store.saveBinding('tool:a', { hotkey: 'Alt+9' });
    store.saveBinding('tool:gone', { alias: 'old' });
    bindings.sync();
    assert.deepEqual(bindings.rows(), [
      { itemId: 'tool:a', title: 'a', hotkey: 'Alt+9', hotkeyOk: false },
      {
        itemId: 'tool:b',
        title: 'b',
        alias: 'bb',
        hotkey: 'Alt+1',
        hotkeyOk: true,
      },
      { itemId: 'tool:gone', title: 'tool:gone (not found)', alias: 'old' },
    ]);
  });

  test('deletes one, its hotkey let go', async () => {
    const { bindings, held, setHotkey } = setup();
    await setHotkey('tool:a', 'Alt+1');
    bindings.remove('tool:a');
    assert.equal(held.size, 0);
    assert.deepEqual(bindings.rows(), []);
    assert.throws(() => bindings.remove(5));
    bindings.remove('never there');
  });

  test('what isn’t there any more can’t be given one', () => {
    const { bindings } = setup();
    assert.throws(() => bindings.aliasForm('tool:gone'), /any more/);
    assert.throws(() => bindings.hotkeyForm('tool:gone'), /any more/);
  });
});

describe('asking for them', () => {
  const toolIds = new Set(['trim-video']);
  const known = new Set(['app:x', 'file:y', 'quicklink:q']);
  const may = (itemId: string, action: string) =>
    checkRunRequest({ itemId, action, query: '' }, toolIds, known) !== null;

  test('for anything that stays: not files, nor what is offered for now', () => {
    for (const itemId of [
      'tool:trim-video',
      'command:history',
      'app:x',
      'quicklink:q',
    ]) {
      assert.ok(may(itemId, 'set-alias'), itemId);
      assert.ok(may(itemId, 'set-hotkey'), itemId);
    }
    for (const itemId of ['file:y', 'calc:answer', 'fallback:google']) {
      assert.ok(!may(itemId, 'set-alias'), itemId);
    }
  });

  test('a command asked for twice has an alias, but no hotkey', () => {
    for (const id of [
      'command:system-restart',
      'command:system-empty-trash',
    ] as const) {
      assert.ok(may(id, 'set-alias'));
      assert.ok(!may(id, 'set-hotkey'));
      const listed = describeActions({ kind: 'command', itemId: id, id });
      assert.ok(!listed.some((action) => action.id === 'set-hotkey'));
    }
  });
});
