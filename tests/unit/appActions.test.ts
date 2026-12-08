// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  appActions,
  type AppRunState,
  FINDER_BUNDLE_ID,
  hotkeyDoes,
  type RunningApp,
  runStateOf,
} from '../../shared/launcher/appActions';
import { readBindings } from '../../shared/launcher/bindings';
import { checkRunRequest, ITEM_ACTIONS } from '../../shared/launcher/commands';
import type { Effect } from '../../shared/launcher/effects';
import type { FormView } from '../../shared/launcher/views';
import {
  AppControl,
  type AppControlDeps,
} from '../../src/launcher/features/appControl';
import {
  ItemBindings,
  ItemHotkeys,
} from '../../src/launcher/features/bindings';
import { Effects } from '../../src/launcher/effects';
import { appVersion } from '../../src/launcher/providers/apps';
import { appItem } from '../../src/launcher/search';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';

const MAIL = {
  bundleId: 'com.apple.mail',
  path: '/Applications/Mail.app',
  name: 'Mail',
  mtime: Date.UTC(2026, 0, 2),
};
const FINDER = {
  bundleId: FINDER_BUNDLE_ID,
  path: '/System/Library/CoreServices/Finder.app',
  name: 'Finder',
};

const running = (change: Partial<RunningApp> = {}): RunningApp => ({
  pid: 100,
  bundleId: MAIL.bundleId,
  path: MAIL.path,
  hidden: false,
  front: false,
  ...change,
});

const NOT_RUNNING: AppRunState = { running: false };
const SHOWING: AppRunState = {
  running: true,
  pids: [100],
  hidden: false,
  front: false,
};

describe('how an app is now', () => {
  test('one that isn’t among those running isn’t running', () => {
    assert.deepEqual(runStateOf(MAIL, []), NOT_RUNNING);
    assert.deepEqual(
      runStateOf(MAIL, [running({ bundleId: 'com.apple.Safari' })]),
      NOT_RUNNING,
    );
  });

  test('it is found by its bundle id, wherever that copy is', () => {
    assert.deepEqual(
      runStateOf(MAIL, [running({ path: '/Volumes/Other/Mail.app' })]),
      SHOWING,
    );
  });

  test('one with no bundle id is found by where it is', () => {
    const app = {
      bundleId: '/Applications/Odd.app',
      path: '/Applications/Odd.app',
    };
    assert.deepEqual(
      runStateOf(app, [running({ bundleId: '', path: app.path })]),
      SHOWING,
    );
    assert.deepEqual(
      runStateOf(app, [
        running({ bundleId: '', path: '/Applications/Else.app' }),
      ]),
      NOT_RUNNING,
    );
  });

  test('several copies: in front if one is, hidden only if all are', () => {
    assert.deepEqual(
      runStateOf(MAIL, [
        running({ pid: 1, hidden: true }),
        running({ pid: 2, front: true }),
      ]),
      { running: true, pids: [1, 2], hidden: false, front: true },
    );
    assert.deepEqual(
      runStateOf(MAIL, [
        running({ pid: 1, hidden: true }),
        running({ pid: 2, hidden: true }),
      ]),
      { running: true, pids: [1, 2], hidden: true, front: false },
    );
  });

  test('what isn’t a list of running apps says nothing runs', () => {
    for (const odd of [
      null,
      'com.apple.mail',
      { pid: 1 },
      [null, 7, { ...running(), pid: 0 }, { ...running(), pid: '100' }],
      [{ ...running(), hidden: 'no' }],
    ]) {
      assert.deepEqual(runStateOf(MAIL, odd), NOT_RUNNING);
    }
  });
});

describe('what can be done to an app', () => {
  const all = ITEM_ACTIONS.app;
  const control = ['hide-app', 'quit-app', 'restart-app', 'force-quit-app'];
  const only = (
    app: typeof MAIL | typeof FINDER,
    state: AppRunState,
    own = '',
  ) => appActions(all, app, state, own).filter((id) => control.includes(id));

  test('one that isn’t running is opened, shown and asked about, no more', () => {
    const offered = appActions(all, MAIL, NOT_RUNNING);
    assert.deepEqual(offered.slice(0, 4), [
      'open',
      'reveal',
      'copy-path',
      'show-info',
    ]);
    assert.deepEqual(only(MAIL, NOT_RUNNING), []);
    // Everything else an app has is there either way, but removing it:
    // Mail is Apple's.
    assert.deepEqual(
      offered,
      all.filter((id) => !control.includes(id) && id !== 'remove-app'),
    );
  });

  test('one that runs can also be hidden, quit, restarted and quit by force', () => {
    assert.deepEqual(only(MAIL, SHOWING), control);
    assert.deepEqual(
      appActions(all, MAIL, SHOWING),
      all.filter((id) => id !== 'remove-app'),
    );
  });

  test('one hidden already isn’t hidden again', () => {
    assert.deepEqual(only(MAIL, { ...SHOWING, hidden: true }), [
      'quit-app',
      'restart-app',
      'force-quit-app',
    ]);
  });

  test('Finder is hidden or restarted, never quit', () => {
    assert.deepEqual(only(FINDER, SHOWING), ['hide-app', 'restart-app']);
  });

  test('Offlane’s own app is left alone', () => {
    assert.deepEqual(only(MAIL, SHOWING, MAIL.bundleId), []);
  });

  test('a row lists what an app always has, and each can be asked for', () => {
    const row = appItem({ ...MAIL, altNames: [], mtime: 1 });
    assert.deepEqual(row.actions, appActions(all, MAIL, NOT_RUNNING));
    const known = { has: (id: string) => id === row.id };
    for (const action of all) {
      assert.ok(
        checkRunRequest(
          { itemId: row.id, action, query: '' },
          new Set(),
          known,
        ),
        action,
      );
    }
    // Not for anything but an app.
    assert.equal(
      checkRunRequest(
        { itemId: 'command:history', action: 'quit-app', query: '' },
        new Set(),
      ),
      null,
    );
  });
});

describe('what an app’s hotkey does', () => {
  const hidden: AppRunState = { ...SHOWING, hidden: true };
  const front: AppRunState = { ...SHOWING, front: true };
  const frontHidden: AppRunState = { ...SHOWING, front: true, hidden: true };

  test('Open always opens', () => {
    for (const state of [NOT_RUNNING, SHOWING, hidden, front]) {
      assert.equal(hotkeyDoes('open', state), 'open');
    }
  });

  test('Show or Hide hides it only when it is in front and showing', () => {
    assert.equal(hotkeyDoes('toggle', front), 'hide');
    assert.equal(hotkeyDoes('toggle', NOT_RUNNING), 'open');
    assert.equal(hotkeyDoes('toggle', SHOWING), 'open');
    assert.equal(hotkeyDoes('toggle', hidden), 'open');
    assert.equal(hotkeyDoes('toggle', frontHidden), 'open');
  });

  test('Hide hides it if it shows, and never starts it', () => {
    assert.equal(hotkeyDoes('hide', SHOWING), 'hide');
    assert.equal(hotkeyDoes('hide', front), 'hide');
    assert.equal(hotkeyDoes('hide', hidden), 'nothing');
    assert.equal(hotkeyDoes('hide', NOT_RUNNING), 'nothing');
  });
});

/** The feature over a fake Mac: its apps, what was asked of them, and a
 *  clock that moves only as the feature waits. */
function setup(
  apps: RunningApp[] = [running()],
  change: Partial<AppControlDeps> & {
    refuses?: boolean;
    onWait?: () => void;
  } = {},
) {
  const { refuses = false, onWait, ...deps } = change;
  const mac = { apps: [...apps] };
  const asked: string[] = [];
  const batches: Effect[][] = [];
  const said: string[] = [];
  const clock = { now: 0 };
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    return true;
  });
  const control = new AppControl({
    native: () => ({
      runningApps: () => mac.apps,
      hideApp: (pid) => {
        asked.push(`hide ${pid}`);
        return !refuses;
      },
      quitApp: (pid, force) => {
        asked.push(`${force ? 'force quit' : 'quit'} ${pid}`);
        return !refuses;
      },
    }),
    fx,
    say: (title, body) => void said.push(`${title}: ${body}`),
    now: () => clock.now,
    wait: async (ms) => {
      clock.now += ms;
      onWait?.();
    },
    ...deps,
  });
  /** Does an action as a call of the service does, with what it listed. */
  const run = async (
    app: typeof MAIL,
    action: Parameters<AppControl['run']>[1],
  ) => {
    const acted = await fx.collect(() => control.run(app, action));
    return {
      result: acted.value,
      effects: [...batches.flat(), ...acted.effects],
    };
  };
  return { control, mac, asked, batches, said, clock, fx, run };
}

/** Lets what goes on after a call has answered come to its end. */
const settle = async () => {
  for (let turn = 0; turn < 200; turn++) await Promise.resolve();
};

describe('doing it', () => {
  test('Hide and Quit ask macOS, the panel gone first', async () => {
    const hide = setup();
    assert.deepEqual(await hide.run(MAIL, 'hide-app'), {
      result: { kind: 'done', hide: true },
      effects: [{ kind: 'hide' }],
    });
    assert.deepEqual(hide.asked, ['hide 100']);

    const quit = setup([running({ pid: 7 }), running({ pid: 8 })]);
    assert.deepEqual((await quit.run(MAIL, 'quit-app')).result, {
      kind: 'done',
      hide: true,
    });
    // Every copy of it, and politely.
    assert.deepEqual(quit.asked, ['quit 7', 'quit 8']);
  });

  test('Force Quit is asked for twice, and the panel stays to say so', async () => {
    const { run, asked, clock } = setup();
    assert.deepEqual(await run(MAIL, 'force-quit-app'), {
      result: { kind: 'done', hide: false, confirm: true },
      effects: [],
    });
    assert.deepEqual(asked, []);
    assert.deepEqual((await run(MAIL, 'force-quit-app')).result, {
      kind: 'done',
      hide: false,
      toast: 'Mail was quit',
    });
    assert.deepEqual(asked, ['force quit 100']);
    // Too late a second time is a first again.
    clock.now += 60_000;
    assert.equal((await run(MAIL, 'force-quit-app')).result.confirm, true);
    clock.now += 60_000;
    assert.equal((await run(MAIL, 'force-quit-app')).result.confirm, true);
    assert.deepEqual(asked, ['force quit 100']);
  });

  test('a second ↵ for another copy of the app is a first', async () => {
    const { run, asked, mac } = setup();
    await run(MAIL, 'force-quit-app');
    mac.apps = [running({ pid: 200 })];
    assert.equal((await run(MAIL, 'force-quit-app')).result.confirm, true);
    assert.deepEqual(asked, []);
  });

  test('an app that isn’t running is refused, and nothing asked', async () => {
    const { control, asked, batches } = setup([]);
    for (const action of [
      'hide-app',
      'quit-app',
      'restart-app',
      'force-quit-app',
    ] as const) {
      await assert.rejects(control.run(MAIL, action), /Mail isn’t running/);
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(batches, []);
  });

  test('Finder is never quit, nor Offlane’s own app touched', async () => {
    const finder = setup([running({ bundleId: FINDER.bundleId })]);
    await assert.rejects(
      finder.control.run(FINDER, 'quit-app'),
      /can’t be done/,
    );
    await assert.rejects(
      finder.control.run(FINDER, 'force-quit-app'),
      /can’t be done/,
    );
    assert.deepEqual(finder.asked, []);

    const own = setup([running()], { ownBundleId: MAIL.bundleId });
    await assert.rejects(own.control.run(MAIL, 'hide-app'), /can’t be done/);
    assert.equal(own.control.offers(MAIL, 'quit-app'), false);
    assert.deepEqual(own.asked, []);
  });

  test('one hidden already is refused', async () => {
    const { control, asked } = setup([running({ hidden: true })]);
    await assert.rejects(control.run(MAIL, 'hide-app'), /can’t be done/);
    assert.deepEqual(asked, []);
  });

  test('what macOS doesn’t take is said, in plain words', async () => {
    const { control } = setup([running()], { refuses: true });
    await assert.rejects(control.run(MAIL, 'hide-app'), {
      message: 'Mail couldn’t be hidden',
    });
    await assert.rejects(control.run(MAIL, 'quit-app'), {
      message: 'Mail couldn’t be quit',
    });
  });

  test('with no native part nothing runs, so nothing is offered', async () => {
    for (const native of [
      () => null,
      () => ({}),
      () => ({
        runningApps: () => {
          throw new Error('no');
        },
      }),
    ]) {
      const { control } = setup([running()], { native });
      assert.deepEqual(control.state(MAIL), NOT_RUNNING);
      assert.equal(control.offers(MAIL, 'quit-app'), false);
      assert.equal(control.offers(MAIL, 'open'), true);
      await assert.rejects(control.run(MAIL, 'quit-app'), /isn’t running/);
    }
  });
});

describe('Restart', () => {
  test('quits the app, and opens it again once it has gone', async () => {
    let waits = 0;
    const fake = setup([running()], {
      onWait: () => {
        // Gone after the third look.
        if (++waits === 3) fake.mac.apps = [];
      },
    });
    const { result, effects } = await fake.run(MAIL, 'restart-app');
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual(effects, [{ kind: 'hide' }]);
    assert.deepEqual(fake.asked, ['quit 100']);
    await settle();
    assert.equal(waits, 3);
    assert.deepEqual(fake.batches.at(-1), [{ kind: 'open', path: MAIL.path }]);
    assert.deepEqual(fake.said, []);
  });

  test('one that won’t quit is left as it is, and that is said', async () => {
    const fake = setup();
    await fake.run(MAIL, 'restart-app');
    await settle();
    assert.equal(fake.clock.now, 15_000);
    assert.deepEqual(fake.batches.flat(), []);
    assert.equal(fake.said.length, 1);
    assert.match(
      fake.said[0],
      /^Mail: It hasn’t quit, so it wasn’t opened again/,
    );
    // And can be asked again afterwards.
    assert.equal((await fake.run(MAIL, 'restart-app')).result.kind, 'done');
  });

  test('not twice at once', async () => {
    const fake = setup();
    // The first is still waiting for the app to go.
    let release = () => {};
    const waiting = setup([running()], {
      wait: () => new Promise<void>((resolve) => (release = resolve)),
    });
    await waiting.run(MAIL, 'restart-app');
    await assert.rejects(
      waiting.control.run(MAIL, 'restart-app'),
      /restarting already/,
    );
    assert.deepEqual(waiting.asked, ['quit 100']);
    waiting.mac.apps = [];
    release();
    await settle();
    assert.deepEqual(waiting.batches.at(-1), [
      { kind: 'open', path: MAIL.path },
    ]);
    assert.deepEqual(fake.asked, []);
  });

  test('a copy started meanwhile doesn’t keep it waiting', async () => {
    const fake = setup([running()], {
      onWait: () => {
        fake.mac.apps = [running({ pid: 300 })];
      },
    });
    await fake.run(MAIL, 'restart-app');
    await settle();
    // It had gone by the first look, before the call answered: the panel
    // still goes first.
    assert.deepEqual(fake.batches.flat(), [
      { kind: 'hide' },
      { kind: 'open', path: MAIL.path },
    ]);
  });
});

describe('a press of an app’s hotkey', () => {
  test('set to Show or Hide, hides the app in front, and else opens it', () => {
    const front = setup([running({ front: true })]);
    assert.equal(front.control.pressed(MAIL, 'toggle'), true);
    assert.deepEqual(front.asked, ['hide 100']);

    for (const apps of [[], [running()], [running({ hidden: true })]]) {
      const behind = setup(apps);
      // Not all of it: the app is to be opened, as ↵ opens it.
      assert.equal(behind.control.pressed(MAIL, 'toggle'), false);
      assert.deepEqual(behind.asked, []);
    }
  });

  test('set to Hide, hides it, and does nothing for one not showing', () => {
    const showing = setup();
    assert.equal(showing.control.pressed(MAIL, 'hide'), true);
    assert.deepEqual(showing.asked, ['hide 100']);
    for (const apps of [[], [running({ hidden: true })]]) {
      const none = setup(apps);
      assert.equal(none.control.pressed(MAIL, 'hide'), true);
      assert.deepEqual(none.asked, []);
    }
  });

  test('set to Open, is the row’s ↵ whatever the app is doing', () => {
    const front = setup([running({ front: true })]);
    assert.equal(front.control.pressed(MAIL, 'open'), false);
    assert.deepEqual(front.asked, []);
  });
});

describe('Show Info', () => {
  test('says what the app is, and whether it runs', async () => {
    const { control } = setup([running({ hidden: true })], {
      versionOf: async () => '16.0',
      locale: () => 'en-GB',
    });
    assert.deepEqual(await control.info(MAIL), {
      type: 'detail',
      title: 'Mail',
      markdown: '',
      metadata: [
        { label: 'Name', value: 'Mail' },
        { label: 'Version', value: '16.0' },
        { label: 'Bundle ID', value: 'com.apple.mail' },
        { label: 'Where', value: '/Applications/Mail.app' },
        { label: 'Changed', value: '2 Jan 2026' },
        { label: 'Status', value: 'Running, Hidden' },
      ],
    });
  });

  test('leaves out what isn’t known', async () => {
    const { control } = setup([], {
      versionOf: async () => {
        throw new Error('unreadable');
      },
    });
    const odd = {
      bundleId: '/Apps/Odd.app',
      path: '/Apps/Odd.app',
      name: 'Odd',
    };
    assert.deepEqual((await control.info(odd)).metadata, [
      { label: 'Name', value: 'Odd' },
      { label: 'Where', value: '/Apps/Odd.app' },
      { label: 'Status', value: 'Not Running' },
    ]);
  });

  test('an app’s version is the one Finder shows, if its bundle says', async () => {
    const read = (plist: unknown) => async (file: string) => {
      assert.equal(file, '/Applications/Mail.app/Contents/Info.plist');
      return plist;
    };
    const version = (plist: unknown) => appVersion(MAIL.path, read(plist));
    assert.equal(
      await version({
        CFBundleShortVersionString: ' 16.0 ',
        CFBundleVersion: '3776',
      }),
      '16.0',
    );
    assert.equal(await version({ CFBundleVersion: '3776' }), '3776');
    assert.equal(await version({ CFBundleShortVersionString: 16 }), null);
    assert.equal(
      await version({ CFBundleShortVersionString: 'x'.repeat(65) }),
      null,
    );
    assert.equal(await version(null), null);
    assert.equal(
      await appVersion(MAIL.path, async () => {
        throw new Error('no plist');
      }),
      null,
    );
  });
});

describe('choosing what an app’s hotkey does', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-actions-'));
  const stores: LauncherStore[] = [];
  after(() => {
    for (const store of stores) store.flush();
    rmSync(dir, { recursive: true, force: true });
  });
  const APP = 'app:com.apple.mail';

  function bound() {
    const file = path.join(dir, `${stores.length}.json`);
    const store = new LauncherStore(file);
    stores.push(store);
    const views = new Views(() => {});
    const bindings = new ItemBindings({
      store,
      views,
      hotkeys: new ItemHotkeys({
        register: () => ({ ok: true }),
        unregister: () => {},
        onPress: () => {},
      }),
      on: () => true,
      nameOf: (itemId) => itemId,
    });
    const form = (itemId: string) =>
      bindings.hotkeyForm(itemId) as { viewId: string; view: FormView };
    const save = (itemId: string, values: object) =>
      views.submit(form(itemId).viewId, values);
    return { store, bindings, form, save, file };
  }

  test('the form asks it of an app only, Open to begin with', () => {
    const { form } = bound();
    const fields = form(APP).view.fields;
    assert.deepEqual(
      fields.map(({ id }) => id),
      ['hotkey', 'does'],
    );
    const does = fields[1];
    assert.ok(does.kind === 'dropdown');
    assert.equal(does.label, 'When Pressed');
    assert.equal(does.value, 'open');
    assert.deepEqual(
      does.options.map(({ value, label }) => [value, label]),
      [
        ['open', 'Open'],
        ['toggle', 'Show or Hide'],
        ['hide', 'Hide'],
      ],
    );
    assert.deepEqual(
      form('command:history').view.fields.map(({ id }) => id),
      ['hotkey'],
    );
  });

  test('what was chosen is kept with the hotkey, and shown again', async () => {
    const { store, bindings, form, save, file } = bound();
    await save(APP, { hotkey: 'Control+Alt+M', does: 'toggle' });
    assert.deepEqual(store.bindings()[APP], {
      hotkey: 'Control+Alt+M',
      does: 'toggle',
    });
    assert.equal(bindings.hotkeyMode(APP), 'toggle');
    assert.equal(form(APP).view.fields[1].value, 'toggle');
    // In Settings too, for a face to say.
    assert.equal(bindings.rows()[0].does, 'toggle');
    // And read back from disk.
    store.flush();
    assert.deepEqual(new LauncherStore(file).bindings()[APP], {
      hotkey: 'Control+Alt+M',
      does: 'toggle',
    });
    // Open is what a hotkey does anyway: nothing is kept for it.
    await save(APP, { hotkey: 'Control+Alt+M', does: 'open' });
    assert.deepEqual(store.bindings()[APP], { hotkey: 'Control+Alt+M' });
  });

  test('a new hotkey set elsewhere keeps what the old one did', async () => {
    const { store, bindings, save } = bound();
    await save(APP, { hotkey: 'Control+Alt+M', does: 'hide' });
    assert.equal(bindings.setHotkey(APP, 'Control+Alt+N'), null);
    assert.deepEqual(store.bindings()[APP], {
      hotkey: 'Control+Alt+N',
      does: 'hide',
    });
    // Its alias going leaves the hotkey as it is.
    bindings.setAlias(APP, 'm');
    bindings.drop(APP, { alias: true });
    assert.deepEqual(store.bindings()[APP], {
      hotkey: 'Control+Alt+N',
      does: 'hide',
    });
  });

  test('it goes with the hotkey', async () => {
    const { store, bindings, save } = bound();
    await save(APP, { hotkey: 'Control+Alt+M', does: 'toggle' });
    bindings.setAlias(APP, 'm');
    await save(APP, { hotkey: '', does: 'toggle' });
    assert.deepEqual(store.bindings()[APP], { alias: 'm' });
    assert.equal(bindings.hotkeyMode(APP), 'open');
  });

  test('what isn’t one of the choices is refused, and nothing kept', async () => {
    const { store, save } = bound();
    for (const does of ['quit', '', 7, null, undefined]) {
      await assert.rejects(
        save(APP, { hotkey: 'Control+Alt+M', does }),
        /Not what the form asks for/,
      );
    }
    assert.deepEqual(store.bindings(), {});
  });

  test('only an app’s hotkey can do anything but run its item', async () => {
    const { store, bindings, save } = bound();
    assert.equal(
      bindings.setHotkey('command:history', 'Control+Alt+H', 'toggle'),
      'Only an app’s hotkey can do that',
    );
    // A form sent with more than it asked for: what it didn't ask is dropped.
    await save('command:history', { hotkey: 'Control+Alt+H', does: 'toggle' });
    assert.deepEqual(store.bindings()['command:history'], {
      hotkey: 'Control+Alt+H',
    });
    assert.equal(bindings.hotkeyMode('command:history'), 'open');
  });

  test('read from disk, it is kept only where it means something', () => {
    assert.deepEqual(
      readBindings(
        {
          'app:a': { hotkey: 'Control+Alt+A', does: 'toggle' },
          'app:b': { hotkey: 'Control+Alt+B', does: 'hide' },
          'app:c': { hotkey: 'Control+Alt+C', does: 'open' },
          'app:d': { hotkey: 'Control+Alt+D', does: 'quit' },
          'app:e': { alias: 'e', does: 'toggle' },
          'command:history': { hotkey: 'Control+Alt+H', does: 'toggle' },
        },
        [],
      ),
      {
        'app:a': { hotkey: 'Control+Alt+A', does: 'toggle' },
        'app:b': { hotkey: 'Control+Alt+B', does: 'hide' },
        'app:c': { hotkey: 'Control+Alt+C' },
        'app:d': { hotkey: 'Control+Alt+D' },
        'app:e': { alias: 'e' },
        'command:history': { hotkey: 'Control+Alt+H' },
      },
    );
  });
});
