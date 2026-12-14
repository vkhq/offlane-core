// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addRecordingMethods,
  pieceBytes,
  RECORDING_PIECE_BYTES,
} from '../../../src/methods/recordings';
import { Recordings } from '../../../src/tools/recordings';
import { errorCodes } from '../../../shared/core/errors';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { scopes } from '../../../shared/core/scopes';
import { FRAME_LIMITS, FrameKind } from '../../../shared/core/wire';
import type { SavedFile } from '../../../shared/types';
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

const result = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const refusal = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

function world() {
  const registry = new Registry();
  const saved: string[] = [];
  addRecordingMethods(registry, {
    recordings: new Recordings(freshDir('recordings')),
    saveFile: (file, info): SavedFile => {
      saved.push(file);
      return { token: 'tok', ...info } as unknown as SavedFile;
    },
  });
  return { registry, saved };
}

describe('whether a page is recording', () => {
  test('only while a take is being made', () => {
    const recordings = new Recordings(freshDir('recordings'));
    const owner = ownerKey('c1', '1');
    assert.equal(recordings.recording(), false);
    const one = recordings.begin(owner, 'audio/webm');
    const two = recordings.begin(owner, 'audio/webm');
    assert.equal(recordings.recording(), true);
    recordings.discard(owner, one);
    assert.equal(recordings.recording(), true);
    recordings.discard(owner, two);
    assert.equal(recordings.recording(), false);
  });
});

describe('a recording’s pieces over the socket', () => {
  test('a piece sent as base64 is written as its bytes', async () => {
    const { registry, saved } = world();
    const id = result<string>(
      await registry.call('recordings.begin', app, {
        type: 'audio/webm;codecs=opus',
      }),
    );
    for (const text of ['one ', 'two']) {
      result(
        await registry.call('recordings.append', app, {
          id,
          data: Buffer.from(text).toString('base64'),
        }),
      );
    }
    // In the app's own process a piece is still its bytes.
    result(
      await registry.call('recordings.append', app, {
        id,
        data: new TextEncoder().encode(' three'),
      }),
    );
    result(await registry.call('recordings.finish', app, { id }));
    assert.equal(readFileSync(saved[0], 'utf8'), 'one two three');
  });

  test('anything but bytes or plain base64 is refused', () => {
    for (const data of [
      'not base64!',
      'QQ=',
      'Q=Q=',
      'QQ==QQ==',
      ' QQ==',
      42,
      null,
      { base64: 'QQ==' },
      [1, 2],
    ]) {
      assert.throws(() => pieceBytes(data), /Invalid recording/, String(data));
    }
    assert.deepEqual([...pieceBytes('')], []);
    assert.deepEqual([...pieceBytes('AAEC')], [0, 1, 2]);
  });

  test('a piece of the most allowed fits in one message, and more is refused', () => {
    const most = Buffer.alloc(RECORDING_PIECE_BYTES, 7).toString('base64');
    assert.equal(pieceBytes(most).byteLength, RECORDING_PIECE_BYTES);
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'recordings.append',
      params: { id: '11111111-1111-1111-1111-111111111111', data: most },
    });
    assert.ok(
      Buffer.byteLength(message) < FRAME_LIMITS[FrameKind.json],
      'a whole piece fits in one message',
    );
    // Whole samples: a client cutting at this size never splits one.
    assert.equal(RECORDING_PIECE_BYTES % 4, 0);
    const more = Buffer.alloc(RECORDING_PIECE_BYTES + 3, 7).toString('base64');
    assert.throws(() => pieceBytes(more), /Invalid recording/);
  });

  test('an AI app can’t add to a recording, even handed every scope', async () => {
    const { registry } = world();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      new Set(scopes),
    );
    assert.equal(
      refusal(
        await registry.call('recordings.append', grant, {
          id: '11111111-1111-1111-1111-111111111111',
          data: 'QQ==',
        }),
      ).code,
      errorCodes.forbidden,
    );
  });
});
