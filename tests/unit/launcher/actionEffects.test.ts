import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ActionDeps,
  listActions,
  openInMainWindow,
  runDeepLink,
  runHotkey,
  runItem,
  runJobAction,
} from '../../../src/launcher/actions';
import { Effects } from '../../../src/launcher/effects';
import { AppControl } from '../../../src/launcher/features/appControl';
import type { RunningApp } from '../../../shared/launcher/appActions';
import type { Effect } from '../../../shared/launcher/effects';
import type { RunResult } from '../../../shared/launcher/types';

// Each action of the launcher used to call Electron itself: hide the panel,
// open a file, write the clipboard. Now it lists effects, and the screen
// carries them out. These pin each action's list to the calls the old code
// made, in the order it made them.

const APP = 'app:/Applications/Mail.app';
const FILE = 'file:/Users/me/Movies/clip.mov';
const OUTPUT = 'output:/Users/me/Offlane/clip.mp4';

/** The launcher's deps, with only what these actions use, and a record of
 *  what was learnt and trashed. */
function fakeDeps(overrides: Partial<ActionDeps> = {}) {
  const used: string[] = [];
  const trashed: string[] = [];
  const batches: Effect[][] = [];
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    if (
      list.some(
        (one) => one.kind === 'open' && 'path' in one && one.path === '/gone',
      )
    ) {
      throw new Error('The file “gone” couldn’t be opened.');
    }
    return true;
  });
  const files = new Map([
    [FILE, { path: '/Users/me/Movies/clip.mov', mtime: null, folder: false }],
  ]);
  const outputs = new Map([
    [
      OUTPUT,
      { path: '/Users/me/Offlane/clip.mp4', mtime: null, folder: false },
    ],
  ]);
  const none = { has: () => false, lookup: () => null };
  const deps = {
    fx,
    visible: () => true,
    catalog: {
      ids: new Set(['compress-video']),
      names: new Map([['compress-video', 'Compress Video']]),
      accepts: new Map(),
      readiness: [],
      launches: () => new Map(),
    },
    version: '1.0.0',
    trash: async (file: string) => void trashed.push(file),
    trashSaved: async (file: string) => {
      trashed.push(`saved ${file}`);
      return { moved: 1, changed: 0, unknown: 0 };
    },
    externalTools: { status: () => ({ ytdlp: { enabled: false } }) },
    manager: { list: () => [], pause: () => {}, resume: () => {} },
    getSaveFolder: () => '/Users/me/Offlane',
    store: {
      recordUse: (itemId: string) => used.push(itemId),
      forget: () => {},
      calcEntry: () => undefined,
      recordCalc: () => {},
      getSettings: () => ({ useFinderSelection: false, saveResults: 'folder' }),
      kindUse: () => ({}),
      recordKind: () => {},
    },
    apps: {
      has: (id: string) => id === APP,
      lookup: (id: string) =>
        id === APP ? { path: '/Applications/Mail.app' } : undefined,
      find: () => undefined,
      admit: () => {},
    },
    files: {
      has: (id: string) => files.has(id),
      lookup: (id: string) => files.get(id),
      forget: () => {},
    },
    outputs: {
      has: (id: string) => outputs.has(id),
      lookup: (id: string) => outputs.get(id),
      forget: () => {},
    },
    recent: { has: () => false, lookup: () => undefined },
    copiedLink: { lookup: () => null },
    finder: { lookup: () => null },
    held: { ...none, state: () => null, paths: () => [] },
    quickRuns: {
      offers: () => false,
      rowOf: () => undefined,
      itemOf: () => undefined,
    },
    system: { refused: () => false },
    timers: { has: () => false },
    clipboard: { has: () => false },
    snippets: { has: () => false },
    scripts: { has: () => false, admit: () => {}, titleOf: () => null },
    quicklinks: { get: () => undefined },
    ready: new Set(['compress-video']),
    launches: { get: () => undefined },
    optionsOf: () => undefined,
    chooseFiles: async () => {},
    cameFrom: () => 'Safari',
    ...overrides,
  } as unknown as ActionDeps;
  return { deps, used, trashed, batches };
}

/** Runs an action as the page asks it, collecting what it lists. */
async function run(
  request: Record<string, unknown>,
  overrides: Partial<ActionDeps> = {},
) {
  const fake = fakeDeps(overrides);
  const acted = await fake.deps.fx.collect(() =>
    runItem({ query: '', ...request }, fake.deps),
  );
  return {
    ...fake,
    result: acted.value,
    /** What was carried out during the call, then what came back. */
    effects: [...fake.batches.flat(), ...acted.effects],
  };
}

const hide: Effect = { kind: 'hide' };

describe('each action lists what the old code did, in its order', () => {
  test('an app: open, show in Finder, copy its path', async () => {
    const open = await run({ itemId: APP, action: 'open' });
    assert.deepEqual(open.effects, [
      hide,
      { kind: 'open', path: '/Applications/Mail.app' },
    ]);
    assert.deepEqual(open.result, { kind: 'done', hide: true });
    // Learnt only once it was done.
    assert.deepEqual(open.used, [APP]);

    const reveal = await run({ itemId: APP, action: 'reveal' });
    assert.deepEqual(reveal.effects, [
      hide,
      { kind: 'reveal', paths: ['/Applications/Mail.app'] },
    ]);

    // Written before the panel goes, as any copy is.
    const copy = await run({ itemId: APP, action: 'copy-path' });
    assert.deepEqual(copy.effects, [
      { kind: 'copy', text: '/Applications/Mail.app' },
      hide,
    ]);
  });

  test('an app that can’t be opened isn’t learnt as used', async () => {
    const fake = fakeDeps({
      apps: {
        has: (id: string) => id === APP,
        lookup: () => ({ path: '/gone' }),
      } as unknown as ActionDeps['apps'],
    });
    await assert.rejects(
      fake.deps.fx.collect(() =>
        runItem({ itemId: APP, action: 'open', query: '' }, fake.deps),
      ),
      /couldn’t be opened/,
    );
    assert.deepEqual(fake.used, []);
  });

  test('a file: open, reveal, preview, copy it, its path or its name', async () => {
    const path = '/Users/me/Movies/clip.mov';
    const cases: [string, Effect[], boolean][] = [
      ['open', [hide, { kind: 'open', path }], true],
      ['reveal', [hide, { kind: 'reveal', paths: [path] }], true],
      // The panel stays, behind the preview.
      ['quick-look', [{ kind: 'quickLook', path }], false],
      ['copy-file', [{ kind: 'copy', files: [path] }, hide], true],
      ['copy-path', [{ kind: 'copy', text: path }, hide], true],
      ['copy-name', [{ kind: 'copy', text: 'clip.mov' }, hide], true],
    ];
    for (const [action, effects, hides] of cases) {
      const done = await run({ itemId: FILE, action });
      assert.deepEqual(done.effects, effects, action);
      assert.equal((done.result as { hide: boolean }).hide, hides, action);
      // A file's use is never learnt.
      assert.deepEqual(done.used, [], action);
    }
  });

  test('an output is a file, by the path the service recorded', async () => {
    const done = await run({ itemId: OUTPUT, action: 'open' });
    assert.deepEqual(done.effects, [
      hide,
      { kind: 'open', path: '/Users/me/Offlane/clip.mp4' },
    ]);
  });

  test('Move to Trash asks again, then trashes it itself: no effect', async () => {
    const fake = fakeDeps();
    const once = await fake.deps.fx.collect(() =>
      runItem({ itemId: FILE, action: 'trash', query: '' }, fake.deps),
    );
    assert.deepEqual(once.value, { kind: 'done', hide: false, confirm: true });
    assert.deepEqual(fake.trashed, []);
    const twice = await fake.deps.fx.collect(() =>
      runItem({ itemId: FILE, action: 'trash', query: '' }, fake.deps),
    );
    assert.deepEqual(twice.value, {
      kind: 'done',
      hide: false,
      toast: 'Moved to Trash',
    });
    assert.deepEqual(fake.trashed, ['/Users/me/Movies/clip.mov']);
    assert.deepEqual([...fake.batches.flat(), ...twice.effects], []);
  });

  test('Move to Trash on an output goes by what Offlane saved', async () => {
    const trash = async (overrides: Partial<ActionDeps> = {}) => {
      const fake = fakeDeps(overrides);
      const ask = () =>
        runItem({ itemId: OUTPUT, action: 'trash', query: '' }, fake.deps);
      assert.deepEqual(await ask(), {
        kind: 'done',
        hide: false,
        confirm: true,
      });
      return { fake, result: await ask() };
    };
    const gone = await trash();
    assert.deepEqual(gone.fake.trashed, ['saved /Users/me/Offlane/clip.mp4']);
    assert.equal((gone.result as { toast?: string }).toast, 'Moved to Trash');

    const left = await trash({
      trashSaved: async () => ({ moved: 0, changed: 1, unknown: 0 }),
    });
    assert.deepEqual(left.fake.trashed, []);
    assert.deepEqual(left.result, {
      kind: 'done',
      hide: false,
      toast:
        'This file has changed since Offlane saved it, so it was left where it is.',
      slow: true,
      whole: true,
    });

    await assert.rejects(
      trash({ trashSaved: async () => ({ moved: 0, changed: 0, unknown: 0 }) }),
      /no longer where it was saved/,
    );
  });

  test('a search on the web opens what was typed, encoded whole', async () => {
    const done = await run({
      itemId: 'fallback:google',
      action: 'open',
      query: 'a&b=c',
    });
    assert.deepEqual(done.effects, [
      hide,
      { kind: 'open', url: 'https://www.google.com/search?q=a%26b%3Dc' },
    ]);
  });

  test('a script offered for what was typed is given it, and no link is opened', async () => {
    const itemId = `fallback:script:${'ab'.repeat(16)}`;
    const given: string[][] = [];
    const scripts = {
      has: (id: string) => id === itemId,
      admit: () => {},
      titleOf: () => null,
      runTyped: async (id: string, typed: string) => {
        given.push([id, typed]);
        return { kind: 'done', hide: false, toast: 'ran' };
      },
    } as unknown as ActionDeps['scripts'];
    const done = await run(
      { itemId, action: 'open', query: 'a&b=c' },
      { scripts },
    );
    assert.deepEqual(given, [[itemId, 'a&b=c']]);
    assert.deepEqual(done.result, { kind: 'done', hide: false, toast: 'ran' });
    assert.deepEqual(done.effects, []);
    assert.deepEqual(done.used, []);
    // One the service didn't list this show is refused before anything runs.
    await assert.rejects(
      run({ itemId, action: 'open', query: 'x' }),
      /Unknown item or action/,
    );
  });

  test('New Script writes one, then opens it once the panel has gone', async () => {
    const scripts = {
      has: () => false,
      admit: () => {},
      titleOf: () => null,
      create: async () => '/Users/me/Scripts/my-script.sh',
    } as unknown as ActionDeps['scripts'];
    const done = await run(
      { itemId: 'command:new-script', action: 'run' },
      { scripts },
    );
    assert.deepEqual(done.result, { kind: 'done', hide: true });
    assert.deepEqual(done.effects, [
      hide,
      { kind: 'open', path: '/Users/me/Scripts/my-script.sh' },
    ]);
  });

  test('New Script refused opens nothing, and isn’t counted as used', async () => {
    const scripts = {
      has: () => false,
      admit: () => {},
      titleOf: () => null,
      create: async () => {
        throw new Error('Turn on script commands in Settings › Launcher first');
      },
    } as unknown as ActionDeps['scripts'];
    const fake = fakeDeps({ scripts });
    await assert.rejects(
      fake.deps.fx.collect(() =>
        runItem(
          { itemId: 'command:new-script', action: 'run', query: '' },
          fake.deps,
        ),
      ),
      /Turn on script commands/,
    );
    assert.deepEqual(fake.batches.flat(), []);
    assert.deepEqual(fake.used, []);
  });

  test('a pane of System Settings opens by its own link', async () => {
    const done = await run({
      itemId: 'setting:com.apple.BluetoothSettings',
      action: 'open',
    });
    assert.deepEqual(done.effects, [
      hide,
      {
        kind: 'open',
        url: 'x-apple.systempreferences:com.apple.BluetoothSettings',
      },
    ]);
  });

  test('a tool opens in the main window, going back to the app it came from', async () => {
    const done = await run({ itemId: 'tool:compress-video', action: 'open' });
    assert.deepEqual(done.effects, [
      {
        kind: 'openPage',
        request: { path: '/compress-video', from: 'Safari' },
      },
    ]);
    assert.deepEqual(done.used, ['tool:compress-video']);
    // Behind what you were doing: nothing to go back to.
    const behind = await run({
      itemId: 'tool:compress-video',
      action: 'open-background',
    });
    assert.deepEqual(behind.effects, [
      {
        kind: 'openPage',
        request: { path: '/compress-video', background: true },
      },
    ]);
  });

  test('the display arrangement’s commands go to what keeps it, and are refused without it', async () => {
    const asked: string[] = [];
    const note = (toast: string) => ({
      kind: 'done' as const,
      hide: false,
      toast,
    });
    const displays = {
      save: () => (asked.push('save'), note('Display arrangement saved')),
      forget: () => (
        asked.push('forget'),
        note('Display arrangement forgotten')
      ),
    };
    const saved = await run(
      { itemId: 'command:save-display-arrangement', action: 'run' },
      { displays },
    );
    assert.deepEqual(saved.result, note('Display arrangement saved'));
    await run(
      { itemId: 'command:forget-display-arrangement', action: 'run' },
      { displays },
    );
    assert.deepEqual(asked, ['save', 'forget']);
    // Neither shows a window or touches the screen: no effect is asked for.
    assert.deepEqual(saved.effects, []);
    for (const itemId of [
      'command:save-display-arrangement',
      'command:forget-display-arrangement',
    ]) {
      await assert.rejects(
        runItem({ itemId, action: 'run', query: '' }, fakeDeps().deps),
        /That isn’t offered/,
      );
    }
  });

  test('the colour commands go to the sampler, and are refused without it', async () => {
    const asked: string[] = [];
    const kept = 'calc:colour-1234';
    const colours = {
      pick: async () => (asked.push('pick'), { kind: 'done', hide: true }),
      view: () => (
        asked.push('view'),
        {
          kind: 'push',
          viewId: 'v1',
          view: { type: 'list', title: '', sections: [] },
        }
      ),
      has: (id: string) => id === kept,
      entry: (id: string) =>
        id === kept
          ? {
              result: '#e5432a',
              copy: '#e5432a',
              expression: 'rgb(229, 67, 42)',
            }
          : undefined,
    } as unknown as NonNullable<ActionDeps['colours']>;
    await run({ itemId: 'command:pick-colour', action: 'run' }, { colours });
    await run({ itemId: 'command:recent-colours', action: 'run' }, { colours });
    assert.deepEqual(asked, ['pick', 'view']);
    for (const itemId of ['command:pick-colour', 'command:recent-colours']) {
      await assert.rejects(
        runItem({ itemId, action: 'run', query: '' }, fakeDeps().deps),
        /That isn’t offered/,
      );
    }
    // A colour kept is copied in the format asked for, as a calculation is.
    const swift = await run(
      { itemId: kept, action: 'copy-swiftui' },
      { colours },
    );
    assert.deepEqual(swift.effects, [
      { kind: 'copy', text: 'Color(red: 0.898, green: 0.263, blue: 0.165)' },
      hide,
    ]);
    const hsl = await run({ itemId: kept, action: 'copy-hsl' }, { colours });
    assert.deepEqual(hsl.effects, [
      { kind: 'copy', text: 'hsl(8, 78.2%, 53.1%)' },
      hide,
    ]);
    // One not kept now isn't run at all.
    await assert.rejects(
      run({ itemId: 'calc:colour-99', action: 'copy-hex' }, { colours }),
    );
  });

  test('Idle App Closer’s command goes to its form, and is refused without it', async () => {
    let asked = 0;
    const done = { kind: 'done' as const, hide: false, toast: 'Chosen' };
    const idleCloser = { form: () => (asked++, done) };
    const opened = await run(
      { itemId: 'command:idle-app-closer', action: 'run' },
      { idleCloser },
    );
    assert.deepEqual(opened.result, done);
    assert.equal(asked, 1);
    // It shows no window and touches nothing: no effect is asked for.
    assert.deepEqual(opened.effects, []);
    await assert.rejects(
      runItem(
        { itemId: 'command:idle-app-closer', action: 'run', query: '' },
        fakeDeps().deps,
      ),
      /That isn’t offered/,
    );
  });

  test('Work Sessions’ commands go to Work Sessions, and are refused without it', async () => {
    const asked: string[] = [];
    const done = { kind: 'done' as const, hide: false, toast: 'Done' };
    const answer = (name: string) => () => (asked.push(name), done);
    const workSessions = {
      form: answer('form'),
      view: answer('view'),
      pause: answer('pause'),
      resume: answer('resume'),
      end: answer('end'),
      listForm: answer('listForm'),
      clearHistory: answer('clearHistory'),
    };
    const commands = {
      'command:start-work-session': 'form',
      'command:work-session': 'view',
      'command:work-session-break': 'pause',
      'command:work-session-resume': 'resume',
      'command:end-work-session': 'end',
      'command:new-work-list': 'listForm',
      'command:clear-work-history': 'clearHistory',
    };
    for (const [itemId, name] of Object.entries(commands)) {
      const ran = await run({ itemId, action: 'run' }, { workSessions });
      assert.deepEqual(ran.result, done);
      assert.equal(asked.at(-1), name);
      // It shows no window and touches nothing: no effect is asked for.
      assert.deepEqual(ran.effects, []);
      await assert.rejects(
        runItem({ itemId, action: 'run', query: '' }, fakeDeps().deps),
        /That isn’t offered/,
      );
    }
  });

  test('Window Layouts’ commands and the person’s own layouts go to Window Layouts', async () => {
    const asked: string[] = [];
    const LAYOUT = 'window-layout:abcdef0123456789';
    const windows = {
      run: async (id: string) => (
        asked.push(id),
        { kind: 'done' as const, hide: true }
      ),
      runMore: async (id: string) => (
        asked.push(id),
        { kind: 'done' as const, hide: true }
      ),
      runItem: async (run: { itemId: string; action: string }) => (
        asked.push(`${run.action} ${run.itemId}`),
        { kind: 'done' as const, hide: true }
      ),
      has: (itemId: string) => itemId === LAYOUT,
      titleOf: (itemId: string) => (itemId === LAYOUT ? 'Writing' : null),
    } as unknown as ActionDeps['windows'];
    for (const itemId of [
      'command:window-restore',
      'command:window-exact-size',
      'command:window-grid',
      'command:window-save-layout',
      'command:window-new-command',
    ]) {
      await run({ itemId, action: 'run' }, { windows });
    }
    await run({ itemId: LAYOUT, action: 'run' }, { windows });
    await run({ itemId: LAYOUT, action: 'delete-window-set' }, { windows });
    const { deps } = fakeDeps({ windows });
    await runHotkey(LAYOUT, deps);
    assert.deepEqual(asked, [
      'command:window-restore',
      'command:window-exact-size',
      'command:window-grid',
      'command:window-save-layout',
      'command:window-new-command',
      `run ${LAYOUT}`,
      `delete-window-set ${LAYOUT}`,
      `run ${LAYOUT}`,
    ]);
    // A layout that isn't kept, or with no Window Layouts, isn't run.
    await assert.rejects(
      run(
        { itemId: 'window-layout:0000000000000000', action: 'run' },
        { windows },
      ),
      /Unknown item/,
    );
    await assert.rejects(
      run({ itemId: LAYOUT, action: 'run' }),
      /Unknown item/,
    );
    await assert.rejects(
      runItem(
        { itemId: 'command:window-restore', action: 'run', query: '' },
        fakeDeps().deps,
      ),
      /That isn’t offered/,
    );
  });

  test('the sound commands go to Sound, and are refused without it', async () => {
    const asked: string[] = [];
    const done = { kind: 'done' as const, hide: true };
    const sound = {
      next: async () => (asked.push('next'), done),
      form: async () => (asked.push('form'), done),
      toggle: async () => (asked.push('toggle'), done),
      unmute: async () => (asked.push('unmute'), done),
    };
    const ids = [
      'command:next-output',
      'command:sound-outputs',
      'command:mute-microphones',
      'command:unmute-microphones',
    ];
    for (const itemId of ids) {
      const ran = await run({ itemId, action: 'run' }, { sound });
      assert.deepEqual(ran.result, done);
      // Sound shows its own overlay: no effect is asked for.
      assert.deepEqual(ran.effects, []);
      await assert.rejects(
        runItem({ itemId, action: 'run', query: '' }, fakeDeps().deps),
        /That isn’t offered/,
      );
    }
    assert.deepEqual(asked, ['next', 'form', 'toggle', 'unmute']);
  });

  test('Offlane Account opens Settings on its page, as Settings is opened', async () => {
    const on = { accounts: () => true };
    const account = await run({ itemId: 'command:account', action: 'run' }, on);
    assert.deepEqual(account.effects, [
      {
        kind: 'openPage',
        request: { path: '/settings/account', from: 'Safari' },
      },
    ]);
    assert.deepEqual(account.result, { kind: 'done', hide: true });
    // The same effect as the Settings command's, with only the page changed.
    const settings = await run({ itemId: 'command:settings', action: 'run' });
    assert.deepEqual(settings.effects, [
      { kind: 'openPage', request: { path: '/settings', from: 'Safari' } },
    ]);
  });

  test('Offlane Account does nothing while sign-in is off', async () => {
    // As a hotkey, an alias or a pin kept from when it was on would ask.
    for (const overrides of [{}, { accounts: () => false }]) {
      for (const action of ['run', 'set-alias', 'set-hotkey', 'pin']) {
        const fake = fakeDeps(overrides);
        const acted = fake.deps.fx.collect(() =>
          runItem({ itemId: 'command:account', action, query: '' }, fake.deps),
        );
        await assert.rejects(acted, /Unknown item or action/, action);
        assert.deepEqual(fake.batches, []);
        assert.deepEqual(fake.used, []);
      }
      assert.throws(
        () =>
          listActions({ itemId: 'command:account' }, fakeDeps(overrides).deps),
        /Unknown item/,
      );
    }
  });

  test('app commands: History, Show Download Folder, Keep Open, Choose Files', async () => {
    const history = await run({ itemId: 'command:history', action: 'run' });
    assert.deepEqual(history.effects, [
      { kind: 'openPage', request: { path: '/history', from: 'Safari' } },
    ]);
    const folder = await run({
      itemId: 'command:show-save-folder',
      action: 'run',
    });
    assert.deepEqual(folder.effects, [
      hide,
      { kind: 'open', path: '/Users/me/Offlane' },
    ]);
    const keep = await run({ itemId: 'command:keep-open', action: 'run' });
    assert.deepEqual(keep.effects, [{ kind: 'show' }, { kind: 'keepOpen' }]);
    // The panel shows before the dialog, which is put up over it.
    let shownFirst = false;
    const fake = fakeDeps();
    fake.deps.chooseFiles = async () => {
      shownFirst = fake.batches.flat().some(({ kind }) => kind === 'show');
    };
    await fake.deps.fx.collect(() =>
      runItem(
        { itemId: 'command:choose-file', action: 'run', query: '' },
        fake.deps,
      ),
    );
    assert.equal(shownFirst, true);
  });

  test('Pause All Downloads says so, and asks nothing of the screen', async () => {
    const done = await run({
      itemId: 'command:pause-downloads',
      action: 'run',
    });
    assert.deepEqual(done.effects, []);
    assert.equal(
      (done.result as { toast?: string }).toast,
      'No downloads to pause',
    );
  });

  test('a calculation’s answer is copied, then the panel goes', async () => {
    const done = await run({
      itemId: 'calc:answer',
      action: 'copy-result',
      calc: { expression: '2+2', result: '4', copy: '4' },
    });
    assert.deepEqual(done.effects, [{ kind: 'copy', text: '4' }, hide]);
  });

  const colour = {
    expression: '#e5432a → HSL',
    result: 'hsl(8, 78.2%, 53.1%)',
    copy: 'hsl(8, 78.2%, 53.1%)',
  };

  test('an answer that is a colour is copied in the format asked for', async () => {
    const formats = {
      'copy-hex': '#e5432a',
      'copy-rgb': 'rgb(229, 67, 42)',
      'copy-swiftui': 'Color(red: 0.898, green: 0.263, blue: 0.165)',
    };
    for (const [action, text] of Object.entries(formats)) {
      const done = await run({
        itemId: 'calc:answer',
        action,
        query: '#e5432a in hsl',
        calc: colour,
      });
      assert.deepEqual(done.effects, [{ kind: 'copy', text }, hide], action);
    }
  });

  test('the colour is the one typed, not the answer’s rounding of it', async () => {
    // Half red and half blue is written #800080, which read back alone is
    // a little more than half of each.
    const mixed = { expression: 'x', result: '#800080', copy: '#800080' };
    const typed = await run({
      itemId: 'calc:answer',
      action: 'copy-swiftui',
      query: 'mix red and blue',
      calc: mixed,
    });
    assert.deepEqual(typed.effects[0], {
      kind: 'copy',
      text: 'Color(red: 0.5, green: 0, blue: 0.5)',
    });
    const kept = await run({
      itemId: 'calc:answer',
      action: 'copy-swiftui',
      query: '',
      calc: mixed,
    });
    assert.deepEqual(kept.effects[0], {
      kind: 'copy',
      text: 'Color(red: 0.502, green: 0, blue: 0.502)',
    });
    // What was typed isn't this answer's: the answer itself is read.
    const other = await run({
      itemId: 'calc:answer',
      action: 'copy-hex',
      query: 'red',
      calc: { expression: 'x', result: '#00f', copy: '#00f' },
    });
    assert.deepEqual(other.effects[0], { kind: 'copy', text: '#0000ff' });
  });

  test('a colour kept in Calculator History is copied from what was kept', async () => {
    const kept = { ...colour, result: '#e5432a', copy: '#e5432a', at: 5 };
    const fake = fakeDeps();
    fake.deps.store.calcEntry = () => kept;
    const acted = await fake.deps.fx.collect(() =>
      runItem(
        { itemId: 'calc:5', action: 'copy-rgb', query: 'anything' },
        fake.deps,
      ),
    );
    assert.deepEqual([...fake.batches.flat(), ...acted.effects][0], {
      kind: 'copy',
      text: 'rgb(229, 67, 42)',
    });
  });

  test('a number is refused another format, and isn’t kept', async () => {
    const kept: unknown[] = [];
    for (const calc of [
      { expression: '2 + 2', result: '4', copy: '4' },
      { expression: '#fff on #e5432a', result: '3.9:1', copy: '3.9:1' },
    ]) {
      const fake = fakeDeps();
      fake.deps.store.recordCalc = (answer) => void kept.push(answer);
      await assert.rejects(
        fake.deps.fx.collect(() =>
          runItem(
            { itemId: 'calc:answer', action: 'copy-hex', query: '', calc },
            fake.deps,
          ),
        ),
        /Not a colour/,
      );
      assert.deepEqual(fake.batches, []);
    }
    assert.deepEqual(kept, []);
  });

  test('the ⌘K panel offers a colour’s formats only for a colour', () => {
    const { deps } = fakeDeps();
    const titles = (request: object) =>
      listActions(request, deps).map(({ title }) => title);
    const plain = ['Copy Answer', 'Copy Calculation'];
    assert.deepEqual(titles({ itemId: 'calc:answer', calc: colour }), [
      ...plain,
      'Copy as Hex',
      'Copy as RGB',
      'Copy as HSL',
      'Copy as OKLCH',
      'Copy as SwiftUI',
    ]);
    assert.deepEqual(
      titles({
        itemId: 'calc:answer',
        calc: { expression: '2 + 2', result: '4', copy: '4' },
      }),
      plain,
    );
    // With no answer, or one that isn't an answer, only what any has.
    assert.deepEqual(titles({ itemId: 'calc:answer' }), plain);
    assert.deepEqual(
      titles({ itemId: 'calc:answer', calc: { copy: '#fff' } }),
      plain,
    );
  });

  test('anything not handed out this show is refused, asking nothing', async () => {
    for (const request of [
      { itemId: 'app:/bin/sh', action: 'open' },
      { itemId: 'file:/etc/passwd', action: 'open' },
      { itemId: APP, action: 'trash' },
      { itemId: 'command:rm-rf', action: 'run' },
      { itemId: 'tool:not-a-tool', action: 'open' },
    ]) {
      const fake = fakeDeps();
      await assert.rejects(
        fake.deps.fx.collect(() =>
          runItem({ query: '', ...request }, fake.deps),
        ),
        /Unknown item or action/,
        JSON.stringify(request),
      );
      assert.deepEqual(fake.batches, [], JSON.stringify(request));
      assert.deepEqual(fake.used, [], JSON.stringify(request));
    }
  });
});

describe('a quick conversion’s card', () => {
  /** A finished run that made one file, asked `action`. */
  const card = (action: string, extra: Record<string, unknown> = {}) =>
    fakeDeps({
      quickRuns: {
        act: () => ({
          action,
          files: ['/Users/me/Offlane/clip.mp4'],
          ...extra,
        }),
      } as unknown as ActionDeps['quickRuns'],
    });

  test('open, show in Finder, or leave it running in the background', async () => {
    const cases: [string, Effect[]][] = [
      ['open', [hide, { kind: 'open', path: '/Users/me/Offlane/clip.mp4' }]],
      [
        'reveal',
        [hide, { kind: 'reveal', paths: ['/Users/me/Offlane/clip.mp4'] }],
      ],
      ['background', [hide]],
      ['cancel', []],
      ['dismiss', []],
    ];
    for (const [action, effects] of cases) {
      const fake = card(action);
      const acted = await fake.deps.fx.collect(() =>
        runJobAction('run-1', action, fake.deps),
      );
      assert.deepEqual(acted.effects, effects, action);
    }
  });

  test('its session opens in History, by the ids the service made', async () => {
    const fake = card('open', {
      session: { toolId: 'compress-video', id: 's 1' },
    });
    const acted = await fake.deps.fx.collect(() =>
      runJobAction('run-1', 'open', fake.deps),
    );
    assert.deepEqual(acted.effects, [
      {
        kind: 'openPage',
        request: {
          path: '/compress-video?session_id=s%201',
          from: 'Safari',
        },
      },
    ]);
  });

  test('asked again to be sure: nothing is done yet', async () => {
    const fake = card('cancel', { ask: 'Cancel it? It has run 2 minutes.' });
    const acted = await fake.deps.fx.collect(() =>
      runJobAction('run-1', 'cancel', fake.deps),
    );
    assert.deepEqual(acted.value, { ask: 'Cancel it? It has run 2 minutes.' });
    assert.deepEqual(acted.effects, []);
  });
});

describe('opening a page in the main window', () => {
  test('a page passed to the app is no effect, and the panel still hides', async () => {
    const passed: unknown[] = [];
    for (const taken of [true, false]) {
      const { deps } = fakeDeps({
        pageToApp: (request) => {
          passed.push(request);
          return taken;
        },
      });
      const acted = await deps.fx.collect(() =>
        openInMainWindow('/x', deps, { items: [], values: { a: 1 } }),
      );
      assert.deepEqual(acted.value, { kind: 'done', hide: true });
      const request = {
        path: '/x',
        items: [],
        values: { a: 1 },
        from: 'Safari',
      };
      assert.deepEqual(
        acted.effects,
        taken ? [] : [{ kind: 'openPage', request }],
      );
    }
    assert.equal(passed.length, 2);
  });

  test('carries the files and values only together, and a link’s start', async () => {
    const { deps } = fakeDeps();
    const acted = await deps.fx.collect((): RunResult => {
      openInMainWindow('/x', deps, {
        values: { a: 1 },
        start: true,
      });
      return openInMainWindow('/y', deps, {
        items: [],
        values: { a: 1 },
        link: 'https://example.com/v',
        start: true,
      });
    });
    assert.deepEqual(acted.effects, [
      { kind: 'openPage', request: { path: '/x', from: 'Safari' } },
      {
        kind: 'openPage',
        request: {
          path: '/y',
          items: [],
          values: { a: 1 },
          link: 'https://example.com/v',
          start: true,
          from: 'Safari',
        },
      },
    ]);
  });
});

describe('a link to an item', () => {
  test('Copy Deep Link copies it, and the panel stays to say so', async () => {
    const copied = await run({
      itemId: 'command:history',
      action: 'copy-deep-link',
    });
    assert.deepEqual(copied.effects, [
      { kind: 'copy', text: 'offlane://run/command:history' },
    ]);
    assert.deepEqual(copied.result, {
      kind: 'done',
      hide: false,
      toast: 'Link copied',
    });
    // Copying its link isn't using it.
    assert.deepEqual(copied.used, []);
    const tool = await run({
      itemId: 'tool:compress-video',
      action: 'copy-deep-link',
    });
    assert.deepEqual(tool.effects, [
      { kind: 'copy', text: 'offlane://run/tool:compress-video' },
    ]);
  });

  test('is listed for a command, and not for a file', () => {
    const { deps } = fakeDeps();
    const ids = (itemId: string) =>
      listActions({ itemId }, deps).map(({ id }) => id);
    assert.ok(ids('command:history').includes('copy-deep-link'));
    assert.ok(!ids(FILE).includes('copy-deep-link'));
    assert.ok(!ids('command:system-empty-trash').includes('copy-deep-link'));
  });

  /** Opens a link, as the face passes it on, collecting what it lists. */
  async function open(link: unknown, overrides: Partial<ActionDeps> = {}) {
    const fake = fakeDeps(overrides);
    const acted = await fake.deps.fx.collect(() =>
      runDeepLink(link, fake.deps),
    );
    return { ...fake, effects: [...fake.batches.flat(), ...acted.effects] };
  }

  test('runs the command it names, as its row would', async () => {
    const byRow = await run({ itemId: 'command:history', action: 'run' });
    const byLink = await open('offlane://run/command:history');
    assert.ok(byLink.effects.length > 0);
    assert.deepEqual(byLink.effects, byRow.effects);
    assert.deepEqual(byLink.used, ['command:history']);
    const tool = await open('offlane://run/tool:compress-video');
    assert.deepEqual(tool.used, ['tool:compress-video']);
  });

  test('runs nothing for a link that isn’t one, or names nothing there', async () => {
    for (const link of [
      'https://example.com/',
      'offlane://run/command:rm-rf',
      'offlane://run/tool:not-a-tool',
      'offlane://run/app:com.example.gone',
      'offlane://run/quicklink:gone',
      // Only there for now, or naming a file: never by a link.
      `offlane://run/${encodeURIComponent(FILE)}`,
      'offlane://run/file:a.mov',
      'offlane://run/held:h1:trim-video',
      'offlane://run/clip:1',
      'offlane://run/action:compress-video',
      'offlane://run/command:history/extra',
      7,
    ]) {
      const fake = fakeDeps();
      await assert.rejects(
        runDeepLink(link, fake.deps),
        /doesn’t run anything/,
        String(link),
      );
      assert.deepEqual(fake.batches, [], String(link));
      assert.deepEqual(fake.used, [], String(link));
    }
  });

  test('never runs what is asked for twice, nor what isn’t listed', async () => {
    for (const id of [
      'command:system-empty-trash',
      'command:system-shut-down',
      'command:system-restart',
      'command:system-log-out',
      'command:account',
    ]) {
      const fake = fakeDeps({ accounts: () => true });
      await assert.rejects(
        runDeepLink(`offlane://run/${id}`, fake.deps),
        /doesn’t run anything/,
        id,
      );
      assert.deepEqual(fake.batches, [], id);
    }
  });

  test('runs nothing for a command that was disabled', async () => {
    const off = {
      pins: {
        isOff: (id: string) => id === 'command:history',
        offers: () => true,
      } as unknown as ActionDeps['pins'],
    };
    const fake = fakeDeps(off);
    await assert.rejects(
      runDeepLink('offlane://run/command:history', fake.deps),
      /turned off/,
    );
    assert.deepEqual(fake.batches, []);
    assert.deepEqual(fake.used, []);
    // Another still runs.
    const other = await open('offlane://run/tool:compress-video', off);
    assert.deepEqual(other.used, ['tool:compress-video']);
  });
});

describe('where a quicklink’s run came from', () => {
  test('a press in the panel, a hotkey and a link are each told apart', async () => {
    const asked: string[] = [];
    const link = { id: 'q1', name: 'Q', template: 'https://e.test' };
    const quicklinks = {
      get: (id: string) => (id === 'q1' ? link : undefined),
      open: async (
        _id: string,
        _args: unknown,
        _typed: string,
        from: string,
      ) => {
        asked.push(`open ${from}`);
        return { kind: 'done', hide: true } satisfies RunResult;
      },
      fillIn: (_id: string, _args: unknown, from: string) => {
        asked.push(`fill ${from}`);
        return { kind: 'done', hide: true } satisfies RunResult;
      },
    } as unknown as ActionDeps['quicklinks'];
    const fake = fakeDeps({ quicklinks });
    await runItem(
      { itemId: 'quicklink:q1', action: 'open', query: '' },
      fake.deps,
      'panel',
    );
    await runItem(
      { itemId: 'quicklink:q1', action: 'fill', query: '' },
      fake.deps,
      'panel',
    );
    await runHotkey('quicklink:q1', fake.deps);
    await runDeepLink('offlane://run/quicklink:q1', fake.deps);
    // A caller that doesn't say is taken for a link.
    await runItem(
      { itemId: 'quicklink:q1', action: 'open', query: '' },
      fake.deps,
    );
    assert.deepEqual(asked, [
      'open panel',
      'fill panel',
      'open hotkey',
      'open link',
      'open link',
    ]);
  });
});

describe('an app that runs', () => {
  const MAIL = 'app:com.apple.mail';
  const entry = {
    bundleId: 'com.apple.mail',
    path: '/Applications/Mail.app',
    name: 'Mail',
  };

  /** The deps, with Mail installed and these apps running. */
  function withApps(running: Partial<RunningApp>[], mode = 'open') {
    const asked: string[] = [];
    const overrides: Partial<ActionDeps> = {
      apps: {
        has: (id: string) => id === MAIL,
        lookup: (id: string) => (id === MAIL ? entry : undefined),
        find: (id: string) => (id === MAIL ? entry : undefined),
        admit: () => {},
      } as unknown as ActionDeps['apps'],
      views: {
        push: (view: unknown) => ({ kind: 'push', viewId: 'v1', view }),
      } as unknown as ActionDeps['views'],
      bindings: {
        hotkeyMode: () => mode,
      } as unknown as ActionDeps['bindings'],
    };
    const fake = fakeDeps(overrides);
    const appControl = new AppControl({
      native: () => ({
        runningApps: () =>
          running.map((one) => ({
            pid: 100,
            bundleId: entry.bundleId,
            path: entry.path,
            hidden: false,
            front: false,
            ...one,
          })),
        hideApp: (pid) => asked.push(`hide ${pid}`) > 0,
        quitApp: (pid, force) =>
          asked.push(`${force ? 'force quit' : 'quit'} ${pid}`) > 0,
      }),
      fx: fake.deps.fx,
    });
    Object.assign(fake.deps, { appControl });
    const act = async (action: string) => {
      const acted = await fake.deps.fx.collect(() =>
        runItem({ itemId: MAIL, action, query: '' }, fake.deps),
      );
      return {
        result: acted.value,
        effects: [...fake.batches.flat(), ...acted.effects],
      };
    };
    return { ...fake, asked, act };
  }

  const titles = (deps: ActionDeps) =>
    listActions({ itemId: MAIL }, deps).map(({ title }) => title);

  test('its actions depend on whether it runs', () => {
    const stopped = titles(withApps([]).deps);
    for (const title of [
      'Open Application',
      'Reveal in Finder',
      'Copy Path',
      'Show Info',
    ]) {
      assert.ok(stopped.includes(title), title);
    }
    for (const title of [
      'Hide Application',
      'Quit Application',
      'Restart Application',
      'Force Quit Application',
    ]) {
      assert.ok(!stopped.includes(title), title);
    }
    const going = titles(withApps([{}]).deps);
    assert.deepEqual(
      going.filter((title) => !stopped.includes(title)),
      [
        'Hide Application',
        'Quit Application',
        'Restart Application',
        'Force Quit Application',
      ],
    );
    // What can't be undone comes last, in red.
    const force = listActions({ itemId: MAIL }, withApps([{}]).deps).at(-1);
    assert.equal(force?.id, 'force-quit-app');
    assert.equal(force?.destructive, true);
    assert.equal(force?.group, 'danger');
    // Hidden already: not hidden again.
    assert.ok(
      !titles(withApps([{ hidden: true }]).deps).includes('Hide Application'),
    );
  });

  test('quitting or hiding it isn’t learnt as using it', async () => {
    const quit = withApps([{}]);
    assert.deepEqual(await quit.act('quit-app'), {
      result: { kind: 'done', hide: true },
      effects: [hide],
    });
    assert.deepEqual(quit.asked, ['quit 100']);
    assert.deepEqual(quit.used, []);

    const hidden = withApps([{}]);
    await hidden.act('hide-app');
    assert.deepEqual(hidden.asked, ['hide 100']);
    assert.deepEqual(hidden.used, []);
  });

  test('Force Quit is asked for twice', async () => {
    const fake = withApps([{}]);
    assert.deepEqual((await fake.act('force-quit-app')).result, {
      kind: 'done',
      hide: false,
      confirm: true,
    });
    assert.deepEqual(fake.asked, []);
    await fake.act('force-quit-app');
    assert.deepEqual(fake.asked, ['force quit 100']);
  });

  test('one that isn’t running can’t be quit, whatever the page asks', async () => {
    const fake = withApps([]);
    for (const action of ['quit-app', 'force-quit-app', 'hide-app']) {
      await assert.rejects(fake.act(action), /Mail isn’t running/, action);
    }
    assert.deepEqual(fake.asked, []);
    assert.deepEqual(fake.batches, []);
  });

  test('Show Info pushes what it is, and isn’t a use of it', async () => {
    const fake = withApps([{}]);
    const { result } = await fake.act('show-info');
    assert.equal(result.kind, 'push');
    assert.deepEqual(
      result.kind === 'push' && result.view.type === 'detail'
        ? result.view.metadata?.at(-1)
        : null,
      { label: 'Status', value: 'Running' },
    );
    assert.deepEqual(fake.used, []);
  });

  test('where macOS can’t be asked, none of it is offered or done', async () => {
    const fake = fakeDeps();
    const ids = listActions({ itemId: APP }, fake.deps).map(({ id }) => id);
    for (const id of ['open', 'reveal', 'copy-path'] as const) {
      assert.ok(ids.includes(id), id);
    }
    for (const id of ['show-info', 'hide-app', 'quit-app', 'force-quit-app']) {
      assert.ok(!ids.includes(id as (typeof ids)[number]), id);
      await assert.rejects(
        runItem({ itemId: APP, action: id, query: '' }, fake.deps),
        /can’t be done on this Mac/,
      );
    }
  });

  /** Presses Mail's hotkey, or opens a link to it. */
  async function press(
    fake: ReturnType<typeof withApps>,
    how: 'hotkey' | 'link' = 'hotkey',
  ) {
    const acted = await fake.deps.fx.collect(() =>
      how === 'link'
        ? runDeepLink(`offlane://run/${MAIL}`, fake.deps)
        : runHotkey(MAIL, fake.deps),
    );
    return [...fake.batches.flat(), ...acted.effects];
  }
  const opened: Effect[] = [hide, { kind: 'open', path: entry.path }];

  test('its hotkey, set to show or hide it, hides it when it is in front', async () => {
    const front = withApps([{ front: true }], 'toggle');
    assert.deepEqual(await press(front), []);
    assert.deepEqual(front.asked, ['hide 100']);
    // Hiding it isn't using it.
    assert.deepEqual(front.used, []);

    const behind = withApps([{}], 'toggle');
    assert.deepEqual(await press(behind), opened);
    assert.deepEqual(behind.asked, []);
    assert.deepEqual(behind.used, [MAIL]);

    const stopped = withApps([], 'toggle');
    assert.deepEqual(await press(stopped), opened);
  });

  test('its hotkey, set to hide it, never opens it', async () => {
    const showing = withApps([{}], 'hide');
    assert.deepEqual(await press(showing), []);
    assert.deepEqual(showing.asked, ['hide 100']);
    const stopped = withApps([], 'hide');
    assert.deepEqual(await press(stopped), []);
    assert.deepEqual(stopped.asked, []);
  });

  test('its hotkey as it comes, and a link to it, only ever open it', async () => {
    const plain = withApps([{ front: true }]);
    assert.deepEqual(await press(plain), opened);
    const link = withApps([{ front: true }], 'toggle');
    assert.deepEqual(await press(link, 'link'), opened);
    assert.deepEqual(link.asked, []);
  });
});

describe('removing an app', () => {
  const NOTES = 'app:com.maker.notes';
  const notes = {
    bundleId: 'com.maker.notes',
    path: '/Applications/Maker Notes.app',
    name: 'Maker Notes',
  };
  const MAIL = 'app:com.apple.mail';
  const mail = {
    bundleId: 'com.apple.mail',
    path: '/System/Applications/Mail.app',
    name: 'Mail',
  };

  /** The deps, with both apps found, and App Remover if given. */
  function withRemover(remover: boolean) {
    const opened: string[] = [];
    const apps = new Map([
      [NOTES, notes],
      [MAIL, mail],
    ]);
    const fake = fakeDeps({
      apps: {
        has: (id: string) => apps.has(id),
        lookup: (id: string) => apps.get(id),
        find: (id: string) => apps.get(id),
        admit: () => {},
      } as unknown as ActionDeps['apps'],
      ...(remover && {
        appRemover: {
          offers: (app: { bundleId: string }) =>
            !app.bundleId.startsWith('com.apple.'),
          form: async (app: { name: string }) => {
            opened.push(app.name);
            return { kind: 'push', viewId: 'v1', view: {} } as RunResult;
          },
        } as unknown as ActionDeps['appRemover'],
      }),
    });
    return { ...fake, opened };
  }

  const offered = (itemId: string, deps: ActionDeps) =>
    listActions({ itemId }, deps).some(({ id }) => id === 'remove-app');

  test('offered for an app App Remover may take, and only then', () => {
    const fake = withRemover(true);
    assert.equal(offered(NOTES, fake.deps), true);
    assert.equal(offered(MAIL, fake.deps), false);
    assert.equal(offered(NOTES, withRemover(false).deps), false);
  });

  test('opens its list, and isn’t learnt as using the app', async () => {
    const fake = withRemover(true);
    const result = await runItem(
      { itemId: NOTES, action: 'remove-app', query: '' },
      fake.deps,
    );
    assert.equal(result.kind, 'push');
    assert.deepEqual(fake.opened, ['Maker Notes']);
    assert.deepEqual(fake.used, []);
  });

  test('without App Remover, nothing is removed', async () => {
    const fake = withRemover(false);
    await assert.rejects(
      runItem({ itemId: NOTES, action: 'remove-app', query: '' }, fake.deps),
      /can’t be done on this Mac/,
    );
  });
});

describe('the Top-Edge Tray’s rows', () => {
  const ROW = 'file:tray-abc';
  const where = '/Users/me/Desktop/notes.txt';
  const edgeTray = {
    has: (id: string) => id === ROW,
    lookup: (id: string) =>
      id === ROW ? { path: where, mtime: null, folder: false } : undefined,
    view: async (): Promise<RunResult> => ({ kind: 'done', hide: false }),
    clearCommand: async () => ({ kind: 'done' as const, hide: false }),
  };

  test('a row of the tray’s is a file, with what a file’s row does', async () => {
    const reveal = await run({ itemId: ROW, action: 'reveal' }, {
      edgeTray,
    } as Partial<ActionDeps>);
    assert.deepEqual(reveal.effects, [
      hide,
      { kind: 'reveal', paths: [where] },
    ]);
  });

  test('one not handed out this show is refused', async () => {
    await assert.rejects(
      run({ itemId: 'file:tray-zzz', action: 'reveal' }, {
        edgeTray,
      } as Partial<ActionDeps>),
    );
  });

  test('its commands need the tray', async () => {
    await assert.rejects(
      run({ itemId: 'command:edge-tray', action: 'run' }),
      /isn’t offered/,
    );
    const shown = await run({ itemId: 'command:edge-tray', action: 'run' }, {
      edgeTray,
    } as Partial<ActionDeps>);
    assert.deepEqual(shown.result, { kind: 'done', hide: false });
  });
});

describe('⌘K on a row that runs on what is held', () => {
  const ROW = 'held:h1:compress-video';
  /** The ⌘K list of a Compress Video row, holding `paths`. */
  const titles = (paths: string[], saveResults: 'folder' | 'beside') => {
    const row = { does: 'run', toolId: 'compress-video', title: 'Compress' };
    const { deps } = fakeDeps({
      held: {
        lookup: (id: unknown) => (id === ROW ? row : null),
        state: () => null,
        paths: () => paths,
      },
      // The captures folder, as compose gives it.
      cleared: (dir: string) =>
        dir === '/data/captures' || dir.startsWith('/data/captures/'),
    } as unknown as Partial<ActionDeps>);
    (deps.store as unknown as { getSettings: () => object }).getSettings =
      () => ({ useFinderSelection: false, saveResults });
    return listActions({ itemId: ROW }, deps).map(({ title }) => title);
  };

  test('offers saving the other way for an ordinary file', () => {
    assert.ok(
      titles(['/Users/me/Movies/clip.mov'], 'folder').includes(
        'Run and Save Beside the Original',
      ),
    );
    assert.ok(
      titles(['/Users/me/Movies/clip.mov'], 'beside').includes(
        'Run and Save in the Download Folder',
      ),
    );
  });

  test('not for a capture or a recording, which save in one place only', () => {
    for (const file of [
      '/data/captures/named/a/Capture 2026-12-13 at 14.05.32.png',
      '/data/captures/named/b/Recording 2026-12-13 at 14.05.32.mov',
    ]) {
      for (const place of ['folder', 'beside'] as const) {
        const listed = titles([file], place);
        assert.ok(listed.includes('Compress'), listed.join(', '));
        assert.ok(!listed.some((title) => title.startsWith('Run and Save')));
      }
    }
    // Held with an ordinary file, it is still not offered.
    assert.ok(
      !titles(
        ['/Users/me/Movies/clip.mov', '/data/captures/named/a/Capture.png'],
        'beside',
      ).some((title) => title.startsWith('Run and Save')),
    );
  });
});

describe('⌘K on a held row refused for the files', () => {
  /** The ⌘K list of a held row, as `row` is, by id and title. */
  const listed = (itemId: string, row: object) => {
    const { deps } = fakeDeps({
      held: {
        lookup: (id: unknown) => (id === itemId ? row : null),
        state: () => null,
        paths: () => ['/Users/me/Documents/Scan.pdf'],
      },
    } as unknown as Partial<ActionDeps>);
    (deps.store as unknown as { getSettings: () => object }).getSettings =
      () => ({ useFinderSelection: false, saveResults: 'folder' });
    return listActions({ itemId }, deps).map(
      ({ id, title }) => `${id} ${title}`,
    );
  };
  const reason = 'Scan.pdf is a scan.';

  test('offers no run and nothing to adjust: ↵ only sees why', () => {
    const shown = listed('held:h1:convert-pdf:word', {
      does: 'run',
      toolId: 'convert-pdf',
      choice: 'word',
      title: 'Convert PDF to Word',
      blocked: { reason },
    });
    assert.equal(shown[0], 'do See Why');
    assert.ok(!shown.some((one) => one.startsWith('adjust')), shown.join(', '));
    assert.ok(!shown.some((one) => one.startsWith('save-elsewhere')));
    assert.ok(!shown.some((one) => one.startsWith('set-hotkey')));
    assert.ok(!shown.includes('do Convert PDF to Word'));
  });

  test('a tool refused whole has nothing to adjust', () => {
    const shown = listed('held:h1:extract-audio', {
      does: 'run',
      toolId: 'extract-audio',
      title: 'Extract Audio',
      blocked: { reason: 'This video has no sound' },
    });
    assert.equal(shown[0], 'do See Why');
    assert.ok(!shown.some((one) => one.startsWith('adjust')), shown.join(', '));
  });

  test('one dimmed with a fix is as it was', () => {
    const shown = listed('held:h1:compress-pdf', {
      does: 'open',
      toolId: 'compress-pdf',
      title: 'Compress PDF',
      blocked: { reason: 'Needs its password', fix: 'open' },
    });
    assert.notEqual(shown[0], 'do See Why');
  });
});

describe('About Launcher, on where results are saved', () => {
  test('names the folder as Settings does, and what always goes there', async () => {
    let shown = '';
    const { deps } = fakeDeps({
      views: {
        push: (view: { markdown?: string }) => {
          shown = view.markdown ?? '';
          return { kind: 'done' };
        },
      },
    } as unknown as Partial<ActionDeps>);
    (deps.store as unknown as { getSettings: () => object }).getSettings =
      () => ({ hotkey: 'Alt+Space', useFinderSelection: false });
    await runItem(
      { itemId: 'command:about-launcher', action: 'run', query: '' },
      deps,
    );
    assert.match(shown, /saved as new files, in the Download Folder\./);
    assert.ok(
      shown.includes(
        "Links, downloads, what was pasted, and captures and screen recordings (Offlane deletes those after a while) always go to the Download Folder, as does a file in a folder Offlane can't write to.",
      ),
    );
    assert.doesNotMatch(shown, /save folder/);
  });
});

describe('Undo from the row of a run that ended lately', () => {
  const RUN = 'run:0b5e8c3a-8f0e-4b8e-9c1a-2d4f6a8b0c1e';
  /** A row offered this show whose Undo answers `answer`. */
  const undoing = (answer: { said: string; slow: boolean; whole: boolean }) =>
    run(
      { itemId: RUN, action: 'undo' },
      {
        quickRuns: {
          offers: (id: string) => id === RUN,
          rowOf: () => ({
            id: RUN.slice(4),
            outputs: ['/Users/me/Offlane/solo-rotated.png'],
            paths: ['/Users/me/solo.png'],
          }),
          itemOf: () => ({ actions: ['undo', 'dismiss'] }),
          undoRow: async () => answer,
        } as unknown as ActionDeps['quickRuns'],
      },
    );

  test('a note that says what was left is shown whole and longer, as ⌘Z’s is', async () => {
    const said = 'Didn’t undo: “solo-rotated.png” has changed since the run.';
    const { result } = await undoing({ said, slow: true, whole: true });
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: said,
      slow: true,
      whole: true,
    });
  });

  test('one that left nothing is a plain note', async () => {
    const said = 'Moved 1 file to the Trash';
    const { result } = await undoing({ said, slow: false, whole: false });
    assert.deepEqual(result, { kind: 'done', hide: false, toast: said });
  });
});
