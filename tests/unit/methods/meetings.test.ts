// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addMeetingMethods } from '../../../src/methods/meetings';
import { errorCodes } from '../../../shared/core/errors';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { scopes } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import {
  MEETING_LINE_TOPIC,
  MEETING_TOPIC,
  NO_MEETING,
} from '../../../shared/meetings/api';
import type { MeetingSource } from '../../../shared/meetings/mix';

const context = (principal: Principal, held = scopesFor(principal)) =>
  ({
    principal,
    scopes: held,
    owner: ownerKey('c1', '1'),
    signal: new AbortController().signal,
    audit: () => {},
  }) satisfies CallContext;

const app = context({ kind: 'app' });
const ID = '11111111-1111-1111-1111-111111111111';

const result = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const refusal = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

/** The methods on a recorder that notes what it was asked. */
function world() {
  const registry = new Registry();
  const asked: unknown[][] = [];
  addMeetingMethods(registry, {
    meetings: {
      state: () => ({ ...NO_MEETING }),
      lines: (after, limit) => {
        asked.push(['lines', after, limit]);
        return { lines: [], next: null };
      },
      begin: (owner, rate, sources: MeetingSource[]) => {
        asked.push(['begin', owner, rate, sources]);
        return { ...NO_MEETING, id: ID, recording: true };
      },
      append: (owner, id, source, at, samples) => {
        asked.push(['append', id, source, at, [...samples]]);
      },
      finish: async (owner, id) => {
        asked.push(['finish', id]);
        return {
          recording: null,
          take: null,
          transcriptKept: false,
          transcript: null,
          problem: null,
        };
      },
      discard: async (owner, id) => {
        asked.push(['discard', id]);
      },
    },
  });
  return { registry, asked };
}

describe('Record Meeting’s methods', () => {
  test('a meeting begins from both streams unless told otherwise', async () => {
    const { registry, asked } = world();
    result(await registry.call('meetings.begin', app, { rate: 48_000 }));
    result(
      await registry.call('meetings.begin', app, {
        rate: 16_000,
        sources: ['microphone'],
      }),
    );
    assert.deepEqual(asked, [
      ['begin', ownerKey('c1', '1'), 48_000, ['microphone', 'system']],
      ['begin', ownerKey('c1', '1'), 16_000, ['microphone']],
    ]);
  });

  test('a piece comes as base64 samples, with its stream and stamp', async () => {
    const { registry, asked } = world();
    const data = Buffer.from(Int16Array.from([1, -2, 300]).buffer).toString(
      'base64',
    );
    result(
      await registry.call('meetings.append', app, {
        id: ID,
        source: 'system',
        at: 480,
        data,
      }),
    );
    assert.deepEqual(asked, [['append', ID, 'system', 480, [1, -2, 300]]]);
  });

  test('anything else a caller sends is refused before the recorder sees it', async () => {
    const { registry, asked } = world();
    const bad: [string, unknown][] = [
      ['meetings.begin', { rate: 8000 }],
      ['meetings.begin', { rate: '48000' }],
      ['meetings.begin', { rate: 48_000, sources: [] }],
      ['meetings.begin', { rate: 48_000, sources: ['camera'] }],
      ['meetings.begin', { rate: 48_000, sources: ['system', 'system'] }],
      ['meetings.begin', { rate: 48_000, path: '/tmp' }],
      ['meetings.append', { id: ID, source: 'system', data: 'AAAA' }],
      ['meetings.append', { id: ID, source: 'system', at: -1, data: 'AAAA' }],
      ['meetings.append', { id: ID, source: 'system', at: 0.5, data: 'AAAA' }],
      ['meetings.append', { id: ID, source: 'screen', at: 0, data: 'AAAA' }],
      // Three bytes: a sample cut in half.
      ['meetings.append', { id: ID, source: 'system', at: 0, data: 'AAAA' }],
      ['meetings.append', { id: 'x', source: 'system', at: 0, data: 'AAA=' }],
      ['meetings.finish', { id: '../x' }],
      ['meetings.discard', {}],
      ['meetings.lines', { after: -1 }],
      ['meetings.state', { extra: true }],
    ];
    for (const [method, params] of bad) {
      refusal(await registry.call(method, app, params));
    }
    assert.deepEqual(asked, []);
  });

  test('no AI app may record a meeting or read what was said, even handed every scope', async () => {
    const { registry, asked } = world();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      new Set(scopes),
    );
    for (const [method, params] of [
      ['meetings.state', {}],
      ['meetings.lines', {}],
      ['meetings.begin', { rate: 48_000 }],
      ['meetings.append', { id: ID, source: 'system', at: 0, data: 'AAA=' }],
      ['meetings.finish', { id: ID }],
      ['meetings.discard', { id: ID }],
    ] as const) {
      assert.equal(
        refusal(await registry.call(method, grant, params)).code,
        errorCodes.forbidden,
        method,
      );
    }
    assert.deepEqual(asked, []);
  });

  test('what was said is told only to those that may hold the person’s files', () => {
    assert.deepEqual(topicRules[MEETING_TOPIC], {
      scope: 'files.tokens',
      kind: 'state',
    });
    assert.deepEqual(topicRules[MEETING_LINE_TOPIC], {
      scope: 'files.tokens',
      kind: 'stream',
    });
  });
});
