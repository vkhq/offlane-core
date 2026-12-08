import assert from 'node:assert/strict';
import {
  existsSync,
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

import { appOffers } from '../../../shared/launcher/appActions';
import {
  cameWithMac,
  type LibraryPlace,
  leftoverLabel,
  leftoverOf,
  leftoversOf,
  makerOf,
  type OtherApps,
  removedText,
  removeQuestion,
  removeRefusal,
  tickedAtFirst,
} from '../../../shared/launcher/leftovers';
import type { RunningApp } from '../../../shared/launcher/appActions';
import type { RunResult } from '../../../shared/launcher/types';
import type { FormField, FormValues } from '../../../shared/launcher/views';
import type { Effect } from '../../../shared/launcher/effects';
import { AppControl } from '../../../src/launcher/features/appControl';
import { AppRemover, measure } from '../../../src/launcher/features/appRemover';
import { Effects } from '../../../src/launcher/effects';

const HOME = '/Users/me';
const OWN = { bundleId: 'app.offlane.desktop', name: 'Offlane' };

const notes = {
  bundleId: 'com.maker.notes',
  path: '/Applications/Maker Notes.app',
  name: 'Maker Notes',
  altNames: ['Notepad Pro'],
};
const nobody: OtherApps = { bundleIds: [], names: [] };

describe('what an app left', () => {
  const is = (place: LibraryPlace, name: string, others: OtherApps = nobody) =>
    leftoverOf(place, name, notes, others);

  test('named by its bundle id, in every place, with what follows it', () => {
    for (const [place, name] of [
      ['Application Support', 'com.maker.notes'],
      ['Caches', 'com.maker.notes'],
      ['Preferences', 'com.maker.notes.plist'],
      ['Preferences', 'com.maker.notes.helper.plist'],
      ['Preferences/ByHost', 'com.maker.notes.0F1E2D3C-AAAA.plist'],
      ['Containers', 'com.maker.notes'],
      ['Containers', 'com.maker.notes.ShareExtension'],
      ['Logs', 'com.maker.notes'],
      ['Saved Application State', 'com.maker.notes.savedState'],
      ['HTTPStorages', 'com.maker.notes'],
      ['HTTPStorages', 'com.maker.notes.binarycookies'],
      ['LaunchAgents', 'com.maker.notes.updater.plist'],
      // Bundle ids are matched whatever their case.
      ['Caches', 'COM.Maker.Notes'],
    ] as const) {
      assert.deepEqual(
        is(place, name),
        { place, name, by: 'bundle-id', shared: false },
        `${place}/${name}`,
      );
    }
  });

  test('never what only starts the same', () => {
    for (const name of [
      'com.maker.notesextra',
      'com.maker.note',
      'com.maker',
      'xcom.maker.notes',
      'com.maker.notes-old',
    ]) {
      assert.equal(is('Caches', name), null, name);
    }
  });

  test('one another installed app is named by is theirs', () => {
    const others = { bundleIds: ['com.maker.notes.sync'], names: [] };
    assert.equal(
      is('Application Support', 'com.maker.notes.sync', others),
      null,
    );
    assert.equal(is('Preferences', 'com.maker.notes.sync.plist', others), null);
    // But what is under its own id alone is still its own.
    assert.ok(is('Preferences', 'com.maker.notes.plist', others));
  });

  test('by its name only in Application Support, Caches and Logs', () => {
    for (const place of ['Application Support', 'Caches', 'Logs'] as const) {
      assert.deepEqual(is(place, 'Maker Notes'), {
        place,
        name: 'Maker Notes',
        by: 'name',
        shared: false,
      });
      assert.equal(is(place, 'notepad pro')?.by, 'name');
    }
    for (const place of [
      'Preferences',
      'Containers',
      'LaunchAgents',
      'Saved Application State',
    ] as const) {
      assert.equal(is(place, 'Maker Notes'), null, place);
    }
    // Only the whole name: never a folder its name is part of.
    assert.equal(is('Application Support', 'Maker'), null);
    assert.equal(is('Application Support', 'Maker Notes Backup'), null);
  });

  test('a name another installed app has is never taken', () => {
    const others = { bundleIds: ['com.else.pad'], names: ['Notepad Pro'] };
    assert.equal(is('Application Support', 'Notepad Pro', others), null);
    assert.ok(is('Application Support', 'Maker Notes', others));
  });

  test('a name too short to be its own is never matched by name', () => {
    const short = {
      ...notes,
      name: 'Go',
      altNames: [],
      path: '/Applications/Go.app',
    };
    assert.equal(leftoverOf('Caches', 'Go', short, nobody), null);
  });

  test('hidden entries are never its', () => {
    assert.equal(is('Caches', '.com.maker.notes'), null);
    assert.equal(is('Caches', ''), null);
  });

  test('an app with no bundle id has nothing found', () => {
    const bare = { ...notes, bundleId: notes.path };
    assert.equal(leftoverOf('Caches', 'Maker Notes', bare, nobody), null);
  });

  test('group containers: by bundle id or maker, without the team', () => {
    for (const name of [
      'ABCDE12345.com.maker.notes',
      'group.com.maker.notes',
      'group.com.maker.notes.shared',
    ]) {
      assert.deepEqual(is('Group Containers', name), {
        place: 'Group Containers',
        name,
        by: 'bundle-id',
        shared: false,
      });
    }
    assert.deepEqual(is('Group Containers', 'ABCDE12345.com.maker'), {
      place: 'Group Containers',
      name: 'ABCDE12345.com.maker',
      by: 'maker',
      shared: false,
    });
    assert.equal(is('Group Containers', 'ABCDE12345.com.other.app'), null);
    assert.equal(is('Group Containers', 'Maker Notes'), null);
  });

  test('group containers shared with another installed app are unticked', () => {
    const others = { bundleIds: ['com.maker.sketch'], names: ['Maker Sketch'] };
    const group = is('Group Containers', 'ABCDE12345.com.maker', others);
    assert.equal(group?.shared, true);
    assert.equal(group && tickedAtFirst(group), false);
    const own = is('Group Containers', 'group.com.maker.notes', others);
    assert.equal(own?.shared, true);
    // That other app's own group is never listed.
    assert.equal(
      is('Group Containers', 'ABCDE12345.com.maker.sketch', others),
      null,
    );
    // Everything else stays ticked.
    const prefs = is('Preferences', 'com.maker.notes.plist', others);
    assert.equal(prefs && tickedAtFirst(prefs), true);
  });

  test('the maker’s part of a bundle id', () => {
    assert.equal(makerOf('com.maker.notes'), 'com.maker');
    assert.equal(makerOf('Com.Maker.Notes.Pro'), 'com.maker');
    assert.equal(makerOf('notes'), null);
    assert.equal(makerOf('maker.notes'), null);
    assert.equal(makerOf('com..notes'), null);
  });

  test('listed in the order of the places, then by name', () => {
    const listing = new Map<LibraryPlace, string[]>([
      ['Logs', ['com.maker.notes']],
      ['Caches', ['com.maker.notes', 'com.other.app', 'Maker Notes']],
      ['Preferences', ['com.maker.notes.plist', 'com.apple.finder.plist']],
    ]);
    assert.deepEqual(leftoversOf(listing, notes, nobody).map(leftoverLabel), [
      '~/Library/Caches/com.maker.notes',
      '~/Library/Caches/Maker Notes',
      '~/Library/Preferences/com.maker.notes.plist',
      '~/Library/Logs/com.maker.notes',
    ]);
  });
});

describe('which apps can be removed', () => {
  const refusal = (app: Partial<typeof notes>) =>
    removeRefusal({ ...notes, ...app }, HOME, OWN);

  test('one in Applications or ~/Applications can', () => {
    assert.equal(refusal({}), null);
    assert.equal(
      refusal({ path: '/Applications/Maker/Maker Notes.app' }),
      null,
    );
    assert.equal(
      refusal({ path: `${HOME}/Applications/Maker Notes.app` }),
      null,
    );
  });

  test('never one that came with macOS, or one of Apple’s', () => {
    assert.match(
      refusal({
        path: '/System/Applications/Notes.app',
        bundleId: 'com.maker.x',
      }) ?? '',
      /came with macOS/,
    );
    assert.match(
      refusal({
        bundleId: 'com.apple.iWork.Pages',
        path: '/Applications/Pages.app',
      }) ?? '',
      /came with macOS/,
    );
    assert.ok(
      cameWithMac({
        bundleId: 'COM.APPLE.Safari',
        path: '/Applications/Safari.app',
      }),
    );
  });

  test('never Offlane itself', () => {
    assert.equal(
      refusal({ bundleId: OWN.bundleId, path: '/Applications/Offlane.app' }),
      'Offlane can’t remove itself',
    );
  });

  test('never one outside Applications, or inside another app', () => {
    for (const where of [
      '/Users/me/Downloads/Maker Notes.app',
      '/Library/Maker Notes.app',
      '/Applications/Maker Notes',
      '/Applications/Big.app/Contents/Helpers/Maker Notes.app',
      '/Applications/../Users/me/Maker Notes.app',
      '/Applicationsx/Maker Notes.app',
    ]) {
      assert.match(
        refusal({ path: where }) ?? '',
        /isn’t in Applications/,
        where,
      );
    }
  });

  test('never one with no bundle id', () => {
    assert.match(refusal({ bundleId: notes.path }) ?? '', /has no bundle ID/);
  });

  test('an error never holds a path', () => {
    for (const app of [
      { path: '/System/Applications/Notes.app' },
      { path: '/Users/me/Downloads/Maker Notes.app' },
      { bundleId: notes.path },
    ]) {
      assert.doesNotMatch(refusal(app) ?? '', /\//);
    }
  });

  test('the row offers it except for Apple’s apps and Offlane’s own', () => {
    const off = { running: false } as const;
    assert.equal(appOffers('remove-app', notes, off), true);
    assert.equal(
      appOffers(
        'remove-app',
        { bundleId: 'com.apple.mail', path: '/System/Applications/Mail.app' },
        off,
      ),
      false,
    );
    assert.equal(
      appOffers(
        'remove-app',
        { bundleId: OWN.bundleId, path: '/Applications/Offlane.app' },
        off,
        OWN.bundleId,
      ),
      false,
    );
  });
});

describe('what is said', () => {
  test('the question', () => {
    assert.equal(
      removeQuestion('Notes', 0, 0),
      'Move Notes to the Trash? ↵ again',
    );
    assert.equal(
      removeQuestion('Notes', 1, 2_400),
      'Move Notes and 1 item it left (2.4 KB) to the Trash? ↵ again',
    );
    assert.equal(
      removeQuestion('Notes', 12, 3_000_000),
      'Move Notes and 12 items it left (3.0 MB) to the Trash? ↵ again',
    );
  });

  test('once done', () => {
    assert.equal(removedText('Notes', 0, 0), 'Notes was moved to the Trash.');
    assert.equal(
      removedText('Notes', 1, 0),
      'Notes was moved to the Trash. 1 item it left went with it.',
    );
    assert.equal(
      removedText('Notes', 3, 2),
      'Notes was moved to the Trash. 3 items it left went with it. 2 couldn’t be moved.',
    );
  });
});

// The feature, on a fixture home folder.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'app-remover-')));
after(() => rmSync(root, { recursive: true, force: true }));

let homes = 0;

/** A home folder with an app in ~/Applications and what it left, what
 *  another app left, and a shared group container. */
function fixtureHome() {
  const home = path.join(root, `home-${(homes += 1)}`);
  const lib = (...parts: string[]) => path.join(home, 'Library', ...parts);
  const file = (where: string, bytes: number) => {
    mkdirSync(path.dirname(where), { recursive: true });
    writeFileSync(where, Buffer.alloc(bytes));
  };
  const app = {
    bundleId: 'com.maker.notes',
    path: path.join(home, 'Applications', 'Maker Notes.app'),
    name: 'Maker Notes',
    altNames: [],
  };
  file(path.join(app.path, 'Contents', 'MacOS', 'Maker Notes'), 5_000);
  file(path.join(app.path, 'Contents', 'Info.plist'), 1_000);
  file(lib('Application Support', 'Maker Notes', 'notes.db'), 2_000);
  file(lib('Caches', 'com.maker.notes', 'a'), 300);
  file(lib('Caches', 'com.maker.notes', 'deep', 'b'), 700);
  file(lib('Preferences', 'com.maker.notes.plist'), 100);
  file(lib('Group Containers', 'ABCDE12345.com.maker', 'shared.db'), 50);
  // Another app's, and the Mac's own: never listed.
  file(lib('Caches', 'com.maker.sketch', 'c'), 10);
  file(lib('Preferences', 'com.apple.finder.plist'), 10);
  file(lib('Application Support', 'Offlane', 'store.json'), 10);
  // A link out of ~/Library is counted as itself, never followed.
  mkdirSync(lib('Logs'), { recursive: true });
  symlinkSync('/', lib('Logs', 'com.maker.notes'));
  const sketch = {
    bundleId: 'com.maker.sketch',
    path: '/Applications/Maker Sketch.app',
    name: 'Maker Sketch',
  };
  return { home, lib, app, sketch };
}

/** App Remover on a fixture home, with the app running or not, and a
 *  record of what was quit, trashed and said. */
function remover(
  options: {
    running?: boolean;
    quits?: boolean;
    native?: boolean;
    trashFails?: (file: string) => boolean;
  } = {},
) {
  const { running = false, quits = true, native = true } = options;
  const fixture = fixtureHome();
  const asked: string[] = [];
  const trashed: string[] = [];
  const said: [string, string][] = [];
  const effects: Effect[] = [];
  let pushed: {
    fields: FormField[];
    title: string;
    submit: (values: FormValues) => unknown;
  } | null = null;
  let up = running;
  let clock = 0;
  const runningApps = (): RunningApp[] =>
    up
      ? [
          {
            pid: 42,
            bundleId: fixture.app.bundleId,
            path: fixture.app.path,
            hidden: false,
            front: false,
          },
        ]
      : [];
  const methods = {
    runningApps,
    hideApp: () => true,
    quitApp: (pid: number, force: boolean) => {
      asked.push(`${force ? 'force quit' : 'quit'} ${pid}`);
      if (quits) up = false;
      return true;
    },
  };
  const fx = new Effects(async (list) => {
    effects.push(...list);
    return true;
  });
  const appControl = new AppControl({
    native: () => (native ? methods : null),
    fx,
  });
  const it = new AppRemover({
    home: fixture.home,
    appControl,
    native: () => (native ? methods : null),
    installed: () => [fixture.app, fixture.sketch],
    own: OWN,
    views: {
      pushForm: (view, submit) => {
        pushed = { fields: view.fields, title: view.title, submit };
        return { kind: 'push', viewId: 'v1', view } as const;
      },
    },
    fx,
    trash: async (file) => {
      if (options.trashFails?.(file)) throw new Error('No');
      trashed.push(file);
      rmSync(file, { recursive: true, force: true });
    },
    tell: (title, body) => said.push([title, body]),
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  const form = async () => {
    const result: RunResult = await it.form(fixture.app);
    assert.equal(result.kind, 'push');
    assert.ok(pushed);
    return pushed;
  };
  const ticks = (fields: FormField[]) =>
    Object.fromEntries(
      fields.map((field) => [
        field.id,
        field.kind === 'checkbox' && field.value,
      ]),
    );
  /** Until what was started has finished: removing reads the disk, which
   *  can take more than a few turns on a slow machine. */
  const settled = async () => {
    const busy = (it as unknown as { removing: Set<string> }).removing;
    const until = Date.now() + 5000;
    do {
      await new Promise((resolve) => setImmediate(resolve));
    } while (busy.size > 0 && Date.now() < until);
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    ...fixture,
    it,
    asked,
    trashed,
    said,
    effects,
    form,
    ticks,
    settled,
  };
}

describe('App Remover', () => {
  test('lists the app and what it left, with sizes and ticks', async () => {
    const fake = remover();
    const form = await fake.form();
    assert.equal(form.title, 'Remove Maker Notes');
    assert.deepEqual(
      form.fields.map(({ label, hint }) => [label, hint]),
      [
        ['Maker Notes', 'The app, 6.0 KB'],
        ['~/Library/Application Support/Maker Notes', '2.0 KB'],
        ['~/Library/Caches/com.maker.notes', '1.0 KB'],
        ['~/Library/Preferences/com.maker.notes.plist', '100 bytes'],
        [
          '~/Library/Group Containers/ABCDE12345.com.maker',
          '50 bytes. Another app may use it too.',
        ],
        ['~/Library/Logs/com.maker.notes', '1 byte'],
      ],
    );
    assert.deepEqual(
      form.fields.map((field) => field.kind === 'checkbox' && field.value),
      [true, true, true, true, false, true],
    );
    // No field holds a path the page could send back to be trashed.
    assert.ok(form.fields.every(({ id }) => !id.includes('/')));
  });

  test('asks twice, then moves the app and what is ticked to the Trash', async () => {
    const fake = remover();
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    const first = await form.submit(values);
    assert.deepEqual(first, {
      kind: 'done',
      hide: false,
      confirm: true,
      toast:
        'Move Maker Notes and 4 items it left (3.1 KB) to the Trash? ↵ again',
    });
    assert.deepEqual(fake.trashed, []);
    assert.deepEqual(await form.submit(values), { kind: 'done', hide: true });
    assert.deepEqual(fake.effects, [{ kind: 'hide' }]);
    await fake.settled();
    assert.deepEqual(fake.trashed, [
      fake.app.path,
      fake.lib('Application Support', 'Maker Notes'),
      fake.lib('Caches', 'com.maker.notes'),
      fake.lib('Preferences', 'com.maker.notes.plist'),
      fake.lib('Logs', 'com.maker.notes'),
    ]);
    // The shared group container, unticked, and another's are left.
    assert.ok(existsSync(fake.lib('Group Containers', 'ABCDE12345.com.maker')));
    assert.ok(existsSync(fake.lib('Caches', 'com.maker.sketch')));
    assert.ok(existsSync(fake.lib('Application Support', 'Offlane')));
    assert.ok(existsSync('/'));
    assert.deepEqual(fake.said, [
      [
        'Maker Notes Removed',
        'Maker Notes was moved to the Trash. 4 items it left went with it.',
      ],
    ]);
  });

  test('a different set of ticks is asked for again', async () => {
    const fake = remover();
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    await form.submit(values);
    const fewer = { ...values, [form.fields[1].id]: false };
    assert.equal(
      ((await form.submit(fewer)) as { confirm?: boolean }).confirm,
      true,
    );
    assert.equal(fake.trashed.length, 0);
    await form.submit(fewer);
    await fake.settled();
    assert.ok(
      !fake.trashed.includes(fake.lib('Application Support', 'Maker Notes')),
    );
    assert.ok(existsSync(fake.lib('Application Support', 'Maker Notes')));
  });

  test('the app itself can’t be unticked', async () => {
    const fake = remover();
    const form = await fake.form();
    const result = await form.submit({
      ...fake.ticks(form.fields),
      app: false,
    });
    assert.deepEqual(result, {
      kind: 'errors',
      errors: { app: 'Maker Notes itself always goes. Press Esc to keep it.' },
    });
    assert.deepEqual(fake.trashed, []);
  });

  test('one that runs is quit politely first', async () => {
    const fake = remover({ running: true });
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    await form.submit(values);
    assert.deepEqual(fake.asked, []);
    await form.submit(values);
    await fake.settled();
    assert.deepEqual(fake.asked, ['quit 42']);
    assert.equal(fake.trashed[0], fake.app.path);
  });

  test('one that won’t quit is left, with all it left', async () => {
    const fake = remover({ running: true, quits: false });
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    await form.submit(values);
    await form.submit(values);
    await fake.settled();
    assert.deepEqual(fake.asked, ['quit 42']);
    assert.deepEqual(fake.trashed, []);
    assert.match(fake.said[0]?.[1] ?? '', /hasn’t quit, so nothing was moved/);
  });

  test('if the app can’t go to the Trash, what it left is kept', async () => {
    const fake = remover({ trashFails: (file) => file.endsWith('.app') });
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    await form.submit(values);
    await form.submit(values);
    await fake.settled();
    assert.deepEqual(fake.trashed, []);
    assert.ok(existsSync(fake.lib('Caches', 'com.maker.notes')));
    assert.deepEqual(fake.said, [
      [
        'Maker Notes',
        'It couldn’t be moved to the Trash, so what it left was kept.',
      ],
    ]);
  });

  test('what couldn’t be moved is counted', async () => {
    const fake = remover({ trashFails: (file) => file.endsWith('.plist') });
    const form = await fake.form();
    const values = fake.ticks(form.fields);
    await form.submit(values);
    await form.submit(values);
    await fake.settled();
    assert.deepEqual(fake.said, [
      [
        'Maker Notes Removed',
        'Maker Notes was moved to the Trash. 3 items it left went with it. 1 couldn’t be moved.',
      ],
    ]);
  });

  test('refuses Apple’s apps, Offlane, and any app where macOS can’t be asked', async () => {
    const fake = remover();
    for (const [app, why] of [
      [{ ...fake.app, bundleId: 'com.apple.Notes' }, /came with macOS/],
      [{ ...fake.app, bundleId: OWN.bundleId }, /can’t remove itself/],
      [
        { ...fake.app, path: '/Users/me/Desktop/Maker Notes.app' },
        /isn’t in Applications/,
      ],
    ] as const) {
      assert.equal(fake.it.offers(app), false);
      await assert.rejects(fake.it.form(app), why);
    }
    const blind = remover({ native: false });
    assert.equal(blind.it.offers(blind.app), false);
    await assert.rejects(blind.it.form(blind.app), /can’t be done on this Mac/);
    assert.deepEqual([...fake.trashed, ...blind.trashed], []);
  });

  test('one gone since its row was listed is said to be gone', async () => {
    const fake = remover();
    rmSync(fake.app.path, { recursive: true });
    await assert.rejects(fake.it.form(fake.app), /isn’t there any more/);
  });
});

describe('measuring', () => {
  test('counts files, not links’ targets; null for what isn’t there', async () => {
    const { lib } = fixtureHome();
    assert.deepEqual(await measure(lib('Caches', 'com.maker.notes')), {
      bytes: 1_000,
      whole: true,
    });
    const link = await measure(lib('Logs', 'com.maker.notes'));
    assert.equal(link?.whole, true);
    assert.ok((link?.bytes ?? 0) < 100);
    assert.equal(await measure(lib('Nothing')), null);
  });
});
