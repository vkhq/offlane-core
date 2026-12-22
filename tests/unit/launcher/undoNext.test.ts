// SPDX-License-Identifier: GPL-3.0-or-later
// What ⌘Z with nothing typed would undo now, said by the same steps that
// undo it, over the real Pins, Quick Add and runs: a hide while the panel
// shows, then what Quick Add just added, then the newest run. And the
// watch that tells a face each time that changes, also when ten seconds
// run out.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { QuickAdd } from '../../../src/agenda/quickAdd';
import { Pins } from '../../../src/launcher/features/pins';
import { QuickAddView } from '../../../src/launcher/features/quickAdd';
import { LauncherStore } from '../../../src/launcher/store';
import {
  launcherUndoSteps,
  undoFirst,
  undoNext,
  UndoWatch,
} from '../../../src/launcher/undoOrder';
import { Views } from '../../../src/launcher/views';
import {
  type Fingerprint,
  UNDO_KEY_MS,
  type UndoNext,
} from '../../../shared/launcher/undo';
import { runs } from '../quickRunsFake';

const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'launcher-undo-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

const NOTHING: UndoNext = { what: null, until: null };

/** The launcher's three parts ⌘Z asks, on one clock, the panel showing,
 *  with `poke` called as the service calls it. */
function setUp(poke: () => void = () => {}) {
  const files = new Map<string, Fingerprint>();
  const trashed: string[] = [];
  const notesGone: string[] = [];
  /** What each ⌘Z wrote to the log. */
  const lines: string[] = [];
  const parts = runs({
    look: async (file) => files.get(file) ?? null,
    trash: async (file) => {
      trashed.push(file);
      files.delete(file);
    },
    changed: () => poke(),
  });
  const { clock, state } = parts;
  const store = new LauncherStore(path.join(dir, `launcher-${++n}.json`));
  const pins = new Pins({
    store,
    now: () => clock.now,
    nameOf: (id) => id,
    actionName: () => null,
    heldRow: () => null,
    undoChanged: () => poke(),
  });
  const quickAdd = new QuickAdd({
    helper: () => null,
    agenda: { add: async () => ({}) as never, refresh: () => {} },
    notes: () => ({
      create: async () => ({ id: `P-${++n}` }),
      remove: async (id: string) => {
        notesGone.push(id);
      },
    }),
    now: () => clock.now,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  quickAdd.watch(() => poke());
  const view = new QuickAddView({
    quickAdd,
    views: new Views(() => {}),
    use: {
      pasteReady: () => false,
      selectedText: async () => null,
      browserInFront: () => false,
      readPage: async () => {
        throw new Error('No browser');
      },
    },
    now: () => clock.now,
  });
  const steps = launcherUndoSteps({
    visible: () => state.open,
    pins,
    quickAdd: view,
    runs: parts.quick,
  });
  /** Runs one file to its end, making "<name>-muted.mov"; its id. */
  let jobs = 0;
  const run = (input: string) => {
    const id = parts.quick.start({ toolId: 'mute-video', paths: [input] });
    const name = path.basename(input, '.mov');
    files.set(`/out/${name}-muted.mov`, {
      size: 10,
      mtimeMs: 5,
      ino: jobs,
      file: true,
    });
    parts.end(`${jobs}`, { status: 'done' });
    jobs += 1;
    return id;
  };
  const note = () => quickAdd.add('buy milk', 'note');
  const hide = () => pins.run('tool:compress-video', 'hide-item');
  return {
    ...parts,
    pins,
    quickAdd,
    steps,
    run,
    note,
    hide,
    files,
    trashed,
    notesGone,
    next: () => undoNext(steps),
    undo: () => undoFirst(steps, (line) => lines.push(line)),
    lines,
  };
}

describe('what ⌘Z would undo now', () => {
  test('nothing: said as nothing, and ⌘Z undoes nothing', async () => {
    const { next, undo } = setUp();
    assert.deepEqual(next(), NOTHING);
    assert.equal(await undo(), 'Nothing to undo');
  });

  test('a run alone, by its card’s id, for ten seconds after it ends', async () => {
    const { next, undo, run, clock, state, trashed } = setUp();
    const ended = clock.now;
    const runId = run('/in/a.mov');
    const said = { what: 'run', runId, until: ended + UNDO_KEY_MS };
    assert.deepEqual(next(), said);
    // Only while the panel shows, as ⌘Z undoes it only then.
    state.open = false;
    assert.deepEqual(next(), NOTHING);
    state.open = true;
    clock.now = ended + UNDO_KEY_MS;
    assert.deepEqual(next(), said);
    assert.equal(await undo(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
    assert.deepEqual(next(), NOTHING);
  });

  test('a run’s window runs out', () => {
    const { next, run, clock } = setUp();
    run('/in/a.mov');
    clock.now += UNDO_KEY_MS + 1;
    assert.deepEqual(next(), NOTHING);
  });

  test('Quick Add, then a run: the Quick Add first, then the run', async () => {
    const { next, undo, run, note, clock, notesGone, trashed } = setUp();
    const added = clock.now;
    await note();
    clock.now += 2000;
    const runId = run('/in/a.mov');
    assert.deepEqual(next(), {
      what: 'quickAdd',
      until: added + UNDO_KEY_MS,
    });
    assert.equal(await undo(), 'Moved to Pad’s Bin');
    assert.equal(notesGone.length, 1);
    assert.deepEqual(trashed, []);
    assert.deepEqual(next(), {
      what: 'run',
      runId,
      until: added + 2000 + UNDO_KEY_MS,
    });
    assert.equal(await undo(), 'Moved 1 file to the Trash');
    assert.deepEqual(next(), NOTHING);
  });

  test('Quick Add, whose window runs out first: then the run', async () => {
    const { next, run, note, clock } = setUp();
    await note();
    clock.now += 2000;
    const runId = run('/in/a.mov');
    clock.now += UNDO_KEY_MS - 1000;
    assert.deepEqual(next(), {
      what: 'run',
      runId,
      until: clock.now + 1000,
    });
  });

  test('a hide, then a run, across the panel hiding and showing again', async () => {
    const { next, undo, run, hide, clock, state, pins, trashed } = setUp();
    const hidAt = clock.now;
    hide();
    clock.now += 1000;
    const runId = run('/in/a.mov');
    const hidden = { what: 'hide', until: hidAt + UNDO_KEY_MS };
    assert.deepEqual(next(), hidden);
    // Hidden: ⌘Z would undo neither, and leaves the hide kept.
    state.open = false;
    assert.deepEqual(next(), NOTHING);
    assert.equal(await undo(), 'Nothing to undo');
    clock.now += 3000;
    state.open = true;
    assert.deepEqual(next(), hidden);
    assert.equal(await undo(), 'Shown again');
    assert.equal(pins.isOff('tool:compress-video'), false);
    assert.deepEqual(trashed, []);
    assert.deepEqual(next(), {
      what: 'run',
      runId,
      until: hidAt + 1000 + UNDO_KEY_MS,
    });
  });

  test('a hide brought back in Settings is no longer what ⌘Z undoes', () => {
    const { next, hide, pins } = setUp();
    hide();
    pins.remove('tool:compress-video');
    assert.deepEqual(next(), NOTHING);
  });

  test('a run whose files changed since is said, and ⌘Z then says what it left', async () => {
    const { next, undo, run, clock, files, trashed } = setUp();
    const ended = clock.now;
    const runId = run('/in/a.mov');
    files.set('/out/a-muted.mov', {
      size: 99,
      mtimeMs: 6,
      ino: 0,
      file: true,
    });
    const said = { what: 'run', runId, until: ended + UNDO_KEY_MS };
    assert.deepEqual(next(), said);
    assert.equal(
      await undo(),
      'Didn’t undo: “a-muted.mov” has changed since the run.',
    );
    assert.deepEqual(trashed, []);
    // Left as it was: ⌘Z still means it, for the rest of its window.
    assert.deepEqual(next(), said);
  });

  test('a run that made nothing is never said, as ⌘Z would undo nothing', async () => {
    const { next, undo, quick, end } = setUp();
    quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    end('0', { status: 'failed' });
    assert.deepEqual(next(), NOTHING);
    assert.equal(await undo(), 'Nothing to undo');
  });
});

describe('told as it changes', () => {
  function watched() {
    const told: UndoNext[] = [];
    const waits: { at: number; fn: () => void; stopped: boolean }[] = [];
    // The watch is made once the parts are, as in the service.
    let watch: UndoWatch | null = null;
    const parts = setUp(() => watch?.poke());
    const { clock } = parts;
    watch = new UndoWatch({
      next: parts.next,
      tell: (next) => told.push(next),
      now: () => clock.now,
      later: (fn, ms) => {
        const wait = { at: clock.now + ms, fn, stopped: false };
        waits.push(wait);
        return () => {
          wait.stopped = true;
        };
      },
    });
    /** Moves the clock to `to`, and ends every wait due by then. */
    const tick = (to: number) => {
      clock.now = to;
      for (const wait of waits.splice(0)) {
        if (wait.stopped) continue;
        if (wait.at <= to) wait.fn();
        else waits.push(wait);
      }
    };
    const live = () => waits.filter(({ stopped }) => !stopped);
    return { ...parts, watch, told, tick, live };
  }

  test('at each change, and as each window runs out', async () => {
    const { watch, told, tick, live, clock, note, run, hide, state, undo } =
      watched();
    watch.poke();
    assert.deepEqual(told, [NOTHING]);
    const t0 = clock.now;
    await note();
    assert.deepEqual(told.at(-1), { what: 'quickAdd', until: t0 + 10_000 });
    // A run ending behind it changes nothing told.
    tick(t0 + 1000);
    const runId = run('/in/a.mov');
    assert.equal(told.length, 2);
    // One wait, for the window told.
    assert.equal(live().length, 1);
    tick(t0 + 10_000);
    assert.equal(told.length, 2);
    tick(t0 + 10_001);
    assert.deepEqual(told.at(-1), { what: 'run', runId, until: t0 + 11_000 });
    tick(t0 + 11_001);
    assert.deepEqual(told.at(-1), NOTHING);
    assert.equal(live().length, 0);
    // A hide; the panel hiding and showing again; the hide undone.
    hide();
    assert.deepEqual(told.at(-1), { what: 'hide', until: t0 + 21_001 });
    state.open = false;
    watch.poke();
    assert.deepEqual(told.at(-1), NOTHING);
    state.open = true;
    watch.poke();
    assert.deepEqual(told.at(-1), { what: 'hide', until: t0 + 21_001 });
    const before = told.length;
    assert.equal(await undo(), 'Shown again');
    assert.equal(told.length, before + 1);
    assert.deepEqual(told.at(-1), NOTHING);
    assert.equal(live().length, 0);
  });

  test('Quick Add taken back by its own row is told too', async () => {
    const { watch, told, note, quickAdd } = watched();
    watch.poke();
    const added = await note();
    assert.equal(told.at(-1)?.what, 'quickAdd');
    await quickAdd.undo(added.token);
    assert.deepEqual(told.at(-1), NOTHING);
  });

  test('a run undone from ⌘Z is told, once', async () => {
    const { watch, told, run, undo } = watched();
    watch.poke();
    const runId = run('/in/a.mov');
    assert.equal(told.at(-1)?.what, 'run');
    assert.equal((told.at(-1) as { runId: string }).runId, runId);
    const before = told.length;
    assert.equal(await undo(), 'Moved 1 file to the Trash');
    watch.poke();
    assert.deepEqual(told.slice(before), [NOTHING]);
  });

  test('forgotten as the launcher turns off: told afresh after', () => {
    const { watch, told } = watched();
    watch.poke();
    watch.poke();
    assert.equal(told.length, 1);
    watch.reset();
    watch.poke();
    assert.deepEqual(told, [NOTHING, NOTHING]);
  });

  test('a mistake in telling is logged, and the next change still told', () => {
    const logged: string[] = [];
    let fail = true;
    const told: UndoNext[] = [];
    let next: UndoNext = NOTHING;
    const watch = new UndoWatch({
      next: () => next,
      tell: (said) => {
        if (fail) throw new Error('gone');
        told.push(said);
      },
      log: (message) => logged.push(message),
      later: () => () => {},
    });
    watch.poke();
    assert.equal(logged.length, 1);
    fail = false;
    next = { what: 'quickAdd', until: 5 };
    watch.poke();
    assert.deepEqual(told, [next]);
  });
});

describe('what the log says of each ⌘Z', () => {
  test('nothing asked: refused, as there is nothing to undo', async () => {
    const { undo, lines } = setUp();
    await undo();
    assert.deepEqual(lines, [
      'Undo asked: nothing. Answered: refused (nothing to undo).',
    ]);
  });

  test('a run undone: which run, and how many files went', async () => {
    const { undo, run, lines } = setUp();
    const runId = run('/in/a.mov');
    await undo();
    assert.deepEqual(lines, [
      `Undo asked: run ${runId}. Answered: undone (1 file moved to the Trash, 0 left).`,
    ]);
    // Once a request: the second finds nothing.
    await undo();
    assert.equal(lines.length, 2);
    assert.equal(
      lines[1],
      'Undo asked: nothing. Answered: refused (nothing to undo).',
    );
  });

  test('a run whose file changed: refused, with why, and no file’s name', async () => {
    const { undo, run, files, lines } = setUp();
    const runId = run('/in/secret plan.mov');
    files.set('/out/secret plan-muted.mov', {
      size: 99,
      mtimeMs: 6,
      ino: 0,
      file: true,
    });
    assert.match(await undo(), /secret plan-muted\.mov/);
    assert.deepEqual(lines, [
      `Undo asked: run ${runId}. Answered: refused (1 file changed since the run).`,
    ]);
    assert.doesNotMatch(lines.join('\n'), /secret|\/out\/|\/in\//);
  });

  test('a run whose file is another run’s too: refused, and not as changed', async () => {
    const { undo, run, quick, end, lines } = setUp();
    run('/in/a.mov');
    // A second run records the very file the first made, still as both
    // left it.
    const runId = quick.start({
      toolId: 'mute-video',
      paths: ['/elsewhere/a.mov'],
    });
    end('1', { status: 'done' });
    assert.equal(
      await undo(),
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.deepEqual(lines, [
      `Undo asked: run ${runId}. Answered: refused (1 file also another run’s).`,
    ]);
  });

  test('a hide and a Quick Add are named by what they are, never by what was typed', async () => {
    const { undo, hide, note, lines } = setUp();
    hide();
    await undo();
    await note();
    await undo();
    assert.deepEqual(lines, [
      'Undo asked: a hide. Answered: undone.',
      'Undo asked: a Quick Add. Answered: undone.',
    ]);
  });

  test('a step that fails is noted as refused, and still fails', async () => {
    const lines: string[] = [];
    const failing = {
      next: () => ({ what: 'run' as const, runId: 'r1', until: 5 }),
      undo: () => Promise.reject(new Error('/private/path went wrong')),
    };
    await assert.rejects(
      undoFirst([failing], (line) => lines.push(line)),
      /went wrong/,
    );
    assert.deepEqual(lines, [
      'Undo asked: run r1. Answered: refused (it failed).',
    ]);
  });

  test('a step with nothing by the time it is asked gives way, in one line', async () => {
    const lines: string[] = [];
    const gone = {
      next: () => ({ what: 'hide' as const, until: 5 }),
      undo: () => null,
    };
    const there = {
      next: () => ({ what: 'quickAdd' as const, until: 5 }),
      undo: () => ({ said: 'Removed', undone: true }),
    };
    assert.equal(
      await undoFirst([gone, there], (line) => lines.push(line)),
      'Removed',
    );
    assert.equal(
      await undoFirst([gone], (line) => lines.push(line)),
      'Nothing to undo',
    );
    assert.deepEqual(lines, [
      'Undo asked: a Quick Add. Answered: undone.',
      'Undo asked: a hide. Answered: refused (nothing to undo).',
    ]);
  });

  test('a log that fails changes nothing of the undo', async () => {
    const { steps, run, trashed } = setUp();
    run('/in/a.mov');
    const said = await undoFirst(steps, () => {
      throw new Error('The log is full');
    });
    assert.equal(said, 'Moved 1 file to the Trash');
    assert.equal(trashed.length, 1);
  });
});
