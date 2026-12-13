// SPDX-License-Identifier: GPL-3.0-or-later
// Hidden Switches: the fixed table; what `defaults` printed, read from
// fixed texts; the arguments a change is written with; what is kept from
// before the first change, "not set" included, and put back exactly; the
// list, whose rows change the Mac only when pressed twice in the panel,
// never from a link, a hotkey, a script or an AI app; and the store, which
// keeps what is put back on this Mac alone. Every key is a fake: nothing
// here runs `defaults` or restarts anything.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  HIDDEN_SWITCHES,
  type HiddenSwitch,
  type KeptSwitch,
  planSwitch,
  readKeptSwitches,
  readSwitchValue,
  type SwitchValue,
  switchCommand,
  switchOf,
  switchPhrases,
  switchState,
  writeArgs,
} from '../../../shared/system/switches';
import {
  HiddenSwitches,
  SWITCH_BY_HAND,
} from '../../../src/launcher/features/hiddenSwitches';
import { LauncherStore } from '../../../src/launcher/store';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { switchesFeature } from '../../../src/launcher/system/switches';
import { Views } from '../../../src/launcher/views';

const switchOfId = (id: string): HiddenSwitch => {
  const found = HIDDEN_SWITCHES.find((one) => one.id === id);
  assert.ok(found, id);
  return found;
};
const DELAY = switchOfId('dock-at-once');
const REPEAT = switchOfId('key-repeat');
const HOLD = switchOfId('hold-to-repeat');

const out = (stdout: string, code = 0) => ({ stdout, code });

describe('the table', () => {
  test('each switch once, with a key that can be written, and words of its own', () => {
    const ids = new Set<string>();
    const keys = new Set<string>();
    const words = new Set<string>();
    for (const one of HIDDEN_SWITCHES) {
      assert.ok(!ids.has(one.id), one.id);
      ids.add(one.id);
      const key = `${one.domain} ${one.key}`;
      assert.ok(!keys.has(key), key);
      keys.add(key);
      assert.match(one.domain, /^(?:NSGlobalDomain|com\.apple\.[A-Za-z]+)$/);
      assert.match(one.key, /^[A-Za-z_][A-Za-z_-]*$/);
      assert.ok(writeArgs(one, { type: one.type, text: one.on }), one.id);
      for (const word of one.words) {
        assert.ok(!words.has(word), word);
        words.add(word);
        assert.equal(switchOf(word), one);
      }
    }
    // What Offlane's own commands already switch isn't here twice.
    assert.ok(!keys.has('com.apple.finder AppleShowAllFiles'));
    assert.ok(!keys.has('com.apple.finder CreateDesktop'));
  });

  test('its phrases are read as its card', () => {
    for (const text of [
      'hidden switches',
      'dock delay',
      'Key Repeat',
      'defaults write',
      'ds_store',
    ]) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'switches', text);
    }
    assert.equal(readPhrase(CARDS, 'dock delay 2', 'en-GB'), null);
    assert.equal(switchPhrases().length, new Set(switchPhrases()).size);
  });

  test('the footer shows the command that turns it on', () => {
    assert.equal(
      switchCommand(DELAY),
      'defaults write com.apple.dock autohide-delay -float 0',
    );
    assert.equal(
      switchCommand(HOLD),
      'defaults write NSGlobalDomain ApplePressAndHoldEnabled -bool false',
    );
  });
});

describe('reading what defaults printed', () => {
  test('a key not set', () => {
    assert.equal(
      readSwitchValue(
        out(
          '\nThe domain/default pair of (com.apple.dock, autohide-delay) does not exist\n',
          1,
        ),
        null,
      ),
      null,
    );
  });

  test('each type, as it is kept', () => {
    assert.deepEqual(readSwitchValue(out('Type is boolean\n'), out('1\n')), {
      type: 'bool',
      text: 'true',
    });
    assert.deepEqual(readSwitchValue(out('Type is boolean\n'), out('0\n')), {
      type: 'bool',
      text: 'false',
    });
    assert.deepEqual(readSwitchValue(out('Type is integer\n'), out('2\n')), {
      type: 'int',
      text: '2',
    });
    assert.deepEqual(readSwitchValue(out('Type is float\n'), out('0.5\n')), {
      type: 'float',
      text: '0.5',
    });
    assert.deepEqual(readSwitchValue(out('Type is string\n'), out('png\n')), {
      type: 'string',
      text: 'png',
    });
  });

  test('a kind no switch writes is left alone', () => {
    assert.equal(
      readSwitchValue(out('Type is array\n'), out('(\n    1\n)\n')),
      'other',
    );
    assert.equal(
      readSwitchValue(out('Type is string\n'), out('two\nlines\n')),
      'other',
    );
    assert.equal(
      readSwitchValue(out('Type is float\n'), out('fast\n')),
      'other',
    );
    assert.equal(readSwitchValue(out('Type is float\n'), out('', 1)), 'other');
    assert.equal(readSwitchValue(out('Something else\n'), out('1\n')), 'other');
  });
});

describe('writing', () => {
  test('each argument apart, never a line for a shell', () => {
    assert.deepEqual(writeArgs(DELAY, { type: 'float', text: '0' }), [
      'write',
      'com.apple.dock',
      'autohide-delay',
      '-float',
      '0',
    ]);
    assert.deepEqual(writeArgs(DELAY, null), [
      'delete',
      'com.apple.dock',
      'autohide-delay',
    ]);
    assert.equal(
      writeArgs(DELAY, { type: 'float', text: '0; rm -rf ~' }),
      null,
    );
    assert.equal(writeArgs(DELAY, { type: 'int', text: '1.5' }), null);
  });
});

describe('what is kept, and put back', () => {
  test('from not set: on keeps "not set", off removes the key and forgets', () => {
    const on = planSwitch(DELAY, null, null, 'turn');
    assert.deepEqual(on, {
      write: { type: 'float', text: '0' },
      keep: { id: DELAY.id, was: null },
    });
    const off = planSwitch(DELAY, on?.write ?? null, on?.keep ?? null, 'turn');
    assert.deepEqual(off, { write: null, keep: null });
  });

  test('a value the person had is put back exactly, its type too', () => {
    const was: SwitchValue = { type: 'float', text: '0.5' };
    const on = planSwitch(DELAY, was, null, 'turn');
    assert.deepEqual(on?.keep, { id: DELAY.id, was });
    assert.deepEqual(
      planSwitch(DELAY, on?.write ?? null, on?.keep ?? null, 'turn'),
      {
        write: was,
        keep: null,
      },
    );
    assert.deepEqual(
      planSwitch(DELAY, on?.write ?? null, on?.keep ?? null, 'put-back'),
      { write: was, keep: null },
    );
    // Kept as a string, it is written back as one.
    const text: SwitchValue = { type: 'string', text: '0.5' };
    assert.deepEqual(
      writeArgs(
        DELAY,
        planSwitch(DELAY, text, null, 'turn')?.keep?.was ?? null,
      ),
      ['write', 'com.apple.dock', 'autohide-delay', '-string', '0.5'],
    );
  });

  test('a switch on before Offlane changed it can be put back on', () => {
    const on: SwitchValue = { type: 'int', text: '1' };
    const off = planSwitch(REPEAT, on, null, 'turn');
    assert.deepEqual(off, { write: null, keep: { id: REPEAT.id, was: on } });
    assert.deepEqual(planSwitch(REPEAT, null, off?.keep ?? null, 'put-back'), {
      write: on,
      keep: null,
    });
  });

  test('nothing for a kind left alone, or with nothing kept', () => {
    assert.equal(planSwitch(DELAY, 'other', null, 'turn'), null);
    assert.equal(planSwitch(DELAY, null, null, 'put-back'), null);
  });

  test('how a row says it', () => {
    assert.deepEqual(switchState(DELAY, null, null), {
      on: false,
      text: 'Off',
      putBack: false,
    });
    assert.deepEqual(
      switchState(
        DELAY,
        { type: 'float', text: '0.0' },
        { id: DELAY.id, was: null },
      ),
      { on: true, text: 'On', putBack: true },
    );
    assert.deepEqual(switchState(DELAY, 'other', null), {
      on: false,
      text: 'Set in another way',
      putBack: false,
    });
  });

  test('only what can be trusted is read back', () => {
    assert.deepEqual(
      readKeptSwitches([
        { id: DELAY.id, was: null },
        { id: DELAY.id, was: { type: 'float', text: '1' } },
        { id: REPEAT.id, was: { type: 'int', text: '2' } },
        { id: HOLD.id, was: { type: 'bool', text: 'nonsense' } },
        { id: 'not-a-switch', was: null },
        { id: 'shot-jpeg', was: { type: 'data', text: 'x' } },
        'junk',
      ]),
      [
        { id: DELAY.id, was: null },
        { id: REPEAT.id, was: { type: 'int', text: '2' } },
      ],
    );
    assert.deepEqual(readKeptSwitches('junk'), []);
  });
});

/** A Mac's settings as a fake: each key's value, written as `defaults`
 *  would write it. */
function setup(given: Record<string, SwitchValue | 'other'> = {}) {
  const keys = new Map(Object.entries(given));
  const written: string[][] = [];
  const restarted: string[] = [];
  const patches: ViewPatch[] = [];
  let kept: KeptSwitch[] = [];
  let reads = 0;
  let fails = false;
  const list = new HiddenSwitches({
    read: async (one) => {
      reads += 1;
      return keys.get(`${one.domain} ${one.key}`) ?? null;
    },
    write: async (args) => {
      written.push([...args]);
      if (fails) return false;
      const [verb, domain, key, flag, text] = args;
      if (verb === 'delete') keys.delete(`${domain} ${key}`);
      else {
        keys.set(`${domain} ${key}`, {
          type: flag.slice(1) as 'bool',
          text,
        });
      }
      return true;
    },
    restart: async (program) => {
      restarted.push(program);
    },
    kept: {
      get: () => kept,
      set: (next) => {
        kept = next;
      },
    },
    views: new Views((patch) => patches.push(patch)),
  });
  return {
    list,
    keys,
    written,
    restarted,
    patches,
    kept: () => kept,
    reads: () => reads,
    failWrites: () => {
      fails = true;
    },
  };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const rowNamed = (items: LauncherItem[], title: string): LauncherItem => {
  const row = items.find((item) => item.title === title);
  assert.ok(row, title);
  return row;
};

const press = (
  list: HiddenSwitches,
  row: LauncherItem,
  action = row.actions[0],
  from: EndFrom = 'panel',
) => list.run({ itemId: row.id, action, query: '' } as ProcessRun, from);

/** Asks twice, as a person presses. */
const pressTwice = async (
  list: HiddenSwitches,
  row: LauncherItem,
  action = row.actions[0],
) => {
  const first = await press(list, row, action);
  assert.equal(first.kind === 'done' && first.confirm, true);
  return press(list, row, action);
};

describe('the list', () => {
  test('read once opened, the switch named first, as it is now', async () => {
    const one = setup({
      'NSGlobalDomain KeyRepeat': { type: 'int', text: '1' },
    });
    const view = listOf(await one.list.open('dock-at-once'));
    assert.equal(view.title, 'Hidden Switches');
    const [section] = view.sections;
    assert.equal(section.items.length, HIDDEN_SWITCHES.length);
    assert.equal(section.items[0].title, DELAY.title);
    assert.equal(
      section.items[0].subtitle,
      'Off · No wait before a hidden Dock slides in',
    );
    assert.equal(
      rowNamed(section.items, 'Faster Key Repeat').subtitle,
      'On · Faster than Keyboard settings allow',
    );
    assert.equal(section.items[0].enter, 'Turn On');
    assert.equal(
      rowNamed(section.items, 'Faster Key Repeat').enter,
      'Turn Off',
    );
    for (const row of section.items) {
      assert.equal(row.label, 'Setting');
      assert.match(row.id, /^process:[0-9a-f-]{36}$/);
      assert.equal(row.source, 'process');
    }
    assert.equal(one.reads(), HIDDEN_SWITCHES.length);
    assert.deepEqual(one.written, []);
  });

  test('turned on when pressed twice, with what was there kept first', async () => {
    const one = setup();
    const view = listOf(await one.list.open());
    const delay = rowNamed(view.sections[0].items, DELAY.title);
    assert.deepEqual(one.list.actions(delay.id), [
      { id: 'run', title: 'Turn On', group: 'main', shortcut: '↵' },
    ]);
    assert.deepEqual(await press(one.list, delay), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast:
        'Press ↵ again to turn on Show the Hidden Dock at Once, which restarts the Dock',
    });
    assert.deepEqual(one.written, []);
    assert.deepEqual(await press(one.list, delay), {
      kind: 'done',
      hide: false,
      toast: 'Show the Hidden Dock at Once is on',
    });
    assert.deepEqual(one.written, [
      ['write', 'com.apple.dock', 'autohide-delay', '-float', '0'],
    ]);
    assert.deepEqual(one.kept(), [{ id: DELAY.id, was: null }]);
    assert.deepEqual(one.restarted, ['Dock']);
    // The list shows it on, with Put It Back.
    const patch = one.patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    const shown = rowNamed(patch.payload[0].items, DELAY.title);
    assert.equal(shown.id, delay.id);
    assert.equal(shown.subtitle, 'On · No wait before a hidden Dock slides in');
    assert.deepEqual(shown.actions, ['run', 'undo']);
    assert.deepEqual(
      one.list.actions(delay.id).map(({ title }) => title),
      ['Turn Off', 'Put It Back'],
    );
  });

  test('put back exactly, "not set" included, and then forgotten', async () => {
    const one = setup();
    const delay = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      DELAY.title,
    );
    await pressTwice(one.list, delay);
    assert.deepEqual(await pressTwice(one.list, delay, 'undo'), {
      kind: 'done',
      hide: false,
      toast: 'Show the Hidden Dock at Once is back as it was',
    });
    assert.deepEqual(one.written.at(-1), [
      'delete',
      'com.apple.dock',
      'autohide-delay',
    ]);
    assert.equal(one.keys.has('com.apple.dock autohide-delay'), false);
    assert.deepEqual(one.kept(), []);
    assert.deepEqual(
      one.list.actions(delay.id).map(({ id }) => id),
      ['run'],
    );
  });

  test('a value of the person’s own comes back when turned off', async () => {
    const one = setup({
      'NSGlobalDomain KeyRepeat': { type: 'int', text: '2' },
    });
    const repeat = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      REPEAT.title,
    );
    assert.deepEqual(await pressTwice(one.list, repeat), {
      kind: 'done',
      hide: false,
      toast: 'Faster Key Repeat is on. After you log out and in again',
    });
    await pressTwice(one.list, repeat);
    assert.deepEqual(one.keys.get('NSGlobalDomain KeyRepeat'), {
      type: 'int',
      text: '2',
    });
    assert.deepEqual(one.kept(), []);
    // Nothing is restarted for a key read as apps start.
    assert.deepEqual(one.restarted, []);
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup();
    const delay = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      DELAY.title,
    );
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      for (let twice = 0; twice < 2; twice++) {
        assert.deepEqual(await press(one.list, delay, 'run', from), {
          kind: 'done',
          hide: false,
          toast: SWITCH_BY_HAND,
          slow: true,
        });
      }
    }
    assert.deepEqual(one.written, []);
    assert.deepEqual(one.kept(), []);
  });

  test('a change that didn’t hold is said, and nothing is kept for it', async () => {
    const one = setup();
    const delay = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      DELAY.title,
    );
    one.failWrites();
    assert.deepEqual(await pressTwice(one.list, delay), {
      kind: 'done',
      hide: false,
      toast: 'Show the Hidden Dock at Once couldn’t be changed',
      slow: true,
    });
    assert.deepEqual(one.kept(), []);
    assert.deepEqual(one.restarted, []);
  });

  test('a key set in another way is left as it is', async () => {
    const one = setup({ 'com.apple.screencapture type': 'other' });
    const view = listOf(await one.list.open());
    const jpeg = rowNamed(view.sections[0].items, 'Screenshots as JPEG');
    assert.equal(jpeg.dimmed, 'Set in another way');
    const said = await pressTwice(one.list, jpeg);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Screenshots as JPEG is set in another way, so it’s left as it is',
    );
    assert.deepEqual(one.written, []);
  });

  test('one changed meanwhile is shown again, not changed', async () => {
    const one = setup();
    const delay = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      DELAY.title,
    );
    one.keys.set('com.apple.dock autohide-delay', { type: 'float', text: '0' });
    const said = await pressTwice(one.list, delay);
    assert.equal(
      said.kind === 'done' && said.toast,
      'Show the Hidden Dock at Once was changed meanwhile',
    );
    assert.deepEqual(one.written, []);
  });

  test('the second press counts only for the row and the move the first named', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    await press(one.list, rowNamed(items, DELAY.title));
    const other = await press(one.list, rowNamed(items, REPEAT.title));
    assert.equal(other.kind === 'done' && other.confirm, true);
    assert.deepEqual(one.written, []);
  });

  test('once the panel hides, no row runs', async () => {
    const one = setup();
    const delay = rowNamed(
      listOf(await one.list.open()).sections[0].items,
      DELAY.title,
    );
    one.list.clear();
    assert.ok(!one.list.has(delay.id));
    await assert.rejects(press(one.list, delay));
  });

  test('the phrase’s row reads nothing until it is run', async () => {
    const one = setup();
    const feature = switchesFeature((first) => one.list.open(first));
    const match = readPhrase(CARDS, 'dock delay', 'en-GB');
    assert.ok(match);
    const [row] = feature.rows(match);
    assert.equal(row.title, 'Show the Hidden Dock at Once…');
    assert.equal(row.command, switchCommand(DELAY));
    assert.equal(one.reads(), 0);
    const view = listOf(await feature.run({} as never, match, row));
    assert.equal(view.sections[0].items[0].title, DELAY.title);
  });
});

describe('the store', () => {
  test('keeps it on this Mac alone, through a backup', async () => {
    const dir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'olc-switches-')),
    );
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.switches(), []);
      const kept: KeptSwitch[] = [
        { id: DELAY.id, was: null },
        { id: REPEAT.id, was: { type: 'int', text: '2' } },
      ];
      store.saveSwitches(kept);
      assert.deepEqual(new LauncherStore(file).switches(), kept);
      assert.ok(!('switches' in store.backup()));
      store.restore({ ...store.backup(), switches: [] }, false);
      assert.deepEqual(store.switches(), kept);
      store.reset();
      assert.deepEqual(store.switches(), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
