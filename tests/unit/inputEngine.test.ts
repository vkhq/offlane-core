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
import { splitScrollRules } from '../../shared/tweaks/splitScroll';

interface Binding {
  parse(rules: string): string | null;
  run(rules: string, events: string): string;
}

/** What a mouse match carries: where the pointer was, or how much was
 *  scrolled and from what. */
type Extra =
  | { x: number; y: number }
  | { dx: number; dy: number; continuous: boolean; device: string }
  | { ended: string };

type Matched = [kind: string, id: string] | [kind: string, id: string, Extra];

interface Done {
  action?: 'pass' | 'drop' | 'change';
  key?: number;
  mods?: string[];
  flip?: ('x' | 'y')[];
  press?: { key: number; mods: string[] } | 'caps-lock';
  matches?: Matched[];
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
  | {
      type: 'mouse-down' | 'mouse-up' | 'drag';
      button: number;
      mods?: string[];
      x?: number;
      y?: number;
      at?: number;
      app?: string;
    }
  | {
      type: 'scroll';
      dx?: number;
      dy?: number;
      continuous?: boolean;
      device?: number;
      mods?: string[];
      at?: number;
      app?: string;
    }
  | {
      type: 'media';
      key: number;
      up?: boolean;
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

function matches(done: Done[]): Matched[] {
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
    // Each says which delimiter ended it, to be typed again after.
    assert.deepEqual(matches(play(rules, typing('addr '))), [
      ['expand', 'addr', { ended: ' ' }],
    ]);
    assert.deepEqual(matches(play(rules, typing('addr\t'))), [
      ['expand', 'addr', { ended: '\t' }],
    ]);
    assert.deepEqual(matches(play(rules, typing('addr.'))), []);
  });

  it('with a delimiter, still only at the start of a word', () => {
    const rules = triggers(' \r');
    assert.deepEqual(matches(play(rules, typing('xaddr '))), []);
    assert.deepEqual(matches(play(rules, typing('my addr\r'))), [
      ['expand', 'addr', { ended: '\r' }],
    ]);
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

describe('media keys', () => {
  const app = 'com.example.notes';
  // The numbers macOS gives the media keys in its system-defined events.
  const PLAY = 16;
  const NEXT = 17;
  // The Y key's virtual key code, which is the same number as the play key.
  const Y = 16;

  it('reads media rules, and refuses what the checker would refuse', () => {
    assert.equal(
      binding!.parse(
        rulesOf({
          swallow: [
            { id: 'a/play', media: 'play' },
            { id: 'a/next', media: 'next', apps: { only: ['x.y'] } },
          ],
        }),
      ),
      null,
    );
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    for (const swallow of [
      [{ id: 'm', media: 'eject' }],
      [{ id: 'm', media: 16 }],
      [{ id: 'm', media: 'play', key: 16 }],
      [{ id: 'm', media: 'play', mods: ['cmd'] }],
      [{ media: 'play' }],
      [
        { id: 'm', media: 'play' },
        { id: 'm', media: 'next' },
      ],
    ]) {
      assert.notEqual(
        binding!.parse(JSON.stringify({ ...good, swallow })),
        null,
        JSON.stringify(swallow),
      );
    }
  });

  it('a swallowed media key never goes on, and is said going down and up', () => {
    const rules = rulesOf({ swallow: [{ id: 'guard', media: 'play' }] });
    const done = play(rules, [
      { type: 'media', key: PLAY, app },
      { type: 'media', key: PLAY, repeat: true, app },
      { type: 'media', key: PLAY, up: true, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'guard'],
      ['up', 'guard'],
    ]);
  });

  it('other media keys, and apps it is left out of, go through', () => {
    const rules = rulesOf({
      swallow: [
        { id: 'guard', media: 'play', apps: { except: ['com.example.dj'] } },
      ],
    });
    const done = play(rules, [
      { type: 'media', key: NEXT, app },
      { type: 'media', key: NEXT, up: true, app },
      { type: 'media', key: PLAY, app: 'com.example.dj' },
      { type: 'media', key: PLAY, up: true, app: 'com.example.dj' },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass', 'pass'],
    );
    assert.deepEqual(matches(done), []);
  });

  it('with no rules, every media key goes through', () => {
    const done = play(rulesOf({}), [
      { type: 'media', key: PLAY, app },
      { type: 'media', key: PLAY, up: true, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass'],
    );
  });

  it('a media rule never takes the key with the same number, nor the other way round', () => {
    const media = rulesOf({ swallow: [{ id: 'guard', media: 'play' }] });
    const typed = play(media, [
      { type: 'down', key: Y, chars: 'y', app },
      { type: 'up', key: Y, app },
    ]);
    assert.deepEqual(
      typed.map((d) => d.action),
      ['pass', 'pass'],
    );
    assert.equal(typed[1].typed, 'y');
    const key = rulesOf({ swallow: [{ id: 'y', key: Y }] });
    assert.deepEqual(
      play(key, [
        { type: 'media', key: PLAY, app },
        { type: 'media', key: PLAY, up: true, app },
      ]).map((d) => d.action),
      ['pass', 'pass'],
    );
  });

  it('a key held as the rules change goes up the way it went down', () => {
    const on = rulesOf({ swallow: [{ id: 'guard', media: 'play' }] });
    const off = rulesOf({});
    // Swallowed going down, then the rule is taken away: its release is
    // still kept, so nothing sees a release without its press.
    const held = play(on, [
      { type: 'media', key: PLAY, app },
      { type: 'rules', rules: off },
      { type: 'media', key: PLAY, up: true, app },
      { type: 'media', key: PLAY, app },
    ]);
    assert.deepEqual(
      held.map((d) => d.action),
      ['drop', undefined, 'drop', 'pass'],
    );
    // Gone through going down, then the rule comes: its release goes
    // through as well.
    const passed = play(off, [
      { type: 'media', key: PLAY, app },
      { type: 'rules', rules: on },
      { type: 'media', key: PLAY, up: true, app },
    ]);
    assert.deepEqual(
      passed.map((d) => d.action),
      ['pass', undefined, 'pass'],
    );
  });

  it('Secure Input doesn’t stop a media key being swallowed', () => {
    const rules = rulesOf({ swallow: [{ id: 'guard', media: 'play' }] });
    const done = play(rules, [
      { type: 'secure', on: true },
      { type: 'media', key: PLAY, app },
    ]);
    assert.equal(done[1].action, 'drop');
  });
});

describe('reading mouse and scroll rules', () => {
  const mouse = (buttons: unknown[], drags: unknown[] = []) =>
    ({
      mouse: { buttons, drags },
    }) as Partial<InputRules>;

  it('takes what the checker lets through', () => {
    assert.equal(
      binding!.parse(
        rulesOf({
          ...mouse(
            [
              { id: 'b', button: 2, mods: ['opt'], up: true },
              { id: 'back', button: 3, drop: true, apps: { only: ['x.y'] } },
              { id: 'l', button: 0, mods: ['cmd'], drop: true },
            ],
            [{ id: 'd', button: 0, ms: 16 }],
          ),
          scroll: {
            rules: [
              { id: 'w', continuous: false, change: 'invert' },
              { id: 's', continuous: true, mods: ['shift'], ms: 8 },
              { id: 'x', change: 'invert-x' },
              { id: 'y', change: 'invert-y' },
              { id: 'z', change: 'drop', apps: { except: ['x.y'] } },
            ],
          },
        }),
      ),
      null,
    );
  });

  it('refuses what the checker would refuse', () => {
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    const scroll = (rule: unknown) => ({ ...good, scroll: { rules: [rule] } });
    const bad: unknown[] = [
      { ...good, mouse: {} },
      { ...good, mouse: { buttons: [], drags: [], extra: [] } },
      { ...good, scroll: {} },
      { ...good, scroll: { rules: [], extra: [] } },
      { ...good, ...mouse([{ id: 'b', button: 32 }]) },
      { ...good, ...mouse([{ id: 'b', button: -1 }]) },
      { ...good, ...mouse([{ id: 'b', button: 1.5 }]) },
      { ...good, ...mouse([{ id: 'b', button: 2, up: 1 }]) },
      { ...good, ...mouse([{ id: 'l', button: 0, drop: true }]) },
      { ...good, ...mouse([{ id: 'l', button: 0, drop: true, mods: ['fn'] }]) },
      { ...good, ...mouse([], [{ id: 'd', button: 0, ms: 7 }]) },
      { ...good, ...mouse([], [{ id: 'd', button: 0, ms: 1001 }]) },
      {
        ...good,
        ...mouse([{ id: 'same', button: 2 }], [{ id: 'same', button: 2 }]),
      },
      scroll({ id: 's', change: 'reverse' }),
      scroll({ id: 's', change: 'drop', ms: 100 }),
      scroll({ id: 's', continuous: 1 }),
      scroll({ id: 's', ms: 5000 }),
    ];
    for (const rules of bad) {
      const text = JSON.stringify(rules);
      assert.notEqual(binding!.parse(text), null, text);
      assert.equal(checkInputRules(rules).ok, false, text);
    }
  });
});

describe('mouse buttons', () => {
  const app = 'com.example.notes';
  const MIDDLE = 2;
  const BACK = 3;
  const press = (
    button: number,
    at: number,
    more: { mods?: string[]; app?: string; x?: number; y?: number } = {},
  ): Event[] => [
    { type: 'mouse-down', button, at, x: 10, y: 20, app, ...more },
    { type: 'mouse-up', button, at: at + 50, x: 15, y: 25, app, ...more },
  ];

  it('a watched button goes through, said going down where it was, then up if asked', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [
          { id: 'middle', button: MIDDLE, up: true },
          { id: 'only-down', button: MIDDLE },
        ],
        drags: [],
      },
    });
    const done = play(rules, press(MIDDLE, 0));
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'middle', { x: 10, y: 20 }],
      ['down', 'only-down', { x: 10, y: 20 }],
      ['up', 'middle', { x: 15, y: 25 }],
    ]);
  });

  it('a dropped button never reaches the app: press, drags and release', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [
          { id: 'back', button: BACK, drop: true },
          // Watching the same button sees nothing of a dropped press.
          { id: 'watch', button: BACK, up: true },
        ],
        drags: [],
      },
    });
    const done = play(rules, [
      { type: 'mouse-down', button: BACK, x: 1, y: 2, app },
      { type: 'drag', button: BACK, x: 3, y: 4, app },
      { type: 'mouse-up', button: BACK, x: 5, y: 6, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'back', { x: 1, y: 2 }],
      ['up', 'back', { x: 5, y: 6 }],
    ]);
  });

  it('a dropped button comes up dropped, even if the rules change meanwhile', () => {
    const rules = rulesOf({
      mouse: { buttons: [{ id: 'back', button: BACK, drop: true }], drags: [] },
    });
    const done = play(rules, [
      { type: 'mouse-down', button: BACK, app },
      { type: 'rules', rules: rulesOf({}) },
      { type: 'mouse-up', button: BACK, app },
      ...press(BACK, 100),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', undefined, 'drop', 'pass', 'pass'],
    );
  });

  it('a button pressed before a rule to drop it comes up as it went down', () => {
    const drop = rulesOf({
      mouse: { buttons: [{ id: 'back', button: BACK, drop: true }], drags: [] },
    });
    const done = play(rulesOf({}), [
      { type: 'mouse-down', button: BACK, app },
      { type: 'rules', rules: drop },
      { type: 'mouse-up', button: BACK, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', undefined, 'pass'],
    );
    assert.deepEqual(matches(done), []);
  });

  it('other buttons, other modifiers and apps left out go through', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [
          {
            id: 'back',
            button: BACK,
            mods: ['opt'],
            drop: true,
            apps: { except: ['com.example.game'] },
          },
        ],
        drags: [],
      },
    });
    const done = play(rules, [
      ...press(BACK + 1, 0, { mods: ['opt'] }),
      ...press(BACK, 100),
      ...press(BACK, 200, { mods: ['opt', 'shift'] }),
      ...press(BACK, 300, { mods: ['opt'], app: 'com.example.game' }),
      // Fn is matched only where the rule names it.
      ...press(BACK, 400, { mods: ['opt', 'fn'] }),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      [
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'drop',
        'drop',
      ],
    );
  });

  it('the left button is dropped only with its modifier, and plain clicks pass', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [{ id: 'l', button: 0, mods: ['cmd'], drop: true }],
        drags: [],
      },
    });
    const done = play(rules, [
      ...press(0, 0),
      ...press(0, 100, { mods: ['cmd'] }),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'drop', 'drop'],
    );
  });

  it('a press forgets what was typed and spoils a double tap', () => {
    const rules = rulesOf({
      keys: [{ id: 'opt', double: 'opt', ms: 300 }],
      expansions: { triggers: [{ id: 'addr', text: 'addr' }], delimiter: null },
    });
    const typed = play(rules, [
      ...typing('ad'),
      { type: 'mouse-down', button: 1, app: 'com.example.notes' },
      ...typing('dr'),
    ]);
    assert.deepEqual(matches(typed), []);
    const tapped = play(rules, [
      { type: 'flags', key: 58, mods: ['opt'], at: 0 },
      { type: 'flags', key: 58, mods: [], at: 50 },
      { type: 'mouse-down', button: 0, at: 60 },
      { type: 'flags', key: 58, mods: ['opt'], at: 100 },
    ]);
    assert.deepEqual(matches(tapped), []);
  });
});

describe('drags', () => {
  const app = 'com.example.notes';
  const drag = (at: number, x: number, more: Partial<Event> = {}): Event =>
    ({ type: 'drag', button: 0, at, x, y: 0, app, ...more }) as Event;

  it('said at most once every so often, with where the pointer is then', () => {
    const rules = rulesOf({
      mouse: { buttons: [], drags: [{ id: 'move', button: 0, ms: 50 }] },
    });
    const done = play(rules, [
      { type: 'mouse-down', button: 0, at: 0, app },
      drag(10, 1),
      drag(30, 2),
      drag(59, 3),
      drag(60, 4),
      drag(200, 5),
      { type: 'mouse-up', button: 0, at: 210, app },
      // A new press says the first drag at once.
      { type: 'mouse-down', button: 0, at: 220, app },
      drag(230, 6),
    ]);
    assert.ok(done.every((d) => d.action === 'pass'));
    assert.deepEqual(matches(done), [
      ['drag', 'move', { x: 1, y: 0 }],
      ['drag', 'move', { x: 4, y: 0 }],
      ['drag', 'move', { x: 5, y: 0 }],
      ['drag', 'move', { x: 6, y: 0 }],
    ]);
  });

  it('every 50 ms when the rule doesn’t say', () => {
    const rules = rulesOf({
      mouse: { buttons: [], drags: [{ id: 'move', button: 0 }] },
    });
    const done = play(rules, [drag(0, 1), drag(49, 2), drag(50, 3)]);
    assert.equal(matches(done).length, 2);
  });

  it('only for its button, its modifiers and its apps', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [],
        drags: [{ id: 'move', button: 0, apps: { only: [app] } }],
      },
    });
    const done = play(rules, [
      drag(0, 1, { button: 1 } as Partial<Event>),
      // Holding ⌘ while dragging isn't what the rule asked for.
      drag(100, 2, { mods: ['cmd'] }),
      drag(200, 3, { app: 'com.example.mail' }),
      drag(300, 4),
    ]);
    assert.deepEqual(matches(done), [['drag', 'move', { x: 4, y: 0 }]]);
  });

  it('the drags of a dropped button are dropped, but still said', () => {
    const rules = rulesOf({
      mouse: {
        buttons: [{ id: 'mid', button: 2, drop: true }],
        drags: [{ id: 'move', button: 2 }],
      },
    });
    const done = play(rules, [
      { type: 'mouse-down', button: 2, at: 0, app },
      drag(10, 1, { button: 2 } as Partial<Event>),
      { type: 'mouse-up', button: 2, at: 20, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop'],
    );
    assert.deepEqual(
      matches(done).map((m) => m[0]),
      ['down', 'drag', 'up'],
    );
  });
});

describe('scrolling', () => {
  const app = 'com.example.notes';
  const wheel = (at: number, dy: number, more: Partial<Event> = {}): Event =>
    ({
      type: 'scroll',
      dx: 0,
      dy,
      continuous: false,
      device: 42,
      at,
      app,
      ...more,
    }) as Event;
  const pad = (at: number, dx: number, dy: number): Event => ({
    type: 'scroll',
    dx,
    dy,
    continuous: true,
    device: 4294969871,
    at,
    app,
  });

  it('watched: what was scrolled is summed and said at most once every so often, with its device', () => {
    const rules = rulesOf({ scroll: { rules: [{ id: 's', ms: 100 }] } });
    const done = play(rules, [
      wheel(0, 10),
      wheel(30, 10),
      wheel(60, 10),
      wheel(100, 5),
      wheel(150, -2),
    ]);
    assert.ok(done.every((d) => d.action === 'pass'));
    assert.deepEqual(matches(done), [
      ['scroll', 's', { dx: 0, dy: 10, continuous: false, device: '42' }],
      ['scroll', 's', { dx: 0, dy: 25, continuous: false, device: '42' }],
    ]);
  });

  it('a trackpad is told apart from a notched wheel, and an unknown device has no id', () => {
    const rules = rulesOf({
      scroll: {
        rules: [
          { id: 'wheel', continuous: false, ms: 8 },
          { id: 'pad', continuous: true, ms: 8 },
          { id: 'any', ms: 8 },
        ],
      },
    });
    const done = play(rules, [
      pad(0, 3, -4),
      wheel(100, 10, { device: 0 } as Partial<Event>),
    ]);
    assert.deepEqual(matches(done), [
      [
        'scroll',
        'pad',
        { dx: 3, dy: -4, continuous: true, device: '4294969871' },
      ],
      [
        'scroll',
        'any',
        { dx: 3, dy: -4, continuous: true, device: '4294969871' },
      ],
      ['scroll', 'wheel', { dx: 0, dy: 10, continuous: false, device: '' }],
      ['scroll', 'any', { dx: 0, dy: 10, continuous: false, device: '' }],
    ]);
  });

  it('what another device scrolled isn’t added to this one’s', () => {
    const rules = rulesOf({ scroll: { rules: [{ id: 's', ms: 100 }] } });
    const done = play(rules, [
      wheel(0, 1),
      wheel(10, 7),
      pad(20, 0, 2),
      pad(200, 0, 3),
    ]);
    assert.deepEqual(matches(done), [
      ['scroll', 's', { dx: 0, dy: 1, continuous: false, device: '42' }],
      ['scroll', 's', { dx: 0, dy: 5, continuous: true, device: '4294969871' }],
    ]);
  });

  it('only the wheel is turned round, on both axes, and the trackpad never', () => {
    const rules = rulesOf({
      scroll: { rules: [{ id: 'flip', continuous: false, change: 'invert' }] },
    });
    const done = play(rules, [
      wheel(0, 10, { dx: 3 } as Partial<Event>),
      pad(10, 3, 10),
    ]);
    assert.deepEqual(done[0], {
      action: 'change',
      flip: ['x', 'y'],
      matches: [],
      typed: '',
    });
    assert.equal(done[1].action, 'pass');
  });

  it('Split Scroll Direction’s rules turn every wheel scroll round, with any modifiers, and never the trackpad’s', () => {
    const rules = rulesOf({ scroll: { rules: splitScrollRules() } });
    const held = [[], ['shift'], ['cmd'], ['ctrl', 'opt'], ['fn']];
    const done = play(rules, [
      ...held.map((mods, i) =>
        wheel(i * 10, 10, { dx: 3, mods } as Partial<Event>),
      ),
      ...held.map(
        (mods, i): Event => ({ ...pad(100 + i * 10, 3, 10), mods }) as Event,
      ),
    ]);
    for (const [i, d] of done.entries()) {
      if (i < held.length) {
        assert.equal(d.action, 'change', `wheel ${i}`);
        assert.deepEqual(d.flip, ['x', 'y'], `wheel ${i}`);
      } else {
        assert.equal(d.action, 'pass', `trackpad ${i}`);
      }
    }
  });

  it('one axis alone, or dropped', () => {
    const one = (change: string) =>
      play(rulesOf({ scroll: { rules: [{ id: 'c', change } as never] } }), [
        wheel(0, 10),
      ])[0];
    assert.deepEqual(one('invert-x').flip, ['x']);
    assert.deepEqual(one('invert-y').flip, ['y']);
    assert.equal(one('drop').action, 'drop');
    assert.equal(one('drop').flip, undefined);
  });

  it('the first rule to change it wins, and watching sees it as the app does', () => {
    const rules = rulesOf({
      scroll: {
        rules: [
          { id: 'flip', continuous: false, change: 'invert-y' },
          { id: 'drop', change: 'drop' },
          { id: 'watch', ms: 8 },
        ],
      },
    });
    const done = play(rules, [wheel(0, 10), pad(100, 1, 2)]);
    assert.deepEqual(done[0].flip, ['y']);
    assert.deepEqual(matches([done[0]]), [
      ['scroll', 'watch', { dx: 0, dy: -10, continuous: false, device: '42' }],
    ]);
    // The trackpad's scrolling is dropped, so nothing of it is watched.
    assert.equal(done[1].action, 'drop');
    assert.deepEqual(done[1].matches, []);
  });

  it('only with its modifiers, and in its apps', () => {
    const rules = rulesOf({
      scroll: {
        rules: [
          {
            id: 'flip',
            mods: ['shift'],
            change: 'invert',
            apps: { only: [app] },
          },
        ],
      },
    });
    const done = play(rules, [
      wheel(0, 10),
      wheel(10, 10, { mods: ['shift', 'cmd'] } as Partial<Event>),
      wheel(20, 10, {
        mods: ['shift'],
        app: 'com.example.mail',
      } as Partial<Event>),
      wheel(30, 10, { mods: ['shift'] } as Partial<Event>),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass', 'change'],
    );
  });

  it('scrolling doesn’t forget what was typed', () => {
    const rules = rulesOf({
      expansions: { triggers: [{ id: 'addr', text: 'addr' }], delimiter: null },
    });
    const done = play(rules, [...typing('ad'), wheel(0, 10), ...typing('dr')]);
    assert.deepEqual(matches(done), [['expand', 'addr']]);
  });
});

describe('a key held for modifiers', () => {
  const F18 = 79;
  const ESCAPE = 53;
  const combo = (extra: Record<string, unknown> = {}) =>
    rulesOf({
      remaps: [
        {
          id: 'combo/hold',
          hold: F18,
          mods: ['ctrl', 'opt', 'cmd'],
          alone: { key: ESCAPE },
          ms: 250,
          ...extra,
        },
      ],
    });

  it('is read, and refused where the checker refuses it', () => {
    assert.equal(binding!.parse(combo()), null);
    assert.equal(binding!.parse(combo({ alone: 'caps-lock' })), null);
    const good = JSON.parse(combo()) as {
      remaps: Record<string, unknown>[];
    } & Record<string, unknown>;
    const rule = good.remaps[0];
    const bad: unknown[] = [
      { ...good, remaps: [{ ...rule, hold: 57 }] },
      { ...good, remaps: [{ ...rule, mods: [] }] },
      { ...good, remaps: [{ ...rule, mods: ['fn'] }] },
      { ...good, remaps: [{ ...rule, ms: 50 }] },
      { ...good, remaps: [{ ...rule, ms: 5000 }] },
      { ...good, remaps: [{ ...rule, alone: { key: 1, extra: 1 } }] },
      { ...good, remaps: [{ ...rule, alone: { key: 56 } }] },
      { ...good, remaps: [{ ...rule, alone: 'shift-lock' }] },
      { ...good, remaps: [{ ...rule, apps: { only: ['x.y'] } }] },
      { ...good, remaps: [rule, { ...rule, id: 'combo/two', hold: 80 }] },
      {
        ...good,
        remaps: [rule, { id: 'r', from: { key: F18 }, to: { key: 1 } }],
      },
      { ...good, swallow: [{ id: 's', key: F18, mods: ['shift'] }] },
    ];
    for (const rules of bad) {
      const text = JSON.stringify(rules);
      assert.notEqual(binding!.parse(text), null, text);
      assert.equal(checkInputRules(rules).ok, false, text);
    }
  });

  it('adds its modifiers to the keys pressed while it is held, and never reaches the app', () => {
    const done = play(combo(), [
      { type: 'down', key: F18, at: 0 },
      { type: 'down', key: F18, repeat: true, at: 30 },
      { type: 'down', key: 40, chars: 'k', at: 50 },
      { type: 'up', key: 40, at: 80 },
      { type: 'down', key: 40, mods: ['shift'], chars: 'K', at: 90 },
      { type: 'up', key: F18, at: 120 },
      { type: 'down', key: 40, chars: 'k', at: 200 },
    ]);
    assert.deepEqual(
      done.map((d) => [d.action, d.mods, d.press]),
      [
        ['drop', undefined, undefined],
        ['drop', undefined, undefined],
        ['change', ['cmd', 'ctrl', 'opt'], undefined],
        ['change', ['cmd', 'ctrl', 'opt'], undefined],
        ['change', ['cmd', 'ctrl', 'opt', 'shift'], undefined],
        // Something was pressed while it was held: nothing alone.
        ['drop', undefined, undefined],
        ['pass', undefined, undefined],
      ],
    );
  });

  it('pressed and let go of quickly, alone, does what it does alone', () => {
    const tapped = play(combo(), [
      { type: 'down', key: F18, at: 0 },
      { type: 'up', key: F18, at: 120 },
    ]);
    assert.deepEqual(tapped[1], {
      action: 'drop',
      press: { key: ESCAPE, mods: [] },
      matches: [],
      typed: '',
    });
    const caps = play(combo({ alone: 'caps-lock' }), [
      { type: 'down', key: F18, at: 0 },
      { type: 'up', key: F18, at: 100 },
    ]);
    assert.equal(caps[1]?.press, 'caps-lock');
    // Without anything to do alone, a tap does nothing.
    const quiet = play(combo({ alone: undefined }), [
      { type: 'down', key: F18, at: 0 },
      { type: 'up', key: F18, at: 100 },
    ]);
    assert.deepEqual(
      quiet.map((d) => [d.action, d.press]),
      [
        ['drop', undefined],
        ['drop', undefined],
      ],
    );
  });

  it('held too long, or with a modifier or a click meanwhile, does nothing alone', () => {
    const cases: Event[][] = [
      [
        { type: 'down', key: F18, at: 0 },
        { type: 'up', key: F18, at: 251 },
      ],
      [
        { type: 'down', key: F18, at: 0 },
        { type: 'flags', key: 56, mods: ['shift'], at: 20 },
        { type: 'flags', key: 56, at: 40 },
        { type: 'up', key: F18, at: 60 },
      ],
      [
        { type: 'down', key: F18, at: 0 },
        { type: 'pointer' },
        { type: 'up', key: F18, at: 60 },
      ],
    ];
    for (const events of cases) {
      const done = play(combo(), events);
      assert.equal(done.at(-1)?.action, 'drop');
      assert.equal(done.at(-1)?.press, undefined, JSON.stringify(events));
    }
  });

  it('held when its rule goes, still comes up as it went down', () => {
    const done = play(combo(), [
      { type: 'down', key: F18, at: 0 },
      { type: 'rules', rules: rulesOf({}) },
      { type: 'up', key: F18, at: 100 },
      { type: 'up', key: F18, at: 200 },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', undefined, 'drop', 'pass'],
    );
    assert.deepEqual(done[2]?.press, { key: ESCAPE, mods: [] });
  });

  it('a key held for modifiers is matched by rules made for them', () => {
    const rules = rulesOf({
      keys: [{ id: 'hk/k', key: 40, mods: ['ctrl', 'opt', 'cmd'] }],
      remaps: [
        {
          id: 'combo/hold',
          hold: F18,
          mods: ['ctrl', 'opt', 'cmd'],
          ms: 250,
        },
      ],
    });
    const done = play(rules, [
      { type: 'down', key: F18, at: 0 },
      { type: 'down', key: 40, chars: 'k', at: 50 },
    ]);
    assert.deepEqual(done[1]?.matches, [['down', 'hk/k']]);
  });

  it('what is typed while it is held isn’t kept as typing', () => {
    const rules = rulesOf({
      remaps: [
        { id: 'combo/hold', hold: F18, mods: ['ctrl', 'opt', 'cmd'], ms: 250 },
      ],
      expansions: { triggers: [{ id: 't', text: 'ab' }], delimiter: null },
    });
    const done = play(rules, [
      { type: 'down', key: 0, chars: 'a', at: 0 },
      { type: 'down', key: F18, at: 10 },
      { type: 'down', key: 11, chars: 'b', at: 20 },
      { type: 'up', key: F18, at: 30 },
      { type: 'down', key: 11, chars: 'b', at: 40 },
    ]);
    assert.deepEqual(matches(done), []);
  });
});
