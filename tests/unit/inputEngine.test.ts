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
import {
  buttonMapperPart,
  readButtonMap,
} from '../../shared/tweaks/buttonMapper';
import { BUTTON_MAPPER } from '../../shared/tweaks/catalog';
import { optionsOf } from '../../shared/tweaks/decide';
import { dockIconRule } from '../../shared/tweaks/dockClick';
import { greenButtonRule } from '../../shared/tweaks/fillScreen';
import {
  GLIDE_MS_CHOICES,
  GLIDE_POINTS_PER_LINE,
  scrollShapingRules,
} from '../../shared/tweaks/scrollShaping';
import { splitScrollRules } from '../../shared/tweaks/splitScroll';

interface Binding {
  parse(rules: string): string | null;
  run(rules: string, events: string): string;
  catchesFullScreen(facts: string): boolean;
  hidesFrontApp(facts: string): boolean;
}

/** What a mouse match carries: where the pointer was, or how much was
 *  scrolled and from what. */
type Extra =
  | { x: number; y: number }
  | { dx: number; dy: number; continuous: boolean; device: string }
  | { ended: string }
  | { text: string; before: string };

type Matched = [kind: string, id: string] | [kind: string, id: string, Extra];

interface Done {
  action?: 'pass' | 'drop' | 'change';
  key?: number;
  mods?: string[];
  flip?: ('x' | 'y')[];
  /** A notch made even: the lines it moves on each axis. */
  lines?: { x: number; y: number };
  /** A smooth notch: a glide is under way in its place. */
  glide?: true;
  /** A frame of the glide: how far it moves, and whether more follow. */
  frame?: [dx: number, dy: number];
  more?: boolean;
  press?: { key: number; mods: string[] } | 'caps-lock';
  matches?: Matched[];
  typed?: string;
  /** How often the engine asked what was under a press. */
  looked?: number;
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
      /** What the pointer is on, as the tap would find it. */
      under?: 'full-screen-button' | 'front-app-dock-icon';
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
  /** The tap's timer asking for a frame of a glide. */
  | { type: 'frame'; at: number }
  | { type: 'secure'; on: boolean }
  | { type: 'rules'; rules: string; at?: number }
  | { type: 'stop' };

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
      scroll({ id: 's', extra: 1 }),
      scroll({ id: 'e', change: 'even', lines: 3 }),
      scroll({ id: 'e', continuous: true, change: 'even', lines: 3 }),
      scroll({ id: 'e', continuous: false, change: 'even' }),
      scroll({ id: 'e', continuous: false, change: 'even', lines: 0 }),
      scroll({ id: 'e', continuous: false, change: 'even', lines: 21 }),
      scroll({ id: 'e', continuous: false, change: 'even', lines: 1.5 }),
      scroll({ id: 'e', continuous: false, change: 'even', lines: '3' }),
      scroll({
        id: 'e',
        continuous: false,
        change: 'even',
        lines: 3,
        points: 9,
      }),
      scroll({ id: 'i', change: 'invert', lines: 3 }),
      scroll({ id: 'w', glideMs: 200 }),
      scroll({ id: 's', continuous: false, change: 'smooth', points: 60 }),
      scroll({ id: 's', continuous: false, change: 'smooth', glideMs: 200 }),
      ...[
        [0, 200],
        [401, 200],
        [60.5, 200],
        [60, 119],
        [60, 301],
      ].map(([points, glideMs]) =>
        scroll({
          id: 's',
          continuous: false,
          change: 'smooth',
          points,
          glideMs,
        }),
      ),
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

  it('Button Mapper’s rules keep the back and forward buttons from the app, but not with a modifier held, nor any other button', () => {
    const { buttons } = readButtonMap(optionsOf(BUTTON_MAPPER, undefined));
    const rules = rulesOf({
      mouse: { buttons: buttonMapperPart(buttons).buttons ?? [], drags: [] },
    });
    const done = play(rules, [
      ...press(BACK, 0),
      ...press(BACK + 1, 100),
      ...press(BACK, 200, { mods: ['cmd'] }),
      ...press(MIDDLE, 300),
      ...press(0, 400),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      [
        'drop',
        'drop',
        'drop',
        'drop',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
        'pass',
      ],
    );
    assert.deepEqual(
      matches(done).map(([kind, id]) => [kind, id]),
      [
        ['down', 'button-3'],
        ['up', 'button-3'],
        ['down', 'button-4'],
        ['up', 'button-4'],
      ],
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

describe('a press kept to the green button', () => {
  const app = 'com.example.notes';
  const green = rulesOf({
    mouse: { buttons: [{ ...greenButtonRule(), id: 'f/green' }], drags: [] },
  });
  const click = (
    more: {
      mods?: string[];
      under?: 'full-screen-button';
      button?: number;
    } = {},
  ): Event[] => [
    { type: 'mouse-down', button: 0, at: 0, x: 30, y: 35, app, ...more },
    { type: 'drag', button: more.button ?? 0, at: 20, x: 31, y: 35, app },
    {
      type: 'mouse-up',
      button: more.button ?? 0,
      at: 50,
      x: 31,
      y: 36,
      app,
    },
  ];

  it('is read, and refused without drop or with a target it doesn’t know', () => {
    assert.equal(binding!.parse(green), null);
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    for (const button of [
      { id: 'g', button: 0, target: 'full-screen-button' },
      { id: 'g', button: 0, drop: true, target: 'dock' },
      { id: 'g', button: 0, drop: true, target: true },
    ]) {
      const text = JSON.stringify({
        ...good,
        mouse: { buttons: [button], drags: [] },
      });
      assert.notEqual(binding!.parse(text), null, text);
    }
  });

  it('a plain click on the button never reaches the app, and is said with where', () => {
    const done = play(green, click({ under: 'full-screen-button' }));
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'f/green', { x: 30, y: 35 }],
      ['up', 'f/green', { x: 31, y: 36 }],
    ]);
    assert.equal(done[0].looked, 1);
  });

  it('a click anywhere else goes through, looked under once', () => {
    const done = play(green, click());
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass'],
    );
    assert.deepEqual(matches(done), []);
    assert.equal(done[0].looked, 1);
    // Its drags and release aren't looked under at all.
    assert.equal(done[1].looked, undefined);
    assert.equal(done[2].looked, undefined);
  });

  it('⌥-click on the button goes through, and nothing is looked for', () => {
    for (const mods of [['opt'], ['cmd'], ['shift'], ['ctrl', 'opt']]) {
      const done = play(green, click({ mods, under: 'full-screen-button' }));
      assert.deepEqual(
        done.map((d) => d.action),
        ['pass', 'pass', 'pass'],
        mods.join(),
      );
      assert.deepEqual(matches(done), []);
      assert.equal(done[0].looked, undefined);
    }
  });

  it('other buttons, and apps left out, are never looked under', () => {
    const right = play(green, [
      {
        type: 'mouse-down',
        button: 1,
        at: 0,
        x: 30,
        y: 35,
        app,
        under: 'full-screen-button',
      },
    ]);
    assert.deepEqual(right[0], { action: 'pass', matches: [], typed: '' });
    const only = rulesOf({
      mouse: {
        buttons: [
          { ...greenButtonRule(), id: 'f/green', apps: { except: [app] } },
        ],
        drags: [],
      },
    });
    const left = play(only, click({ under: 'full-screen-button' }));
    assert.equal(left[0].action, 'pass');
    assert.equal(left[0].looked, undefined);
  });

  it('a release kept goes the same way once the rule is gone', () => {
    const done = play(green, [
      {
        type: 'mouse-down',
        button: 0,
        at: 0,
        x: 30,
        y: 35,
        app,
        under: 'full-screen-button',
      },
      { type: 'rules', rules: rulesOf({}) },
      { type: 'mouse-up', button: 0, at: 50, x: 30, y: 35, app },
    ]);
    assert.equal(done[0].action, 'drop');
    assert.equal(done[2].action, 'drop');
  });

  it('two rules kept to the button look under the press only once', () => {
    const two = rulesOf({
      mouse: {
        buttons: [
          { ...greenButtonRule(), id: 'f/green', apps: { only: ['x.y'] } },
          { ...greenButtonRule(), id: 'g/green', apps: { only: [app] } },
        ],
        drags: [],
      },
    });
    const done = play(two, click({ under: 'full-screen-button' }));
    assert.equal(done[0].looked, 1);
    assert.deepEqual(
      matches(done).map(([kind, id]) => [kind, id]),
      [
        ['down', 'g/green'],
        ['up', 'g/green'],
      ],
    );
  });
});

describe('what is under a press', () => {
  const button = {
    role: 'AXButton',
    subrole: 'AXFullScreenButton',
    inWindow: true,
    windowSubrole: 'AXStandardWindow',
    fullScreen: false,
    sizable: true,
    movable: true,
  };
  const catches = (facts: object) =>
    binding!.catchesFullScreen(JSON.stringify(facts));

  it('the green button of an ordinary window is caught', () => {
    assert.equal(catches(button), true);
  });

  it('anything else is left alone', () => {
    const others: object[] = [
      { ...button, subrole: 'AXZoomButton' },
      { ...button, subrole: 'AXCloseButton' },
      { ...button, subrole: 'AXMinimizeButton' },
      { ...button, role: 'AXGroup' },
      { ...button, inWindow: false },
      { ...button, windowSubrole: 'AXDialog' },
      { ...button, windowSubrole: 'AXFloatingWindow' },
      { ...button, windowSubrole: '' },
      // In full screen, the button takes it out again.
      { ...button, fullScreen: true },
      // A window that couldn't be filled keeps its click.
      { ...button, sizable: false },
      { ...button, movable: false },
      {},
    ];
    for (const facts of others) {
      assert.equal(catches(facts), false, JSON.stringify(facts));
    }
  });
});

describe('a press kept to the front app’s Dock icon', () => {
  const app = 'com.example.notes';
  const dock = rulesOf({
    mouse: { buttons: [{ ...dockIconRule(), id: 'd/dock' }], drags: [] },
  });
  const click = (
    more: {
      mods?: string[];
      under?: 'full-screen-button' | 'front-app-dock-icon';
    } = {},
  ): Event[] => [
    { type: 'mouse-down', button: 0, at: 0, x: 700, y: 880, app, ...more },
    { type: 'mouse-up', button: 0, at: 80, x: 701, y: 880, app },
  ];

  it('is read', () => {
    assert.equal(binding!.parse(dock), null);
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    const text = JSON.stringify({
      ...good,
      mouse: {
        buttons: [{ id: 'd', button: 0, target: 'front-app-dock-icon' }],
        drags: [],
      },
    });
    // Without drop it is refused, as every target is.
    assert.notEqual(binding!.parse(text), null);
  });

  it('a plain click on the icon never reaches the Dock, and is said with where', () => {
    const done = play(dock, click({ under: 'front-app-dock-icon' }));
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop'],
    );
    assert.deepEqual(matches(done), [
      ['down', 'd/dock', { x: 700, y: 880 }],
      ['up', 'd/dock', { x: 701, y: 880 }],
    ]);
    assert.equal(done[0].looked, 1);
  });

  it('a click on any other icon, or anywhere else, goes through', () => {
    for (const under of [undefined, 'full-screen-button'] as const) {
      const done = play(dock, click({ under }));
      assert.deepEqual(
        done.map((d) => d.action),
        ['pass', 'pass'],
      );
      assert.deepEqual(matches(done), []);
    }
  });

  it('⌥-click on the icon goes through, and nothing is looked for', () => {
    for (const mods of [['opt'], ['cmd'], ['ctrl']]) {
      const done = play(dock, click({ mods, under: 'front-app-dock-icon' }));
      assert.equal(done[0].action, 'pass', mods.join());
      assert.equal(done[0].looked, undefined);
    }
  });

  it('beside the green button, each press goes to the rule it is on', () => {
    const both = rulesOf({
      mouse: {
        buttons: [
          { ...greenButtonRule(), id: 'f/green' },
          { ...dockIconRule(), id: 'd/dock' },
        ],
        drags: [],
      },
    });
    const onDock = play(both, click({ under: 'front-app-dock-icon' }));
    assert.deepEqual(
      matches(onDock).map(([kind, id]) => [kind, id]),
      [
        ['down', 'd/dock'],
        ['up', 'd/dock'],
      ],
    );
    // Each target is looked for once.
    assert.equal(onDock[0].looked, 2);
    const onGreen = play(both, click({ under: 'full-screen-button' }));
    assert.deepEqual(
      matches(onGreen).map(([kind, id]) => [kind, id]),
      [
        ['down', 'f/green'],
        ['up', 'f/green'],
      ],
    );
    const elsewhere = play(both, click());
    assert.deepEqual(
      elsewhere.map((d) => d.action),
      ['pass', 'pass'],
    );
  });
});

describe('what is under a press in the Dock', () => {
  const icon = {
    role: 'AXDockItem',
    subrole: 'AXApplicationDockItem',
    owner: 'com.apple.dock',
    item: 'com.apple.Safari',
    front: 'com.apple.Safari',
    frontWindows: 1,
  };
  const hides = (facts: object) =>
    binding!.hidesFrontApp(JSON.stringify(facts));

  it('the icon of the app in front, with a window on screen, is caught', () => {
    assert.equal(hides(icon), true);
    assert.equal(hides({ ...icon, frontWindows: 3 }), true);
    // Bundle ids are compared whatever their case.
    assert.equal(hides({ ...icon, item: 'com.apple.safari' }), true);
  });

  it('only the front app’s icon: clicks on other icons pass through', () => {
    const others: object[] = [
      { ...icon, item: 'com.apple.mail' },
      { ...icon, item: '' },
      { ...icon, front: '' },
      { ...icon, item: '', front: '' },
      // With no window to hide, the Dock opens one or brings one back.
      { ...icon, frontWindows: 0 },
      // The Trash, folders and minimised windows are other subroles.
      { ...icon, subrole: 'AXTrashDockItem' },
      { ...icon, subrole: 'AXFolderDockItem' },
      { ...icon, subrole: 'AXMinimizedWindowDockItem' },
      { ...icon, role: 'AXButton' },
      // Something like an icon, in any app but the Dock.
      { ...icon, owner: 'com.example.dock-like' },
      { ...icon, owner: '' },
      {},
    ];
    for (const facts of others) {
      assert.equal(hides(facts), false, JSON.stringify(facts));
    }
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

describe('scrolling shaped', () => {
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
  /** The tap's timer, from one time to another, every `every` ms. */
  const frames = (from: number, to: number, every = 8): Event[] => {
    const out: Event[] = [];
    for (let at = from; at <= to; at += every) out.push({ type: 'frame', at });
    return out;
  };
  /** What every frame moved, added up, and whether the last said more. */
  const glided = (done: Done[]) => {
    const all = done.filter((d) => d.frame);
    return {
      dx: all.reduce((sum, d) => sum + d.frame![0], 0),
      dy: all.reduce((sum, d) => sum + d.frame![1], 0),
      more: all.at(-1)?.more,
    };
  };
  const even = (lines: number) =>
    rulesOf({
      scroll: {
        rules: [
          { id: 'even', continuous: false, change: 'even', lines },
          { id: 'watch', ms: 8 },
        ],
      },
    });
  const smooth = (points: number, glideMs: number) =>
    rulesOf({
      scroll: {
        rules: [
          {
            id: 'smooth',
            continuous: false,
            change: 'smooth',
            points,
            glideMs,
          },
          { id: 'watch', ms: 8 },
        ],
      },
    });

  it('Even Steps: every notch moves the same lines, however far macOS took it', () => {
    const done = play(even(3), [
      wheel(0, 10),
      wheel(20, 40),
      wheel(40, 160),
      wheel(60, -7),
      wheel(80, 0.25),
      wheel(100, 0, { dx: -90 } as Partial<Event>),
    ]);
    assert.ok(done.every((d) => d.action === 'change'));
    assert.deepEqual(
      done.map((d) => d.lines),
      [
        { x: 0, y: 3 },
        { x: 0, y: 3 },
        { x: 0, y: 3 },
        { x: 0, y: -3 },
        { x: 0, y: 3 },
        { x: -3, y: 0 },
      ],
    );
    // Watching sees it as the app does.
    assert.deepEqual(matches(done.slice(2, 4)), [
      ['scroll', 'watch', { dx: 0, dy: 30, continuous: false, device: '42' }],
      ['scroll', 'watch', { dx: 0, dy: -30, continuous: false, device: '42' }],
    ]);
  });

  it('Smooth: a notch is kept from the app, and glides its distance in eased frames', () => {
    const done = play(smooth(60, 200), [wheel(0, 40), ...frames(0, 200)]);
    assert.equal(done[0].action, 'drop');
    assert.equal(done[0].glide, true);
    assert.deepEqual(matches([done[0]]), [
      ['scroll', 'watch', { dx: 0, dy: 60, continuous: false, device: '42' }],
    ]);
    const moved = done.slice(1).map((d) => d.frame![1]);
    assert.equal(
      moved.reduce((a, b) => a + b, 0),
      60,
    );
    // Eased out: the first frames move more than the last.
    assert.ok(moved[1] > moved.at(-2)!, moved.join(' '));
    assert.ok(moved.every((d) => d >= 0));
    assert.equal(done.at(-1)!.more, false);
    // Once it has ended, a frame moves nothing.
    const after = play(smooth(60, 200), [
      wheel(0, 40),
      ...frames(0, 200),
      { type: 'frame', at: 300 },
    ]);
    assert.deepEqual(after.at(-1), { frame: [0, 0], more: false });
  });

  it('the easing sums add up to the distance, for every glide time, however its frames come', () => {
    for (const glideMs of GLIDE_MS_CHOICES) {
      for (const points of [1, 7, 60, 200, 400]) {
        for (const every of [1, 7, 8, 17, 33, 90]) {
          // A late timer: the last frame comes well after the glide ends.
          const done = play(smooth(points, glideMs), [
            wheel(5, -1),
            ...frames(5, glideMs + 5 + every * 2, every),
          ]);
          const sum = glided(done);
          const what = `${points} points over ${glideMs} ms every ${every}`;
          assert.equal(sum.dy, -points, what);
          assert.equal(sum.dx, 0, what);
          assert.equal(sum.more, false, what);
        }
      }
      // Frames at uneven times, as a busy Mac gives them.
      const uneven = [0, 3, 30, 31, 80, 81, 82, 150, glideMs];
      const done = play(smooth(97, glideMs), [
        wheel(0, 0, { dx: 5 } as Partial<Event>),
        ...uneven.map((at): Event => ({ type: 'frame', at })),
      ]);
      assert.deepEqual(glided(done), { dx: 97, dy: 0, more: false });
    }
  });

  it('a notch while one glides adds to what is left, and one the other way leaves it', () => {
    const on = play(smooth(60, 200), [
      wheel(0, 10),
      ...frames(0, 96),
      wheel(100, 10),
      ...frames(104, 320),
    ]);
    assert.deepEqual(glided(on), { dx: 0, dy: 120, more: false });

    const back = play(smooth(60, 200), [
      wheel(0, 10),
      ...frames(0, 96),
      wheel(100, -10),
      ...frames(104, 320),
    ]);
    const before = glided(back.slice(0, 14)).dy;
    assert.ok(before > 0 && before < 60, String(before));
    // What was left of the first is let go: the second moves all its own.
    assert.deepEqual(glided(back), { dx: 0, dy: before - 60, more: false });
  });

  it('however fast the wheel turns, a glide never runs away', () => {
    const notches = Array.from({ length: 200 }, (_, i) => wheel(i, 1));
    const done = play(smooth(400, 300), [...notches, ...frames(200, 600)]);
    assert.equal(glided(done).dy, 4000);
  });

  it('trackpad events are never touched, in either style', () => {
    for (const style of ['even', 'smooth']) {
      const rules = rulesOf({
        scroll: { rules: scrollShapingRules({ style }) },
      });
      const mods = [[], ['shift'], ['cmd'], ['ctrl', 'opt']];
      const done = play(rules, [
        ...mods.map(
          (held, i): Event => ({ ...pad(i * 10, 3, -4), mods: held }) as Event,
        ),
        { type: 'frame', at: 100 },
      ]);
      for (const d of done.slice(0, mods.length)) {
        assert.deepEqual(d, { action: 'pass', matches: [], typed: '' }, style);
      }
      assert.deepEqual(done.at(-1), { frame: [0, 0], more: false }, style);
    }
  });

  it('Smooth glides only with nothing held: with a modifier, a notch is made even', () => {
    const rules = rulesOf({
      scroll: {
        rules: scrollShapingRules({
          style: 'smooth',
          lines: '4',
          glideMs: '160',
        }),
      },
    });
    const held = [['cmd'], ['shift'], ['ctrl', 'opt', 'shift'], ['fn']];
    const done = play(rules, [
      ...held.map((mods, i) => wheel(i, 10, { mods } as Partial<Event>)),
      ...frames(10, 200),
    ]);
    for (const i of [0, 1, 2]) {
      assert.equal(done[i].action, 'change', held[i].join('+'));
      assert.deepEqual(done[i].lines, { x: 0, y: 4 });
    }
    // Fn alone is as nothing held.
    assert.equal(done[3].action, 'drop');
    assert.equal(glided(done).dy, 4 * GLIDE_POINTS_PER_LINE);
  });

  it('a wheel turned round by Split Scroll Direction is shaped the way it then goes', () => {
    const both = (style: string) =>
      rulesOf({
        scroll: {
          rules: [
            ...splitScrollRules().map((rule) => ({
              ...rule,
              id: `split/${rule.id}`,
            })),
            ...scrollShapingRules({ style, lines: '2' }).map((rule) => ({
              ...rule,
              id: `shape/${rule.id}`,
            })),
          ],
        },
      });
    const evenDone = play(both('even'), [
      wheel(0, 10, { dx: -3 } as Partial<Event>),
    ]);
    assert.deepEqual(evenDone[0].lines, { x: 2, y: -2 });
    const smoothDone = play(both('smooth'), [wheel(0, 10), ...frames(0, 200)]);
    assert.equal(smoothDone[0].action, 'drop');
    assert.equal(glided(smoothDone).dy, -2 * GLIDE_POINTS_PER_LINE);
  });

  it('a wheel dropped by another rule isn’t shaped or glided', () => {
    const rules = rulesOf({
      scroll: {
        rules: [
          { id: 'drop', change: 'drop' },
          {
            id: 's',
            continuous: false,
            change: 'smooth',
            points: 60,
            glideMs: 200,
          },
        ],
      },
    });
    const done = play(rules, [wheel(0, 10), ...frames(0, 200)]);
    assert.equal(done[0].action, 'drop');
    assert.equal(done[0].glide, undefined);
    assert.deepEqual(glided(done), { dx: 0, dy: 0, more: false });
  });

  it('stopping the tap ends a glide under way', () => {
    const rules = smooth(60, 200);
    const done = play(rules, [
      wheel(0, 10),
      ...frames(0, 40),
      { type: 'stop' },
      { type: 'frame', at: 48 },
    ]);
    assert.deepEqual(done.at(-1), { frame: [0, 0], more: false });
  });

  it('a glide under way runs out after its rules are taken away, and nothing more glides', () => {
    const done = play(smooth(60, 200), [
      wheel(0, 10),
      ...frames(0, 40),
      { type: 'rules', rules: rulesOf({}), at: 44 },
      wheel(46, 10),
      ...frames(48, 240),
    ]);
    // The notch after the rules went reaches the app as it was.
    const late = done.findIndex((d) => d.action !== undefined && d !== done[0]);
    assert.deepEqual(done[late], { action: 'pass', matches: [], typed: '' });
    assert.deepEqual(glided(done), { dx: 0, dy: 60, more: false });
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

describe('chatter filters', () => {
  const app = 'com.example.notes';
  const E = 14;
  const keyRules = rulesOf({
    chatter: { keys: [{ id: 'keys', ms: 50 }], buttons: [] },
  });
  const buttonRules = rulesOf({
    chatter: { keys: [], buttons: [{ id: 'left', button: 0, ms: 80 }] },
  });
  const press = (key: number, at: number, repeat = false): Event => ({
    type: 'down',
    key,
    chars: 'e',
    at,
    app,
    ...(repeat && { repeat }),
  });
  const release = (key: number, at: number): Event => ({
    type: 'up',
    key,
    at,
    app,
  });
  const click = (
    type: 'mouse-down' | 'mouse-up' | 'drag',
    at: number,
    button = 0,
  ): Event => ({ type, button, at, x: 10, y: 20, app });

  it('reads filters, and refuses what the checker would refuse', () => {
    assert.equal(binding!.parse(keyRules), null);
    assert.equal(binding!.parse(buttonRules), null);
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    for (const chatter of [
      { keys: [{ id: 'k', ms: 29 }], buttons: [] },
      { keys: [{ id: 'k', ms: 151 }], buttons: [] },
      { keys: [{ id: 'k', ms: 50, key: 3 }], buttons: [] },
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
      { keys: [], buttons: [], other: [] },
    ]) {
      assert.notEqual(
        binding!.parse(JSON.stringify({ ...good, chatter })),
        null,
        JSON.stringify(chatter),
      );
    }
  });

  it('a key pressed again too soon after it came up is dropped, with its release', () => {
    // As a worn key does: one press, a bounce 20 ms after it comes up,
    // then a real press well after.
    const done = play(keyRules, [
      press(E, 0),
      release(E, 90),
      press(E, 110),
      release(E, 115),
      press(E, 400),
      release(E, 480),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'drop', 'drop', 'pass', 'pass'],
    );
    // Only what reached the app is kept as typed.
    assert.equal(done.at(-2)?.typed, 'ee');
  });

  it('typing at a person’s speed, and other keys, go through', () => {
    const A = 0;
    const done = play(keyRules, [
      press(E, 0),
      release(E, 40),
      press(A, 45),
      release(A, 70),
      // 50 ms after it came up is no longer too soon.
      press(E, 90),
      release(E, 120),
    ]);
    assert.ok(done.every((d) => d.action === 'pass'));
  });

  it('a key held down repeats, and a press dropped takes its repeats with it', () => {
    const done = play(keyRules, [
      press(E, 0),
      press(E, 500, true),
      press(E, 530, true),
      release(E, 540),
      press(E, 560),
      press(E, 1060, true),
      release(E, 1100),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass', 'pass', 'drop', 'drop', 'drop'],
    );
  });

  it('a press dropped comes up dropped, even if the filter has gone', () => {
    const done = play(keyRules, [
      press(E, 0),
      release(E, 10),
      press(E, 20),
      { type: 'rules', rules: rulesOf({}), at: 25 },
      release(E, 30),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'drop', undefined, 'drop'],
    );
  });

  it('only in its apps', () => {
    const rules = rulesOf({
      chatter: {
        keys: [{ id: 'keys', ms: 50, apps: { except: ['com.example.game'] } }],
        buttons: [],
      },
    });
    const game = 'com.example.game';
    const done = play(rules, [
      { type: 'down', key: E, at: 0, app: game },
      { type: 'up', key: E, at: 10, app: game },
      { type: 'down', key: E, at: 20, app: game },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'pass'],
    );
  });

  it('nothing is filtered or said without a filter', () => {
    const done = play(rulesOf({}), [
      press(E, 0),
      release(E, 10),
      press(E, 20),
      click('mouse-down', 0),
      click('mouse-up', 30),
      click('mouse-down', 40),
    ]);
    assert.ok(done.every((d) => d.action === 'pass'));
    assert.deepEqual(matches(done), []);
  });

  it('a click that comes out double drops its second press, drags and release', () => {
    const done = play(buttonRules, [
      click('mouse-down', 0),
      click('mouse-up', 70),
      click('mouse-down', 100),
      click('drag', 105),
      click('mouse-up', 110),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', 'pass', 'drop', 'drop', 'drop'],
    );
    assert.deepEqual(matches(done), []);
  });

  it('a real double click, and other buttons, go through', () => {
    const done = play(buttonRules, [
      click('mouse-down', 0),
      click('mouse-up', 60),
      // 80 ms after it came up is no longer too soon.
      click('mouse-down', 140),
      click('mouse-up', 200),
      click('mouse-down', 210, 1),
      click('mouse-up', 220, 1),
      click('mouse-down', 230, 1),
      click('mouse-up', 240, 1),
    ]);
    assert.ok(done.every((d) => d.action === 'pass'));
  });

  it('a click dropped doesn’t forget what was typed', () => {
    const rules = rulesOf({
      chatter: { keys: [], buttons: [{ id: 'left', button: 0, ms: 80 }] },
      expansions: { triggers: [{ id: 'addr', text: 'addr' }], delimiter: null },
    });
    const done = play(rules, [
      click('mouse-down', 0),
      click('mouse-up', 50),
      ...typing('ad'),
      click('mouse-down', 60),
      click('mouse-up', 65),
      ...typing('dr'),
    ]);
    assert.deepEqual(matches(done), [['expand', 'addr']]);
  });
});

describe('the key lock', () => {
  const app = 'com.example.notes';
  const A = 0;
  const CMD = 55;
  const PLAY = 16;
  const locked = rulesOf({ lock: { id: 'wipe/1', ms: 2000 } });
  const press = (key: number, at: number, repeat = false): Event => ({
    type: 'down',
    key,
    chars: 'a',
    at,
    app,
    ...(repeat && { repeat }),
  });
  const release = (key: number, at: number): Event => ({
    type: 'up',
    key,
    at,
    app,
  });

  it('reads a lock, and refuses what the checker would refuse', () => {
    assert.equal(binding!.parse(locked), null);
    const good = JSON.parse(rulesOf({})) as Record<string, unknown>;
    for (const lock of [
      { id: 'l', ms: 999 },
      { id: 'l', ms: 120_001 },
      { id: 'l' },
      { ms: 2000 },
      { id: 'l', ms: 2000, keys: [] },
      [],
    ]) {
      assert.notEqual(
        binding!.parse(JSON.stringify({ ...good, lock })),
        null,
        JSON.stringify(lock),
      );
    }
  });

  it('every key, modifier and media key is dropped, and the mouse still works', () => {
    const done = play(locked, [
      press(A, 10),
      press(A, 500, true),
      release(A, 520),
      { type: 'flags', key: CMD, mods: ['cmd'], at: 530, app },
      { type: 'flags', key: CMD, at: 540, app },
      { type: 'media', key: PLAY, at: 550, app },
      { type: 'media', key: PLAY, up: true, at: 560, app },
      { type: 'mouse-down', button: 0, at: 570, app },
      { type: 'mouse-up', button: 0, at: 580, app },
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['drop', 'drop', 'drop', 'drop', 'pass', 'drop', 'drop', 'pass', 'pass'],
    );
    assert.deepEqual(matches(done), []);
  });

  it('a key held as the lock began still comes up', () => {
    const done = play(rulesOf({}), [
      press(A, 0),
      { type: 'rules', rules: locked, at: 10 },
      press(A, 500, true),
      release(A, 520),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      ['pass', undefined, 'drop', 'pass'],
    );
  });

  it('it always ends at its time, even with the rule still there', () => {
    const done = play(rulesOf({}), [
      { type: 'rules', rules: locked, at: 1000 },
      press(A, 2999),
      release(A, 3005),
      press(A, 3010),
      release(A, 3020),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      [undefined, 'drop', 'drop', 'pass', 'pass'],
    );
  });

  it('pushed again, or after the tap starts again, it keeps its time', () => {
    const done = play(rulesOf({}), [
      { type: 'rules', rules: locked, at: 0 },
      { type: 'rules', rules: locked, at: 1500 },
      { type: 'stop' },
      { type: 'rules', rules: locked, at: 1800 },
      press(A, 2100),
      release(A, 2110),
    ]);
    assert.deepEqual(
      done.slice(-2).map((d) => d.action),
      ['pass', 'pass'],
    );
  });

  it('a new lock starts its time afresh, and taking it away ends it at once', () => {
    const again = rulesOf({ lock: { id: 'wipe/2', ms: 2000 } });
    const done = play(rulesOf({}), [
      { type: 'rules', rules: locked, at: 0 },
      { type: 'rules', rules: again, at: 1500 },
      press(A, 3000),
      release(A, 3010),
      { type: 'rules', rules: rulesOf({}), at: 3020 },
      press(A, 3030),
      release(A, 3040),
    ]);
    assert.deepEqual(
      done.map((d) => d.action),
      [undefined, undefined, 'drop', 'drop', undefined, 'pass', 'pass'],
    );
  });

  it('nothing typed while locked is kept, and swallowed keys still come up dropped', () => {
    const rules = rulesOf({
      lock: { id: 'wipe/1', ms: 2000 },
      swallow: [{ id: 'q', key: 12, mods: ['cmd'] }],
      expansions: { triggers: [{ id: 'addr', text: 'addr' }], delimiter: null },
    });
    const done = play(
      rulesOf({
        expansions: {
          triggers: [{ id: 'addr', text: 'addr' }],
          delimiter: null,
        },
        swallow: [{ id: 'q', key: 12, mods: ['cmd'] }],
      }),
      [
        ...typing('ad'),
        { type: 'down', key: 12, mods: ['cmd'], at: 0, app },
        { type: 'rules', rules, at: 0 },
        { type: 'up', key: 12, mods: ['cmd'], at: 10, app },
        ...typing('dr').map((e) => ({ ...e, at: 20 })),
        {
          type: 'rules',
          rules: rulesOf({
            expansions: {
              triggers: [{ id: 'addr', text: 'addr' }],
              delimiter: null,
            },
          }),
          at: 30,
        },
        ...typing('dr').map((e) => ({ ...e, at: 40 })),
      ],
    );
    assert.deepEqual(matches(done), [
      ['down', 'q'],
      ['up', 'q'],
    ]);
  });
});

describe('words followed as they are typed', () => {
  const words = (extra: Partial<InputRules> = {}) =>
    rulesOf({
      words: [{ id: 'names', lead: ':' }],
      ...extra,
    });
  const notes = 'com.example.notes';

  it('says each change of the word after its lead', () => {
    assert.deepEqual(matches(play(words(), typing('hi :th'))), [
      ['word', 'names', { text: 't', before: 'hi ' }],
      ['word', 'names', { text: 'th', before: 'hi ' }],
    ]);
  });

  it('says the lead alone as nothing, and a word that ends once', () => {
    const done = play(words(), typing(':ab cd'));
    assert.deepEqual(matches(done), [
      ['word', 'names', { text: 'a', before: '' }],
      ['word', 'names', { text: 'ab', before: '' }],
      ['word', 'names'],
    ]);
  });

  it('follows delete: back over the word, then over the lead', () => {
    const events: Event[] = [
      ...typing(':ab'),
      { type: 'down', key: 51, app: notes },
      { type: 'down', key: 51, app: notes },
      { type: 'down', key: 51, app: notes },
      ...typing('c'),
    ];
    assert.deepEqual(matches(play(words(), events)), [
      ['word', 'names', { text: 'a', before: '' }],
      ['word', 'names', { text: 'ab', before: '' }],
      ['word', 'names', { text: 'a', before: '' }],
      ['word', 'names'],
    ]);
  });

  it('gives at most 16 characters of what came before', () => {
    const done = play(words(), typing('0123456789abcdefghij :x'));
    assert.deepEqual(matches(done), [
      ['word', 'names', { text: 'x', before: '56789abcdefghij ' }],
    ]);
  });

  it('ends with Escape, a shortcut, a click or Secure Input', () => {
    for (const end of [
      { type: 'down', key: 53, chars: '\u001b', app: notes },
      { type: 'down', key: 8, mods: ['cmd'], chars: 'c', app: notes },
    ] as Event[]) {
      assert.deepEqual(matches(play(words(), [...typing(':ab'), end])), [
        ['word', 'names', { text: 'a', before: '' }],
        ['word', 'names', { text: 'ab', before: '' }],
        ['word', 'names'],
      ]);
    }
    for (const end of [
      { type: 'pointer' },
      { type: 'secure', on: true },
    ] as Event[]) {
      const done = play(words(), [...typing(':ab'), end, ...typing('c')]);
      assert.deepEqual(matches(done).slice(2), [['word', 'names']]);
    }
  });

  it('says nothing of what is typed under Secure Input', () => {
    const done = play(words(), [
      { type: 'secure', on: true },
      ...typing(':abc'),
    ]);
    assert.deepEqual(matches(done), []);
  });

  it('is kept to its apps, and ends as another app is typed in', () => {
    const only = rulesOf({
      words: [
        { id: 'names', lead: ':', apps: { except: ['com.example.term'] } },
      ],
    });
    assert.deepEqual(
      matches(play(only, typing(':ab', 'com.example.term'))),
      [],
    );
    const done = play(only, [
      ...typing(':a'),
      ...typing('x', 'com.example.mail'),
    ]);
    assert.deepEqual(matches(done), [
      ['word', 'names', { text: 'a', before: '' }],
      ['word', 'names'],
    ]);
  });

  it('a word too long is no longer followed', () => {
    const done = play(words(), typing(`:${'a'.repeat(33)}`));
    const said = matches(done);
    assert.equal(said.length, 33);
    assert.deepEqual(said.at(-1), ['word', 'names']);
  });

  it('a key swallowed with forget ends the word; one without keeps it', () => {
    const rules = words({
      swallow: [
        { id: 'down', key: 125 },
        { id: 'pick', key: 36, forget: true },
      ],
    });
    const done = play(rules, [
      ...typing(':ab'),
      { type: 'down', key: 125, app: notes },
      { type: 'up', key: 125, app: notes },
      { type: 'down', key: 36, chars: '\r', app: notes },
      { type: 'up', key: 36, app: notes },
      ...typing('c'),
    ]);
    assert.deepEqual(matches(done), [
      ['word', 'names', { text: 'a', before: '' }],
      ['word', 'names', { text: 'ab', before: '' }],
      ['down', 'down'],
      ['up', 'down'],
      ['down', 'pick'],
      ['word', 'names'],
      ['up', 'pick'],
    ]);
    assert.equal(done.at(-2)?.typed, 'c');
  });

  it('a rule taken away is forgotten without a word', () => {
    const done = play(words(), [
      ...typing(':a'),
      { type: 'rules', rules: rulesOf({}) },
      ...typing('b'),
      { type: 'rules', rules: words() },
      ...typing(' '),
    ]);
    assert.deepEqual(matches(done), [
      ['word', 'names', { text: 'a', before: '' }],
    ]);
  });

  it('reads only what the checker lets through', () => {
    assert.equal(binding!.parse(words()), null);
    const good = JSON.parse(words()) as Record<string, unknown>;
    for (const lead of ['a', '::', ' ', '', '\u0007', 5]) {
      const bad = { ...good, words: [{ id: 'w', lead }] };
      assert.notEqual(binding!.parse(JSON.stringify(bad)), null, String(lead));
      assert.equal(checkInputRules(bad).ok, false);
    }
    const many = {
      ...good,
      words: Array.from({ length: 9 }, (_, i) => ({ id: `w${i}`, lead: ':' })),
    };
    assert.notEqual(binding!.parse(JSON.stringify(many)), null);
    assert.equal(checkInputRules(many).ok, false);
    const forget = {
      ...good,
      swallow: [{ id: 's', key: 36, forget: 'yes' }],
    };
    assert.notEqual(binding!.parse(JSON.stringify(forget)), null);
    assert.equal(checkInputRules(forget).ok, false);
  });
});
