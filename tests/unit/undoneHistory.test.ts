// SPDX-License-Identifier: GPL-3.0-or-later
// What History says of a run whose results were undone: its session lists
// the run as undone and, once every run of it is, says "Undone" in place of
// its tool's word. A run with a result still there isn't listed. Over the
// real session store and the real quick runs, with a queue and a file
// system in memory.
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
  /** What a job made besides its "<name>-muted.mov", by its id. */
  const extra = new Map<string, string[]>();
  const { outputsOf } = parts.queue;
  parts.queue.outputsOf = (id) => [...outputsOf(id), ...(extra.get(id) ?? [])];
  /**
   * Runs `inputs` to their end, each making "<name>-muted.mov", as the
   * core records each end; the run's id. Those of `how.failed` fail and
   * make nothing; `how.also` names a second result for an input; and a
   * result named in `how.kept` is the file already there, not a new one.
   */
  const run = async (
    inputs: string[],
    how: {
      failed?: string[];
      also?: Record<string, string>;
      kept?: string[];
    } = {},
  ) => {
    const id = parts.quick.start({ toolId: 'mute-video', paths: inputs });
    await Promise.all(recording);
    for (const input of inputs) {
      const job = `${ended}`;
      ended += 1;
      if (how.failed?.includes(input)) {
        parts.end(job, { status: 'failed', error: 'It can’t be read.' });
        sessions.setJobStatus(job, 'failed');
        continue;
      }
      const made = [`/out/${path.basename(input, '.mov')}-muted.mov`];
      const second = how.also?.[input];
      if (second) {
        made.push(second);
        extra.set(job, [second]);
      }
      for (const [at, file] of made.entries()) {
        if (how.kept?.includes(file)) continue;
        files.set(file, {
          size: 10,
          mtimeMs: 5,
          ino: ended * 10 + at,
          file: true,
        });
      }
      parts.end(job, { status: 'done' });
      sessions.setResults(job, made);
      sessions.setJobStatus(job, 'done');
    }
    return id;
  };
  /** The meta of the session that holds job `job`. */
  const metaOf = (job: string) => {
    const found = sessions
      .list()
      .filter(({ meta }) => Object.hasOwn(meta.jobs ?? {}, job));
    assert.equal(found.length, 1);
    return found[0].meta;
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
    metaOf,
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

describe('a run undone in part, in History', () => {
  /** A result as it is after something else wrote to it. */
  const changed = { size: 99, mtimeMs: 6, ino: 77, file: true };

  test('one of two left as another run’s: only the other is listed', async () => {
    const { quick, run, metaOf, clock, trashed } = setUp();
    // An earlier run made the same file, and it is still as that run left
    // it when the later one ends.
    await run(['/x/b.mov']);
    clock.now += 60_000;
    await run(['/in/a.mov', '/in/b.mov'], { kept: ['/out/b-muted.mov'] });
    assert.equal(
      await quick.undoLatest(),
      'Moved 1 file to the Trash. “b-muted.mov” is also another run’s, so it was left.',
    );
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
    const meta = metaOf('1');
    assert.deepEqual(meta.undone, ['1']);
    // Not every run of it: its tool's word stays, never "Undone".
    assert.equal(meta.done, 'Muted video');
    assert.deepEqual(meta.jobs, { 1: 'done', 2: 'done' });
    // The earlier run's session is as it was.
    assert.equal(metaOf('0').undone, undefined);
    assert.equal(metaOf('0').done, 'Muted video');
  });

  test('one of two left as changed: only the other is listed', async () => {
    const { quick, run, only, files, changes } = setUp();
    await run(['/in/a.mov', '/in/b.mov']);
    files.set('/out/b-muted.mov', changed);
    assert.match(await quick.undoLatest(), /^Moved 1 file to the Trash\. /);
    assert.deepEqual(only().meta.undone, ['0']);
    assert.equal(only().meta.done, 'Muted video');
    assert.equal(changes(), 1);
  });

  test('one the Trash refused is left: its job isn’t listed', async () => {
    const sessions = new SessionStore(path.join(dir, `${stores.length}.db`));
    stores.push(sessions);
    const recording: Promise<void>[] = [];
    const parts = runs({
      look: async () => ({ size: 10, mtimeMs: 5, ino: 1, file: true }),
      trash: async (file) => {
        if (file === '/out/b-muted.mov') throw new Error('The Trash is full');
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
      undone: (jobs) => void sessions.noteUndone(jobs),
    });
    parts.quick.start({
      toolId: 'mute-video',
      paths: ['/in/a.mov', '/in/b.mov'],
    });
    await Promise.all(recording);
    parts.end('0', { status: 'done' });
    parts.end('1', { status: 'done' });
    await parts.quick.undoLatest();
    const [session] = sessions.list();
    assert.deepEqual(session.meta.undone, ['0']);
    assert.equal(session.meta.done, 'Muted video');
  });

  test('one of three the person had deleted isn’t left: all are undone', async () => {
    const { quick, run, only, files, trashed } = setUp();
    await run(['/in/a.mov', '/in/b.mov', '/in/c.mov']);
    files.delete('/out/c-muted.mov');
    assert.equal(await quick.undoLatest(), 'Moved 2 files to the Trash');
    assert.equal(trashed.length, 2);
    assert.deepEqual(only().meta.undone, ['0', '1', '2']);
    assert.equal(only().meta.done, UNDONE);
  });

  test('one result of a job with two left: the job isn’t undone', async () => {
    const { quick, run, only, files, trashed, changes } = setUp();
    await run(['/in/a.mov'], { also: { '/in/a.mov': '/out/a-sound.m4a' } });
    files.set('/out/a-sound.m4a', changed);
    assert.match(await quick.undoLatest(), /^Moved 1 file to the Trash\. /);
    assert.deepEqual(trashed, ['/out/a-muted.mov']);
    assert.equal(only().meta.undone, undefined);
    assert.equal(only().meta.done, 'Muted video');
    assert.equal(changes(), 0);
  });

  test('both results of a job with two gone: the job is undone', async () => {
    const { quick, run, only } = setUp();
    await run(['/in/a.mov'], { also: { '/in/a.mov': '/out/a-sound.m4a' } });
    assert.equal(await quick.undoLatest(), 'Moved 2 files to the Trash');
    assert.deepEqual(only().meta.undone, ['0']);
    assert.equal(only().meta.done, UNDONE);
  });

  test('a failed job beside an undone one goes with it, as before', async () => {
    const { quick, run, only } = setUp();
    await run(['/in/a.mov', '/in/b.mov'], { failed: ['/in/b.mov'] });
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(only().meta.undone, ['0', '1']);
    assert.equal(only().meta.done, UNDONE);
  });

  test('a failed job never makes a run undone in part look undone whole', async () => {
    const { quick, run, only, files } = setUp();
    await run(['/in/a.mov', '/in/b.mov', '/in/c.mov'], {
      failed: ['/in/c.mov'],
    });
    files.set('/out/b-muted.mov', changed);
    await quick.undoLatest();
    // The one whose result went; not the one left, nor the one that made
    // nothing.
    assert.deepEqual(only().meta.undone, ['0']);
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
