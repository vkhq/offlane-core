// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  autoBackupName,
  autoBackupTime,
  backupParts,
  backupsToPrune,
  bindingClashes,
  KEPT_BACKUPS,
  type LauncherParts,
  listBackups,
  mergeLauncher,
  nextBackupAt,
  passwordProblem,
  planSnippets,
  quicklinkClashes,
  readBackup,
  settingsToRestore,
  snippetClashes,
} from '../../shared/launcher/backup';
import { MAX_SNIPPETS } from '../../shared/launcher/snippets';
import {
  BACKUP_PROBLEMS,
  openBackup,
  sealBackup,
} from '../../src/launcher/backupFile';

/** scrypt's cost in tests: the least a file may have. */
const COST = 10;

const DAY = 86_400_000;

const parts = (given: Partial<LauncherParts> = {}): LauncherParts => ({
  frecency: {},
  affinity: {},
  kindAffinity: {},
  calcHistory: [],
  quicklinks: [],
  bindings: {},
  pins: { items: [], actions: {} },
  hidden: { items: [], actions: [] },
  ...given,
});

const link = (id: string, name: string, alias?: string) => ({
  id,
  name,
  template: `https://example.com/${id}?q={query}`,
  ...(alias && { alias }),
});

const here = (
  id: string,
  name: string,
  text: string,
  keyword: string | null = null,
) => ({ id, name, keyword, text: () => text });

const theirs = (
  name: string,
  text: string,
  more: { id?: string; keyword?: string } = {},
) => ({ name, text, created: 1, updated: 2, used: 3, ...more });

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);

describe('a backup file', () => {
  test('what is sealed comes back with the password', async () => {
    const value = {
      v: 1,
      snippets: [{ name: 'Café ☕', text: 'x'.repeat(5000) }],
    };
    const file = await sealBackup(value, 'correct horse', COST);
    assert.deepEqual(await openBackup(file, 'correct horse'), {
      ok: true,
      value,
    });
  });

  test('nothing of what it holds can be read in it', async () => {
    const file = await sealBackup(
      { secret: 'find me if you can' },
      'a password',
      COST,
    );
    assert.equal(file.includes('find me'), false);
    assert.equal(file.includes('a password'), false);
    // Sealed again, nothing is the same but how it starts.
    const again = await sealBackup(
      { secret: 'find me if you can' },
      'a password',
      COST,
    );
    assert.notDeepEqual(file.subarray(20), again.subarray(20));
  });

  test('a wrong password is said to be that, and nothing is given', async () => {
    const file = await sealBackup({ v: 1 }, 'the right one', COST);
    assert.deepEqual(await openBackup(file, 'the wrong one'), {
      ok: false,
      problem: 'password',
    });
    assert.deepEqual(await openBackup(file, ''), {
      ok: false,
      problem: 'password',
    });
  });

  test('a password is the same however its letters are composed', async () => {
    const file = await sealBackup({ v: 1 }, 'café au lait', COST);
    assert.equal((await openBackup(file, 'café au lait')).ok, true);
  });

  test('a damaged file is refused, wherever it was changed', async () => {
    const file = await sealBackup(
      { v: 1, text: 'y'.repeat(2000) },
      'password',
      COST,
    );
    // In what is sealed, in its tag, and in the salt its key is made with.
    for (const at of [file.length - 40, file.length - 1, 20]) {
      const damaged = Buffer.from(file);
      damaged[at] ^= 1;
      const opened = await openBackup(damaged, 'password');
      assert.equal(opened.ok, false, `changed at ${at}`);
    }
    const body = Buffer.from(file);
    body[file.length - 40] ^= 1;
    assert.deepEqual(await openBackup(body, 'password'), {
      ok: false,
      problem: 'damaged',
    });
    // Cut short.
    assert.deepEqual(
      await openBackup(file.subarray(0, file.length - 9), 'password'),
      {
        ok: false,
        problem: 'damaged',
      },
    );
    assert.deepEqual(await openBackup(file.subarray(0, 30), 'password'), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('a file made before still opens, and not with its tag cut short', async () => {
    // Sealed by the code as it was, with the password “password” at the
    // least cost: how files on disk now are, which must go on opening.
    const before = Buffer.from(
      'T0ZGTEFORS1CQUNLVVAKAQr9oqL1r6LBzB5xQuhOaB+fukFNAFzVbmoYEmr8rORr4LY8' +
        'va3pDjR09eHRpPMAm3+jEKtliMLejX/L7ZoC7VI8kMrWExLG459//esLJ5VuIOhWkjsL' +
        'QP2ju8gkYO3XVPeCSYQQntsdaie4iOr9/XZRLA==',
      'base64',
    );
    assert.deepEqual(await openBackup(before, 'password'), {
      ok: true,
      value: { v: 1, text: 'kept from before' },
    });
    // Its tag is the last 16 bytes: with only 12 or 4 of them, it is damaged.
    for (const cut of [4, 12]) {
      assert.deepEqual(
        await openBackup(before.subarray(0, before.length - cut), 'password'),
        { ok: false, problem: 'damaged' },
        `cut by ${cut}`,
      );
    }
  });

  test('what isn’t a backup, or is a later kind, is said to be', async () => {
    for (const bytes of [
      '',
      '{"v":1}',
      'PK\u0003\u0004 a zip file of some length',
    ]) {
      assert.deepEqual(await openBackup(Buffer.from(bytes), 'password'), {
        ok: false,
        problem: 'not-backup',
      });
    }
    const file = await sealBackup({ v: 1 }, 'password', COST);
    const later = Buffer.from(file);
    later[15] = 2;
    assert.deepEqual(await openBackup(later, 'password'), {
      ok: false,
      problem: 'newer',
    });
  });

  test('a file can’t ask for a cost that would hold the Mac up', async () => {
    const file = await sealBackup({ v: 1 }, 'password', COST);
    for (const cost of [0, 9, 18, 31, 255]) {
      const costly = Buffer.from(file);
      costly[16] = cost;
      assert.deepEqual(await openBackup(costly, 'password'), {
        ok: false,
        problem: 'damaged',
      });
    }
  });

  test('no message holds a path, a key or the password', () => {
    for (const message of Object.values(BACKUP_PROBLEMS)) {
      assert.doesNotMatch(message, /[/\\]|password:|Error/);
    }
  });
});

describe('what a backup held, checked', () => {
  test('anything but a backup of this version is none', () => {
    for (const value of [null, 'text', [], {}, { v: 2 }, { v: '1' }]) {
      assert.equal(readBackup(value), null);
    }
  });

  test('parts that are missing or wrong are empty', () => {
    assert.deepEqual(
      readBackup({ v: 1, launcher: [], snippets: 'no', clips: {} }),
      {
        v: 1,
        made: 0,
        launcher: {},
        settings: {},
        snippets: [],
        clips: [],
        recipes: [],
      },
    );
  });

  test('recipes are carried as they are, for their store to check', () => {
    const read = readBackup({
      v: 1,
      recipes: [{ v: 1, name: 'A' }, 'junk', null, [1]],
    });
    assert.deepEqual(read?.recipes, [{ v: 1, name: 'A' }]);
  });

  test('snippets that aren’t sound are dropped, and ids that aren’t ids', () => {
    const read = readBackup({
      v: 1,
      snippets: [
        {
          id: A,
          name: ' Sign  off ',
          text: 'Kind regards',
          keyword: ' ko ',
          created: 5,
          updated: 6,
          used: 7,
        },
        { id: A, name: 'Same id', text: 'again' },
        { id: '../../etc', name: 'Odd id', text: 'kept' },
        { name: 'No text' },
        { name: '', text: 'no name' },
        { name: 'x'.repeat(200), text: 'name too long' },
        { name: 'Bad keyword', text: 'kept', keyword: '!x' },
        'not one',
      ],
    });
    assert.deepEqual(
      read?.snippets.map(({ id, name, keyword }) => [id, name, keyword]),
      [
        [A, 'Sign off', 'ko'],
        [undefined, 'Same id', undefined],
        [undefined, 'Odd id', undefined],
        [undefined, 'Bad keyword', undefined],
      ],
    );
    assert.deepEqual(read?.snippets[0], {
      id: A,
      name: 'Sign off',
      text: 'Kind regards',
      keyword: 'ko',
      created: 5,
      updated: 6,
      used: 7,
    });
  });

  test('no more snippets than are kept', () => {
    const many = Array.from({ length: MAX_SNIPPETS + 50 }, (_, n) => ({
      name: `n${n}`,
      text: 't',
    }));
    assert.equal(
      readBackup({ v: 1, snippets: many })?.snippets.length,
      MAX_SNIPPETS,
    );
  });

  test('copies need text, and times that are times', () => {
    const read = readBackup({
      v: 1,
      clips: [
        { text: 'kept', created: 10, lastUsed: 20, pinned: true, app: 'Notes' },
        { text: 'times', created: -1, lastUsed: 'now', pinned: 1 },
        { text: '' },
        { text: 5 },
        { png: 'AAAA' },
      ],
    });
    assert.deepEqual(read?.clips, [
      { text: 'kept', created: 10, lastUsed: 20, pinned: true, app: 'Notes' },
      { text: 'times', created: 0, lastUsed: 0, pinned: false },
    ]);
  });
});

describe('a backup’s password', () => {
  test('is at least 8 characters', () => {
    assert.equal(passwordProblem('1234567'), 'Use at least 8 characters');
    assert.equal(passwordProblem(''), 'Use at least 8 characters');
    assert.equal(passwordProblem('12345678'), null);
    assert.equal(passwordProblem('x'.repeat(1001)), 'Use a shorter password');
  });
});

describe('what is in a backup', () => {
  test('parts with nothing in them aren’t listed', () => {
    assert.deepEqual(backupParts(parts(), { snippets: [], clips: [] }, 0), []);
    assert.deepEqual(
      backupParts(
        parts({ quicklinks: [link('a', 'A')], frecency: { x: [1, 1] } }),
        { snippets: [theirs('s', 't')], clips: [] },
        3,
      ),
      [
        { part: 'settings', label: 'Settings' },
        { part: 'quicklinks', label: 'Quicklinks', count: 1 },
        { part: 'snippets', label: 'Snippets', count: 1 },
        { part: 'learning', label: 'Ranking and Calculator History' },
      ],
    );
  });
});

describe('restoring over what is here', () => {
  const all = new Set(['quicklinks', 'bindings', 'pins', 'learning'] as const);

  test('a part that wasn’t chosen stays as it is', () => {
    const mine = parts({
      quicklinks: [link('a', 'Mine')],
      bindings: { x: { alias: 'x' } },
    });
    const merged = mergeLauncher(
      mine,
      parts({
        quicklinks: [link('b', 'Theirs')],
        bindings: { y: { alias: 'y' } },
      }),
      'replace',
      new Set(['bindings'] as const),
    );
    assert.deepEqual(merged.quicklinks, mine.quicklinks);
    assert.deepEqual(Object.keys(merged.bindings), ['y', 'x']);
  });

  test('quicklinks: one with the id, name or alias of one here clashes', () => {
    const mine = [
      link('a', 'Search', 's'),
      link('b', 'Maps', 'm'),
      link('c', 'Wiki'),
    ];
    const backup = [
      link('a', 'Search changed', 's2'),
      link('z', 'MAPS'),
      link('y', 'Other', 'S'),
      link('c', 'Wiki'),
      link('n', 'New'),
    ];
    // The same link all through isn't a clash.
    assert.equal(quicklinkClashes(mine, backup), 3);
    const kept = mergeLauncher(
      parts({ quicklinks: mine }),
      parts({ quicklinks: backup }),
      'keep',
      all,
    );
    assert.deepEqual(
      kept.quicklinks.map(({ id }) => id),
      ['a', 'b', 'c', 'n'],
    );
    assert.equal(kept.quicklinks[0].name, 'Search');
    const replaced = mergeLauncher(
      parts({ quicklinks: mine }),
      parts({ quicklinks: backup }),
      'replace',
      all,
    );
    assert.deepEqual(
      replaced.quicklinks.map(({ id }) => id),
      ['a', 'z', 'y', 'c', 'n'],
    );
    assert.equal(replaced.quicklinks[0].name, 'Search changed');
  });

  test('aliases and hotkeys: the winning side’s come first', () => {
    const mine = { one: { alias: 'o', hotkey: 'Alt+1' }, two: { alias: 't' } };
    const backup = {
      one: { alias: 'uno' },
      three: { alias: 'T', hotkey: 'Alt+1' },
      four: { alias: 'f' },
    };
    // One has other ones here; three's are another item's here.
    assert.equal(bindingClashes(mine, backup), 2);
    assert.equal(
      bindingClashes(mine, { one: { alias: 'o', hotkey: 'Alt+1' } }),
      0,
    );
    const kept = mergeLauncher(
      parts({ bindings: mine }),
      parts({ bindings: backup }),
      'keep',
      all,
    );
    assert.deepEqual(Object.keys(kept.bindings), [
      'one',
      'two',
      'three',
      'four',
    ]);
    assert.deepEqual(kept.bindings.one, mine.one);
    const replaced = mergeLauncher(
      parts({ bindings: mine }),
      parts({ bindings: backup }),
      'replace',
      all,
    );
    assert.deepEqual(Object.keys(replaced.bindings), [
      'one',
      'three',
      'four',
      'two',
    ]);
    assert.deepEqual(replaced.bindings.one, { alias: 'uno' });
  });

  test('pins and hidden items are both sides’, the winning side’s first', () => {
    const mine = parts({
      pins: { items: ['a', 'b'], actions: { pdf: ['merge'] } },
      hidden: { items: ['h'], actions: [] },
    });
    const backup = parts({
      pins: {
        items: ['b', 'c', 'h'],
        actions: { pdf: ['split'], image: ['resize'] },
      },
      hidden: { items: ['a', 'i'], actions: ['x'] },
    });
    const kept = mergeLauncher(mine, backup, 'keep', all);
    // What one pinned and the other hid is as the winning side has it.
    assert.deepEqual(kept.pins.items, ['a', 'b', 'c']);
    assert.deepEqual(kept.hidden.items, ['h', 'i']);
    assert.deepEqual(kept.pins.actions, {
      pdf: ['merge', 'split'],
      image: ['resize'],
    });
    assert.deepEqual(kept.hidden.actions, ['x']);
    const replaced = mergeLauncher(mine, backup, 'replace', all);
    assert.deepEqual(replaced.pins.items, ['b', 'c', 'h']);
    assert.deepEqual(replaced.hidden.items, ['a', 'i']);
  });

  test('ranking: an item both learnt is the winning side’s', () => {
    const mine = parts({
      frecency: { a: [1, 100], b: [2, 200] },
      affinity: { sa: { a: [1, 100] } },
      calcHistory: [{ expression: '1+1', at: 50 }],
    });
    const backup = parts({
      frecency: { a: [9, 900], c: [3, 300] },
      affinity: { sa: { a: [9, 900] }, zz: { c: [1, 1] } },
      calcHistory: [
        { expression: '2+2', at: 70 },
        { expression: '1+1', at: 10 },
      ],
    });
    const kept = mergeLauncher(mine, backup, 'keep', all);
    assert.deepEqual(kept.frecency, { a: [1, 100], b: [2, 200], c: [3, 300] });
    assert.deepEqual(kept.affinity, { sa: { a: [1, 100] }, zz: { c: [1, 1] } });
    assert.deepEqual(kept.calcHistory, [
      { expression: '2+2', at: 70 },
      { expression: '1+1', at: 50 },
    ]);
    const replaced = mergeLauncher(mine, backup, 'replace', all);
    assert.deepEqual(replaced.frecency.a, [9, 900]);
    assert.deepEqual(replaced.frecency.b, [2, 200]);
  });

  test('settings: only those not changed here, or all, and never some', () => {
    const backup = {
      hotkey: 'Alt+Space',
      slimStart: true,
      enabled: false,
      scriptsFolder: '/x',
    };
    const never = ['enabled', 'scriptsFolder'];
    assert.deepEqual(
      settingsToRestore(new Set(['hotkey']), backup, 'keep', never),
      {
        slimStart: true,
      },
    );
    assert.deepEqual(
      settingsToRestore(new Set(['hotkey']), backup, 'replace', never),
      {
        hotkey: 'Alt+Space',
        slimStart: true,
      },
    );
  });
});

describe('restoring snippets', () => {
  const none = () => false;

  test('one here with the same name and text is the same', () => {
    const plan = planSnippets(
      [here(A, 'Sign Off', 'Kind regards')],
      [
        theirs('sign off', 'Kind regards', { id: B }),
        theirs('Sign Off', 'Best wishes'),
      ],
      'keep',
      none,
    );
    assert.equal(plan.same, 1);
    assert.deepEqual(
      plan.add.map(({ text }) => text),
      ['Best wishes'],
    );
    assert.deepEqual(plan.remove, []);
  });

  test('its text is read only for one of the same name', () => {
    let read = 0;
    planSnippets(
      [{ id: A, name: 'Other', keyword: null, text: () => ((read += 1), 'x') }],
      [theirs('Mine', 'x')],
      'replace',
      none,
    );
    assert.equal(read, 0);
  });

  test('one with the id or the keyword of one here clashes', () => {
    const mine = [
      here(A, 'Address', 'Old street', 'addr'),
      here(B, 'Phone', '01', 'tel'),
    ];
    const backup = [
      theirs('Address', 'New street', { id: A, keyword: 'addr' }),
      theirs('Telephone', '02', { keyword: 'TEL' }),
      theirs('New', 'new'),
    ];
    assert.equal(snippetClashes(mine, backup), 2);
    const kept = planSnippets(mine, backup, 'keep', none);
    assert.deepEqual(
      [kept.add.map(({ name }) => name), kept.remove, kept.kept],
      [['New'], [], 2],
    );
    const replaced = planSnippets(mine, backup, 'replace', none);
    assert.deepEqual(replaced.remove, [A, B]);
    assert.deepEqual(
      replaced.add.map(({ name, id }) => [name, id]),
      [
        ['Address', A],
        ['Telephone', undefined],
        ['New', undefined],
      ],
    );
    assert.equal(replaced.kept, 0);
  });

  test('a keyword something else has is dropped, and the snippet kept', () => {
    const plan = planSnippets(
      [],
      [theirs('Mail', 'me@example.com', { keyword: 'gm' })],
      'replace',
      (k) => k === 'gm',
    );
    assert.deepEqual(plan.add, [theirs('Mail', 'me@example.com')]);
  });

  test('twice in one backup: the same once, a keyword once', () => {
    const plan = planSnippets(
      [],
      [
        theirs('One', 'text', { id: A, keyword: 'k' }),
        theirs('One', 'text'),
        theirs('Two', 'other', { keyword: 'K' }),
        theirs('Three', 'third', { id: A }),
      ],
      'replace',
      none,
    );
    assert.equal(plan.same, 1);
    assert.equal(plan.kept, 1);
    // The id used twice is had once: the second gets a new one.
    assert.deepEqual(
      plan.add.map(({ name, id }) => [name, id]),
      [
        ['One', A],
        ['Three', undefined],
      ],
    );
  });

  test('none past the most that are kept', () => {
    const plan = planSnippets(
      [here(A, 'a', 'a')],
      [theirs('b', 'b'), theirs('c', 'c')],
      'keep',
      none,
      2,
    );
    assert.equal(plan.add.length, 1);
    assert.equal(plan.leftOut, 1);
    // One replaced makes room for the one that replaces it.
    const replaced = planSnippets(
      [here(A, 'a', 'a')],
      [theirs('a2', 'a2', { id: A })],
      'replace',
      none,
      1,
    );
    assert.deepEqual([replaced.add.length, replaced.leftOut], [1, 0]);
  });
});

describe('automatic backups', () => {
  const now = 1_800_000_000_000;

  test('the next is a day or a week after the last', () => {
    assert.equal(nextBackupAt('off', now, now), null);
    assert.equal(nextBackupAt('daily', now - 1000, now), now - 1000 + DAY);
    assert.equal(nextBackupAt('weekly', now - DAY, now), now + 6 * DAY);
  });

  test('one that is overdue, or the first, is made in a minute', () => {
    assert.equal(nextBackupAt('daily', null, now), now + 60_000);
    assert.equal(nextBackupAt('daily', now - 3 * DAY, now), now + 60_000);
    // A last one in the future is a changed clock.
    assert.equal(nextBackupAt('weekly', now + 30 * DAY, now), now + 60_000);
  });

  test('a backup’s name says when it was made, and no other file’s does', () => {
    assert.equal(autoBackupTime(autoBackupName(now)), now);
    for (const name of [
      'automatic.json',
      'backup-12.offlanebackup.tmp',
      'backup-.offlanebackup',
      'backup-1e3.offlanebackup',
      '../backup-12.offlanebackup',
      'Backup-12.offlanebackup',
    ]) {
      assert.equal(autoBackupTime(name), null, name);
    }
  });

  test('pruning keeps the latest 5, and never names another file', () => {
    const names = [3, 9, 1, 7, 5, 8, 2].map((day) =>
      autoBackupName(now + day * DAY),
    );
    const folder = [
      ...names,
      'automatic.json',
      'notes.txt',
      'backup-5.offlanebackup.tmp',
    ];
    assert.equal(KEPT_BACKUPS, 5);
    assert.deepEqual(
      backupsToPrune(folder),
      [2, 1].map((day) => autoBackupName(now + day * DAY)),
    );
    assert.deepEqual(
      listBackups(folder).slice(0, 2),
      [9, 8].map((day) => autoBackupName(now + day * DAY)),
    );
    assert.deepEqual(backupsToPrune(names.slice(0, 5)), []);
    assert.deepEqual(backupsToPrune([]), []);
  });
});
