// SPDX-License-Identifier: GPL-3.0-or-later
// What History says of a run whose results were undone: its session lists
// the run as undone and, once every run of it is, says "Undone" in place of
// its tool's word. Over the real session store and the real quick runs,
// with a queue and a file system in memory.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { Fingerprint } from '../../shared/launcher/undo';
import { recordQuickRun } from '../../src/launcher/features/quickHistory';
import { checkMeta } from '../../src/methods/sessions';
import { SessionStore, UNDONE } from '../../src/storage/sessions';
import { runs } from './quickRunsFake';

const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'undone-history-'));
const stores: SessionStore[] = [];
after(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Quick runs that are put in History, and tell it of an undo, as the
 *  launcher wires them. */
function setUp() {
  const sessions = new SessionStore(path.join(dir, `${stores.length}.db`));
  stores.push(sessions);
  const files = new Map<string, Fingerprint>();
  const trashed: string[] = [];
  const recording: Promise<void>[] = [];
  let changes = 0;
  const parts = runs({
    look: async (file) => files.get(file) ?? null,
    trash: async (file) => {
      trashed.push(file);
      files.delete(file);
    },
    record: (run) =>
      void recording.push(
        recordQuickRun(run, {
          sessions,
          preview: async () => ({ thumbnail: null, duration: null }),
          aspectOf: () => null,
          changed: () => {},
        }),
      ),
    undone: (jobs) => {
      if (sessions.noteUndone(jobs)) changes += 1;
    },
  });
  let ended = 0;
  /** Runs `inputs` to their end, each making "<name>-muted.mov", as the
   *  core records each end; the run's id. */
  const run = async (inputs: string[]) => {
    const id = parts.quick.start({ toolId: 'mute-video', paths: inputs });
    await Promise.all(recording);
    for (const input of inputs) {
      const job = `${ended}`;
      const made = `/out/${path.basename(input, '.mov')}-muted.mov`;
      files.set(made, { size: 10, mtimeMs: 5, ino: ended, file: true });
      parts.end(job, { status: 'done' });
      sessions.setResults(job, [made]);
      sessions.setJobStatus(job, 'done');
      ended += 1;
    }
    return id;
  };
  /** The one session in History, as a page would list it. */
  const only = () => {
    const [session, ...more] = sessions.list();
    assert.ok(session);
    assert.equal(more.length, 0);
    return session;
  };
  return {
    ...parts,
    sessions,
    files,
    trashed,
    run,
    only,
    changes: () => changes,
  };
}

describe('a run that was undone, in History', () => {
  test('⌘Z: its session says "Undone", and lists its runs as undone', async () => {
    const { quick, run, only, changes, trashed } = setUp();
    await run(['/in/a.mov', '/in/b.mov']);
    assert.equal(only().meta.done, 'Muted video');
    assert.equal(only().meta.undone, undefined);

    assert.equal(await quick.undoLatest(), 'Moved 2 files to the Trash');
    assert.equal(trashed.length, 2);
    const { meta } = only();
    assert.equal(meta.done, UNDONE);
    assert.equal(UNDONE, 'Undone');
    assert.deepEqual(meta.undone, ['0', '1']);
    // How each run ended is as it was: it did work.
    assert.deepEqual(meta.jobs, { 0: 'done', 1: 'done' });
    assert.equal(changes(), 1);
  });

  test('Undo on its row says the same', async () => {
    const { quick, run, only, state } = setUp();
    const id = await run(['/in/a.mov']);
    quick.list();
    quick.closed();
    state.open = true;
    const [row] = quick.finished();
    assert.equal(row.id, `run:${id}`);
    await quick.undoRow(row.id);
    assert.equal(only().meta.done, UNDONE);
    assert.deepEqual(only().meta.undone, ['0']);
  });

  test('an Undo that moved nothing leaves History as it was', async () => {
    const { quick, run, only, files, changes } = setUp();
    await run(['/in/a.mov']);
    files.set('/out/a-muted.mov', { size: 99, mtimeMs: 6, ino: 0, file: true });
    assert.match(await quick.undoLatest(), /^Didn’t undo/);
    assert.equal(only().meta.done, 'Muted video');
    assert.equal(only().meta.undone, undefined);
    assert.equal(changes(), 0);
  });

  test('its page saving it again keeps it; a new run of the page starts over', async () => {
    const { quick, run, only, sessions } = setUp();
    await run(['/in/a.mov']);
    await quick.undoLatest();
    const saved = sessions.get(only().id)!;
    // The page knows only its tool's word, and nothing of the undo.
    sessions.save({
      ...saved,
      meta: { jobs: saved.meta.jobs, done: 'Muted video' },
    });
    assert.equal(only().meta.done, UNDONE);
    assert.deepEqual(only().meta.undone, ['0']);
    // Run again there: the session has a run that wasn't undone.
    sessions.save({
      ...saved,
      meta: {
        jobs: { ...saved.meta.jobs, j9: 'running' },
        done: 'Muted video',
      },
    });
    assert.equal(only().meta.done, 'Muted video');
    assert.deepEqual(only().meta.undone, ['0']);
    // And without the run that was: nothing of it is undone.
    sessions.save({
      ...saved,
      meta: { jobs: { j9: 'done' }, done: 'Muted video' },
    });
    assert.equal(only().meta.undone, undefined);
  });

  test('a page can’t say a run was undone', async () => {
    const { run, only, sessions } = setUp();
    await run(['/in/a.mov']);
    const saved = sessions.get(only().id)!;
    sessions.save({ ...saved, meta: { ...saved.meta, undone: ['0'] } });
    assert.equal(only().meta.undone, undefined);
    assert.equal(only().meta.done, 'Muted video');
  });
});

describe('noting an undo in the session store', () => {
  const store = () => {
    const sessions = new SessionStore(path.join(dir, `${stores.length}.db`));
    stores.push(sessions);
    return sessions;
  };
  const session = (id: string, jobs: Record<string, 'done' | 'failed'>) => ({
    id,
    toolId: 'rotate-pdf',
    title: 'plan.pdf',
    summary: '',
    meta: { jobs, doing: 'In progress', done: 'Rotated' },
    state: '{}',
  });

  test('of two runs, one undone keeps the tool’s word until the other is', () => {
    const sessions = store();
    sessions.save(session('one', { a: 'done', b: 'done' }));
    const days: string[][] = [];
    sessions.listen((change) => days.push(change.days));
    assert.equal(sessions.noteUndone(['a']), true);
    assert.equal(sessions.get('one')?.meta.done, 'Rotated');
    assert.deepEqual(sessions.get('one')?.meta.undone, ['a']);
    // Said once, and its day's copy is told to be saved again once.
    assert.equal(sessions.noteUndone(['a']), false);
    assert.equal(days.length, 1);
    assert.equal(sessions.noteUndone(['b', 'b']), true);
    assert.equal(sessions.get('one')?.meta.done, UNDONE);
    assert.deepEqual(sessions.get('one')?.meta.undone, ['a', 'b']);
  });

  test('a session from before runs could be undone reads as it did', () => {
    const sessions = store();
    sessions.save(session('old', { a: 'done' }));
    sessions.save(session('other', { b: 'done' }));
    // A run no session has, and one in another session: this one is left.
    assert.equal(sessions.noteUndone(['nobody’s', '']), false);
    assert.equal(sessions.noteUndone(['b']), true);
    const old = sessions.get('old');
    assert.equal(old?.meta.done, 'Rotated');
    assert.equal('undone' in (old?.meta ?? {}), false);
    assert.deepEqual(
      sessions
        .list()
        .map(({ id }) => id)
        .sort(),
      ['old', 'other'],
    );
  });

  test('a run’s id is never read as part of the question', () => {
    const sessions = store();
    sessions.save(session('one', { a: 'done' }));
    assert.equal(sessions.noteUndone(['a"', '$.jobs', 'a".x']), false);
    assert.equal(sessions.get('one')?.meta.undone, undefined);
    // One that can't be asked about doesn't fail the run beside it.
    assert.equal(sessions.noteUndone(['a\\', 'a']), true);
    assert.deepEqual(sessions.get('one')?.meta.undone, ['a']);
  });
});

describe('a session’s meta from outside', () => {
  test('lists as undone only runs it has, once each', () => {
    assert.deepEqual(
      checkMeta({
        jobs: { a: 'done', b: 'done' },
        done: 'Undone',
        undone: ['a', 'a', 'zz', 7, null, '__proto__'],
      }),
      { jobs: { a: 'done', b: 'done' }, done: 'Undone', undone: ['a'] },
    );
    assert.deepEqual(checkMeta({ jobs: { a: 'done' }, undone: 'a' }), {
      jobs: { a: 'done' },
    });
    assert.deepEqual(checkMeta({ undone: ['a'] }), {});
  });
});
