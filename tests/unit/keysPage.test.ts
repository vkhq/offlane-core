import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { MAX_HOTKEYS } from '../../shared/launcher/bindings';
import {
  checkFrom,
  type KeysEntry,
  KEYS_KIND_TITLES,
  KEYS_KINDS,
  keysKindOf,
  keysPart,
  mostUsed,
  orderKeys,
  suggestHotkeys,
  withProblems,
} from '../../shared/launcher/keysPage';
import { settingItems } from '../../shared/launcher/settingsPanes';
import type { SystemHotkey } from '../../shared/launcher/systemHotkeys';

const can = { alias: true, hotkey: true, remove: true };

const entry = (itemId: string, rest: Partial<KeysEntry> = {}): KeysEntry => ({
  itemId,
  kind: keysKindOf(itemId),
  title: itemId.replace(/^\w+:/, ''),
  can,
  ...rest,
});

const launcher = (hotkey: string, rest: Partial<KeysEntry> = {}) =>
  entry('launcher', {
    title: 'Show Launcher',
    hotkey,
    can: { alias: false, hotkey: true, remove: false },
    ...rest,
  });

const system: SystemHotkey[] = [
  { id: 64, accelerator: 'Command+Space', name: 'Show Spotlight Search' },
  { id: 32, accelerator: 'Control+Up', name: 'Mission Control' },
];

/** Each row's problems, as "itemId: on why text". */
const problems = (
  entries: KeysEntry[],
  known: SystemHotkey[] | null = system,
) =>
  withProblems(entries, known).flatMap(({ itemId, problems: found }) =>
    found.map(({ on, why, text }) => `${itemId}: ${on} ${why} ${text}`),
  );

describe('the kinds on the page', () => {
  test('each id’s kind, by how it is written', () => {
    assert.equal(keysKindOf('launcher'), 'launcher');
    assert.equal(keysKindOf('tool:compress-video'), 'tool');
    assert.equal(keysKindOf('action:convert-audio:mp3'), 'action');
    assert.equal(keysKindOf('command:history'), 'command');
    assert.equal(keysKindOf('app:/Applications/Notes.app'), 'app');
    assert.equal(keysKindOf(settingItems[0].id), 'setting');
    assert.equal(keysKindOf('quicklink:abc'), 'quicklink');
    assert.equal(keysKindOf(`snippet:${'0'.repeat(32)}`), 'snippet');
    assert.equal(keysKindOf('file:/Users/someone/a.mp4'), 'gone');
    assert.equal(keysKindOf(''), 'gone');
    for (const kind of KEYS_KINDS) assert.ok(KEYS_KIND_TITLES[kind], kind);
  });

  test('listed by kind, then by name', () => {
    const ordered = orderKeys([
      entry('quicklink:b', { title: 'Zebra' }),
      entry('app:/Applications/Notes.app', { title: 'Notes' }),
      entry('tool:trim-video', { title: 'Trim Video' }),
      launcher('Alt+Space'),
      entry('tool:compress-video', { title: 'Compress Video' }),
      entry('quicklink:a', { title: 'apple' }),
    ]);
    assert.deepEqual(
      ordered.map(({ title }) => title),
      [
        'Show Launcher',
        'Compress Video',
        'Trim Video',
        'Notes',
        'apple',
        'Zebra',
      ],
    );
  });
});

describe('what is wrong with a row', () => {
  test('nothing, for rows that differ', () => {
    assert.deepEqual(
      problems([
        launcher('Alt+Space', { hotkeyOk: true }),
        entry('tool:a', {
          alias: 'aa',
          hotkey: 'Control+Alt+A',
          hotkeyOk: true,
        }),
        entry('tool:b', { alias: 'bb', hotkey: 'Control+Alt+B' }),
      ]),
      [],
    );
  });

  test('a hotkey macOS has for itself, while that is turned on', () => {
    const rows = [
      launcher('Command+Space', { hotkeyOk: true }),
      entry('tool:a', { hotkey: 'Control+Up', hotkeyOk: true }),
    ];
    assert.deepEqual(problems(rows), [
      'launcher: hotkey system macOS uses it for Show Spotlight Search',
      'tool:a: hotkey system macOS uses it for Mission Control',
    ]);
    // Turned off there, or not to be read: nothing is said.
    assert.deepEqual(problems(rows, []), []);
    assert.deepEqual(problems(rows, null), []);
  });

  test('the same hotkey on two rows, the launcher’s among them', () => {
    assert.deepEqual(
      problems([
        launcher('Control+Alt+A'),
        entry('tool:a', { title: 'Compress Video', hotkey: 'Control+Alt+A' }),
        entry('tool:b', { title: 'Trim Video', hotkey: 'Control+Alt+A' }),
      ]),
      [
        'launcher: hotkey same “Compress Video” has it too',
        'launcher: hotkey same “Trim Video” has it too',
        'tool:a: hotkey same The launcher has it too',
        'tool:a: hotkey same “Trim Video” has it too',
        'tool:b: hotkey same The launcher has it too',
        'tool:b: hotkey same “Compress Video” has it too',
      ],
    );
  });

  test('an item’s hotkey every app uses; the launcher may have ⌘Space', () => {
    assert.deepEqual(
      problems(
        [launcher('Command+Space'), entry('tool:a', { hotkey: 'Command+C' })],
        [],
      ),
      ['tool:a: hotkey unusable Every app uses that one'],
    );
  });

  test('one macOS didn’t give, when nothing else explains it', () => {
    assert.deepEqual(
      problems([
        entry('tool:a', { hotkey: 'Control+Alt+A', hotkeyOk: false }),
        entry('tool:b', { hotkey: 'Control+Up', hotkeyOk: false }),
      ]),
      [
        'tool:a: hotkey refused Another app is using it, or macOS refused it',
        'tool:b: hotkey system macOS uses it for Mission Control',
      ],
    );
  });

  test('the same short name on two rows, however capitalised', () => {
    assert.deepEqual(
      problems([
        entry('tool:a', { title: 'Compress Video', alias: 'cv' }),
        entry(`snippet:${'0'.repeat(32)}`, { title: 'Signature', alias: 'CV' }),
        entry('quicklink:x', { title: 'Search', alias: 'cvs' }),
      ]),
      [
        'tool:a: alias same “Signature” has it too',
        `snippet:${'0'.repeat(32)}: alias same “Compress Video” has it too`,
      ],
    );
  });

  test('a short name that can’t be one', () => {
    assert.deepEqual(problems([entry('tool:a', { alias: ';x' })]), [
      'tool:a: alias unusable Start with a letter or a digit',
    ]);
  });
});

describe('the page in parts', () => {
  const rows = withProblems(
    Array.from({ length: 5 }, (_, at) => entry(`tool:t${at}`)),
    null,
  );

  test('each part says where the next starts, until there is none', () => {
    const first = keysPart(rows, 0, 2);
    assert.deepEqual([first.rows.length, first.total, first.next], [2, 5, 2]);
    const last = keysPart(rows, 4, 2);
    assert.deepEqual(
      [last.rows.length, last.total, last.next],
      [1, 5, undefined],
    );
    assert.deepEqual(keysPart(rows, 9, 2), { rows: [], total: 5 });
  });

  test('where to start from is a whole number, or refused', () => {
    assert.equal(checkFrom(undefined), 0);
    assert.equal(checkFrom(null), 0);
    assert.equal(checkFrom(200), 200);
    for (const bad of [-1, 1.5, '2', Number.NaN, Infinity, {}, [0]]) {
      assert.equal(checkFrom(bad), null, String(bad));
    }
  });
});

describe('hotkeys offered for what is used most', () => {
  const now = 1_800_000_000_000;

  test('those used most, of those that fit, most used first', () => {
    const used = mostUsed(
      {
        'tool:a': [5, now],
        'tool:b': [9, now],
        'file:/x': [50, now],
        'tool:c': [9, now - 30 * 24 * 60 * 60 * 1000],
        'tool:d': [1, now],
        'tool:e': [0, now],
      },
      now,
      (itemId) => itemId.startsWith('tool:'),
      3,
    );
    assert.deepEqual(used, ['tool:b', 'tool:a', 'tool:d']);
  });

  test('⌃⌥ and the first letter free, from the name', () => {
    assert.deepEqual(
      suggestHotkeys(
        [
          { itemId: 'tool:compress-video', title: 'Compress Video' },
          { itemId: 'tool:convert-video', title: 'Convert Video' },
          { itemId: 'tool:crop-video', title: 'Crop Video' },
          { itemId: 'app:/Applications/Élan.app', title: 'Élan' },
          { itemId: 'quicklink:x', title: '日本語' },
        ],
        [],
        0,
      ).map(({ itemId, hotkey }) => `${itemId} ${hotkey}`),
      [
        'tool:compress-video Control+Alt+C',
        'tool:convert-video Control+Alt+V',
        'tool:crop-video Control+Alt+R',
        'app:/Applications/Élan.app Control+Alt+E',
        'quicklink:x Control+Alt+1',
      ],
    );
  });

  test('taken keys are skipped: a row’s, macOS’s, and one just offered', () => {
    const offered = suggestHotkeys(
      [
        { itemId: 'tool:a', title: 'Go' },
        { itemId: 'tool:b', title: 'Go' },
      ],
      ['Control+Alt+G', 'Control+Alt+O'],
      2,
    );
    assert.deepEqual(
      offered.map(({ hotkey }) => hotkey),
      ['Control+Alt+1', 'Control+Alt+2'],
    );
    // With every ⌃⌥ key for it taken, ⌃⌥⇧ is tried; with those too, none.
    const keys = [...'X123456789'];
    const plain = keys.map((key) => `Control+Alt+${key}`);
    assert.deepEqual(
      suggestHotkeys([{ itemId: 'tool:x', title: 'X' }], plain, 0).map(
        ({ hotkey }) => hotkey,
      ),
      ['Control+Alt+Shift+X'],
    );
    assert.deepEqual(
      suggestHotkeys(
        [{ itemId: 'tool:x', title: 'X' }],
        [...plain, ...keys.map((key) => `Control+Alt+Shift+${key}`)],
        0,
      ),
      [],
    );
  });

  test('five at most, and no more than there is room for', () => {
    const wanted = [...'ABCDEFGH'].map((letter) => ({
      itemId: `tool:${letter}`,
      title: letter,
    }));
    assert.equal(suggestHotkeys(wanted, [], 0).length, 5);
    assert.equal(suggestHotkeys(wanted, [], MAX_HOTKEYS - 2).length, 2);
    assert.equal(suggestHotkeys(wanted, [], MAX_HOTKEYS).length, 0);
    assert.equal(suggestHotkeys(wanted, [], MAX_HOTKEYS + 3).length, 0);
  });
});
