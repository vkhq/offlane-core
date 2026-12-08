// SPDX-License-Identifier: GPL-3.0-or-later
// The displays kept arranged as the person saved them: which displays are
// the same ones, when they are put back, and that Offlane's own change
// never sets it off again. The native part is a fake: no real display is
// read or moved, and the wait for them to settle is run by hand.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { APP_COMMANDS, checkItemId } from '../../shared/launcher/commands';
import {
  type DisplayMove,
  type DisplayPlace,
  FORGET_DISPLAYS_COMMAND,
  MAX_DISPLAYS,
  movesToRestore,
  readDisplays,
  sameArrangement,
  sameDisplays,
  SAVE_DISPLAYS_COMMAND,
} from '../../shared/launcher/displays';
import {
  DisplayKeeper,
  DISPLAYS_SETTLE_MS,
} from '../../src/launcher/features/displayKeeper';
import { LauncherStore } from '../../src/launcher/store';

const BUILT_IN = '37D8832A-2D66-02CA-B9F7-8F30A301B230';
const LEFT = '4C405A05-8798-553B-3550-F93AD4F1B1F9';
const TV = 'A0B1C2D3-0000-4000-8000-00000000BEEF';

const builtIn = (x = 0, y = 0): DisplayPlace => ({
  id: BUILT_IN,
  x,
  y,
  width: 1512,
  height: 982,
});
const left = (x = -1920, y = -98): DisplayPlace => ({
  id: LEFT,
  x,
  y,
  width: 1920,
  height: 1080,
});
const tv = (x = 1512, y = 0): DisplayPlace => ({
  id: TV,
  x,
  y,
  width: 3840,
  height: 2160,
});

/** As saved: the second display to the left of the built-in one. */
const SAVED = [builtIn(), left()];
/** As macOS puts them back by itself: the second display to the right. */
const MOVED = [builtIn(), left(1512, 0)];

describe('what the native part lists, made safe', () => {
  test('each display once, in the order of its id, its UUID in capitals', () => {
    assert.deepEqual(readDisplays([left(), builtIn()]), [builtIn(), left()]);
    assert.deepEqual(
      readDisplays([{ ...left(), id: LEFT.toLowerCase(), extra: 1 }]),
      [left()],
    );
    assert.deepEqual(readDisplays([]), []);
  });

  test('nothing of a list with anything unsound in it', () => {
    for (const bad of [
      undefined,
      null,
      'displays',
      {},
      [null],
      [builtIn(), 7],
      [{ ...builtIn(), id: 'main' }],
      [{ ...builtIn(), id: 7 }],
      [{ ...builtIn(), id: `${BUILT_IN}\n` }],
      [builtIn(), builtIn(10, 10)],
      [builtIn(), { ...builtIn(), id: BUILT_IN.toLowerCase() }],
      [{ ...builtIn(), x: 0.5 }],
      [{ ...builtIn(), y: '0' }],
      [{ ...builtIn(), x: Number.NaN }],
      [{ ...builtIn(), y: 1e9 }],
      [{ ...builtIn(), width: 0 }],
      [{ ...builtIn(), height: -982 }],
      [{ id: BUILT_IN, x: 0, y: 0 }],
      Array.from({ length: MAX_DISPLAYS + 1 }, () => builtIn()),
    ]) {
      assert.equal(readDisplays(bad), null, JSON.stringify(bad));
    }
  });
});

describe('whether the displays are those saved', () => {
  test('matched by UUID, in any order', () => {
    assert.ok(sameDisplays(SAVED, [left(), builtIn()]));
    assert.ok(sameDisplays(SAVED, MOVED));
    assert.ok(sameArrangement(SAVED, [left(), builtIn()]));
    assert.ok(!sameArrangement(SAVED, MOVED));
  });

  test('not with one gone, one more, or another in its place', () => {
    assert.ok(!sameDisplays(SAVED, [builtIn()]));
    assert.ok(!sameDisplays(SAVED, [builtIn(), left(), tv()]));
    // Another display at the very place, and of the very size, of the one
    // saved is still another display.
    assert.ok(!sameDisplays(SAVED, [builtIn(), { ...left(), id: TV }]));
    assert.ok(!sameArrangement(SAVED, [builtIn(), { ...left(), id: TV }]));
  });

  test('not with one at another size: its place was saved for the old one', () => {
    const scaled = [builtIn(), { ...left(), width: 2560, height: 1440 }];
    assert.ok(!sameDisplays(SAVED, scaled));
    assert.ok(!sameArrangement(SAVED, scaled));
  });
});

describe('where to put the displays back', () => {
  test('where each was saved, when the same ones are arranged otherwise', () => {
    assert.deepEqual(movesToRestore(SAVED, MOVED, null), [
      { id: BUILT_IN, x: 0, y: 0 },
      { id: LEFT, x: -1920, y: -98 },
    ]);
  });

  test('nowhere: they are as saved, or nothing is saved', () => {
    assert.equal(movesToRestore(SAVED, [left(), builtIn()], null), null);
    assert.equal(movesToRestore([], MOVED, null), null);
    assert.equal(movesToRestore([builtIn()], [builtIn()], null), null);
  });

  test('nowhere: a different set of displays is left alone', () => {
    assert.equal(movesToRestore(SAVED, [builtIn()], null), null);
    assert.equal(movesToRestore(SAVED, [builtIn(), tv()], null), null);
    assert.equal(
      movesToRestore(SAVED, [builtIn(), left(1512, 0), tv(3432, 0)], null),
      null,
    );
    assert.equal(
      movesToRestore(
        SAVED,
        [builtIn(), { ...left(1512, 0), width: 1280 }],
        null,
      ),
      null,
    );
  });

  test('nowhere: they are as Offlane’s own change left them', () => {
    assert.equal(movesToRestore(SAVED, MOVED, MOVED), null);
    // Moved again since by someone else: put back once more.
    assert.ok(movesToRestore(SAVED, [builtIn(), left(0, 982)], MOVED));
  });
});

/** A Mac with displays that can be moved, and a clock run by hand. */
function mac(start: DisplayPlace[], options: { hidden?: boolean } = {}) {
  const state = {
    now: start,
    kept: [] as DisplayPlace[],
    watcher: null as (() => void) | null,
    watches: 0,
    sets: [] as DisplayMove[][],
    /** What macOS makes of a move: by default, what was asked. */
    obey: (moves: DisplayMove[]): DisplayPlace[] | false =>
      state.now.map((one) => ({
        ...one,
        ...moves.find(({ id }) => id === one.id),
      })),
    waits: [] as { fn: () => void; ms: number; stopped: boolean }[],
  };
  const native = {
    displays: () => state.now.map((one) => ({ ...one })),
    setDisplayOrigins: (moves: DisplayMove[]) => {
      state.sets.push(moves);
      const after = state.obey(moves);
      if (after === false) return false;
      state.now = after;
      // macOS tells of Offlane's own change as of any other.
      state.watcher?.();
      return true;
    },
    watchDisplays: (fn: (() => void) | null) => {
      state.watcher = fn;
      if (fn) state.watches += 1;
      return fn !== null;
    },
  };
  const keeper = new DisplayKeeper({
    native: () => native,
    kept: () => state.kept,
    keep: (kept) => {
      state.kept = kept;
    },
    hidden: options.hidden ?? false,
    later: (fn, ms) => {
      const wait = { fn, ms, stopped: false };
      state.waits.push(wait);
      return () => {
        wait.stopped = true;
      };
    },
  });
  /** macOS rearranges the displays, and says so. */
  const rearrange = (now: DisplayPlace[]) => {
    state.now = now;
    state.watcher?.();
  };
  /** The displays have been still long enough: every wait runs out, those
   *  started meanwhile too. How many ran. */
  const settle = () => {
    let ran = 0;
    for (let at = 0; at < state.waits.length && at < 50; at += 1) {
      const wait = state.waits[at];
      if (wait.stopped) continue;
      wait.stopped = true;
      ran += 1;
      wait.fn();
    }
    state.waits = [];
    return ran;
  };
  return { state, keeper, rearrange, settle };
}

describe('Save Display Arrangement', () => {
  test('keeps where each display is, and watches from then on', () => {
    const { state, keeper } = mac([left(), builtIn()]);
    keeper.start();
    assert.equal(state.watcher, null);
    assert.deepEqual(keeper.save(), {
      kind: 'done',
      hide: false,
      toast: 'Display arrangement saved',
    });
    assert.deepEqual(state.kept, SAVED);
    assert.ok(state.watcher);
    // Saved again: the one watch stays.
    keeper.save();
    assert.equal(state.watches, 1);
    assert.deepEqual(state.sets, []);
  });

  test('is refused with one display, which has nothing to be arranged with', () => {
    const { state, keeper } = mac([builtIn()]);
    keeper.start();
    assert.equal(keeper.save().toast, 'Only one display is connected');
    assert.deepEqual(state.kept, []);
    assert.equal(state.watcher, null);
  });

  test('is refused where the displays can’t be read, keeping what was saved', () => {
    const { state, keeper } = mac(SAVED);
    keeper.start();
    keeper.save();
    state.now = [builtIn(), { ...left(), id: 'not a display' }];
    assert.equal(keeper.save().toast, 'The displays couldn’t be read');
    state.now = [];
    assert.equal(keeper.save().toast, 'The displays couldn’t be read');
    assert.deepEqual(state.kept, SAVED);
  });

  test('is refused where the native part isn’t loaded, or is an older one', () => {
    for (const native of [null, {}, { displays: () => SAVED }]) {
      let kept = 0;
      const keeper = new DisplayKeeper({
        native: () => native,
        kept: () => [],
        keep: () => {
          kept += 1;
        },
        hidden: false,
      });
      keeper.start();
      assert.equal(
        keeper.save().toast,
        'Displays can’t be arranged on this Mac',
      );
      assert.equal(kept, 0);
      keeper.stop();
    }
  });
});

describe('when the displays change', () => {
  /** Saved as SAVED, and watching. */
  const saved = () => {
    const made = mac(SAVED);
    made.keeper.start();
    made.keeper.save();
    return made;
  };

  test('the same ones in another arrangement are put back, once settled', () => {
    const { state, rearrange, settle } = saved();
    rearrange(MOVED);
    assert.deepEqual(state.sets, []);
    assert.equal(state.waits[0].ms, DISPLAYS_SETTLE_MS);
    settle();
    assert.deepEqual(state.sets, [
      [
        { id: BUILT_IN, x: 0, y: 0 },
        { id: LEFT, x: -1920, y: -98 },
      ],
    ]);
    assert.deepEqual(state.now, SAVED);
  });

  test('told of several times over, they are looked at once', () => {
    const { state, rearrange, settle } = saved();
    rearrange(MOVED);
    rearrange(MOVED);
    rearrange(MOVED);
    assert.equal(state.waits.filter(({ stopped }) => !stopped).length, 1);
    settle();
    assert.equal(state.sets.length, 1);
  });

  test('a different set of displays is left alone', () => {
    const { state, rearrange, settle } = saved();
    for (const others of [
      [builtIn()],
      [builtIn(), tv()],
      [builtIn(), left(1512, 0), tv(3432, 0)],
      [builtIn(), { ...left(1512, 0), width: 2560, height: 1440 }],
    ]) {
      rearrange(others);
      settle();
    }
    assert.deepEqual(state.sets, []);
    assert.deepEqual(state.kept, SAVED);
  });

  test('gone and back in another arrangement, they are put back', () => {
    const { state, rearrange, settle } = saved();
    rearrange([builtIn()]);
    settle();
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 1);
    assert.deepEqual(state.now, SAVED);
  });

  test('as saved already, nothing is moved', () => {
    const { state, rearrange, settle } = saved();
    rearrange([left(), builtIn()]);
    settle();
    assert.deepEqual(state.sets, []);
  });

  test('Offlane’s own change doesn’t set it off again', () => {
    const { state, rearrange, settle } = saved();
    rearrange(MOVED);
    // Its own change is told of, and looked at when settled: as saved.
    assert.equal(settle(), 2);
    assert.equal(state.sets.length, 1);
    assert.equal(settle(), 0);
    // The next change by someone else is put back as the first was.
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 2);
  });

  test('an arrangement macOS won’t take is tried once, not for ever', () => {
    const { state, rearrange, settle } = saved();
    // macOS answers that it did, and puts the display where it likes.
    state.obey = () => MOVED;
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 1);
    // Told again with nothing changed: still not tried.
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 1);
    // Somewhere else again, by someone else: tried once more.
    rearrange([builtIn(), left(0, 982)]);
    settle();
    assert.equal(state.sets.length, 2);
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 2);
  });

  test('an arrangement macOS refuses outright is tried once too', () => {
    const { state, rearrange, settle } = saved();
    state.obey = () => false;
    rearrange(MOVED);
    settle();
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 1);
    // Once they are as saved, a later change is put back afresh.
    state.obey = (moves) =>
      state.now.map((one) => ({
        ...one,
        ...moves.find(({ id }) => id === one.id),
      }));
    rearrange(SAVED);
    settle();
    rearrange(MOVED);
    settle();
    assert.equal(state.sets.length, 2);
    assert.deepEqual(state.now, SAVED);
  });

  test('a native part that throws moves nothing, and stops nothing', () => {
    const { state, rearrange, settle } = saved();
    const obey = state.obey;
    state.obey = () => {
      throw new Error('no');
    };
    rearrange(MOVED);
    assert.doesNotThrow(settle);
    state.obey = obey;
    rearrange([builtIn(), left(0, 982)]);
    settle();
    assert.deepEqual(state.now, SAVED);
  });

  test('what is saved is read as untrusted: unsound, nothing is moved', () => {
    const { state, rearrange, settle } = saved();
    state.kept = [builtIn(), { ...left(), x: 0.5 }];
    rearrange(MOVED);
    settle();
    assert.deepEqual(state.sets, []);
  });
});

describe('Forget Display Arrangement, and turning off', () => {
  test('forgetting keeps nothing, watches nothing and puts nothing back', () => {
    const { state, keeper, rearrange, settle } = mac(SAVED);
    keeper.start();
    keeper.save();
    const watcher = state.watcher;
    // A change still settling as it is forgotten is dropped with it.
    rearrange(MOVED);
    assert.equal(keeper.forget().toast, 'Display arrangement forgotten');
    assert.deepEqual(state.kept, []);
    assert.equal(state.watcher, null);
    assert.equal(settle(), 0);
    // macOS telling it late, after all, changes nothing.
    watcher?.();
    assert.equal(settle(), 0);
    assert.deepEqual(state.sets, []);
    assert.deepEqual(state.now, MOVED);
  });

  test('with nothing saved, forgetting says so', () => {
    const { keeper } = mac(SAVED);
    keeper.start();
    assert.equal(keeper.forget().toast, 'No display arrangement is saved');
  });

  test('while the launcher is off nothing is watched; what is saved stays', () => {
    const { state, keeper, rearrange, settle } = mac(SAVED);
    // Saved before it is on (kept from the last run): not watched yet.
    state.kept = SAVED;
    assert.equal(state.watcher, null);
    keeper.start();
    assert.ok(state.watcher);
    rearrange(MOVED);
    keeper.stop();
    assert.equal(state.watcher, null);
    assert.equal(settle(), 0);
    assert.deepEqual(state.kept, SAVED);
    assert.deepEqual(state.sets, []);
    // On again: the next change is put back.
    keeper.start();
    rearrange(MOVED);
    settle();
    assert.deepEqual(state.now, SAVED);
  });

  test('a reset that forgot the arrangement ends the watch', () => {
    const { state, keeper } = mac(SAVED);
    keeper.start();
    keeper.save();
    state.kept = [];
    keeper.sync();
    assert.equal(state.watcher, null);
  });

  test('in the tests’ hidden mode nothing is watched or moved', () => {
    const { state, keeper } = mac(SAVED, { hidden: true });
    state.kept = SAVED;
    keeper.start();
    keeper.save();
    assert.equal(state.watcher, null);
    assert.equal(state.watches, 0);
  });
});

describe('the arrangement in the launcher’s file', () => {
  async function folder() {
    return realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-dk-')));
  }

  test('is kept across a restart, checked as it is read', async () => {
    const dir = await folder();
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.displays(), []);
      store.saveDisplays([left(), builtIn()]);
      assert.deepEqual(new LauncherStore(file).displays(), SAVED);
      // Unsound, it is forgotten whole.
      store.saveDisplays([builtIn(), { ...left(), id: 'x' }]);
      assert.deepEqual(new LauncherStore(file).displays(), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a reset forgets it; a backup neither carries nor replaces it', async () => {
    const dir = await folder();
    try {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.saveDisplays(SAVED);
      assert.ok(!('displays' in store.backup()));
      store.restore({ ...store.backup(), displays: [builtIn(), tv()] }, false);
      assert.deepEqual(store.displays(), SAVED);
      store.reset();
      assert.deepEqual(store.displays(), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the commands', () => {
  test('both are listed, and pass as commands', () => {
    for (const { id } of [SAVE_DISPLAYS_COMMAND, FORGET_DISPLAYS_COMMAND]) {
      assert.ok(APP_COMMANDS.some((command) => command.id === id));
      assert.equal(
        checkItemId(id, new Set(), { has: () => false })?.kind,
        'command',
      );
    }
  });
});
