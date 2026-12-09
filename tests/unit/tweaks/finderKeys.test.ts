// SPDX-License-Identifier: GPL-3.0-or-later
// Finder Keys: its rules, the text-field check, what each key becomes, the
// names pictures are saved under, and the tweak as it runs with the one
// input monitor. The tap, the native part, the clipboard and AppleScript are
// fakes: no key is watched or pressed, and Finder is never asked anything.
// Pictures are saved in a temporary folder.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInputRules,
  type InputRules,
  mergeRules,
  type RulesPart,
} from '../../../shared/input/rules';
import { FINDER_KEYS, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  type ClipboardNow,
  cutStands,
  editingText,
  FINDER_BUNDLE_ID,
  FINDER_IDLE,
  FINDER_KEY_CODES,
  type FinderEvent,
  type FinderKey,
  finderKeyOf,
  finderKeysPart,
  finderKeyStep,
  type FinderKeysSettings,
  type FinderState,
  NAME_TRIES,
  pastedPictureName,
  readFinderKeys,
  readFolderPath,
  STROKES,
} from '../../../shared/tweaks/finderKeys';
import { quitRule } from '../../../shared/tweaks/holdToQuit';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import type { RunScript } from '../../../src/launcher/applescript';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import {
  FINDER_KEYS_OWNER,
  type FinderKeysNative,
  finderKeysTweak,
} from '../../../src/tweaks/finderKeys';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'finder-keys-')));
after(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;

const ALL: FinderKeysSettings = { cut: true, rename: true, picture: true };

describe('the settings and rules', () => {
  test('each of the three is on unless set off', () => {
    assert.deepEqual(readFinderKeys({}), ALL);
    assert.deepEqual(
      readFinderKeys({ cut: false, rename: true, picture: 'x' }),
      { cut: false, rename: true, picture: true },
    );
    // The catalogue's own defaults read as all on.
    assert.deepEqual(readFinderKeys(optionsOf(FINDER_KEYS, {})), ALL);
  });

  test('the tweak is listed under Finder, needing the tap and Accessibility', () => {
    assert.ok(TWEAK_SPECS.includes(FINDER_KEYS));
    assert.equal(FINDER_KEYS.group, 'finder');
    assert.deepEqual(FINDER_KEYS.needs, ['input-monitoring', 'accessibility']);
  });

  test('keep ⌘X, ⌘V and F2 from Finder alone, and only watch ⌘C', () => {
    const part = finderKeysPart(ALL);
    const finder = { only: [FINDER_BUNDLE_ID] };
    assert.deepEqual(part.swallow, [
      { id: 'cut', key: FINDER_KEY_CODES.x, mods: ['cmd'], apps: finder },
      { id: 'paste', key: FINDER_KEY_CODES.v, mods: ['cmd'], apps: finder },
      { id: 'rename', key: FINDER_KEY_CODES.f2, apps: finder },
    ]);
    assert.deepEqual(part.keys, [
      { id: 'copy', key: FINDER_KEY_CODES.c, mods: ['cmd'], apps: finder },
    ]);
  });

  test('a setting turned off takes its keys away, and all off keeps none', () => {
    const ids = (part: RulesPart) => [
      ...(part.swallow ?? []).map((rule) => rule.id),
      ...(part.keys ?? []).map((rule) => rule.id),
    ];
    assert.deepEqual(ids(finderKeysPart({ ...ALL, cut: false })), [
      'paste',
      'rename',
    ]);
    // ⌘V is still kept for a picture, but ⌘X and ⌘C aren't.
    assert.deepEqual(ids(finderKeysPart({ ...ALL, picture: false })), [
      'cut',
      'paste',
      'rename',
      'copy',
    ]);
    assert.deepEqual(ids(finderKeysPart({ ...ALL, rename: false })), [
      'cut',
      'paste',
      'copy',
    ]);
    assert.deepEqual(
      finderKeysPart({ cut: false, rename: false, picture: false }),
      {},
    );
  });

  test('are rules the monitor takes, beside Hold to Quit’s', () => {
    const merged = mergeRules(
      new Map<string, RulesPart>([
        [FINDER_KEYS_OWNER, finderKeysPart(ALL)],
        ['hold-to-quit', { swallow: [quitRule(['com.apple.finder'])] }],
      ]),
    );
    assert.ok(merged.ok);
    assert.ok(checkInputRules(merged.value).ok);
  });

  test('a match is known by its rule’s id', () => {
    assert.equal(finderKeyOf('cut'), 'cut');
    assert.equal(finderKeyOf('paste'), 'paste');
    assert.equal(finderKeyOf('rename'), 'rename');
    assert.equal(finderKeyOf('copy'), 'copy');
    assert.equal(finderKeyOf('quit'), null);
  });
});

describe('the text-field check', () => {
  test('a name being changed, the search field and Go to Folder are text', () => {
    assert.equal(editingText({ role: 'AXTextField', subrole: '' }), true);
    assert.equal(
      editingText({ role: 'AXTextField', subrole: 'AXSearchField' }),
      true,
    );
    assert.equal(editingText({ role: 'AXTextArea', subrole: '' }), true);
    assert.equal(editingText({ role: 'AXComboBox', subrole: '' }), true);
    assert.equal(
      editingText({ role: 'AXGroup', subrole: 'AXSearchField' }),
      true,
    );
  });

  test('the files themselves, in any view, are not', () => {
    for (const role of ['AXOutline', 'AXList', 'AXBrowser', 'AXScrollArea']) {
      assert.equal(editingText({ role, subrole: '' }), false, role);
    }
  });

  test('what can’t be told counts as editing, so the key is Finder’s', () => {
    assert.equal(editingText(null), null);
    assert.equal(editingText({ role: '', subrole: '' }), null);
    assert.equal(
      editingText({ role: 42, subrole: '' } as unknown as {
        role: string;
        subrole: string;
      }),
      null,
    );
  });
});

const key = (
  name: FinderKey,
  options: {
    editing?: boolean | null;
    clipboard?: Partial<ClipboardNow>;
    switches?: number | null;
  } = {},
): FinderEvent => ({
  type: 'key',
  key: name,
  editing: options.editing === undefined ? false : options.editing,
  clipboard: { count: 1, files: true, ...options.clipboard },
  switches: options.switches === undefined ? 5 : options.switches,
});

/** The keys pressed for a run of events, and the state after them. */
function play(
  events: FinderEvent[],
  settings: FinderKeysSettings = ALL,
  from: FinderState = FINDER_IDLE,
) {
  let state = from;
  const actions = [];
  for (const event of events) {
    const step = finderKeyStep(state, event, settings);
    state = step.state;
    actions.push(...step.actions);
  }
  return { state, actions };
}

const pressed = (stroke: { key: number; mods: readonly string[] }) => ({
  type: 'press',
  stroke,
});

describe('what each key becomes', () => {
  test('⌘X copies, and the next ⌘V moves, once', () => {
    const cut = play([key('cut', { clipboard: { count: 7 } })]);
    assert.deepEqual(cut.actions, [pressed(STROKES.copy)]);
    assert.deepEqual(cut.state, { phase: 'cut', count: 7, switches: 5 });
    const pasted = play(
      [
        key('paste', { clipboard: { count: 8 } }),
        key('paste', { clipboard: { count: 8 } }),
      ],
      ALL,
      cut.state,
    );
    assert.deepEqual(pasted.actions, [
      pressed(STROKES.move),
      pressed(STROKES.paste),
    ]);
    assert.deepEqual(STROKES.move, {
      key: FINDER_KEY_CODES.v,
      mods: ['opt', 'cmd'],
    });
    assert.deepEqual(pasted.state, FINDER_IDLE);
  });

  test('another app coming to the front in between cancels the cut', () => {
    const { actions, state } = play([
      key('cut', { clipboard: { count: 7 } }),
      key('paste', { clipboard: { count: 8 }, switches: 6 }),
    ]);
    assert.deepEqual(actions, [pressed(STROKES.copy), pressed(STROKES.paste)]);
    assert.deepEqual(state, FINDER_IDLE);
  });

  test('⌘C in Finder in between cancels the cut', () => {
    const { actions, state } = play([
      key('cut', { clipboard: { count: 7 } }),
      key('copy', { editing: null, clipboard: { count: 8 } }),
      key('paste', { clipboard: { count: 9 } }),
    ]);
    assert.deepEqual(actions, [pressed(STROKES.copy), pressed(STROKES.paste)]);
    assert.deepEqual(state, FINDER_IDLE);
  });

  test('a cut with nothing selected moves nothing copied before it', () => {
    // Finder's copy changed nothing, so the files there are older ones.
    const { actions } = play([
      key('cut', { clipboard: { count: 7 } }),
      key('paste', { clipboard: { count: 7 } }),
    ]);
    assert.deepEqual(actions, [pressed(STROKES.copy), pressed(STROKES.paste)]);
  });

  test('without files on the clipboard by ⌘V, nothing is moved', () => {
    const { actions } = play(
      [
        key('cut', { clipboard: { count: 7 } }),
        key('paste', { clipboard: { count: 8, files: false } }),
      ],
      { ...ALL, picture: false },
    );
    assert.deepEqual(actions, [pressed(STROKES.copy), pressed(STROKES.paste)]);
  });

  test('where a count isn’t known, a copy is never turned into a move', () => {
    const stands = (
      cut: { count: number | null; switches: number | null },
      now: ClipboardNow,
      switches: number | null,
    ) => cutStands({ phase: 'cut', ...cut }, now, switches);
    const now = { count: 8, files: true };
    assert.equal(stands({ count: 7, switches: 1 }, now, 1), true);
    assert.equal(stands({ count: null, switches: 1 }, now, 1), false);
    assert.equal(
      stands({ count: 7, switches: 1 }, { count: null, files: true }, 1),
      false,
    );
    assert.equal(stands({ count: 7, switches: null }, now, 1), false);
    assert.equal(stands({ count: 7, switches: 1 }, now, null), false);
  });

  test('while a name is typed, ⌘X and ⌘V are Finder’s, and a cut is kept', () => {
    const { actions, state } = play([
      key('cut', { clipboard: { count: 7 } }),
      key('cut', { editing: true }),
      key('paste', { editing: true }),
      key('paste', { clipboard: { count: 8 } }),
    ]);
    assert.deepEqual(actions, [
      pressed(STROKES.copy),
      pressed(STROKES.cut),
      pressed(STROKES.paste),
      pressed(STROKES.move),
    ]);
    assert.deepEqual(state, FINDER_IDLE);
  });

  test('what has the keyboard unknown counts as typing', () => {
    const { actions, state } = play([
      key('cut', { editing: null }),
      key('paste', { editing: null, clipboard: { files: false } }),
      key('rename', { editing: null }),
    ]);
    assert.deepEqual(actions, [
      pressed(STROKES.cut),
      pressed(STROKES.paste),
      pressed(STROKES.f2),
    ]);
    assert.deepEqual(state, FINDER_IDLE);
  });

  test('F2 renames, as Return, but not while typing', () => {
    assert.deepEqual(play([key('rename')]).actions, [pressed(STROKES.return)]);
    assert.deepEqual(play([key('rename', { editing: true })]).actions, [
      pressed(STROKES.f2),
    ]);
    // A cut under way isn't touched by it.
    const cut: FinderState = { phase: 'cut', count: 1, switches: 1 };
    assert.deepEqual(play([key('rename')], ALL, cut).state, cut);
  });

  test('⌘V with a picture and no files saves it; with files, it pastes', () => {
    assert.deepEqual(
      play([key('paste', { clipboard: { files: false } })]).actions,
      [{ type: 'save-picture' }],
    );
    assert.deepEqual(play([key('paste')]).actions, [pressed(STROKES.paste)]);
    // Turned off, ⌘V is only Finder’s.
    assert.deepEqual(
      play([key('paste', { clipboard: { files: false } })], {
        ...ALL,
        picture: false,
      }).actions,
      [pressed(STROKES.paste)],
    );
  });

  test('a cut left over once moving is turned off pastes as Finder would', () => {
    const cut: FinderState = { phase: 'cut', count: 1, switches: 5 };
    assert.deepEqual(
      play([key('paste', { clipboard: { count: 2 } })], {
        ...ALL,
        cut: false,
      }).actions,
      [pressed(STROKES.paste)],
    );
    assert.deepEqual(
      play([key('paste', { clipboard: { count: 2 } })], ALL, cut).actions,
      [pressed(STROKES.move)],
    );
  });

  test('Secure Input, or stopping, forgets a cut', () => {
    const cut: FinderState = { phase: 'cut', count: 1, switches: 1 };
    const step = finderKeyStep(cut, { type: 'cancel' }, ALL);
    assert.deepEqual(step, { state: FINDER_IDLE, actions: [] });
  });
});

describe('the names pictures are saved under', () => {
  const at = new Date(2026, 11, 9, 14, 5, 9).getTime();

  test('say when, in local time', () => {
    assert.equal(
      pastedPictureName(at, () => false),
      'Pasted Picture 2026-12-09 at 14.05.09.png',
    );
  });

  test('take the next number when a name is taken', () => {
    const taken = new Set([
      'Pasted Picture 2026-12-09 at 14.05.09.png',
      'Pasted Picture 2026-12-09 at 14.05.09 2.png',
    ]);
    assert.equal(
      pastedPictureName(at, (name) => taken.has(name)),
      'Pasted Picture 2026-12-09 at 14.05.09 3.png',
    );
  });

  test('give up once every name tried is taken', () => {
    let asked = 0;
    assert.equal(
      pastedPictureName(at, () => {
        asked += 1;
        return true;
      }),
      null,
    );
    assert.equal(asked, NAME_TRIES);
  });

  test('a folder is taken only as Finder gives one', () => {
    assert.equal(readFolderPath('/Users/me/Desktop/\n'), '/Users/me/Desktop/');
    assert.equal(readFolderPath('/'), '/');
    assert.equal(readFolderPath(''), null);
    assert.equal(readFolderPath('Users/me/'), null);
    assert.equal(readFolderPath('/Users/me/file.txt'), null);
    assert.equal(readFolderPath('/Users/me/../other/'), null);
    assert.equal(readFolderPath('/Users/me/./'), null);
    assert.equal(readFolderPath('/Users/a\nb/'), null);
  });
});

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  /** One of its keys pressed or let go of in Finder, as the tap says it. */
  key(id: FinderKey, kind: 'down' | 'up' = 'down') {
    this.report?.({
      kind,
      id: `${FINDER_KEYS_OWNER}/${id}`,
      app: FINDER_BUNDLE_ID,
      at: 0,
    });
  }
  secure(on: boolean) {
    this.report?.({ kind: 'secure', on });
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function setUp(
  options: {
    values?: Record<string, unknown>;
    native?: Partial<FinderKeysNative> | null;
  } = {},
) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const folder = path.join(root, `folder ${(folders += 1)}`);
  mkdirSync(folder);
  const state = {
    front: { pid: 40, bundleId: FINDER_BUNDLE_ID, name: 'Finder' } as {
      pid: number;
      bundleId: string;
      name: string;
    } | null,
    role: { role: 'AXOutline', subrole: '' } as {
      role: string;
      subrole: string;
    } | null,
    switches: 0,
    count: 1,
    files: [] as string[],
    picture: PNG as Uint8Array | 'too-big' | null,
    automation: 'granted' as 'granted' | 'denied' | 'unasked' | 'unknown',
    /** What Finder's script answers. */
    script: { stdout: `${folder}/\n`, failure: null as string | null },
    scripts: [] as { timeout: number }[],
    presses: [] as [number, string[]][],
    roleAsked: [] as number[],
  };
  const native: FinderKeysNative = {
    frontmostApp: () => state.front,
    pressShortcut: (key, mods) => {
      state.presses.push([key, mods]);
      // Finder copies as ⌘C reaches it.
      if (key === FINDER_KEY_CODES.c) state.count += 1;
      return true;
    },
    focusedRole: (pid) => {
      state.roleAsked.push(pid);
      return state.role;
    },
    activationCount: () => state.switches,
    automation: () => state.automation,
  };
  const run: RunScript = async (_script, timeout) => {
    state.scripts.push({ timeout });
    return state.script;
  };
  const logs: string[] = [];
  const tweak = finderKeysTweak({
    native: () =>
      options.native === undefined
        ? native
        : (options.native as FinderKeysNative | null),
    clipboard: {
      changeCount: () => state.count,
      filePaths: () => state.files,
      readPng: async () => state.picture,
    },
    run,
    now: () => new Date(2026, 11, 9, 14, 5, 9).getTime(),
    log: (message) => logs.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => optionsOf(FINDER_KEYS, options.values ?? {}),
    failed: (error) => failures.push(error),
    input,
  };
  /** Presses a key, and waits for it to be handled. */
  const press = async (id: FinderKey) => {
    tap.key(id);
    tap.key(id, 'up');
    await tweak.idle();
  };
  return { tap, input, state, tweak, ctx, failures, folder, logs, press };
}

const CMD_C: [number, string[]] = [FINDER_KEY_CODES.c, ['cmd']];
const CMD_V: [number, string[]] = [FINDER_KEY_CODES.v, ['cmd']];
const MOVE: [number, string[]] = [FINDER_KEY_CODES.v, ['opt', 'cmd']];

describe('the tweak', () => {
  test('gives the tap its rules, kept to Finder, and takes them away as it stops', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    assert.deepEqual(
      t.tap.rules?.swallow.map((rule) => [rule.id, rule.apps]),
      ['cut', 'paste', 'rename'].map((id) => [
        `${FINDER_KEYS_OWNER}/${id}`,
        { only: [FINDER_BUNDLE_ID] },
      ]),
    );
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
    assert.deepEqual(t.input.status().running, false);
  });

  test('won’t start without the tap or a native part that can do it', () => {
    const t = setUp({ native: null });
    assert.throws(() => t.tweak.start(t.ctx), /can’t change Finder’s keys/);
    const old = setUp({
      native: {
        frontmostApp: () => null,
        pressShortcut: () => true,
        automation: () => 'granted',
      },
    });
    assert.throws(() => old.tweak.start(old.ctx), /can’t change Finder’s keys/);
    assert.equal(old.tap.rules, null);
    const noTap = setUp();
    assert.throws(
      () => noTap.tweak.start({ ...noTap.ctx, input: null }),
      /can’t watch keys/,
    );
  });

  test('⌘X then ⌘V moves the files Finder copied', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    await t.press('cut');
    assert.deepEqual(t.state.presses, [CMD_C]);
    assert.equal(t.tweak.state().phase, 'cut');
    t.state.files = ['/Users/me/a.txt'];
    await t.press('paste');
    assert.deepEqual(t.state.presses, [CMD_C, MOVE]);
    assert.deepEqual(t.tweak.state(), FINDER_IDLE);
    // The second ⌘V copies from where they are now.
    await t.press('paste');
    assert.deepEqual(t.state.presses, [CMD_C, MOVE, CMD_V]);
    // Asked of Finder alone, by its process.
    assert.deepEqual(new Set(t.state.roleAsked), new Set([40]));
    t.tweak.stop();
  });

  test('switching apps after ⌘X leaves ⌘V a paste', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    await t.press('cut');
    t.state.files = ['/Users/me/a.txt'];
    t.state.switches += 2;
    await t.press('paste');
    assert.deepEqual(t.state.presses, [CMD_C, CMD_V]);
    t.tweak.stop();
  });

  test('a name being typed gets ⌘X and F2 as pressed', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.state.role = { role: 'AXTextField', subrole: '' };
    await t.press('cut');
    await t.press('rename');
    assert.deepEqual(t.state.presses, [
      [FINDER_KEY_CODES.x, ['cmd']],
      [FINDER_KEY_CODES.f2, []],
    ]);
    assert.deepEqual(t.tweak.state(), FINDER_IDLE);
    // Off the field again, F2 renames.
    t.state.role = { role: 'AXList', subrole: '' };
    await t.press('rename');
    assert.deepEqual(t.state.presses.at(-1), [FINDER_KEY_CODES.return, []]);
    t.tweak.stop();
  });

  test('with another app in front after all, or no answer, keys are as pressed', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.state.front = { pid: 9, bundleId: 'com.apple.Notes', name: 'Notes' };
    await t.press('cut');
    t.state.front = { pid: 40, bundleId: FINDER_BUNDLE_ID, name: 'Finder' };
    t.state.role = null;
    await t.press('rename');
    assert.deepEqual(t.state.presses, [
      [FINDER_KEY_CODES.x, ['cmd']],
      [FINDER_KEY_CODES.f2, []],
    ]);
    // Finder wasn't asked about another app's keyboard.
    assert.deepEqual(t.state.roleAsked, [40]);
    t.tweak.stop();
  });

  test('a key let go of does nothing more', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('rename', 'up');
    await t.tweak.idle();
    assert.deepEqual(t.state.presses, []);
    t.tweak.stop();
  });

  test('Secure Input forgets a cut', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    await t.press('cut');
    t.tap.secure(true);
    await t.tweak.idle();
    assert.deepEqual(t.tweak.state(), FINDER_IDLE);
    t.tweak.stop();
  });

  test('a copied picture is saved in Finder’s folder, with the next name if taken', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    writeFileSync(
      path.join(t.folder, 'pasted picture 2026-12-09 at 14.05.09.png'),
      'taken',
    );
    await t.press('paste');
    await t.press('paste');
    assert.deepEqual(t.state.presses, []);
    const saved = readdirSync(t.folder).sort();
    assert.deepEqual(saved, [
      'Pasted Picture 2026-12-09 at 14.05.09 2.png',
      'Pasted Picture 2026-12-09 at 14.05.09 3.png',
      'pasted picture 2026-12-09 at 14.05.09.png',
    ]);
    assert.deepEqual(readFileSync(path.join(t.folder, saved[0]!)), PNG);
    assert.deepEqual(
      t.state.scripts.map((one) => one.timeout),
      [3000, 3000],
    );
    t.tweak.stop();
  });

  test('Finder is asked the first time with time for the person to answer', async () => {
    const t = setUp();
    t.state.automation = 'unasked';
    t.tweak.start(t.ctx);
    await t.press('paste');
    assert.equal(t.state.scripts[0]?.timeout, 5 * 60_000);
    assert.equal(readdirSync(t.folder).length, 1);
    t.tweak.stop();
  });

  test('without a picture to save, or a folder to save it in, ⌘V goes to Finder', async () => {
    const cases: [string, (t: ReturnType<typeof setUp>) => void][] = [
      ['files there', (t) => (t.state.files = ['/Users/me/a.txt'])],
      ['no picture', (t) => (t.state.picture = null)],
      ['too big', (t) => (t.state.picture = 'too-big')],
      ['refused', (t) => (t.state.automation = 'denied')],
      [
        'not allowed',
        (t) =>
          (t.state.script = {
            stdout: '',
            failure: 'Not authorised to send Apple events to Finder. (-1743)',
          }),
      ],
      [
        'no one folder',
        (t) => (t.state.script = { stdout: '', failure: 'Can’t get alias' }),
      ],
      [
        'not a folder',
        (t) => (t.state.script = { stdout: 'x', failure: null }),
      ],
      [
        'gone',
        (t) =>
          (t.state.script = {
            stdout: `${t.folder}/gone/`,
            failure: null,
          }),
      ],
    ];
    for (const [name, arrange] of cases) {
      const t = setUp();
      arrange(t);
      t.tweak.start(t.ctx);
      await t.press('paste');
      assert.deepEqual(t.state.presses, [CMD_V], name);
      assert.deepEqual(readdirSync(t.folder), [], name);
      t.tweak.stop();
    }
  });

  test('with only renaming on, ⌘X and ⌘V are left to Finder', async () => {
    const t = setUp({ values: { cut: false, picture: false } });
    t.tweak.start(t.ctx);
    assert.deepEqual(
      t.tap.rules?.swallow.map((rule) => rule.id),
      [`${FINDER_KEYS_OWNER}/rename`],
    );
    assert.deepEqual(t.tap.rules?.keys, []);
    t.tweak.stop();
  });

  test('stopped while a picture is saved, it presses nothing more', async () => {
    const t = setUp();
    t.state.picture = null;
    t.tweak.start(t.ctx);
    t.tap.key('paste');
    t.tweak.stop();
    await t.tweak.idle();
    assert.deepEqual(t.state.presses, []);
    assert.deepEqual(t.tweak.state(), FINDER_IDLE);
  });
});

describe('with Tweaks', () => {
  function tweaksWith(needs: Partial<Record<TweakNeed, NeedState>>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, `tweaks ${(folders += 1)}.json`),
      need: (need: TweakNeed) => needs[need] ?? 'granted',
      macos: () => '15.1',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.tweak);
    return { ...t, tweaks };
  }

  test('without Accessibility it doesn’t start, and says what is missing', async () => {
    const t = tweaksWith({ accessibility: 'missing' });
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: FINDER_KEYS.id, on: true });
    assert.equal(row.on, true);
    assert.equal(row.running, false);
    assert.deepEqual(row.missing, ['accessibility']);
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });

  test('turned on it keeps Finder’s keys, and turned off it leaves nothing behind', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: FINDER_KEYS.id, on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.rules?.swallow.length, 3);
    await t.press('cut');
    assert.equal(t.tweak.state().phase, 'cut');
    await t.tweaks.set({ id: FINDER_KEYS.id, on: false });
    assert.equal(t.tap.rules, null);
    assert.deepEqual(t.tweak.state(), FINDER_IDLE);
    await t.tweaks.stop();
  });

  test('new settings start it again with the rules they give', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    await t.tweaks.set({ id: FINDER_KEYS.id, on: true });
    await t.tweaks.set({
      id: FINDER_KEYS.id,
      on: true,
      options: { rename: false },
    });
    assert.deepEqual(
      t.tap.rules?.swallow.map((rule) => rule.id),
      [`${FINDER_KEYS_OWNER}/cut`, `${FINDER_KEYS_OWNER}/paste`],
    );
    await t.tweaks.stop();
    assert.equal(t.tap.rules, null);
  });
});
