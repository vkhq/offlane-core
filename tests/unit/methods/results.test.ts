// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import { addResultMethods } from '../../../main/methods/results';
import type { RunOwner } from '../../../main/tools/queue';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'result-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const appPrincipal: Principal = { kind: 'app' };
const context = (
  principal: Principal,
  page = 1,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app'
      ? localOwner(page)
      : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context(appPrincipal);
const withoutAll = new Set(
  [...scopesFor(appPrincipal)].filter((scope) => scope !== 'jobs.all'),
);
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  1,
  new Set(scopes),
);

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const file = (name: string) => {
  const made = path.join(dir, `${randomUUID()}-${name}`);
  writeFileSync(made, 'x');
  return made;
};

/** A run of two files page 1 started, and a finished download; the Trash
 *  deletes, and what is forgotten is noted. */
function made() {
  const outputs = [file('one.mp4'), file('two.mp4')];
  const downloaded = file('video.mp4');
  const runId = randomUUID();
  const downloadId = randomUUID();
  const run: RunOwner = { owner: localOwner(1), by: appPrincipal, held: true };
  const trashed: string[] = [];
  const forgotten: string[] = [];
  const registry = new Registry({ hidden: [dir] });
  addResultMethods(registry, {
    queue: {
      outputsOf: (id) => (id === runId ? outputs : []),
      ownerOf: (id) => (id === runId ? run : undefined),
    },
    downloadFile: (id) => (id === downloadId ? downloaded : undefined),
    trash: async (gone) => {
      trashed.push(gone);
      rmSync(gone);
    },
    forget: (source, id) => void forgotten.push(`${source} ${id}`),
  });
  return {
    registry,
    outputs,
    downloaded,
    runId,
    downloadId,
    trashed,
    forgotten,
  };
}

describe('results as methods', () => {
  test('the app gets a result’s files from our own records', async () => {
    const { registry, outputs, downloaded, runId, downloadId } = made();
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'tool',
          id: runId,
        }),
      ),
      outputs,
    );
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'tool',
          id: runId,
          index: 1,
        }),
      ),
      [outputs[1]],
    );
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'download',
          id: downloadId,
        }),
      ),
      [downloaded],
    );
  });

  test('a file that has gone is said to have gone', async () => {
    const { registry, outputs, runId } = made();
    rmSync(outputs[0]);
    const gone = errorOf(
      await registry.call('results.files', app, { source: 'tool', id: runId }),
    );
    assert.equal(gone.message, 'The file is no longer where it was saved.');
    // Its other file is still there, on its own.
    value(
      await registry.call('results.files', app, {
        source: 'tool',
        id: runId,
        index: 1,
      }),
    );
  });

  test('moved to the Trash, it comes off its list once none is left', async () => {
    const {
      registry,
      outputs,
      runId,
      downloadId,
      downloaded,
      trashed,
      forgotten,
    } = made();
    value(
      await registry.call('results.trash', app, {
        source: 'tool',
        id: runId,
        index: 0,
      }),
    );
    assert.deepEqual(trashed, [outputs[0]]);
    assert.deepEqual(forgotten, []);
    value(
      await registry.call('results.trash', app, {
        source: 'tool',
        id: runId,
        index: 1,
      }),
    );
    assert.deepEqual(forgotten, [`tool ${runId}`]);
    value(
      await registry.call('results.trash', app, {
        source: 'download',
        id: downloadId,
      }),
    );
    assert.ok(!existsSync(downloaded));
    assert.deepEqual(forgotten, [`tool ${runId}`, `download ${downloadId}`]);
  });

  test('another page’s run is no result without jobs.all', async () => {
    const { registry, outputs, runId, trashed } = made();
    const other = context(appPrincipal, 2, withoutAll);
    for (const name of ['results.files', 'results.trash']) {
      const refused = errorOf(
        await registry.call(name, other, { source: 'tool', id: runId }),
      );
      assert.equal(
        refused.message,
        'The file is no longer where it was saved.',
      );
    }
    assert.deepEqual(trashed, []);
    assert.ok(outputs.every((output) => existsSync(output)));
    // The page that ran it may.
    value(
      await registry.call(
        'results.files',
        context(appPrincipal, 1, withoutAll),
        {
          source: 'tool',
          id: runId,
        },
      ),
    );
  });

  test('an AI app can neither find nor trash a result', async () => {
    const { registry, runId, downloadId, trashed } = made();
    for (const name of ['results.files', 'results.trash']) {
      for (const ref of [
        { source: 'tool', id: runId },
        { source: 'download', id: downloadId },
      ]) {
        assert.equal(
          errorOf(await registry.call(name, grant, ref)).code,
          errorCodes.forbidden,
        );
      }
    }
    assert.deepEqual(trashed, []);
  });

  test('a path or a bad reference is refused before anything is done', async () => {
    const { registry, trashed } = made();
    for (const ref of [
      { source: 'tool', id: '/etc/passwd' },
      { source: 'file', id: randomUUID() },
      { source: 'tool', id: randomUUID(), index: -1 },
      { source: 'tool', id: randomUUID(), index: 0.5 },
      '/etc/passwd',
      null,
    ]) {
      assert.equal(
        errorOf(await registry.call('results.trash', app, ref)).code,
        errorCodes.badParams,
        JSON.stringify(ref),
      );
    }
    assert.deepEqual(trashed, []);
  });
});
