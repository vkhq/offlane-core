import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  claimedByOthers,
  type Fingerprint,
  originalsOf,
  undoNote,
  undoPlan,
} from '../../shared/launcher/undo';
import { runs } from './quickRunsFake';

const print = (more: Partial<Fingerprint> = {}): Fingerprint => ({
  size: 10,
  mtimeMs: 5,
  ino: 1,
  file: true,
  ...more,
});

describe('what Undo may move to the Trash', () => {
  const plan = (more: Partial<Parameters<typeof undoPlan>[0]> = {}) =>
    undoPlan({
      made: ['/out/a.mov'],
      recorded: new Map([['/out/a.mov', print()]]),
      now: new Map([['/out/a.mov', print()]]),
      originals: new Set(['/in/a.mov']),
      others: new Set(),
      ...more,
    });

  test('a file the run recorded, unchanged', () => {
    assert.deepEqual(plan(), { trash: ['/out/a.mov'], left: [], theirs: [] });
  });

  test('one changed, replaced, made a link, or gone since, is left', () => {
    for (const now of [
      print({ size: 11 }),
      print({ mtimeMs: 6 }),
      print({ ino: 2 }),
      print({ file: false }),
      null,
    ]) {
      assert.deepEqual(plan({ now: new Map([['/out/a.mov', now]]) }).trash, []);
    }
  });

  test('never an original, nor what another run made, nor one never recorded', () => {
    assert.deepEqual(plan({ originals: new Set(['/out/a.mov']) }).trash, []);
    assert.deepEqual(plan({ others: new Set(['/out/a.mov']) }).trash, []);
    assert.deepEqual(plan({ recorded: new Map() }).trash, []);
    assert.deepEqual(
      plan({ recorded: new Map([['/out/a.mov', null]]) }).trash,
      [],
    );
  });

  test('one left only as another run’s is told apart from one changed', () => {
    // Unchanged, but another run's too, or one a run was run on.
    for (const more of [
      { others: new Set(['/out/a.mov']) },
      { originals: new Set(['/out/a.mov']) },
    ]) {
      assert.deepEqual(plan(more), {
        trash: [],
        left: ['/out/a.mov'],
        theirs: ['/out/a.mov'],
      });
    }
    // Changed since, whoever else claims it: changed.
    assert.deepEqual(
      plan({
        others: new Set(['/out/a.mov']),
        now: new Map([['/out/a.mov', print({ size: 11 })]]),
      }),
      { trash: [], left: ['/out/a.mov'], theirs: [] },
    );
  });

  test('a file another run was run on is its original only while still the one it took', () => {
    const originals = (
      now: Fingerprint | null,
      taken: Fingerprint | null | undefined,
      own: string[] = [],
    ) => [
      ...originalsOf({
        made: ['/out/a.mov'],
        now: new Map([['/out/a.mov', now]]),
        own,
        others: [
          new Map([['/in/a.mov', print()]]),
          new Map(taken === undefined ? [] : [['/out/a.mov', taken]]),
        ],
      }),
    ];
    assert.deepEqual(originals(print(), print()), ['/out/a.mov']);
    // Another file is there now, or none is.
    assert.deepEqual(originals(print({ ino: 2 }), print()), []);
    assert.deepEqual(originals(print({ size: 11 }), print()), []);
    assert.deepEqual(originals(null, print()), []);
    // With no record of the file that run took, its path decides.
    assert.deepEqual(originals(print({ ino: 2 }), null), ['/out/a.mov']);
    // No run was run on it.
    assert.deepEqual(originals(print(), undefined), []);
    // What the run itself was run on is never moved, whatever is there.
    assert.deepEqual(originals(print({ ino: 2 }), undefined, ['/out/a.mov']), [
      '/out/a.mov',
    ]);
  });

  test('another run claims a file only while its record of it still matches', () => {
    const claimed = (
      now: Fingerprint | null,
      ...others: (Fingerprint | null)[]
    ) => [
      ...claimedByOthers({
        made: ['/out/a.mov'],
        now: new Map([['/out/a.mov', now]]),
        others: others.map((was) => new Map([['/out/a.mov', was]])),
      }),
    ];
    // Still as another run left it: one's or several's.
    assert.deepEqual(claimed(print(), print()), ['/out/a.mov']);
    assert.deepEqual(claimed(print(), print({ ino: 2 }), print()), [
      '/out/a.mov',
    ]);
    // Gone, replaced or changed since that run, or never looked at by it.
    assert.deepEqual(claimed(null, print()), []);
    assert.deepEqual(claimed(print({ ino: 2 }), print()), []);
    assert.deepEqual(claimed(print({ size: 11 }), print()), []);
    assert.deepEqual(claimed(print(), null), []);
    // No other run made it, or none made anything of that name.
    assert.deepEqual(claimed(print()), []);
    assert.deepEqual(
      [
        ...claimedByOthers({
          made: ['/out/a.mov'],
          now: new Map([['/out/a.mov', print()]]),
          others: [new Map([['/out/b.mov', print()]])],
        }),
      ],
      [],
    );
  });

  test('what it says', () => {
    assert.equal(undoNote(5, 0), 'Moved 5 files to the Trash');
    assert.equal(undoNote(1, 0), 'Moved 1 file to the Trash');
    assert.equal(
      undoNote(4, 1),
      'Moved 4 files to the Trash. 1 file has changed since the run, so it was left.',
    );
    assert.equal(
      undoNote(4, 1, 'a.mov'),
      'Moved 4 files to the Trash. “a.mov” has changed since the run, so it was left.',
    );
    assert.equal(
      undoNote(3, 2),
      'Moved 3 files to the Trash. 2 files have changed since the run, so they were left.',
    );
    assert.equal(undoNote(0, 0), 'Nothing to undo');
    assert.equal(
      undoNote(0, 1, 'clip-muted.mov'),
      'Didn’t undo: “clip-muted.mov” has changed since the run.',
    );
    assert.equal(
      undoNote(0, 2),
      'Didn’t undo: 2 files have changed since the run.',
    );
    // Left as another run's: never said to have changed.
    assert.equal(
      undoNote(0, 1, undefined, { count: 1, name: 'a-muted.mov' }),
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.equal(
      undoNote(0, 3, 'b.mov', { count: 2 }),
      'Didn’t undo: “b.mov” has changed since the run, and 2 files are also another run’s.',
    );
    assert.equal(
      undoNote(2, 1, undefined, { count: 1, name: 'c.mov' }),
      'Moved 2 files to the Trash. “c.mov” is also another run’s, so it was left.',
    );
  });
});

describe('Undo', () => {
  /** Runs over a file system in memory, where what is trashed goes. */
  function undoable() {
    const files = new Map<string, Fingerprint>();
    const trashed: string[] = [];
    const setup = runs({
      look: async (file) => files.get(file) ?? null,
      trash: async (file) => {
        trashed.push(file);
        files.delete(file);
      },
    });
    /** Runs `inputs` to their end, each making "<name>-muted.mov". */
    const run = (inputs: string[], first: number) => {
      const id = setup.quick.start({ toolId: 'mute-video', paths: inputs });
      inputs.forEach((input, at) => {
        const name = input.split('/').pop()!.replace('.mov', '');
        files.set(`/out/${name}-muted.mov`, print({ ino: first + at }));
        setup.end(`${first + at}`, { status: 'done' });
      });
      return id;
    };
    return { ...setup, files, trashed, run };
  }

  test('⌘Z within ten seconds moves the run’s files; a second does nothing', async () => {
    const { quick, trashed, run, clock } = undoable();
    run(['/in/a.mov', '/in/b.mov'], 0);
    clock.now += 9000;
    assert.equal(await quick.undoLatest(), 'Moved 2 files to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out/b-muted.mov']);
    assert.equal(await quick.undoLatest(), 'Nothing to undo');
    assert.equal(trashed.length, 2);
    assert.deepEqual(quick.list(), []);
  });

  test('two ⌘Z at once: once', async () => {
    const { quick, trashed, run } = undoable();
    run(['/in/a.mov'], 0);
    const [first, second] = await Promise.all([
      quick.undoLatest(),
      quick.undoLatest(),
    ]);
    assert.equal(first, 'Moved 1 file to the Trash');
    assert.equal(second, 'Nothing to undo');
    assert.equal(trashed.length, 1);
  });

  test('after ten seconds the key does nothing', async () => {
    const { quick, trashed, run, clock } = undoable();
    run(['/in/a.mov'], 0);
    clock.now += 10_001;
    assert.equal(await quick.undoLatest(), 'Nothing to undo');
    assert.deepEqual(trashed, []);
  });

  test('a file edited since is left alone, and said', async () => {
    const { quick, trashed, run, files } = undoable();
    run(['/in/a.mov', '/in/b.mov'], 0);
    files.set('/out/a-muted.mov', print({ ino: 0, size: 99 }));
    assert.equal(
      await quick.undoLatest(),
      'Moved 1 file to the Trash. “a-muted.mov” has changed since the run, so it was left.',
    );
    assert.deepEqual(trashed, ['/out/b-muted.mov']);
  });

  test('a file already gone isn’t said to have been left', async () => {
    const { quick, trashed, run, files } = undoable();
    run(['/in/a.mov', '/in/b.mov'], 0);
    // The person put one in the Trash themselves.
    files.delete('/out/a-muted.mov');
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/b-muted.mov']);
  });

  test('its row, for its ten minutes, from ⌘K', async () => {
    const { quick, trashed, run, clock } = undoable();
    const id = run(['/in/a.mov'], 0);
    quick.list();
    quick.closed();
    const [row] = quick.finished();
    assert.ok(row.actions.includes('undo'));
    clock.now += 9 * 60_000;
    assert.deepEqual(await quick.undoRow(`run:${id}`), {
      said: 'Moved 1 file to the Trash',
      slow: false,
      whole: false,
    });
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
    assert.deepEqual(quick.finished(), []);
    assert.throws(() => quick.undoRow(`run:${id}`), /offered/);
  });

  test('a folder the run made for its files goes once they leave it empty', async () => {
    const files = new Map<string, Fingerprint>();
    const trashed: string[] = [];
    // What is in each folder, as the disk would say.
    const inside = new Map<string, string[]>();
    const setup = runs({
      look: async (file) => files.get(file) ?? null,
      trash: async (file) => {
        trashed.push(file);
        files.delete(file);
        for (const [dir, names] of inside) {
          inside.set(
            dir,
            names.filter((name) => `${dir}/${name}` !== file),
          );
        }
      },
      emptyFolder: async (dir) =>
        (inside.get(dir) ?? ['not known']).every(
          (name) => name === '.DS_Store',
        ),
    });
    const { quick, folders, end } = setup;
    // Two runs: one whose folder holds only its file, one whose folder
    // the person put a file of their own in. The save folder itself is
    // never one a run made.
    quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    folders.set('0', ['/out']);
    inside.set('/out', ['a-muted.mov', '.DS_Store']);
    files.set('/out/a-muted.mov', print({ ino: 0 }));
    end('0', { status: 'done' });
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out']);

    trashed.length = 0;
    quick.start({ toolId: 'mute-video', paths: ['/in/b.mov'] });
    folders.set('1', ['/out']);
    inside.set('/out', ['b-muted.mov', 'mine.txt']);
    files.set('/out/b-muted.mov', print({ ino: 1 }));
    end('1', { status: 'done' });
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/b-muted.mov']);
  });

  test('a folder the run owned whole goes with its files, whatever it holds', async () => {
    const files = new Map<string, Fingerprint>();
    const trashed: string[] = [];
    const folders = new Set(['/out/Report_files']);
    const setup = runs({
      look: async (file) =>
        folders.has(file)
          ? print({ ino: 7, file: false })
          : (files.get(file) ?? null),
      trash: async (file) => {
        trashed.push(file);
        files.delete(file);
        folders.delete(file);
      },
      realFolder: async (dir) => folders.has(dir),
    });
    setup.quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    setup.owned.set('0', ['/out/Report_files']);
    files.set('/out/a-muted.mov', print({ ino: 0 }));
    setup.end('0', { status: 'done' });
    assert.equal(await setup.quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out/Report_files']);
  });

  test('another folder put in the place of one owned whole stays', async () => {
    const trashed: string[] = [];
    let folder: Fingerprint | null = print({ ino: 7, file: false });
    const setup = runs({
      look: async (file) =>
        file === '/out/Report_files' ? folder : print({ ino: 0 }),
      trash: async (file) => void trashed.push(file),
      realFolder: async () => true,
    });
    const undone = async (id: string) => {
      setup.quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
      setup.owned.set(id, ['/out/Report_files']);
      setup.end(id, { status: 'done' });
      // Its looks are in before anything takes the folder's place.
      await new Promise((resolve) => setImmediate(resolve));
    };
    await undone('0');
    folder = print({ ino: 8, file: false });
    await setup.quick.undoLatest();
    assert.deepEqual(trashed, ['/out/a-muted.mov']);

    // Nor is one that couldn't be looked at as the run ended.
    folder = null;
    await undone('1');
    folder = print({ ino: 9, file: false });
    await setup.quick.undoLatest();
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out/a-muted.mov']);
  });

  test('one owned whole stays when none of the run’s files could go, or it is a link', async () => {
    const trashed: string[] = [];
    const left = runs({
      look: async () => null,
      trash: async (file) => void trashed.push(file),
      realFolder: async () => true,
    });
    left.quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    left.owned.set('0', ['/out/a_files']);
    left.end('0', { status: 'done' });
    await left.quick.undoLatest();
    assert.equal(trashed.length, 0);

    const linked = runs({
      look: async () => print({ ino: 0 }),
      trash: async (file) => void trashed.push(file),
      realFolder: async () => false,
    });
    linked.quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    linked.owned.set('0', ['/out/a_files']);
    linked.end('0', { status: 'done' });
    await linked.quick.undoLatest();
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
  });

  test('a folder is left when none of the run’s files could go', async () => {
    const trashed: string[] = [];
    const setup = runs({
      look: async () => null,
      trash: async (file) => void trashed.push(file),
      emptyFolder: async () => true,
    });
    setup.quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    setup.folders.set('0', ['/out']);
    setup.end('0', { status: 'done' });
    await setup.quick.undoLatest();
    assert.deepEqual(trashed, []);
  });

  test('never a file another run made that is still as it left it', async () => {
    const { quick, trashed, run, files, end } = undoable();
    run(['/in/a.mov'], 0);
    // A second run records the very same file, still there as both left
    // it: it is the first's as much as its own.
    quick.start({ toolId: 'mute-video', paths: ['/elsewhere/a.mov'] });
    end('1', { status: 'done' });
    assert.deepEqual(files.get('/out/a-muted.mov'), print({ ino: 0 }));
    assert.equal(
      await quick.undoLatest(),
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.deepEqual(trashed, []);
  });

  test('a run saved under the names of an earlier run’s results, gone since, is undone', async () => {
    const { quick, trashed, run, files, clock } = undoable();
    run(['/in/a.mov', '/in/b.mov'], 0);
    // Both results put in the Trash in Finder.
    files.clear();
    clock.now += 60_000;
    // The same again: results of the same names in the same place.
    const again = run(['/in/a.mov', '/in/b.mov'], 2);
    quick.list();
    quick.closed();
    quick.finished();
    assert.deepEqual(await quick.undoRow(`run:${again}`), {
      said: 'Moved 2 files to the Trash',
      slow: false,
      whole: false,
    });
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out/b-muted.mov']);
  });

  test('a run whose results replaced an earlier run’s of the same names is undone', async () => {
    const { quick, trashed, run } = undoable();
    run(['/in/a.mov', '/in/b.mov'], 0);
    // Not put in the Trash first: the second run's files take their place.
    run(['/in/a.mov', '/in/b.mov'], 2);
    assert.equal(await quick.undoLatest(), 'Moved 2 files to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov', '/out/b-muted.mov']);
  });

  test('a one-file run’s row, changed since: its note is shown whole, and longer', async () => {
    const { quick, trashed, run, files } = undoable();
    const id = run(['/in/solo.mov'], 0);
    quick.list();
    quick.closed();
    quick.finished();
    files.set('/out/solo-muted.mov', print({ ino: 0, size: 99 }));
    assert.deepEqual(await quick.undoRow(`run:${id}`), {
      said: 'Didn’t undo: “solo-muted.mov” has changed since the run.',
      slow: true,
      whole: true,
    });
    assert.deepEqual(trashed, []);
  });

  test('never a file another run was run on', async () => {
    const { quick, trashed, run } = undoable();
    const first = run(['/in/a.mov'], 0);
    quick.list();
    quick.closed();
    quick.finished();
    // What the first made, run on again: it is an original now.
    run(['/out/a-muted.mov'], 1);
    // What was left, and why, is seen whole, long enough to read. It
    // hasn't changed: it is what another run was run on.
    assert.deepEqual(await quick.undoRow(`run:${first}`), {
      said: 'Didn’t undo: “a-muted.mov” is also another run’s.',
      slow: true,
      whole: true,
    });
    assert.deepEqual(trashed, []);
  });

  test('a file made under the name of one a run was run on, gone since, is undone', async () => {
    const { quick, trashed, run, files } = undoable();
    files.set('/out/a-muted.mov', print({ ino: 50 }));
    run(['/out/a-muted.mov'], 0);
    // Put in the Trash in Finder, then made anew by another run.
    files.delete('/out/a-muted.mov');
    run(['/in/a.mov'], 1);
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
  });

  test('never one replaced while a run on it waited its turn, during it or after', async () => {
    const { quick, trashed, run, files, end } = undoable();
    files.set('/out/a-muted.mov', print({ ino: 50 }));
    quick.start({ toolId: 'mute-video', paths: ['/out/a-muted.mov'] });
    const later = run(['/in/a.mov'], 1);
    // Still waiting: it will take whatever is there.
    assert.equal(
      await quick.undoLatest(),
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    // Ended: it took the file made meanwhile.
    end('0', { status: 'done' });
    quick.list();
    quick.closed();
    quick.finished();
    assert.equal(
      (await quick.undoRow(`run:${later}`)).said,
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.deepEqual(trashed, []);
  });

  test('nor one a run took that ends while Undo looks', async () => {
    const files = new Map([['/out/a-muted.mov', print({ ino: 50 })]]);
    const trashed: string[] = [];
    let looking = () => {};
    let ticks = 1;
    const { quick, end } = runs({
      // What is there as it is asked, answered a moment later.
      look: async (file) => {
        const found = files.get(file) ?? null;
        const wait = ticks;
        looking();
        for (let n = 0; n < wait; n += 1) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        return found;
      },
      trash: async (file) => void trashed.push(file),
    });
    quick.start({ toolId: 'mute-video', paths: ['/out/a-muted.mov'] });
    files.set('/out/a-muted.mov', print({ ino: 51 }));
    quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    end('1', { status: 'done' });
    for (let n = 0; n < 3; n += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // The first run ends as Undo looks at what the second made, and its
    // own last look comes back after Undo's.
    looking = () => {
      looking = () => {};
      ticks = 10;
      end('0', { status: 'done' });
    };
    await quick.undoLatest();
    assert.deepEqual(trashed, []);
  });

  test('nor one replaced meanwhile, where the look as its run started comes back last', async () => {
    const files = new Map([['/out/a-muted.mov', print({ ino: 50 })]]);
    const trashed: string[] = [];
    let answer = () => {};
    let held: Promise<void> | null = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { quick, end } = runs({
      // What is there as it is asked; the first answer is slow to come.
      look: async (file) => {
        const found = files.get(file) ?? null;
        const wait = held;
        held = null;
        await wait;
        return found;
      },
      trash: async (file) => void trashed.push(file),
    });
    quick.start({ toolId: 'mute-video', paths: ['/out/a-muted.mov'] });
    files.set('/out/a-muted.mov', print({ ino: 51 }));
    const later = quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    end('1', { status: 'done' });
    // The first took the file made meanwhile, and that is what was there as it
    // ended.
    end('0', { status: 'done' });
    for (let n = 0; n < 3; n += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    answer();
    quick.list();
    quick.closed();
    quick.finished();
    assert.equal(
      (await quick.undoRow(`run:${later}`)).said,
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.deepEqual(trashed, []);
  });

  test('and is left where that run’s file couldn’t be looked at', async () => {
    const { quick, trashed, run } = undoable();
    // Nothing is there to look at as this run starts.
    run(['/out/a-muted.mov'], 0);
    run(['/in/a.mov'], 1);
    assert.equal(
      await quick.undoLatest(),
      'Didn’t undo: “a-muted.mov” is also another run’s.',
    );
    assert.deepEqual(trashed, []);
  });

  test('never the file a run was itself run on, though it saved over it', async () => {
    const { quick, trashed, files, end } = undoable();
    files.set('/out/a-muted.mov', print({ ino: 50 }));
    // Its one output has the name of its other file.
    quick.start({
      toolId: 'mute-video',
      paths: ['/in/a.mov', '/out/a-muted.mov'],
    });
    files.set('/out/a-muted.mov', print({ ino: 51 }));
    end('0', { status: 'done' });
    end('1', { status: 'cancelled' });
    await quick.undoLatest();
    assert.deepEqual(trashed, []);
  });
});
