// SPDX-License-Identifier: GPL-3.0-or-later
// How many files History counts of a session: the files its runs were on,
// never its runs, so one file run twice is one file. Over the real session
// store, saved to as a tool's page saves.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { filesCounted, type SessionStatus } from '../../shared/types';
import { checkMeta } from '../../src/methods/sessions';
import { SessionStore } from '../../src/storage/sessions';

// The temporary folder is reached through a link on macOS.
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'history-files-')));
const sessions = new SessionStore(path.join(dir, 'sessions.db'));
after(() => {
  sessions.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;

/** Saves a session of Extract Text as its page would, holding `items`
 *  files and having run `runs` times; what History then lists of it. */
function saved(
  items: number,
  runs: number,
  more: Record<string, unknown> = {},
) {
  const id = `session-${n++}`;
  const jobs = Array.from({ length: runs }, (_, at) => `${id}-run-${at}`);
  const state =
    items < 0
      ? { link: 'https://example.com/list', jobs }
      : {
          items: Array.from({ length: items }, (_, at) => ({ name: `${at}` })),
          jobs,
        };
  return sessions.save({
    id,
    toolId: 'extract-text',
    title: 'scan.pdf',
    summary: '',
    meta: checkMeta({
      jobs: Object.fromEntries(
        jobs.map((job): [string, SessionStatus] => [job, 'done']),
      ),
      done: 'Extracted text',
      ...more,
    }),
    state: JSON.stringify(state),
  }).meta;
}

describe('the files History counts of a session', () => {
  test('one file run twice is one file, not two', () => {
    const meta = saved(1, 2);
    assert.equal(Object.keys(meta.jobs ?? {}).length, 2);
    assert.equal(meta.files, 1);
    assert.equal(filesCounted(meta), 1);
  });

  test('several files each run again are still that many files', () => {
    assert.equal(filesCounted(saved(3, 6)), 3);
  });

  test('a run to a file, or one run on several, is counted by its runs', () => {
    const each = saved(2, 2);
    assert.equal(each.files, undefined);
    assert.equal(filesCounted(each), 2);
    // Several files joined into one.
    const joined = saved(3, 1);
    assert.equal(joined.files, undefined);
    assert.equal(filesCounted(joined), 1);
  });

  test('a session whose page holds no files is counted by its runs', () => {
    const list = saved(-1, 4);
    assert.equal(list.files, undefined);
    assert.equal(filesCounted(list), 4);
  });

  test('a page’s own count is never taken', () => {
    assert.equal(saved(2, 2, { files: 1 }).files, undefined);
    assert.equal(saved(1, 3, { files: 2 }).files, 1);
  });

  test('saved again with a run fewer, the count follows', () => {
    const id = `session-${n++}`;
    const save = (jobs: string[]) =>
      sessions.save({
        id,
        toolId: 'extract-text',
        title: 'scan.pdf',
        summary: '',
        meta: checkMeta({
          jobs: Object.fromEntries(jobs.map((job) => [job, 'done'])),
        }),
        state: JSON.stringify({ items: [{ name: 'scan.pdf' }], jobs }),
      }).meta;
    assert.equal(save(['a', 'b']).files, 1);
    assert.equal(save(['b']).files, undefined);
  });

  test('a count that can’t be one is not said', () => {
    const jobs = { a: 'done', b: 'done' } as const;
    for (const files of [0, -1, 1.5, 2, 3, '1', null]) {
      assert.equal(filesCounted({ jobs, files: files as number }), 2);
      assert.equal(checkMeta({ jobs, files }).files, undefined);
    }
    assert.equal(checkMeta({ jobs, files: 1 }).files, 1);
    assert.equal(filesCounted({}), 0);
  });

  test('state that isn’t a page’s leaves the count to the runs', () => {
    for (const state of ['', 'not json', '[]', 'null', '{"items":"many"}']) {
      const id = `session-${n++}`;
      const { meta } = sessions.save({
        id,
        toolId: 'extract-text',
        title: 'scan.pdf',
        summary: '',
        meta: checkMeta({ jobs: { a: 'done', b: 'done' } }),
        state,
      });
      assert.equal(meta.files, undefined, state);
    }
  });
});
