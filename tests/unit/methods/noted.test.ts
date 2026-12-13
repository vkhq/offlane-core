// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addNotedMethod } from '../../../src/methods/noted';
import { eventsName } from '../../../shared/capture/notes';
import { ownerKey } from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';
import type { NotedOfRecording } from '../../../shared/types';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'noted-')));
after(() => rmSync(root, { recursive: true, force: true }));

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
const recording = path.join(root, `${ID}.mov`);
const other = path.join(root, 'film.mov');
writeFileSync(recording, 'mov');
writeFileSync(other, 'mov');
writeFileSync(
  path.join(root, eventsName(ID)),
  JSON.stringify({
    v: 1,
    width: 1600,
    height: 900,
    scale: 2,
    seconds: 30,
    keys: 'on',
    pointer: [[1, 10, 10]],
    clicks: [
      [2, 400, 300, 0],
      [20, 1500, 850, 0],
    ],
    shortcuts: [[5, ['command'], 'S']],
  }),
);

const registry = new Registry({ hidden: [root] });
addNotedMethod(registry, {
  fileOfToken: (token) =>
    token === 'tok' ? recording : token === 'film' ? other : null,
  queue: { outputsOf: () => [], ownerOf: () => undefined },
  download: () => undefined,
});
const call = (params: unknown) => {
  const ctx: CallContext = {
    principal: { kind: 'app' },
    scopes: scopesFor({ kind: 'app' }),
    owner: ownerKey('c1', '1'),
    signal: new AbortController().signal,
    audit: () => {},
  };
  return registry.call('media.noted', ctx, params);
};

describe('media.noted', () => {
  test('counts what was noted and lists the zooms, never the keys or places', async () => {
    const outcome = await call({ media: { source: 'file', token: 'tok' } });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    const noted = outcome.result as NotedOfRecording;
    assert.deepEqual(
      [noted.keys, noted.clicks, noted.shortcuts, noted.zooms.length],
      ['on', 2, 1, 2],
    );
    assert.deepEqual(Object.keys(noted.zooms[0]).sort(), [
      'from',
      'number',
      'to',
    ]);
    assert.doesNotMatch(JSON.stringify(noted), /"S"|command/);
  });

  test('is null for a file nothing was noted of', async () => {
    assert.deepEqual(await call({ media: { source: 'file', token: 'film' } }), {
      result: null,
    });
  });

  test('refuses a path, and a token it doesn’t know', async () => {
    for (const media of [
      recording,
      { source: 'file', path: recording },
      { source: 'file', token: 'gone' },
    ]) {
      assert.ok('error' in (await call({ media })));
    }
  });
});
