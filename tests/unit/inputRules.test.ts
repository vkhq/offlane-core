// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor's rules: the checker, merging each feature's part, what
// permission they need, and reading what the tap sends back.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  accessNeeded,
  checkInputRules,
  emptyInputRules,
  INPUT_LIMITS,
  type InputRules,
  mergeRules,
  readInputReport,
  rulesAreEmpty,
  type RulesPart,
  splitId,
} from '../../shared/input/rules';

function rules(part: Partial<InputRules>): unknown {
  return { ...emptyInputRules(), ...part };
}

function refused(value: unknown): string {
  const checked = checkInputRules(value);
  assert.equal(checked.ok, false, JSON.stringify(value));
  return checked.ok ? '' : checked.error;
}

describe('checking the rules', () => {
  test('the empty set passes, and needs nothing', () => {
    const checked = checkInputRules(emptyInputRules());
    assert.ok(checked.ok);
    assert.equal(rulesAreEmpty(checked.value), true);
    assert.deepEqual(accessNeeded(checked.value), []);
  });

  test('a full set passes as it is', () => {
    const full = rules({
      keys: [
        { id: 'k', key: 12, mods: ['cmd'], up: true },
        { id: 'd', double: 'opt', ms: 300, apps: { only: ['com.example.a'] } },
      ],
      remaps: [
        {
          id: 'r',
          from: { key: 7, mods: ['cmd'] },
          to: { key: 8, mods: ['cmd'] },
        },
      ],
      swallow: [
        {
          id: 's',
          key: 12,
          mods: ['cmd'],
          apps: { except: ['com.example.b'] },
        },
      ],
      expansions: { triggers: [{ id: 't', text: ';addr' }], delimiter: ' \t' },
    });
    const checked = checkInputRules(full);
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.deepEqual(checked.value, full);
  });

  test('a clean copy: modifiers left empty, and up: false, are dropped', () => {
    const checked = checkInputRules(
      rules({ keys: [{ id: 'k', key: 1, mods: [], up: false }] }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.value.keys, [{ id: 'k', key: 1 }]);
  });

  test('refuses anything not an object, another version, or fields it doesn’t know', () => {
    refused(null);
    refused([]);
    refused('rules');
    refused({ ...emptyInputRules(), v: 2 });
    refused({ ...emptyInputRules(), extra: true });
    refused(rules({ keys: [{ id: 'k', key: 1, extra: 1 } as never] }));
    const { mouse: _, ...noMouse } = emptyInputRules();
    refused(noMouse);
    refused(rules({ mouse: { buttons: [] } as never }));
  });

  test('refuses bad key codes, modifiers, and ids', () => {
    for (const key of [-1, 128, 1.5, '1', null]) {
      refused(rules({ keys: [{ id: 'k', key: key as number }] }));
    }
    refused(rules({ keys: [{ id: 'k', key: 1, mods: ['hyper' as 'cmd'] }] }));
    refused(rules({ keys: [{ id: 'k', key: 1, mods: ['cmd', 'cmd'] }] }));
    for (const id of [
      '',
      'has space',
      'x'.repeat(INPUT_LIMITS.idLength + 1),
      3,
    ]) {
      refused(rules({ keys: [{ id: id as string, key: 1 }] }));
    }
    const twice = refused(
      rules({
        keys: [{ id: 'same', key: 1 }],
        swallow: [{ id: 'same', key: 2 }],
      }),
    );
    assert.match(twice, /used twice/);
  });

  test('a double tap needs a modifier that can be tapped, and a sane time', () => {
    refused(rules({ keys: [{ id: 'd', double: 'fn' as 'opt', ms: 300 }] }));
    refused(rules({ keys: [{ id: 'd', double: 'opt', ms: 99 }] }));
    refused(rules({ keys: [{ id: 'd', double: 'opt', ms: 1001 }] }));
    refused(rules({ keys: [{ id: 'd', double: 'opt', ms: Number.NaN }] }));
  });

  test('modifier keys and Caps Lock can’t be dropped or changed', () => {
    for (const key of [54, 55, 56, 57, 58, 59, 60, 61, 62, 63]) {
      refused(rules({ swallow: [{ id: 's', key }] }));
      refused(rules({ remaps: [{ id: 'r', from: { key }, to: { key: 1 } }] }));
      refused(rules({ remaps: [{ id: 'r', from: { key: 1 }, to: { key } }] }));
    }
  });

  test('apps: only or except, never both, never empty', () => {
    refused(rules({ keys: [{ id: 'k', key: 1, apps: { only: [] } }] }));
    refused(
      rules({
        keys: [
          { id: 'k', key: 1, apps: { only: ['a'], except: ['b'] } as never },
        ],
      }),
    );
    refused(rules({ keys: [{ id: 'k', key: 1, apps: {} as never }] }));
    refused(rules({ keys: [{ id: 'k', key: 1, apps: { only: [''] } }] }));
    refused(
      rules({
        keys: [
          {
            id: 'k',
            key: 1,
            apps: {
              only: Array.from(
                { length: INPUT_LIMITS.apps + 1 },
                (_, i) => `a${i}`,
              ),
            },
          },
        ],
      }),
    );
  });

  test('triggers: plain text up to the limit, no control characters', () => {
    const trigger = (text: string) =>
      rules({ expansions: { triggers: [{ id: 't', text }], delimiter: null } });
    assert.ok(
      checkInputRules(trigger('😀'.repeat(INPUT_LIMITS.triggerLength))).ok,
    );
    refused(trigger(''));
    refused(trigger('x'.repeat(INPUT_LIMITS.triggerLength + 1)));
    refused(trigger('a\tb'));
    refused(trigger('\ud83d'));
  });

  test('delimiters are spaces and punctuation, never letters or digits', () => {
    const delimiter = (value: unknown) =>
      rules({ expansions: { triggers: [], delimiter: value as string } });
    assert.ok(checkInputRules(delimiter(' \t\r.,')).ok);
    refused(delimiter(''));
    refused(delimiter('a'));
    refused(delimiter('1'));
    refused(delimiter('é'));
    refused(delimiter(' '.repeat(INPUT_LIMITS.delimiters + 1)));
    refused(delimiter(3));
  });

  test('too many rules are refused', () => {
    const keys = Array.from({ length: INPUT_LIMITS.rules + 1 }, (_, i) => ({
      id: `k${i}`,
      key: 1,
    }));
    assert.match(refused(rules({ keys })), /too many/);
  });

  test('watching needs Input Monitoring; changing keys needs Accessibility too', () => {
    const watch = checkInputRules(rules({ keys: [{ id: 'k', key: 1 }] }));
    const drop = checkInputRules(rules({ swallow: [{ id: 's', key: 1 }] }));
    const change = checkInputRules(
      rules({ remaps: [{ id: 'r', from: { key: 1 }, to: { key: 2 } }] }),
    );
    assert.ok(watch.ok && drop.ok && change.ok);
    assert.deepEqual(accessNeeded(watch.value), ['listen']);
    assert.deepEqual(accessNeeded(drop.value), ['listen', 'post']);
    assert.deepEqual(accessNeeded(change.value), ['listen', 'post']);
  });
});

describe('merging each feature’s part', () => {
  test('ids are prefixed with the feature, and split again', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['hold-to-quit', { swallow: [{ id: 'q', key: 12, mods: ['cmd'] }] }],
        [
          'expansions',
          { triggers: [{ id: 'note-1', text: 'addr' }], delimiter: ' ' },
        ],
      ]),
    );
    assert.ok(merged.ok);
    assert.equal(merged.value.swallow[0].id, 'hold-to-quit/q');
    assert.equal(merged.value.expansions.triggers[0].id, 'expansions/note-1');
    assert.equal(merged.value.expansions.delimiter, ' ');
    assert.deepEqual(splitId('hold-to-quit/q'), {
      owner: 'hold-to-quit',
      id: 'q',
    });
    assert.deepEqual(splitId('a/b/c'), { owner: 'a', id: 'b/c' });
    assert.equal(splitId('nofeature'), null);
    assert.equal(splitId('/x'), null);
    assert.equal(splitId('Bad Name/x'), null);
  });

  test('two features may not drop or change the same key', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['one', { swallow: [{ id: 'q', key: 12, mods: ['cmd'] }] }],
        [
          'two',
          {
            remaps: [
              {
                id: 'r',
                from: { key: 12, mods: ['cmd', 'fn'] },
                to: { key: 1 },
              },
            ],
          },
        ],
      ]),
    );
    assert.deepEqual(merged, {
      ok: false,
      error: 'two: key already used by one',
    });
  });

  test('but may both watch it, and one feature may use it twice', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        [
          'one',
          {
            swallow: [{ id: 'q', key: 12, mods: ['cmd'] }],
            keys: [{ id: 'k', key: 12, mods: ['cmd'] }],
          },
        ],
        ['two', { keys: [{ id: 'k', key: 12, mods: ['cmd'] }] }],
        [
          'three',
          {
            swallow: [
              { id: 'a', key: 1 },
              { id: 'b', key: 1, apps: { only: ['x'] } },
            ],
          },
        ],
      ]),
    );
    assert.ok(merged.ok, merged.ok ? '' : merged.error);
  });

  test('two features may not set different delimiters', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['one', { delimiter: ' ' }],
        ['two', { delimiter: null }],
      ]),
    );
    assert.equal(merged.ok, false);
  });

  test('bad feature names and bad rules are refused', () => {
    assert.equal(mergeRules(new Map([['Not OK', {}]])).ok, false);
    assert.equal(
      mergeRules(new Map([['ok', { keys: [{ id: 'k', key: 999 }] }]])).ok,
      false,
    );
  });
});

describe('what the tap sends back', () => {
  test('matches, Secure Input and restarts are read', () => {
    assert.deepEqual(
      readInputReport({ kind: 'expand', id: 'a/b', app: 'com.example', at: 5 }),
      { type: 'match', kind: 'expand', id: 'a/b', app: 'com.example', at: 5 },
    );
    assert.deepEqual(readInputReport({ kind: 'secure', on: true }), {
      type: 'secure',
      on: true,
    });
    assert.deepEqual(readInputReport({ kind: 'restarted', count: 2 }), {
      type: 'restarted',
      count: 2,
    });
  });

  test('anything else is ignored', () => {
    for (const bad of [
      null,
      'down',
      { kind: 'typed', id: 'a/b', app: '', at: 1 },
      { kind: 'down', id: '', app: '', at: 1 },
      { kind: 'down', id: 'a/b', app: 3, at: 1 },
      { kind: 'down', id: 'a/b', app: '', at: Number.NaN },
      { kind: 'secure', on: 'yes' },
      { kind: 'restarted', count: 0 },
    ]) {
      assert.equal(readInputReport(bad), null, JSON.stringify(bad));
    }
  });
});
