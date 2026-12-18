// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { runItemId } from '../../shared/launcher/finished';
import type { Fingerprint } from '../../shared/launcher/undo';
import { stillMade } from '../../src/launcher/features/quickrun';
import { runs } from './quickRunsFake';

describe('a run whose files are gone', () => {
  /** Runs over a file system of names alone, where a file can be taken
   *  away as the person would in Finder. */
  function setup() {
    const files = new Set<string>();
    const looked: string[] = [];
    const made = runs({
      there: (file) => {
        looked.push(file);
        return files.has(file);
      },
    });
    /** Runs `inputs` to their end, each making "<name>-muted.mov", then
     *  hides the panel so the run is a row. */
    const run = (inputs: string[], first: number) => {
      const id = made.quick.start({ toolId: 'mute-video', paths: inputs });
      inputs.forEach((input, at) => {
        const name = input.split('/').pop()!.replace('.mov', '');
        files.add(`/out/${name}-muted.mov`);
        made.end(`${first + at}`, { status: 'done' });
      });
      made.quick.list();
      made.quick.closed();
      return id;
    };
    return { ...made, files, looked, run };
  }

  test('all of them gone: its row goes, and History keeps it', () => {
    const { quick, files, run, sessions } = setup();
    const id = run(['/in/a.mov', '/in/b.mov'], 0);
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [runItemId(id)],
    );
    files.clear();
    assert.deepEqual(quick.finished(), []);
    assert.deepEqual([...quick.finishedFiles()], []);
    // Nothing can be done to it from a row any more.
    assert.equal(quick.rowOf(runItemId(id)), null);
    assert.equal(quick.itemOf(runItemId(id)), null);
    // Its session in History was recorded as it started, and is left be.
    assert.equal(sessions.length, 1);
    assert.ok(sessions[0]);
  });

  test('some of them still there: its row stays, and says what is left', () => {
    const { quick, files, run } = setup();
    const id = run(['/in/a.mov', '/in/b.mov'], 0);
    assert.notEqual(quick.finished()[0].subtitle, '1 of 2 files left');
    files.delete('/out/a-muted.mov');
    const [row] = quick.finished();
    assert.equal(row.id, runItemId(id));
    // Never "All saved" of what is no longer all there.
    assert.equal(row.subtitle, '1 of 2 files left');
    // One file left is opened, as a run that made one would be.
    assert.equal(row.actions[0], 'open');
    assert.deepEqual([...quick.finishedFiles()], ['/out/b-muted.mov']);
    assert.deepEqual(quick.rowOf(runItemId(id))?.outputs, ['/out/b-muted.mov']);
  });

  test('a file put back brings its row back', () => {
    const { quick, files, run } = setup();
    const id = run(['/in/a.mov', '/in/b.mov'], 0);
    files.clear();
    assert.deepEqual(quick.finished(), []);
    // Put back from the Trash, or on a disk mounted again.
    files.add('/out/b-muted.mov');
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [runItemId(id)],
    );
    assert.deepEqual([...quick.finishedFiles()], ['/out/b-muted.mov']);
    assert.notEqual(quick.rowOf(runItemId(id)), null);
  });

  test('one that can try again what failed of it stays, for that', () => {
    const { quick, end, files, state } = setup();
    state.open = true;
    const id = quick.start({
      toolId: 'mute-video',
      paths: ['/in/a.mov', '/in/b.mov'],
    });
    files.add('/out/a-muted.mov');
    end('0', { status: 'done' });
    end('1', { status: 'failed', error: 'No' });
    quick.list();
    quick.closed();
    files.clear();
    const [row] = quick.finished();
    assert.equal(row?.id, runItemId(id));
    assert.ok(row.actions.includes('try-again'));
  });

  test('a gone run makes room for an older one', () => {
    const { quick, files, run } = setup();
    const ids = [
      run(['/in/a.mov'], 0),
      run(['/in/b.mov'], 1),
      run(['/in/c.mov'], 2),
      run(['/in/d.mov'], 3),
    ];
    assert.equal(quick.finished().length, 3);
    files.delete('/out/d-muted.mov');
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [ids[2], ids[1], ids[0]].map(runItemId),
    );
  });

  test('one that made nothing, or failed, stays: it has nothing to lose', () => {
    const { quick, end, run, looked } = setup();
    const failed = quick.start({ toolId: 'mute-video', paths: ['/in/x.mov'] });
    end('0', { status: 'failed', error: 'No' });
    quick.list();
    quick.closed();
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [runItemId(failed)],
    );
    assert.deepEqual(looked, []);
    run(['/in/a.mov'], 1);
    assert.equal(quick.finished().length, 2);
  });

  test('looks at each file of a row once a listing', () => {
    const { quick, run, looked } = setup();
    run(['/in/a.mov', '/in/b.mov', '/in/c.mov'], 0);
    looked.length = 0;
    quick.finished();
    assert.deepEqual(looked, [
      '/out/a-muted.mov',
      '/out/b-muted.mov',
      '/out/c-muted.mov',
    ]);
  });

  test('a card still shown is never looked at', () => {
    const { quick, end, looked, state } = setup();
    state.open = true;
    quick.start({ toolId: 'mute-video', paths: ['/in/a.mov'] });
    end('0', { status: 'done' });
    quick.list();
    assert.deepEqual(quick.finished(), []);
    assert.deepEqual(looked, []);
  });
});

describe('a run’s results are the files it made, not what has its names now', () => {
  /** Runs over a file system where each file has its number on the disk,
   *  as macOS gives a new file a new one. */
  function setup() {
    const files = new Map<string, number>();
    let next = 1;
    const save = (file: string) => files.set(file, next++);
    const fingerprint = (file: string): Fingerprint | null => {
      const ino = files.get(file);
      return ino === undefined
        ? null
        : { size: 1, mtimeMs: ino, ino, file: true };
    };
    const made = runs({
      look: async (file) => fingerprint(file),
      there: (file) => fingerprint(file) ?? false,
    });
    /** Runs `inputs` to their end, each making "<name>-muted.mov", then
     *  hides the panel so the run is a row. */
    const run = async (inputs: string[], first: number) => {
      const id = made.quick.start({ toolId: 'mute-video', paths: inputs });
      inputs.forEach((input, at) => {
        const name = input.split('/').pop()!.replace('.mov', '');
        save(`/out/${name}-muted.mov`);
        made.end(`${first + at}`, { status: 'done' });
      });
      // What each was as its run ended is looked at as it ends.
      await new Promise((resolve) => setImmediate(resolve));
      made.quick.list();
      made.quick.closed();
      return id;
    };
    return { ...made, files, save, run };
  }

  test('a later file saved under a gone one’s name doesn’t bring its row back', async () => {
    const { quick, files, save, run } = setup();
    const first = await run(['/in/a.mov'], 0);
    files.delete('/out/a-muted.mov');
    assert.deepEqual(quick.finished(), []);
    // Something else saves a file of the same name in the same place.
    save('/out/a-muted.mov');
    assert.deepEqual(quick.finished(), []);
    assert.equal(quick.rowOf(runItemId(first)), null);
  });

  test('a later run’s file of the same name is that run’s, not the first’s', async () => {
    const { quick, files, run } = setup();
    const first = await run(['/in/a.mov', '/in/b.mov'], 0);
    files.delete('/out/a-muted.mov');
    const second = await run(['/other/a.mov'], 2);
    const rows = quick.finished();
    assert.deepEqual(
      rows.map(({ id }) => id),
      [runItemId(second), runItemId(first)],
    );
    // The first has only b left: a's place was taken by the second's.
    assert.equal(rows[1].subtitle, '1 of 2 files left');
    assert.deepEqual(quick.rowOf(runItemId(first))?.outputs, [
      '/out/b-muted.mov',
    ]);
    assert.deepEqual(quick.rowOf(runItemId(second))?.outputs, [
      '/out/a-muted.mov',
    ]);
  });

  test('a file that couldn’t be looked at closer counts as there', () => {
    assert.equal(
      stillMade({ size: 1, mtimeMs: 1, ino: 1, file: true }, true),
      true,
    );
    assert.equal(stillMade(undefined, false), false);
    // Not yet looked at as its run ended: what is there is taken as its.
    assert.equal(
      stillMade(undefined, { size: 1, mtimeMs: 1, ino: 2, file: true }),
      true,
    );
    assert.equal(
      stillMade(
        { size: 1, mtimeMs: 1, ino: 1, file: true },
        { size: 9, mtimeMs: 5, ino: 1, file: true },
      ),
      true,
    );
    assert.equal(
      stillMade(
        { size: 1, mtimeMs: 1, ino: 1, file: true },
        { size: 1, mtimeMs: 1, ino: 2, file: true },
      ),
      false,
    );
  });
});
