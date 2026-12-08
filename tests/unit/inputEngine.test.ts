// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor's matching in C++ (src/native/input_engine.hpp): the
// trigger trie, the double-tap timer, swallowing and changing keys, and what
// is kept of what was typed. It is built here into a small test binding
// (tests/native/input_engine_binding.cc) with the C++ compiler there is, and
// recorded events are played through it. No event tap is made and no
// permission is asked for.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputRules,
} from '../../shared/input/rules';

interface Binding {
  parse(rules: string): string | null;
  run(rules: string, events: string): string;
}

interface Done {
  action?: 'pass' | 'drop' | 'change';
  key?: number;
  mods?: string[];
  matches?: [kind: string, id: string][];
  typed?: string;
}

type Event =
  | {
      type: 'down' | 'up' | 'flags';
      key: number;
      mods?: string[];
      chars?: string;
      repeat?: boolean;
      at?: number;
      app?: string;
    }
  | { type: 'pointer' }
  | { type: 'secure'; on: boolean }
  | { type: 'rules'; rules: string };

const root = path.resolve(import.meta.dirname, '../..');
let folder = '';
let binding: Binding | null = null;
let why = '';

before(() => {
  const headers = path.resolve(process.execPath, '../../include/node');
  if (!existsSync(path.join(headers, 'node_api.h'))) {
    why = 'Node’s headers aren’t installed';
    return;
  }
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'input-engine-')));
  const out = path.join(folder, 'input_engine.node');
  const link =
    process.platform === 'darwin'
      ? ['-bundle', '-undefined', 'dynamic_lookup']
      : ['-shared', '-fPIC'];
  try {
    execFileSync(
      process.env.CXX ?? 'c++',
      [
        '-std=c++17',
        '-O1',
        '-Wall',
        '-Werror',
        ...link,
        '-I',
        headers,
        path.join(root, 'tests/native/input_engine_binding.cc'),
        '-o',
        out,
      ],
      { stdio: 'pipe' },
    );
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? '';
    // No compiler is a reason to skip; code that doesn't compile is not.
    if ((error as { code?: string }).code === 'ENOENT') {
      why = 'there is no C++ compiler';
      return;
    }
    throw new Error(`The test binding didn’t build:\n${stderr}`);
  }
  binding = createRequire(import.meta.filename)(out) as Binding;
});

after(() => {
  if (folder) rmSync(folder, { recursive: true, force: true });
});

function rulesOf(part: Partial<InputRules>): string {
  const checked = checkInputRules({ ...emptyInputRules(), ...part });
  assert.ok(checked.ok, checked.ok ? '' : checked.error);
  return JSON.stringify(checked.value);
}

function play(rules: string, events: Event[]): Done[] {
  assert.ok(binding);
  return JSON.parse(binding.run(rules, JSON.stringify(events))) as Done[];
}

/** Each character typed, down and up, in one app. */
function typing(text: string, app = 'com.example.notes'): Event[] {
  return [...text].flatMap((chars): Event[] => [
    { type: 'down', key: 0, chars, app },
    { type: 'up', key: 0, app },
  ]);
}

function matches(done: Done[]): [string, string][] {
  return done.flatMap((d) => d.matches ?? []);
}

const it = (name: string, fn: () => void) =>
  test(name, (t) => {
    if (!binding) {
      t.skip(why);
      return;
    }
    fn();
  });

describe('reading the rules', () => {
  it('takes what the checker lets through', () => {
    assert.equal(binding!.parse(rulesOf({})), null);
    assert.equal(
      binding!.parse(
        rulesOf({
          keys: [
            { id: 'a/1', key: 12, mods: ['cmd'], up: true },
            { id: 'a/2', double: 'opt', ms: 300, apps: { except: ['x.y'] } },
          ],
          remaps: [
            {
              id: 'a/3',
              from: { key: 7, mods: ['cmd'] },
              to: { key: 8, mods: ['cmd'] },
            },
          ],
          swallow: [{ id: 'a/4', key: 12, mods: ['cmd'] }],
          expansions: {
            triggers: [{ id: 'a/5', text: ';sig', apps: { only: ['x.y'] } }],
            delimiter: ' \t\r',
          },
        }),
      ),
      null,
    );
  });

  it('refuses what the checker would refuse', () => {
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    const bad: unknown[] = [
      'not json',
      '[]',
      { ...good, v: 2 },
      { ...good, extra: 1 },
      { ...good, keys: [{ id: 'k', key: 128 }] },
      { ...good, keys: [{ id: 'k', key: 1.5 }] },
      { ...good, keys: [{ id: 'k', key: 1, mods: ['cmd', 'cmd'] }] },
      { ...good, keys: [{ id: 'k', key: 1, mods: ['hyper'] }] },
      { ...good, keys: [{ id: 'k', double: 'fn', ms: 300 }] },
      { ...good, keys: [{ id: 'k', double: 'opt', ms: 50 }] },
      {
        ...good,
        keys: [
          { id: 'k', key: 1 },
          { id: 'k', key: 2 },
        ],
      },
      { ...good, swallow: [{ id: 'k', key: 55 }] },
      { ...good, swallow: [{ id: 'k', key: 57 }] },
      { ...good, remaps: [{ id: 'k', from: { key: 1 }, to: { key: 58 } }] },
      { ...good, keys: [{ id: 'k', key: 1, apps: { only: [], except: [] } }] },
      { ...good, expansions: { triggers: [], delimiter: 'a' } },
      {
        ...good,
        expansions: { triggers: [{ id: 't', text: '' }], delimiter: null },
      },
      {
        ...good,
        expansions: {
          triggers: [{ id: 't', text: 'x'.repeat(33) }],
          delimiter: null,
        },
      },
      {
        ...good,
        expansions: { triggers: [{ id: 't', text: 'a\nb' }], delimiter: null },
      },
      { ...good, mouse: { buttons: [] } },
    ];
    for (const rules of bad) {
      const text = typeof rules === 'string' ? rules : JSON.stringify(rules);
      assert.notEqual(binding!.parse(text), null, text);
      if (typeof rules !== 'string') {
        assert.equal(checkInputRules(rules).ok, false, text);
      }
    }
  });

  it('reads escapes, and refuses a lone surrogate', () => {
    const rules = rulesOf({
      expansions: { triggers: [{ id: 't', text: 'é😀' }], delimiter: null },
    });
    const escaped = rules.replace('é😀', '\\u00e9\\ud83d\\ude00');
    assert.equal(binding!.parse(escaped), null);
    assert.deepEqual(matches(play(escaped, typing('é😀'))), [['expand', 't']]);
    assert.notEqual(binding!.parse(rules.replace('é😀', '\\ud83d')), null);
  });
});

describe('expansion triggers', () => {
  const triggers = (delimiter: string | null = null) =>
    rulesOf({
      expansions: {
        triggers: [
          { id: 'addr', text: 'addr' },
          { id: 'maddr', text: 'maddr' },
          { id: 'sig', text: ';sig' },
          { id: 'ty', text: 'ty', apps: { only: ['com.example.mail'] } },
        ],
        delimiter,
      },
    });

  it('match as their last character is typed, at the start of a word', () => {
    assert.deepEqual(matches(play(triggers(), typing('my addr'))), [
      ['expand', 'addr'],
    ]);
    assert.deepEqual(matches(play(triggers(), typing('addr'))), [
      ['expand', 'addr'],
    ]);
    // Inside a word, it isn't the trigger.
    assert.deepEqual(matches(play(triggers(), typing('xaddr'))), []);
    assert.deepEqual(matches(play(triggers(), typing('9addr'))), []);
  });

  it('the longest trigger that starts a word wins', () => {
    assert.deepEqual(matches(play(triggers(), typing('maddr'))), [
      ['expand', 'maddr'],
    ]);
  });

  it('one that starts with punctuation matches even after a letter', () => {
    assert.deepEqual(matches(play(triggers(), typing('ok;sig'))), [
      ['expand', 'sig'],
    ]);
  });

  it('matches once, then what was typed is forgotten', () => {
    const done = play(triggers(), typing('addr addr'));
    assert.deepEqual(matches(done), [
      ['expand', 'addr'],
      ['expand', 'addr'],
    ]);
    assert.equal(done.at(-1)?.typed, '');
  });

  it('only in the apps it is for', () => {
    assert.deepEqual(
      matches(play(triggers(), typing('ty', 'com.example.notes'))),
      [],
    );
    assert.deepEqual(
      matches(play(triggers(), typing('ty', 'com.example.mail'))),
      [['expand', 'ty']],
    );
  });

  it('with a delimiter, only once one follows', () => {
    const rules = triggers(' \t');
    assert.deepEqual(matches(play(rules, typing('addr'))), []);
    assert.deepEqual(matches(play(rules, typing('addr '))), [
      ['expand', 'addr'],
    ]);
    assert.deepEqual(matches(play(rules, typing('addr\t'))), [
      ['expand', 'addr'],
    ]);
    assert.deepEqual(matches(play(rules, typing('addr.'))), []);
  });

  it('backspace takes back a character', () => {
    const events: Event[] = [
      ...typing('adx'),
      { type: 'down', key: 51, app: 'com.example.notes' },
      ...typing('dr'),
    ];
    assert.deepEqual(matches(play(triggers(), events)), [['expand', 'addr']]);
  });

  it('a click, an arrow, Escape or a shortcut forgets what was typed', () => {
    const app = 'com.example.notes';
    const breaks: Event[][] = [
      [{ type: 'pointer' }],
      [{ type: 'down', key: 123, chars: '', app }],
      [{ type: 'down', key: 53, chars: '\u001b', app }],
      [{ type: 'down', key: 9, mods: ['cmd'], chars: 'v', app }],
    ];
    for (const between of breaks) {
      const done = play(triggers(), [
        ...typing('ad'),
        ...between,
        ...typing('dr'),
      ]);
      assert.deepEqual(matches(done), [], JSON.stringify(between));
    }
  });

  it('each app keeps its own typing', () => {
    const events = [
      ...typing('ad', 'com.example.notes'),
      ...typing('zz', 'com.example.mail'),
      ...typing('dr', 'com.example.notes'),
    ];
    assert.deepEqual(matches(play(triggers(), events)), [['expand', 'addr']]);
  });

  it('keeps only the last 64 characters', () => {
    const done = play(triggers(), typing(`${'x'.repeat(70)} `));
    assert.equal([...(done.at(-1)?.typed ?? '')].length, 64);
  });

  it('Secure Input: nothing is kept or matched, and what was is forgotten', () => {
    const done = play(triggers(), [
      ...typing('ad'),
      { type: 'secure', on: true },
      ...typing('dr'),
      ...typing(' addr'),
    ]);
    assert.deepEqual(matches(done), []);
    assert.equal(done.at(-1)?.typed, '');
    const after = play(triggers(), [
      { type: 'secure', on: true },
      { type: 'secure', on: false },
      ...typing('addr'),
    ]);
    assert.deepEqual(matches(after), [['expand', 'addr']]);
  });
});

describe('double taps of a modifier', () => {
  const rules = rulesOf({
    keys: [
      { id: 'opt', double: 'opt', ms: 300 },
      { id: 'opt-fast', double: 'opt', ms: 150 },
      { id: 'cmd', double: 'cmd', ms: 300 },
    ],
  });
  // Option down and up (key 58), at these times.
  const opt = (down: number, up: number): Event[] => [
    { type: 'flags', key: 58, mods: ['opt'], at: down },
    { type: 'flags', key: 58, mods: [], at: up },
  ];

  it('two quick taps match, each rule within its own window', () => {
    assert.deepEqual(matches(play(rules, [...opt(0, 80), ...opt(240, 300)])), [
      ['double', 'opt'],
    ]);
    assert.deepEqual(matches(play(rules, [...opt(0, 50), ...opt(120, 160)])), [
      ['double', 'opt'],
      ['double', 'opt-fast'],
    ]);
  });

  it('too slow a gap, or too long a hold, doesn’t count', () => {
    assert.deepEqual(
      matches(play(rules, [...opt(0, 80), ...opt(400, 450)])),
      [],
    );
    assert.deepEqual(
      matches(play(rules, [...opt(0, 500), ...opt(550, 600)])),
      [],
    );
  });

  it('a modifier held with a key, or with another modifier, doesn’t count', () => {
    const withKey: Event[] = [
      { type: 'flags', key: 58, mods: ['opt'], at: 0 },
      { type: 'down', key: 0, mods: ['opt'], chars: 'å', at: 20 },
      { type: 'up', key: 0, mods: ['opt'], at: 30 },
      { type: 'flags', key: 58, mods: [], at: 60 },
      ...opt(150, 200),
    ];
    assert.deepEqual(matches(play(rules, withKey)), []);
    const withShift: Event[] = [
      { type: 'flags', key: 56, mods: ['shift'], at: 0 },
      { type: 'flags', key: 58, mods: ['shift', 'opt'], at: 10 },
      { type: 'flags', key: 58, mods: ['shift'], at: 50 },
      { type: 'flags', key: 56, mods: [], at: 60 },
      ...opt(150, 200),
    ];
    assert.deepEqual(matches(play(rules, withShift)), []);
  });

  it('a click between the taps spoils it', () => {
    assert.deepEqual(
      matches(
        play(rules, [...opt(0, 50), { type: 'pointer' }, ...opt(100, 150)]),
      ),
      [],
    );
  });

  it('a third tap starts again', () => {
    assert.deepEqual(
      matches(play(rules, [...opt(0, 40), ...opt(80, 120), ...opt(160, 200)])),
      [
        ['double', 'opt'],
        ['double', 'opt-fast'],
      ],
    );
  });

  it('the right-hand key counts as the same modifier', () => {
    const events: Event[] = [
      { type: 'flags', key: 54, mods: ['cmd'], at: 0 },
      { type: 'flags', key: 54, mods: [], at: 50 },
      { type: 'flags', key: 55, mods: ['cmd'], at: 100 },
    ];
    assert.deepEqual(matches(play(rules, events)), [['double', 'cmd']]);
  });
});

describe('keys watched, swallowed and changed', () => {
  const app = 'com.example.notes';
  const Q = 12;
  const X = 7;
  const C = 8;

  it('a swallowed key never reaches the app, and is said going down and up', () => {
    const rules = rulesOf({ swallow: [{ id: 'quit', key: Q, mods: ['cmd'] }] });
    const done = play(rules, [
      { type: 'down', key: Q, mods: ['cmd'], chars: 'q', app },
      { type: 'down', key: Q, mods: ['cmd'], chars: 'q', repeat: true, app },
      // Let go of ⌘ first: the key coming up is still the one swallowed.
      { type: 'up', key: Q, mods: [], app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'quit'],
      ['up', 'quit'],
    ]);
  });

  it('other modifiers, and other apps where it is left out, go through', () => {
    const rules = rulesOf({
      swallow: [
        {
          id: 'quit',
          key: Q,
          mods: ['cmd'],
          apps: { except: ['com.example.term'] },
        },
      ],
    });
    const done = play(rules, [
      { type: 'down', key: Q, mods: ['cmd', 'shift'], chars: 'q', app },
      {
        type: 'down',
        key: Q,
        mods: ['cmd'],
        chars: 'q',
        app: 'com.example.term',
      },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass'],
    );
  });

  it('Fn is matched only where the rule names it', () => {
    const plain = rulesOf({ swallow: [{ id: 's', key: 122 }] });
    assert.equal(
      play(plain, [{ type: 'down', key: 122, mods: ['fn'], app }])[0].action,
      'drop',
    );
    const withFn = rulesOf({ swallow: [{ id: 's', key: 122, mods: ['fn'] }] });
    assert.equal(
      play(withFn, [{ type: 'down', key: 122, mods: [], app }])[0].action,
      'pass',
    );
  });

  it('a changed key comes up changed, even if the rules change meanwhile', () => {
    const rules = rulesOf({
      remaps: [
        {
          id: 'cut',
          from: { key: X, mods: ['cmd'] },
          to: { key: C, mods: ['cmd'] },
        },
      ],
    });
    const done = play(rules, [
      { type: 'down', key: X, mods: ['cmd'], chars: 'x', app },
      { type: 'rules', rules: rulesOf({}) },
      { type: 'up', key: X, mods: ['cmd'], app },
      { type: 'down', key: X, mods: ['cmd'], chars: 'x', app },
    ]);
    assert.deepEqual(done[0], {
      action: 'change',
      key: C,
      mods: ['cmd'],
      matches: [],
      typed: '',
    });
    assert.equal(done[2].action, 'change');
    assert.equal(done[2].key, C);
    assert.equal(done[3].action, 'pass');
  });

  it('a change keeps the other modifiers held', () => {
    const rules = rulesOf({
      remaps: [
        { id: 'r', from: { key: 96, mods: [] }, to: { key: 36, mods: [] } },
      ],
    });
    const [done] = play(rules, [
      { type: 'down', key: 96, mods: ['shift'], app },
    ]);
    // Shift held isn't what the rule asked for, so nothing changes.
    assert.equal(done.action, 'pass');
    const loose = rulesOf({
      remaps: [
        {
          id: 'r',
          from: { key: 96, mods: [] },
          to: { key: 36, mods: ['cmd'] },
        },
      ],
    });
    const [changed] = play(loose, [
      { type: 'down', key: 96, mods: ['fn'], app },
    ]);
    assert.deepEqual(changed.mods, ['cmd', 'fn']);
  });

  it('a watched key goes through, and is said going down, then up if asked', () => {
    const rules = rulesOf({
      keys: [
        { id: 'tab', key: 48, mods: ['opt'], up: true },
        { id: 'only-down', key: 48, mods: ['opt'] },
      ],
    });
    const done = play(rules, [
      { type: 'down', key: 48, mods: ['opt'], chars: '\t', app },
      { type: 'down', key: 48, mods: ['opt'], chars: '\t', repeat: true, app },
      { type: 'up', key: 48, mods: [], app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'tab'],
      ['down', 'only-down'],
      ['up', 'tab'],
    ]);
  });

  it('a key is watched as the app will see it, after a change', () => {
    const rules = rulesOf({
      remaps: [
        {
          id: 'r',
          from: { key: X, mods: ['cmd'] },
          to: { key: C, mods: ['cmd'] },
        },
      ],
      keys: [{ id: 'copy', key: C, mods: ['cmd'] }],
    });
    assert.deepEqual(
      matches(play(rules, [{ type: 'down', key: X, mods: ['cmd'], app }])),
      [['down', 'copy']],
    );
  });
});
