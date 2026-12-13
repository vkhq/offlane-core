// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  COPIED_FRESH_MS,
  COUNT_LOOK_MS,
  type Copy,
  CopiedFiles,
  type CopiedFilesDeps,
  copyHeldBySelf,
  CopyClock,
  waitsForFinder,
} from '../../src/launcher/copiedFiles';
import { Held } from '../../src/launcher/held';
import { MAX_SELECTED } from '../../src/launcher/providers/finder';
import type { Clock } from '../../src/launcher/scheduler';
import { SECRET_MARKERS } from '../../shared/launcher/clipboard';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import { takesHeld } from '../../shared/launcher/held';

/** A clock that moves only when told, and the waits begun on it. */
function fakeClock(start = 1_000_000) {
  let now = start;
  const waits: { ms: number; fire: () => void; off: boolean }[] = [];
  const clock: Clock = {
    now: () => now,
    wait: (ms, then) => {
      const wait = { ms, fire: then, off: false };
      waits.push(wait);
      return () => {
        wait.off = true;
      };
    },
  };
  return {
    clock,
    waits,
    pass: (ms: number) => {
      now += ms;
    },
    /** Runs the waits due, as time passes. */
    tick: () => {
      for (const wait of waits.splice(0)) if (!wait.off) wait.fire();
    },
  };
}

describe('CopyClock', () => {
  const make = (watching = false) => {
    const time = fakeClock();
    const board = { count: 10, app: 'com.apple.finder', reads: 0 };
    const clock = new CopyClock({
      count: () => {
        board.reads += 1;
        return board.count;
      },
      frontApp: () => board.app,
      watching: () => watching,
      clock: time.clock,
    });
    return { clock, time, board };
  };

  test('what is there as it starts has no known time', () => {
    const { clock } = make();
    clock.start();
    assert.deepEqual(clock.current(), { count: 10, at: null, app: null });
  });

  test('a change is noted with its time and the app in front', () => {
    const { clock, time, board } = make();
    clock.start();
    time.pass(300);
    board.count = 11;
    time.tick();
    assert.deepEqual(clock.current(), {
      count: 11,
      at: 1_000_300,
      app: 'com.apple.finder',
    });
    // The same count later keeps its first time.
    time.pass(5000);
    board.app = 'com.example.other';
    time.tick();
    clock.note();
    assert.equal(clock.current()?.at, 1_000_300);
  });

  test('looks once a second, only at the count, and not while the watcher does', () => {
    const watched = make(true);
    watched.clock.start();
    const before = watched.board.reads;
    assert.equal(watched.time.waits[0]?.ms, COUNT_LOOK_MS);
    watched.time.tick();
    watched.time.tick();
    assert.equal(watched.board.reads, before);
    // What the watcher reads is noted instead.
    watched.time.pass(100);
    watched.clock.counted(12);
    assert.deepEqual(watched.clock.current(), {
      count: 12,
      at: 1_000_100,
      app: 'com.apple.finder',
    });
    watched.clock.counted(null);
    assert.equal(watched.clock.current()?.count, 12);
  });

  test('stopped, it looks no more and forgets', () => {
    const { clock, time, board } = make();
    clock.start();
    clock.stop();
    assert.equal(clock.current(), null);
    const reads = board.reads;
    time.tick();
    clock.counted(13);
    clock.note();
    assert.equal(board.reads, reads);
    assert.equal(clock.current(), null);
    // Started again, what is there has no known time again.
    clock.start();
    assert.equal(clock.current()?.at, null);
  });

  test('a count that can’t be read notes nothing', () => {
    const time = fakeClock();
    const clock = new CopyClock({
      count: () => {
        throw new Error('no');
      },
      frontApp: () => null,
      watching: () => false,
      clock: time.clock,
    });
    clock.start();
    time.tick();
    assert.equal(clock.current(), null);
  });
});

describe('copyHeldBySelf', () => {
  const copy: Copy = { count: 5, at: 1000, app: 'com.apple.finder' };
  const rules = {
    now: 1000,
    spent: null,
    pasted: null,
    excluded: () => false,
  };

  test('at most a minute old', () => {
    assert.ok(copyHeldBySelf(copy, 5, rules));
    assert.ok(
      copyHeldBySelf(copy, 5, { ...rules, now: 1000 + COPIED_FRESH_MS }),
    );
    assert.ok(
      !copyHeldBySelf(copy, 5, { ...rules, now: 1001 + COPIED_FRESH_MS }),
    );
    // A clock that went back isn't trusted.
    assert.ok(!copyHeldBySelf(copy, 5, { ...rules, now: 999 }));
  });

  test('not of unknown age, nor once the count has moved', () => {
    assert.ok(!copyHeldBySelf({ ...copy, at: null }, 5, rules));
    assert.ok(!copyHeldBySelf(null, 5, rules));
    assert.ok(!copyHeldBySelf(copy, 6, rules));
    assert.ok(!copyHeldBySelf(copy, null, rules));
  });

  test('not once let go of, used or pasted', () => {
    assert.ok(!copyHeldBySelf(copy, 5, { ...rules, spent: 5 }));
    assert.ok(!copyHeldBySelf(copy, 5, { ...rules, pasted: 5 }));
    assert.ok(copyHeldBySelf(copy, 5, { ...rules, spent: 4, pasted: 3 }));
  });

  test('not from an excluded app, nor from one that isn’t known', () => {
    const excluded = (id: string) => id === 'com.example.vault';
    assert.ok(
      !copyHeldBySelf({ ...copy, app: 'com.example.vault' }, 5, {
        ...rules,
        excluded,
      }),
    );
    assert.ok(copyHeldBySelf(copy, 5, { ...rules, excluded }));
    assert.ok(!copyHeldBySelf({ ...copy, app: null }, 5, rules));
  });
});

test('waitsForFinder: only where Finder may be in front and is asked', () => {
  assert.ok(waitsForFinder(true, 'com.apple.finder'));
  assert.ok(waitsForFinder(true, null));
  assert.ok(!waitsForFinder(true, 'com.example.mail'));
  assert.ok(!waitsForFinder(false, 'com.apple.finder'));
});

describe('CopiedFiles', () => {
  const NOW = 2_000_000;
  /** A copy made a moment ago, in Finder, of two files there. */
  const make = (over: Partial<CopiedFilesDeps> = {}) => {
    const board = {
      count: 7,
      copy: { count: 7, at: NOW - 1000, app: 'com.apple.finder' } as Copy,
      files: ['/Users/me/a.png', '/Users/me/b.pdf'],
      markers: new Set<string>(),
      pasted: null as number | null,
      notes: 0,
      reads: 0,
    };
    const state = {
      free: true,
      waits: false,
      gone: new Set<string>(),
      folders: new Set<string>(),
    };
    const held: { paths: string[]; kinds?: unknown }[] = [];
    const files = new CopiedFiles({
      clock: {
        note: () => {
          board.notes += 1;
        },
        current: () => board.copy,
        now: () => NOW,
      },
      clipboard: {
        has: async (format) => board.markers.has(format),
        filePaths: () => {
          board.reads += 1;
          return [...board.files];
        },
        changeCount: () => board.count,
      },
      excluded: (id) => id === 'com.example.vault',
      pasted: () => board.pasted,
      waitsForFinder: () => state.waits,
      free: () => state.free,
      hold: (paths, kinds) => {
        held.push({ paths, kinds });
        state.free = false;
      },
      kindsOf: async (paths) => paths.map(() => 'image' as const),
      isFolder: async (file) => {
        if (state.gone.has(file)) {
          throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        }
        return state.folders.has(file);
      },
      ...over,
    });
    /** The panel hides, letting go of what was held as Finder's is. */
    const hide = () => {
      files.clear();
      if (!state.free) {
        state.free = true;
        files.released();
      }
    };
    /** The person lets go of what is held, the panel still showing. */
    const letGo = () => {
      state.free = true;
      files.released();
    };
    const never = new Promise<void>(() => {});
    return { files, board, state, held, hide, letGo, never };
  };

  test('with Finder not in front, held at once, with their kinds', async () => {
    const { files, held, board, never } = make();
    // Finder's look never ends, and isn't waited for.
    await files.look(never);
    assert.deepEqual(held, [
      {
        paths: ['/Users/me/a.png', '/Users/me/b.pdf'],
        kinds: ['image', 'image'],
      },
    ]);
    // The count was looked at as it showed, for a copy just made.
    assert.equal(board.notes, 1);
  });

  test('Finder’s selection wins: they wait for its answer', async () => {
    const { files, held, state } = make();
    state.waits = true;
    let answer!: () => void;
    const finder = new Promise<void>((resolve) => {
      answer = () => {
        // Finder had a selection, and it was held.
        state.free = false;
        resolve();
      };
    });
    const looking = files.look(finder);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(held.length, 0);
    answer();
    await looking;
    assert.equal(held.length, 0);
  });

  test('Finder with nothing selected, failing or refused: they are held', async () => {
    for (const finder of [Promise.resolve(), Promise.reject(new Error('no'))]) {
      const { files, held, state } = make();
      state.waits = true;
      await files.look(finder);
      assert.equal(held.length, 1);
    }
  });

  test('Finder failing while not waited for leaves nothing unhandled', async () => {
    const { files, held } = make();
    await files.look(Promise.reject(new Error('no')));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(held.length, 1);
  });

  test('not with something held already', async () => {
    const { files, held, state, never } = make();
    state.free = false;
    await files.look(never);
    assert.equal(held.length, 0);
  });

  test('older than a minute, or of unknown age: not held', async () => {
    for (const at of [NOW - COPIED_FRESH_MS - 1, null]) {
      const { files, held, board, never } = make();
      board.copy = { ...board.copy, at };
      await files.look(never);
      assert.equal(held.length, 0);
    }
  });

  test('never read with a marker, nor where that can’t be told', async () => {
    for (const marker of SECRET_MARKERS) {
      const { files, held, board, never } = make();
      board.markers.add(marker);
      await files.look(never);
      assert.deepEqual([held.length, board.reads], [0, 0]);
    }
    let read = false;
    const { files, held, never } = make({
      clipboard: {
        has: async () => {
          throw new Error('no');
        },
        filePaths: () => {
          read = true;
          return ['/a.png'];
        },
        changeCount: () => 7,
      },
    });
    await files.look(never);
    assert.deepEqual([held.length, read], [0, false]);
  });

  test('not from an app whose copies are left alone', async () => {
    const { files, held, board, never } = make();
    board.copy = { ...board.copy, app: 'com.example.vault' };
    await files.look(never);
    assert.equal(held.length, 0);
  });

  test('once only: let go of or used, not held again; hidden, held again', async () => {
    const { files, held, hide, letGo, never } = make();
    await files.look(never);
    hide();
    await files.look(never);
    assert.equal(held.length, 2);
    letGo();
    hide();
    await files.look(never);
    assert.equal(held.length, 2);

    const used = make();
    await used.files.look(never);
    used.files.used();
    used.hide();
    await used.files.look(never);
    assert.equal(used.held.length, 1);
  });

  test('a new copy after one let go of is held', async () => {
    const { files, held, board, hide, letGo, never } = make();
    await files.look(never);
    letGo();
    hide();
    board.count = 8;
    board.copy = { ...board.copy, count: 8 };
    await files.look(never);
    assert.equal(held.length, 2);
  });

  test('pasted with ⌘V: not held by itself again', async () => {
    const { files, held, board, never } = make();
    board.pasted = 7;
    await files.look(never);
    assert.equal(held.length, 0);
  });

  test('a late answer after the panel hid is dropped', async () => {
    const { files, held, state } = make();
    state.waits = true;
    let answer!: () => void;
    const finder = new Promise<void>((resolve) => (answer = resolve));
    const looking = files.look(finder);
    files.clear();
    answer();
    await looking;
    assert.equal(held.length, 0);
    // Hidden while the files were looked at.
    const slow = make({
      isFolder: async () => {
        slow.files.clear();
        return false;
      },
    });
    await slow.files.look(slow.never);
    assert.equal(slow.held.length, 0);
  });

  test('copied again, or something held, while they were looked at: not held', async () => {
    const copiedAgain = make({
      kindsOf: async (paths) => {
        copiedAgain.board.count = 8;
        return paths.map(() => 'image' as const);
      },
    });
    await copiedAgain.files.look(copiedAgain.never);
    assert.equal(copiedAgain.held.length, 0);
    const taken = make({
      kindsOf: async (paths) => {
        taken.state.free = false;
        return paths.map(() => 'image' as const);
      },
    });
    await taken.files.look(taken.never);
    assert.equal(taken.held.length, 0);
  });

  test('files gone are left out; all gone, nothing', async () => {
    const { files, held, state, never } = make();
    state.gone.add('/Users/me/a.png');
    await files.look(never);
    assert.deepEqual(held[0]?.paths, ['/Users/me/b.pdf']);
    const all = make();
    all.state.gone = new Set(all.board.files);
    await all.files.look(all.never);
    assert.equal(all.held.length, 0);
  });

  test('a folder or an app among them, or too many, gives none', async () => {
    const folder = make();
    folder.state.folders.add('/Users/me/b.pdf');
    await folder.files.look(folder.never);
    assert.equal(folder.held.length, 0);
    const many = make();
    many.board.files = Array.from(
      { length: MAX_SELECTED + 1 },
      (_, at) => `/a/${at}.png`,
    );
    await many.files.look(many.never);
    assert.equal(many.held.length, 0);
    const none = make();
    none.board.files = [];
    await none.files.look(none.never);
    assert.equal(none.held.length, 0);
  });

  test('turned off, nothing is kept: a copy let go of could come again', async () => {
    const { files, held, letGo, hide, never } = make();
    await files.look(never);
    letGo();
    hide();
    files.stop();
    await files.look(never);
    assert.equal(held.length, 2);
  });

  test('held as Finder’s selection: not over what is being typed', async () => {
    const pushed: unknown[] = [];
    const holding = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, [], [], {}, 0),
      push: (state) => pushed.push(state),
      newId: () => 'h1',
    });
    const { files, never } = make({
      free: () => holding.asksFinder(),
      hold: (paths, kinds) => holding.hold(paths, 'finder', { kinds }),
    });
    await files.look(never);
    const state = holding.state();
    assert.equal(state?.origin, 'finder');
    assert.ok(!takesHeld(null, state, { typing: true, detached: false }));
    assert.ok(takesHeld(null, state, { typing: false, detached: false }));
  });
});
