// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' methods: only Offlane's app, with `settings`, may
// call them, what they refuse of what a caller sends, and a recording left
// out by the id the library or History gives it.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { errorCodes } from '../../../shared/core/errors';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { scopes } from '../../../shared/core/scopes';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addRecordingSearchMethods,
  recordingSearchMethods,
} from '../../../src/methods/recordingSearch';
import { RecordingsLibrary } from '../../../src/recordings/library';
import type { SaidSettings } from '../../../src/recordings/saidIndex';
import { freshDir } from '../../fixtures/texts';

const context = (principal: Principal, held = scopesFor(principal)) =>
  ({
    principal,
    scopes: held,
    owner: ownerKey('c1', '1'),
    signal: new AbortController().signal,
    audit: () => {},
  }) satisfies CallContext;

const app = context({ kind: 'app' });
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  // Even one made, by mistake, with everything.
  scopesFor({ kind: 'grant', grant: 'g1', name: 'An AI App' }, [...scopes]),
);

const RUN = '33333333-3333-4333-8333-333333333333';
const LEFT = 'a'.repeat(64);

function world() {
  const folder = freshDir('library');
  const library = new RecordingsLibrary({
    file: path.join(freshDir('state'), 'library.json'),
    ffmpeg: () => null,
    convert: async () => {},
  });
  library.setFolder(folder);
  const sets: Partial<SaidSettings>[] = [];
  const leftOut: string[] = [];
  const putBack: string[] = [];
  const index = {
    state: async () => ({
      on: true,
      transcribe: false,
      recordings: 2,
      leftOut: 1,
      problem: null,
    }),
    set: async (change: Partial<SaidSettings>) => {
      sets.push(change);
      return index.state();
    },
    leaveOut: async (key: string) => {
      leftOut.push(key);
      return true;
    },
    leftOut: async () => [
      { id: LEFT, title: 'Weekly', source: 'library' as const },
    ],
    putBack: async (id: string) => {
      putBack.push(id);
      return true;
    },
  };
  const registry = new Registry();
  addRecordingSearchMethods(registry, { index, library });
  return { registry, folder, library, index, sets, leftOut, putBack };
}

const calls: [string, unknown][] = [
  ['recordingSearch.state', {}],
  ['recordingSearch.set', { on: true }],
  ['recordingSearch.leaveOut', { job: RUN }],
  ['recordingSearch.leftOut', {}],
  ['recordingSearch.putBack', { id: LEFT }],
];

const result = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const refusal = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

describe('who may call them', () => {
  test('every method is tried here', () => {
    const { index, library } = world();
    const names = recordingSearchMethods({ index, library }).map(
      ({ name }) => name,
    );
    assert.deepEqual(names.sort(), calls.map(([name]) => name).sort());
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, sets, leftOut } = world();
    for (const [name, params] of calls) {
      const error = refusal(await registry.call(name, grant, params));
      assert.equal(error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(sets, []);
    assert.deepEqual(leftOut, []);
  });

  test('a launcher on a connection of its own is refused too', async () => {
    const { registry } = world();
    const launcher = context({ kind: 'launcher' });
    for (const [name, params] of calls) {
      const outcome = await registry.call(name, launcher, params);
      assert.equal(refusal(outcome).code, errorCodes.forbidden, name);
    }
  });

  test('the app may call each', async () => {
    const { registry } = world();
    for (const [name, params] of calls) {
      result(await registry.call(name, app, params));
    }
  });
});

describe('what they take', () => {
  test('switches are switches, and nothing else is taken', async () => {
    const { registry, sets } = world();
    result(await registry.call('recordingSearch.set', app, { on: false }));
    result(
      await registry.call('recordingSearch.set', app, { transcribe: true }),
    );
    assert.deepEqual(sets, [{ on: false }, { transcribe: true }]);
    for (const params of [
      { on: 'yes' },
      { on: true, folder: '/tmp' },
      [],
      'on',
    ]) {
      refusal(await registry.call('recordingSearch.set', app, params));
    }
  });

  test('a recording is left out by the library’s id, a run by its own', async () => {
    const { registry, folder, library, leftOut } = world();
    writeFileSync(path.join(folder, 'Weekly.m4a'), 'sound');
    const page = await library.list(null, 10);
    const id = page.recordings[0].id;
    assert.deepEqual(
      result(
        await registry.call('recordingSearch.leaveOut', app, { recording: id }),
      ),
      { leftOut: true },
    );
    result(await registry.call('recordingSearch.leaveOut', app, { job: RUN }));
    assert.deepEqual(leftOut, ['library\0Weekly.m4a', `history\0${RUN}`]);
  });

  test('anything else is refused, and no path is taken', async () => {
    const { registry, leftOut, putBack } = world();
    for (const params of [
      {},
      { recording: RUN, job: RUN },
      { recording: '/Users/me/Weekly.m4a' },
      { job: '../x' },
      { recording: RUN },
    ]) {
      refusal(await registry.call('recordingSearch.leaveOut', app, params));
    }
    // A recording the library never listed is gone, in words.
    assert.deepEqual(leftOut, []);
    for (const params of [{ id: 'x' }, { id: LEFT.toUpperCase() }, {}]) {
      refusal(await registry.call('recordingSearch.putBack', app, params));
    }
    assert.deepEqual(putBack, []);
  });
});
