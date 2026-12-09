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
  type ScrollRule,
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

  test('mouse and scroll rules pass as they are', () => {
    const full = rules({
      mouse: {
        buttons: [
          { id: 'b', button: 2, mods: ['opt'], up: true },
          { id: 'back', button: 3, drop: true, apps: { except: ['x.y'] } },
          { id: 'left', button: 0, mods: ['cmd'], drop: true },
        ],
        drags: [{ id: 'd', button: 0, ms: 16 }],
      },
      scroll: {
        rules: [
          { id: 'w', continuous: false, change: 'invert' },
          { id: 's', continuous: true, mods: ['shift'], ms: 50 },
          { id: 'y', change: 'invert-y', apps: { only: ['x.y'] } },
        ],
      },
    });
    const checked = checkInputRules(full);
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.deepEqual(checked.value, full);
    assert.equal(rulesAreEmpty(checked.value), false);
  });

  test('refuses bad buttons, times and scroll changes', () => {
    const button = (rule: Record<string, unknown>) =>
      rules({ mouse: { buttons: [rule as never], drags: [] } });
    const drag = (rule: Record<string, unknown>) =>
      rules({ mouse: { buttons: [], drags: [rule as never] } });
    const scroll = (rule: Record<string, unknown>) =>
      rules({ scroll: { rules: [rule as never] } });
    for (const value of [-1, INPUT_LIMITS.button + 1, 1.5, '2', null]) {
      refused(button({ id: 'b', button: value }));
      refused(drag({ id: 'd', button: value }));
    }
    refused(button({ id: 'b', button: 2, drop: 'yes' }));
    refused(button({ id: 'b', button: 2, extra: 1 }));
    for (const ms of [INPUT_LIMITS.reportMs.min - 1, 1001, Number.NaN, '50']) {
      refused(drag({ id: 'd', button: 0, ms }));
      refused(scroll({ id: 's', ms }));
    }
    refused(scroll({ id: 's', change: 'reverse' }));
    refused(scroll({ id: 's', continuous: 'yes' }));
    refused(scroll({ id: 's', change: 'drop', ms: 100 }));
    refused(rules({ mouse: { buttons: [] } as never }));
    refused(rules({ mouse: { buttons: [], drags: [], wheels: [] } as never }));
    refused(rules({ scroll: {} as never }));
    refused(rules({ scroll: { rules: [], extra: [] } as never }));
  });

  test('a notched wheel’s scrolling may be shaped, evenly or smoothly', () => {
    const shaped = rules({
      scroll: {
        rules: [
          { id: 'e', continuous: false, change: 'even', lines: 3 },
          {
            id: 's',
            continuous: false,
            mods: ['shift'],
            change: 'smooth',
            points: 60,
            glideMs: 200,
          },
        ],
      },
    });
    const checked = checkInputRules(shaped);
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.deepEqual(checked.value, shaped);
    // Shaping changes scrolling, so it needs Accessibility too.
    assert.deepEqual(accessNeeded(checked.value), ['listen', 'post']);
  });

  test('refuses shaping a trackpad, or shaping without its amounts or with stray ones', () => {
    const scroll = (rule: Record<string, unknown>) =>
      rules({ scroll: { rules: [rule as never] } });
    const even = { id: 'e', continuous: false, change: 'even', lines: 3 };
    const smooth = {
      id: 's',
      continuous: false,
      change: 'smooth',
      points: 60,
      glideMs: 200,
    };
    // A trackpad's scrolling, or either kind's, is never shaped.
    for (const continuous of [true, undefined]) {
      assert.match(refused(scroll({ ...even, continuous })), /only a wheel/);
      assert.match(refused(scroll({ ...smooth, continuous })), /only a wheel/);
    }
    for (const lines of [0, INPUT_LIMITS.scrollLines.max + 1, 1.5, '3']) {
      refused(scroll({ ...even, lines }));
    }
    for (const points of [0, INPUT_LIMITS.scrollPoints.max + 1, 2.5]) {
      refused(scroll({ ...smooth, points }));
    }
    for (const glideMs of [
      INPUT_LIMITS.glideMs.min - 1,
      INPUT_LIMITS.glideMs.max + 1,
      Number.NaN,
    ]) {
      refused(scroll({ ...smooth, glideMs }));
    }
    assert.match(refused(scroll({ ...even, lines: undefined })), /no lines/);
    assert.match(
      refused(scroll({ ...smooth, glideMs: undefined })),
      /no glide/,
    );
    assert.match(refused(scroll({ ...even, points: 60 })), /stray points/);
    assert.match(refused(scroll({ ...smooth, lines: 3 })), /stray lines/);
    assert.match(
      refused(scroll({ id: 'i', change: 'invert', lines: 3 })),
      /stray lines/,
    );
    assert.match(refused(scroll({ id: 'w', glideMs: 200 })), /stray glideMs/);
    refused(scroll({ ...even, ms: 100 }));
  });

  test('the left button can’t be dropped without a modifier', () => {
    const left = (mods?: string[]) =>
      rules({
        mouse: {
          buttons: [{ id: 'l', button: 0, drop: true, mods: mods as never }],
          drags: [],
        },
      });
    assert.match(refused(left()), /left button/);
    assert.match(refused(left(['fn'])), /left button/);
    assert.ok(checkInputRules(left(['cmd'])).ok);
    // Only watching it is fine.
    assert.ok(
      checkInputRules(
        rules({ mouse: { buttons: [{ id: 'l', button: 0 }], drags: [] } }),
      ).ok,
    );
  });

  test('ids are shared with the mouse and scroll rules', () => {
    assert.match(
      refused(
        rules({
          keys: [{ id: 'same', key: 1 }],
          scroll: { rules: [{ id: 'same' }] },
        }),
      ),
      /used twice/,
    );
  });

  test('watching the mouse needs Input Monitoring; dropping a button or changing scrolling needs Accessibility too', () => {
    const access = (part: Partial<InputRules>) => {
      const checked = checkInputRules(rules(part));
      assert.ok(checked.ok, checked.ok ? '' : checked.error);
      return accessNeeded(checked.value);
    };
    const mouse = (buttons: unknown[], drags: unknown[] = []) => ({
      mouse: { buttons: buttons as never, drags: drags as never },
    });
    assert.deepEqual(access(mouse([{ id: 'b', button: 2 }])), ['listen']);
    assert.deepEqual(access(mouse([], [{ id: 'd', button: 0 }])), ['listen']);
    assert.deepEqual(access({ scroll: { rules: [{ id: 's' }] } }), ['listen']);
    assert.deepEqual(access(mouse([{ id: 'b', button: 2, drop: true }])), [
      'listen',
      'post',
    ]);
    assert.deepEqual(
      access({ scroll: { rules: [{ id: 's', change: 'invert-x' }] } }),
      ['listen', 'post'],
    );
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

describe('media keys', () => {
  test('a media key can be swallowed, in every app or some, and needs Accessibility', () => {
    const full = rules({
      swallow: [
        { id: 'a', media: 'play' },
        { id: 'b', media: 'next', apps: { except: ['com.example.player'] } },
      ],
    });
    const checked = checkInputRules(full);
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.deepEqual(checked.value, full);
    assert.deepEqual(accessNeeded(checked.value), ['listen', 'post']);
  });

  test('refuses a key it doesn’t know, a key code or modifiers beside it, and fields it doesn’t know', () => {
    for (const rule of [
      { id: 'a', media: 'eject' },
      { id: 'a', media: 16 },
      { id: 'a', media: '' },
      { id: 'a', media: 'play', key: 16 },
      { id: 'a', media: 'play', mods: ['cmd'] },
      { id: 'a', media: 'play', up: true },
      { id: 'a', media: 'play', apps: { only: [] } },
      { media: 'play' },
    ]) {
      refused(rules({ swallow: [rule as never] }));
    }
  });

  test('its id is shared with every other rule', () => {
    assert.match(
      refused(
        rules({
          keys: [{ id: 'a', key: 16 }],
          swallow: [{ id: 'a', media: 'play' }],
        }),
      ),
      /used twice/,
    );
  });

  test('two features may not swallow the same media key', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['one', { swallow: [{ id: 'p', media: 'play' }] }],
        ['two', { swallow: [{ id: 'p', media: 'play' }] }],
      ]),
    );
    assert.deepEqual(merged, {
      ok: false,
      error: 'two: key already used by one',
    });
  });

  test('but may take different ones, and a media key never takes a key code', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['one', { swallow: [{ id: 'p', media: 'play' }] }],
        [
          'two',
          {
            swallow: [
              { id: 'n', media: 'next' },
              // The Y key's code is the play key's number; they aren't the
              // same key.
              { id: 'y', key: 16 },
            ],
          },
        ],
      ]),
    );
    assert.ok(merged.ok, merged.ok ? '' : merged.error);
    assert.deepEqual(
      merged.value.swallow.map((rule) => rule.id),
      ['one/p', 'two/n', 'two/y'],
    );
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

  test('mouse and scroll rules are prefixed too', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        [
          'mapper',
          {
            buttons: [{ id: 'b', button: 3 }],
            drags: [{ id: 'd', button: 0 }],
            scroll: [{ id: 's', continuous: false, change: 'invert' }],
          },
        ],
      ]),
    );
    assert.ok(merged.ok, merged.ok ? '' : merged.error);
    assert.equal(merged.value.mouse.buttons[0].id, 'mapper/b');
    assert.equal(merged.value.mouse.drags[0].id, 'mapper/d');
    assert.equal(merged.value.scroll.rules[0].id, 'mapper/s');
  });

  test('two features may not drop the same button, but may both watch it', () => {
    const part = (drop: boolean, mods?: ('cmd' | 'fn')[]): RulesPart => ({
      buttons: [{ id: 'b', button: 3, drop, mods }],
    });
    assert.deepEqual(
      mergeRules(
        new Map([
          ['one', part(true)],
          ['two', part(true, ['fn'])],
        ]),
      ),
      { ok: false, error: 'two: button already used by one' },
    );
    for (const pair of [
      [part(true), part(false)],
      [part(true), part(true, ['cmd'])],
    ]) {
      const merged = mergeRules(
        new Map([
          ['one', pair[0]],
          ['two', pair[1]],
        ]),
      );
      assert.ok(merged.ok, merged.ok ? '' : merged.error);
    }
  });

  test('two features may not change the same scrolling', () => {
    const part = (rule: Partial<ScrollRule>): RulesPart => ({
      scroll: [{ id: 's', ...rule }],
    });
    const merge = (a: RulesPart, b: RulesPart) =>
      mergeRules(
        new Map([
          ['one', a],
          ['two', b],
        ]),
      );
    // Wheels only, and either kind of device, overlap.
    assert.deepEqual(
      merge(
        part({ continuous: false, change: 'invert' }),
        part({ change: 'drop' }),
      ),
      { ok: false, error: 'two: scrolling already changed by one' },
    );
    // Wheels and trackpads don't; nor do other modifiers, nor watching.
    for (const [a, b] of [
      [
        part({ continuous: false, change: 'invert' }),
        part({ continuous: true, change: 'invert-x' }),
      ],
      [part({ change: 'invert' }), part({ change: 'invert', mods: ['shift'] })],
      [part({ change: 'invert' }), part({})],
    ]) {
      const merged = merge(a, b);
      assert.ok(merged.ok, merged.ok ? '' : merged.error);
    }
  });

  test('one feature may turn a wheel round while another shapes it, but two may not shape it', () => {
    const merge = (a: ScrollRule, b: ScrollRule) =>
      mergeRules(
        new Map<string, RulesPart>([
          ['one', { scroll: [a] }],
          ['two', { scroll: [b] }],
        ]),
      );
    const even: ScrollRule = {
      id: 'e',
      continuous: false,
      change: 'even',
      lines: 3,
    };
    const smooth: ScrollRule = {
      id: 's',
      continuous: false,
      change: 'smooth',
      points: 60,
      glideMs: 200,
    };
    const flip: ScrollRule = { id: 'f', continuous: false, change: 'invert' };
    const both = merge(flip, smooth);
    assert.ok(both.ok, both.ok ? '' : both.error);
    assert.deepEqual(
      both.value.scroll.rules.map((rule) => rule.id),
      ['one/f', 'two/s'],
    );
    assert.ok(merge({ ...flip, change: 'drop' }, even).ok);
    assert.deepEqual(merge(even, smooth), {
      ok: false,
      error: 'two: scrolling already changed by one',
    });
    assert.ok(merge(even, { ...smooth, mods: ['cmd'] }).ok);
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
    assert.deepEqual(
      readInputReport({
        kind: 'expand',
        id: 'a/b',
        app: 'com.example',
        at: 5,
        ended: '\t',
      }),
      {
        type: 'match',
        kind: 'expand',
        id: 'a/b',
        app: 'com.example',
        at: 5,
        ended: '\t',
      },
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

  test('a click carries its point, and scrolling its amount and device', () => {
    assert.deepEqual(
      readInputReport({ kind: 'up', id: 'a/b', app: '', at: 1, x: -5, y: 2 }),
      {
        type: 'match',
        kind: 'up',
        id: 'a/b',
        app: '',
        at: 1,
        point: { x: -5, y: 2 },
      },
    );
    assert.deepEqual(
      readInputReport({
        kind: 'scroll',
        id: 'a/b',
        app: '',
        at: 1,
        dx: 1.5,
        dy: -3,
        continuous: true,
        device: '',
      }),
      {
        type: 'match',
        kind: 'scroll',
        id: 'a/b',
        app: '',
        at: 1,
        scroll: { dx: 1.5, dy: -3, continuous: true, device: '' },
      },
    );
  });

  test('anything else is ignored', () => {
    const scroll = {
      kind: 'scroll',
      id: 'a/b',
      app: '',
      at: 1,
      dx: 0,
      dy: 1,
      continuous: false,
      device: '12',
    };
    for (const bad of [
      { kind: 'drag', id: 'a/b', app: '', at: 1 },
      { kind: 'down', id: 'a/b', app: '', at: 1, x: 1 },
      { kind: 'drag', id: 'a/b', app: '', at: 1, x: 1, y: Number.NaN },
      { ...scroll, dx: undefined },
      { ...scroll, continuous: 1 },
      { ...scroll, device: 12 },
      { ...scroll, device: 'usb:12' },
      null,
      'down',
      { kind: 'typed', id: 'a/b', app: '', at: 1 },
      { kind: 'down', id: '', app: '', at: 1 },
      { kind: 'down', id: 'a/b', app: 3, at: 1 },
      { kind: 'down', id: 'a/b', app: '', at: Number.NaN },
      { kind: 'secure', on: 'yes' },
      { kind: 'restarted', count: 0 },
      // Only an expansion ends with a delimiter, of one character that
      // isn't part of a word.
      { kind: 'down', id: 'a/b', app: '', at: 1, ended: ' ' },
      { kind: 'expand', id: 'a/b', app: '', at: 1, ended: '' },
      { kind: 'expand', id: 'a/b', app: '', at: 1, ended: '  ' },
      { kind: 'expand', id: 'a/b', app: '', at: 1, ended: 'a' },
      { kind: 'expand', id: 'a/b', app: '', at: 1, ended: 7 },
      { kind: 'expand', id: 'a/b', app: '', at: 1, ended: '\ud800' },
    ]) {
      assert.equal(readInputReport(bad), null, JSON.stringify(bad));
    }
  });
});

describe('chatter filters and the lock', () => {
  const filters = {
    chatter: {
      keys: [{ id: 'keys', ms: 50, apps: { except: ['com.example.game'] } }],
      buttons: [
        { id: 'left', button: 0, ms: 80 },
        { id: 'right', button: 1, ms: 150 },
      ],
    },
  };

  test('filters and a lock within their limits are taken', () => {
    const checked = checkInputRules(
      rules({ ...filters, lock: { id: 'wipe', ms: 120_000 } }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.value.chatter, filters.chatter);
    assert.deepEqual(checked.value.lock, { id: 'wipe', ms: 120_000 });
  });

  test('left out, there are none, and rules from before still read', () => {
    const checked = checkInputRules(rules({}));
    assert.ok(checked.ok);
    assert.equal('chatter' in checked.value, false);
    assert.equal('lock' in checked.value, false);
  });

  test('times out of range, fields unknown and a button filtered twice are refused', () => {
    const { min, max } = INPUT_LIMITS.chatterMs;
    for (const chatter of [
      { keys: [{ id: 'k', ms: min - 1 }], buttons: [] },
      { keys: [{ id: 'k', ms: max + 1 }], buttons: [] },
      { keys: [{ id: 'k', ms: Number.NaN }], buttons: [] },
      { keys: [{ id: 'k', ms: 50, key: 4 }], buttons: [] },
      { keys: [], buttons: [{ id: 'b', ms: 50 }] },
      { keys: [], buttons: [{ id: 'b', button: 32, ms: 50 }] },
      {
        keys: [],
        buttons: [
          { id: 'b', button: 1, ms: 50 },
          { id: 'c', button: 1, ms: 60 },
        ],
      },
      { keys: [] },
      { keys: [], buttons: [], mouse: [] },
      [],
    ]) {
      refused(rules({ chatter } as unknown as Partial<InputRules>));
    }
    for (const lock of [
      { id: 'l', ms: INPUT_LIMITS.lockMs.min - 1 },
      // Never more than two minutes.
      { id: 'l', ms: INPUT_LIMITS.lockMs.max + 1 },
      { id: 'l' },
      { ms: 5000 },
      { id: 'l', ms: 5000, until: 1 },
      null,
    ]) {
      refused(rules({ lock } as unknown as Partial<InputRules>));
    }
  });

  test('an id is used once across filters, the lock and the rest', () => {
    refused(
      rules({
        keys: [{ id: 'x', key: 1 }],
        lock: { id: 'x', ms: 5000 },
      }),
    );
    refused(
      rules({
        chatter: {
          keys: [{ id: 'x', ms: 50 }],
          buttons: [{ id: 'x', button: 0, ms: 50 }],
        },
      }),
    );
  });

  test('they drop what they catch, so they need Accessibility too', () => {
    for (const part of [
      { chatter: { keys: [{ id: 'k', ms: 50 }], buttons: [] } },
      { chatter: { keys: [], buttons: [{ id: 'b', button: 0, ms: 50 }] } },
      { lock: { id: 'l', ms: 5000 } },
    ]) {
      const checked = checkInputRules(rules(part));
      assert.ok(checked.ok);
      assert.equal(rulesAreEmpty(checked.value), false);
      assert.deepEqual(accessNeeded(checked.value), ['listen', 'post']);
    }
    const none = checkInputRules(rules({ chatter: { keys: [], buttons: [] } }));
    assert.ok(none.ok);
    assert.equal(rulesAreEmpty(none.value), true);
  });

  test('merged, each id carries its feature’s name', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['keys', { keyChatter: [{ id: 'all', ms: 50 }] }],
        ['clicks', { buttonChatter: [{ id: 'left', button: 0, ms: 80 }] }],
        ['wipe', { lock: { id: '1', ms: 5000 } }],
      ]),
    );
    assert.ok(merged.ok);
    assert.deepEqual(merged.value.chatter, {
      keys: [{ id: 'keys/all', ms: 50 }],
      buttons: [{ id: 'clicks/left', button: 0, ms: 80 }],
    });
    assert.deepEqual(merged.value.lock, { id: 'wipe/1', ms: 5000 });
  });

  test('merged, no filters or lock leaves them out', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([['a', { keyChatter: [] }]]),
    );
    assert.ok(merged.ok);
    assert.equal('chatter' in merged.value, false);
  });

  test('two features can’t filter the keys or the same button, or both lock', () => {
    const keys = mergeRules(
      new Map<string, RulesPart>([
        ['a', { keyChatter: [{ id: 'k', ms: 50 }] }],
        ['b', { keyChatter: [{ id: 'k', ms: 80 }] }],
      ]),
    );
    assert.equal(keys.ok, false);
    assert.match(keys.ok ? '' : keys.error, /^b: keys already filtered by a/);
    const button = mergeRules(
      new Map<string, RulesPart>([
        ['a', { buttonChatter: [{ id: 'l', button: 0, ms: 50 }] }],
        ['b', { buttonChatter: [{ id: 'l', button: 0, ms: 80 }] }],
      ]),
    );
    assert.equal(button.ok, false);
    const lock = mergeRules(
      new Map<string, RulesPart>([
        ['a', { lock: { id: '1', ms: 5000 } }],
        ['b', { lock: { id: '1', ms: 5000 } }],
      ]),
    );
    assert.equal(lock.ok, false);
    // Different buttons are fine.
    const apart = mergeRules(
      new Map<string, RulesPart>([
        ['a', { buttonChatter: [{ id: 'l', button: 0, ms: 50 }] }],
        ['b', { buttonChatter: [{ id: 'r', button: 1, ms: 80 }] }],
      ]),
    );
    assert.ok(apart.ok);
  });
});

describe('words followed as they are typed', () => {
  test('a lead is one character that can’t be part of a word', () => {
    const checked = checkInputRules(
      rules({ words: [{ id: 'w', lead: ':', apps: { except: ['x.y'] } }] }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.value.words, [
      { id: 'w', lead: ':', apps: { except: ['x.y'] } },
    ]);
    for (const lead of ['a', '7', '::', '', ' ', '\t', '\u007f', 3, null]) {
      refused(rules({ words: [{ id: 'w', lead }] } as never));
    }
    refused(rules({ words: [{ id: 'w', lead: ':', extra: 1 }] } as never));
    refused(
      rules({
        words: Array.from({ length: INPUT_LIMITS.words + 1 }, (_, i) => ({
          id: `w${i}`,
          lead: ':',
        })),
      }),
    );
  });

  test('an empty list is left out, and only words need the tap to watch', () => {
    const none = checkInputRules(rules({ words: [] }));
    assert.ok(none.ok);
    assert.equal(none.value.words, undefined);
    assert.equal(rulesAreEmpty(none.value), true);
    const some = checkInputRules(rules({ words: [{ id: 'w', lead: ':' }] }));
    assert.ok(some.ok);
    assert.equal(rulesAreEmpty(some.value), false);
    // Following a word only watches.
    assert.deepEqual(accessNeeded(some.value), ['listen']);
  });

  test('a swallowed key may forget what was typed', () => {
    const checked = checkInputRules(
      rules({ swallow: [{ id: 's', key: 36, forget: true }] }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.value.swallow, [
      { id: 's', key: 36, forget: true },
    ]);
    const off = checkInputRules(
      rules({ swallow: [{ id: 's', key: 36, forget: false }] }),
    );
    assert.ok(off.ok);
    assert.deepEqual(off.value.swallow, [{ id: 's', key: 36 }]);
    refused(rules({ swallow: [{ id: 's', key: 36, forget: 1 }] } as never));
  });

  test('one lead has one owner', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['names', { words: [{ id: 'w', lead: ':' }] }],
        ['other', { words: [{ id: 'w', lead: ';' }] }],
      ]),
    );
    assert.ok(merged.ok);
    assert.deepEqual(
      merged.value.words?.map((rule) => rule.id),
      ['names/w', 'other/w'],
    );
    const clash = mergeRules(
      new Map<string, RulesPart>([
        ['names', { words: [{ id: 'w', lead: ':' }] }],
        ['other', { words: [{ id: 'x', lead: ':' }] }],
      ]),
    );
    assert.deepEqual(clash, {
      ok: false,
      error: 'other: words already followed by names',
    });
  });

  test('a word comes back with its text, or without once it ended', () => {
    const base = { kind: 'word', id: 'names/w', app: 'x.y', at: 1 };
    assert.deepEqual(readInputReport({ ...base, text: 'th', before: 'a (' }), {
      type: 'match',
      ...base,
      kind: 'word',
      word: { text: 'th', before: 'a (' },
    });
    assert.deepEqual(readInputReport(base), { type: 'match', ...base });
    for (const bad of [
      { text: 'th' },
      { text: '', before: '' },
      { text: 'a b', before: '' },
      { text: 'x'.repeat(INPUT_LIMITS.wordLength + 1), before: '' },
      { text: 'th', before: 'x'.repeat(INPUT_LIMITS.wordBefore + 1) },
      { text: '\ud83d', before: '' },
    ]) {
      assert.equal(readInputReport({ ...base, ...bad }), null, bad.text);
    }
    // Only a word carries one.
    assert.equal(
      readInputReport({ ...base, kind: 'down', text: 'th', before: '' }),
      null,
    );
  });
});
