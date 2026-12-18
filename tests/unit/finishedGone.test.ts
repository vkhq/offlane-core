// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { runItemId } from '../../shared/launcher/finished';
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

  test('some of them still there: its row stays', () => {
    const { quick, files, run } = setup();
    const id = run(['/in/a.mov', '/in/b.mov'], 0);
    files.delete('/out/a-muted.mov');
    assert.deepEqual(
      quick.finished().map(({ id }) => id),
      [runItemId(id)],
    );
    assert.deepEqual(
      [...quick.finishedFiles()],
      ['/out/a-muted.mov', '/out/b-muted.mov'],
    );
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
    assert.deepEqual(
      [...quick.finishedFiles()],
      ['/out/a-muted.mov', '/out/b-muted.mov'],
    );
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

  test('stops looking at the first file still there', () => {
    const { quick, run, looked } = setup();
    run(['/in/a.mov', '/in/b.mov', '/in/c.mov'], 0);
    looked.length = 0;
    quick.finished();
    assert.deepEqual(looked, ['/out/a-muted.mov']);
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
