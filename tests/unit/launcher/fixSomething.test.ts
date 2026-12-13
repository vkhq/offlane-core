// SPDX-License-Identifier: GPL-3.0-or-later
// Fix Something: the fixed table of parts and the phrases that name them;
// how a restart went, told from the process numbers before and after; the
// list, whose rows restart a part only when pressed twice in the panel,
// never from a link, a hotkey, a script or an AI app; and the parts that
// need an administrator, which open their setting. Every reading and
// restart is a fake: nothing here ends a process.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkRunRequest,
  mayDeepLink,
  mayHaveHotkey,
} from '../../../shared/launcher/commands';
import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  FIX_PARTS,
  fixCommand,
  fixOutcome,
  fixPartOf,
  fixPhrases,
  fixText,
} from '../../../shared/system/fixes';
import {
  FIX_BY_HAND,
  FixSomething,
} from '../../../src/launcher/features/fixSomething';
import { CARDS } from '../../../src/launcher/system/cards';
import { FIX, fixFeature } from '../../../src/launcher/system/fix';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';

const part = (id: string) => {
  const found = FIX_PARTS.find((one) => one.id === id);
  assert.ok(found, id);
  return found;
};

describe('the table of parts', () => {
  test('each phrase names one part, and the card holds them all', () => {
    assert.equal(fixPartOf('fix airdrop')?.id, 'airdrop');
    assert.equal(fixPartOf('restart the dock')?.id, 'dock');
    assert.equal(fixPartOf('copy paste not working')?.id, 'clipboard');
    assert.equal(fixPartOf("menu bar isn't working")?.id, 'menu-bar');
    assert.equal(fixPartOf('sound not working')?.id, 'sound');
    assert.equal(fixPartOf('fix something'), null);
    assert.equal(fixPartOf('fix printer'), null);
    assert.deepEqual(FIX.phrases, fixPhrases());
    assert.equal(new Set(fixPhrases()).size, fixPhrases().length);
  });

  test('what is typed is read as the card, however it is typed', () => {
    for (const text of [
      'fix airdrop',
      'Fix AirDrop',
      'restart  finder',
      'menu bar stuck',
      'copy and paste isn’t working',
      'copy and paste isnt working',
      'fix something',
      'fix',
    ]) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'fix', text);
    }
    for (const text of [
      'fix airdrop now',
      'restart',
      'fixing',
      'restart mac',
    ]) {
      assert.notEqual(readPhrase(CARDS, text, 'en-GB')?.card, 'fix', text);
    }
  });

  test('a part is restarted by plain program names, refreshed, or opens a setting', () => {
    for (const one of FIX_PARTS) {
      const ways = [one.programs, one.setting, one.refresh].filter(Boolean);
      assert.equal(ways.length, 1, one.id);
      for (const program of one.programs ?? []) {
        assert.match(program, /^[A-Za-z][A-Za-z0-9]*$/, one.id);
      }
      for (const step of one.refresh ?? []) {
        assert.match(step.file, /^\/usr\/bin\/[a-z]+$/, one.id);
      }
      if (one.setting) {
        assert.match(one.setting, /^x-apple\.systempreferences:/, one.id);
        assert.equal(one.back, undefined, one.id);
      } else if (one.programs) {
        assert.ok(one.back, one.id);
      }
    }
    // Those that run as other users are never restarted here.
    for (const id of ['sound', 'bluetooth', 'camera']) {
      assert.equal(part(id).programs, undefined, id);
    }
    assert.equal(
      fixCommand(part('menu-bar')),
      'killall SystemUIServer ControlCenter',
    );
    assert.equal(fixCommand(part('sound')), undefined);
  });

  test('how a restart went, from the numbers before and after', () => {
    assert.equal(fixOutcome([], []), 'not-running');
    assert.equal(fixOutcome([10], [10]), 'not-ended');
    assert.equal(fixOutcome([10, 11], [11, 20]), 'not-ended');
    assert.equal(fixOutcome([10], []), 'not-back');
    assert.equal(fixOutcome([10], [20]), 'restarted');
  });

  test('said plainly, and never claimed when it didn’t happen', () => {
    assert.equal(fixText(part('dock'), 'restarted'), 'The Dock restarted');
    assert.equal(
      fixText(part('dock'), 'not-back'),
      'The Dock didn’t come back. Restarting your Mac will bring it back',
    );
    assert.equal(
      fixText(part('airdrop'), 'not-back'),
      'AirDrop has stopped, and starts again when it’s next needed',
    );
    assert.equal(
      fixText(part('finder'), 'not-ended'),
      'Finder couldn’t be restarted',
    );
    assert.equal(
      fixText(part('finder'), 'not-running'),
      'Finder isn’t running now',
    );
  });
});

/** A Mac whose processes are given by name, as fakes. */
function setup(
  processes: Record<string, number[]> = {},
  after: Record<string, number[]> = {},
  failing = '',
) {
  const restarted: string[] = [];
  const refreshed: string[] = [];
  const opened: string[] = [];
  let reads = 0;
  let ended = false;
  const list = new FixSomething({
    running: async (programs) => {
      reads += 1;
      const now = ended ? after : processes;
      return programs.flatMap((name) => now[name] ?? []);
    },
    restart: async (program) => {
      restarted.push(program);
      ended = true;
    },
    refresh: async ({ file, args }) => {
      const step = [file, ...args].join(' ');
      refreshed.push(step);
      return step !== failing;
    },
    openSetting: async (url) => {
      opened.push(url);
      return { kind: 'done', hide: true };
    },
    views: new Views(() => {}),
    wait: async () => {},
  });
  return { list, restarted, refreshed, opened, reads: () => reads };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const rowNamed = (view: ListView, title: string): LauncherItem => {
  const row = view.sections
    .flatMap(({ items }) => items)
    .find((item) => item.title === title);
  assert.ok(row, title);
  return row;
};

const press = (
  list: FixSomething,
  row: LauncherItem,
  from: EndFrom = 'panel',
  action = row.actions[0],
) => list.run({ itemId: row.id, action, query: '' } as ProcessRun, from);

describe('previews and fonts', () => {
  test('found by what is broken, and refreshed by their own programs', () => {
    assert.equal(fixPartOf('quick look broken')?.id, 'previews');
    assert.equal(fixPartOf('previews not working')?.id, 'previews');
    assert.equal(fixPartOf('fonts broken')?.id, 'fonts');
    assert.equal(
      fixCommand(part('previews')),
      'qlmanage -r && qlmanage -r cache',
    );
    assert.equal(fixCommand(part('fonts')), 'atsutil databases -removeUser');
  });

  test('asked twice, only from the panel, each program in turn', async () => {
    const one = setup();
    const view = listOf(one.list.open('previews'));
    const previews = rowNamed(view, 'Previews');
    assert.equal(previews.enter, 'Refresh Previews');
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      await press(one.list, previews, from);
    }
    assert.deepEqual(one.refreshed, []);
    assert.deepEqual(await press(one.list, previews), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Press ↵ again to refresh Quick Look’s previews',
    });
    assert.deepEqual(one.refreshed, []);
    const said = await press(one.list, previews);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Previews refreshed. Each is made again when it’s next shown',
    );
    assert.deepEqual(one.refreshed, [
      '/usr/bin/qlmanage -r',
      '/usr/bin/qlmanage -r cache',
    ]);
    assert.deepEqual(one.restarted, []);
  });

  test('a program that fails stops the rest, and is said', async () => {
    const one = setup({}, {}, '/usr/bin/qlmanage -r');
    const previews = rowNamed(listOf(one.list.open()), 'Previews');
    await press(one.list, previews);
    assert.deepEqual(await press(one.list, previews), {
      kind: 'done',
      hide: false,
      toast: 'Quick Look’s previews couldn’t be refreshed',
      slow: true,
    });
    assert.deepEqual(one.refreshed, ['/usr/bin/qlmanage -r']);

    const fonts = setup();
    const row = rowNamed(listOf(fonts.list.open()), 'Fonts');
    await press(fonts.list, row);
    const said = await press(fonts.list, row);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Font caches cleared. Open an app again to see it',
    );
  });
});

describe('the list', () => {
  test('the first row of all is the part named, whatever its section', () => {
    for (const part of FIX_PARTS) {
      const view = listOf(setup().list.open(part.id));
      assert.equal(view.sections[0].items[0].title, part.title);
    }
    assert.deepEqual(
      listOf(setup().list.open()).sections.map(({ title }) => title),
      ['Restart', 'Refresh', 'Needs an Administrator'],
    );
  });

  test('each part once, the one named first, those for an administrator apart', () => {
    const { list, reads } = setup();
    const view = listOf(list.open('airdrop'));
    assert.equal(view.title, 'Fix Something');
    assert.deepEqual(
      view.sections.map(({ title, items }) => [
        title,
        items.map((row) => row.title),
      ]),
      [
        [
          'Restart',
          [
            'AirDrop',
            'Finder',
            'Dock',
            'Menu Bar',
            'Copy and Paste',
            'Notifications',
            'iCloud Drive',
          ],
        ],
        ['Refresh', ['Previews', 'Fonts']],
        ['Needs an Administrator', ['Sound', 'Bluetooth', 'Camera']],
      ],
    );
    const airdrop = rowNamed(view, 'AirDrop');
    assert.match(airdrop.id, /^process:[0-9a-f-]{36}$/);
    assert.equal(airdrop.source, 'process');
    assert.equal(airdrop.command, 'killall sharingd');
    assert.deepEqual(airdrop.actions, ['restart-app']);
    assert.deepEqual(rowNamed(view, 'Sound').actions, ['open']);
    // Each says what its Return does, as ⌘K does, and what it is.
    assert.equal(airdrop.enter, 'Restart AirDrop');
    assert.equal(airdrop.enter, list.actions(airdrop.id)[0].title);
    assert.equal(airdrop.label, 'Part of macOS');
    assert.equal(rowNamed(view, 'Sound').enter, 'Open Sound Settings');
    assert.equal(rowNamed(view, 'Sound').label, 'Setting');
    assert.deepEqual(list.actions(airdrop.id), [
      {
        id: 'restart-app',
        title: 'Restart AirDrop',
        group: 'main',
        shortcut: '↵',
      },
    ]);
    // Opening it reads nothing.
    assert.equal(reads(), 0);
  });

  test('a new id each show, and none once the panel hides', () => {
    const { list } = setup();
    const first = rowNamed(listOf(list.open()), 'Dock');
    const second = rowNamed(listOf(list.open()), 'Dock');
    assert.notEqual(first.id, second.id);
    assert.ok(!list.has(first.id));
    list.clear();
    assert.ok(!list.has(second.id));
    assert.throws(() => list.actions(second.id));
  });

  test('asked twice, then restarted and seen to come back', async () => {
    const one = setup({ Dock: [300] }, { Dock: [301] });
    const dock = rowNamed(listOf(one.list.open()), 'Dock');
    assert.deepEqual(await press(one.list, dock), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Press ↵ again to restart the Dock',
    });
    assert.deepEqual(one.restarted, []);
    assert.deepEqual(await press(one.list, dock), {
      kind: 'done',
      hide: false,
      toast: 'The Dock restarted',
    });
    assert.deepEqual(one.restarted, ['Dock']);
  });

  test('the second press counts only for the row the first named', async () => {
    const one = setup({ Dock: [300], Finder: [400] }, { Dock: [301] });
    const view = listOf(one.list.open());
    await press(one.list, rowNamed(view, 'Dock'));
    const finder = await press(one.list, rowNamed(view, 'Finder'));
    assert.equal(finder.kind === 'done' && finder.confirm, true);
    assert.deepEqual(one.restarted, []);
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup({ Dock: [300] }, { Dock: [301] });
    const dock = rowNamed(listOf(one.list.open()), 'Dock');
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      for (let twice = 0; twice < 2; twice++) {
        assert.deepEqual(await press(one.list, dock, from), {
          kind: 'done',
          hide: false,
          toast: FIX_BY_HAND,
          slow: true,
        });
      }
    }
    assert.deepEqual(one.restarted, []);
    // Nor can such a row be given a hotkey or a link, or be run once it
    // wasn't handed out.
    assert.ok(!mayHaveHotkey(dock.id));
    assert.ok(!mayDeepLink(dock.id));
    assert.equal(
      checkRunRequest(
        { itemId: dock.id, action: 'restart-app', query: '' },
        new Set(),
      ),
      null,
    );
  });

  test('says plainly when it didn’t come back, or wasn’t ended', async () => {
    const gone = setup({ Finder: [400] }, {});
    const finder = rowNamed(listOf(gone.list.open()), 'Finder');
    await press(gone.list, finder);
    assert.deepEqual(await press(gone.list, finder), {
      kind: 'done',
      hide: false,
      toast: 'Finder didn’t come back. Restarting your Mac will bring it back',
      slow: true,
    });
    const stuck = setup({ Finder: [400] }, { Finder: [400] });
    const again = rowNamed(listOf(stuck.list.open()), 'Finder');
    await press(stuck.list, again);
    const said = await press(stuck.list, again);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Finder couldn’t be restarted',
    );
  });

  test('one that starts only when needed, or isn’t running, is said so', async () => {
    const later = setup({ pboard: [500] }, {});
    const paste = rowNamed(listOf(later.list.open()), 'Copy and Paste');
    await press(later.list, paste);
    const said = await press(later.list, paste);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Copy and paste has stopped, and starts again when it’s next needed',
    );
    const none = setup({}, {});
    const icloud = rowNamed(listOf(none.list.open()), 'iCloud Drive');
    await press(none.list, icloud);
    const nothing = await press(none.list, icloud);
    assert.equal(
      nothing.kind === 'done' && nothing.toast,
      'iCloud Drive isn’t running now. macOS starts it when it’s needed',
    );
    // Nothing was ended for a part that wasn't running.
    assert.deepEqual(none.restarted, []);
  });

  test('the menu bar is both of its programs', async () => {
    const one = setup(
      { SystemUIServer: [600], ControlCenter: [601] },
      { SystemUIServer: [610], ControlCenter: [611] },
    );
    const bar = rowNamed(listOf(one.list.open()), 'Menu Bar');
    await press(one.list, bar);
    await press(one.list, bar);
    assert.deepEqual(one.restarted, ['SystemUIServer', 'ControlCenter']);
  });

  test('sound, Bluetooth and the camera open their setting, at once', async () => {
    const one = setup();
    const view = listOf(one.list.open());
    for (const title of ['Sound', 'Bluetooth', 'Camera']) {
      const row = rowNamed(view, title);
      assert.equal(row.command, undefined);
      assert.deepEqual(await press(one.list, row), {
        kind: 'done',
        hide: true,
      });
    }
    assert.deepEqual(one.opened, [
      part('sound').setting,
      part('bluetooth').setting,
      part('camera').setting,
    ]);
    assert.deepEqual(one.restarted, []);
    await assert.rejects(
      press(one.list, rowNamed(view, 'Sound'), 'panel', 'restart-app'),
    );
  });
});

describe('the phrase’s row', () => {
  const match = (text: string) => {
    const read = readPhrase(CARDS, text, 'en-GB');
    assert.ok(read && read.card === 'fix', text);
    return read;
  };

  test('names the part, and opens the list with it first; runs nothing', async () => {
    const one = setup({ sharingd: [1] });
    const opened: (string | undefined)[] = [];
    const feature = fixFeature({
      open: (first) => {
        opened.push(first);
        return one.list.open(first);
      },
      openSetting: async () => assert.fail('No setting here'),
    });
    const [row] = feature.rows(match('fix airdrop'));
    assert.equal(row.title, 'Restart AirDrop…');
    assert.equal(row.command, 'killall sharingd');
    assert.equal(one.reads(), 0);
    const view = listOf(
      await feature.run({} as never, match('fix airdrop'), row),
    );
    assert.equal(view.sections[0].items[0].title, 'AirDrop');
    assert.deepEqual(opened, ['airdrop']);
    assert.deepEqual(one.restarted, []);
    const [any] = feature.rows(match('fix something'));
    assert.equal(any.title, 'Fix Something…');
  });

  test('for a part an administrator restarts, opens its setting', async () => {
    const urls: string[] = [];
    const feature = fixFeature({
      open: () => assert.fail('No list here'),
      openSetting: async (url) => {
        urls.push(url);
        return { kind: 'done', hide: true };
      },
    });
    const [row] = feature.rows(match('bluetooth not working'));
    assert.equal(row.title, 'Bluetooth Settings');
    assert.equal(row.subtitle, 'Restarting Bluetooth needs an administrator');
    await feature.run({} as never, match('bluetooth not working'), row);
    assert.deepEqual(urls, [part('bluetooth').setting]);
  });
});
