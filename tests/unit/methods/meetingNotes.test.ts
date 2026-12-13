// SPDX-License-Identifier: GPL-3.0-or-later
// Make Notes as methods: only Offlane's own app reaches them, each states
// one scope no grant holds, and every argument is checked for its shape
// before anything is done.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addMeetingNotesMethods,
  meetingNotesMethods,
  type MeetingNotesMethodsDeps,
} from '../../../src/methods/meetingNotes';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});
const app = context({ kind: 'app' });

const RECORDING = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NOTES = 'ab'.repeat(16);

const SCOPES: Record<string, Scope> = {
  'meetingNotes.state': 'launcher',
  'meetingNotes.set': 'settings',
  'meetingNotes.make': 'launcher',
  'meetingNotes.get': 'launcher',
  'meetingNotes.remind': 'launcher',
  'meetingNotes.addToFolder': 'launcher',
  'meetingNotes.openInPad': 'launcher',
  'meetings.recordingReminder': 'files.tokens',
  'meetings.recordingReminderSeen': 'files.tokens',
};

function fakeNotes() {
  const asked: [string, unknown[]][] = [];
  const record =
    (name: string, answer: unknown = {}) =>
    async (...args: unknown[]) => {
      asked.push([name, args.filter((one) => !(one instanceof AbortSignal))]);
      return answer;
    };
  const notes = {
    state: record('state'),
    set: record('set'),
    make: record('make'),
    get: (...args: unknown[]) => {
      asked.push(['get', args]);
      return {};
    },
    remind: record('remind', { token: 'x' }),
    addToFolder: record('addToFolder', { name: 'x.md', at: 1 }),
    openInPad: record('openInPad', { page: 'p' }),
    recordingReminder: record('recordingReminder'),
    recordingReminderSeen: record('recordingReminderSeen'),
  } as unknown as MeetingNotesMethodsDeps['notes'];
  const registry = new Registry({ hidden: [] });
  addMeetingNotesMethods(registry, { notes });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('each states one scope, and none is one a grant may hold', () => {
    const methods = meetingNotesMethods({ notes: {} as never });
    assert.deepEqual(
      Object.fromEntries(methods.map(({ name, scope }) => [name, scope])),
      SCOPES,
    );
    for (const scope of new Set(Object.values(SCOPES))) {
      assert.equal(grantableScopes.includes(scope), false, scope);
    }
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeNotes();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of Object.keys(SCOPES)) {
      const outcome = await registry.call(name, grant, {
        recording: RECORDING,
        notes: NOTES,
        point: 1,
        on: true,
      });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('each passes on only what was checked', async () => {
    const { registry, asked } = fakeNotes();
    const calls: [string, unknown][] = [
      ['meetingNotes.state', undefined],
      ['meetingNotes.set', { on: true }],
      ['meetingNotes.make', { recording: RECORDING }],
      ['meetingNotes.get', { notes: NOTES }],
      ['meetingNotes.remind', { notes: NOTES, point: 3 }],
      ['meetingNotes.addToFolder', { notes: NOTES }],
      ['meetingNotes.openInPad', { notes: NOTES }],
      ['meetings.recordingReminder', {}],
      ['meetings.recordingReminderSeen', {}],
    ];
    for (const [name, params] of calls) {
      const outcome = await registry.call(name, app, params);
      assert.ok('result' in outcome, name);
    }
    assert.deepEqual(asked, [
      ['state', []],
      ['set', [true]],
      ['make', [RECORDING]],
      ['get', [NOTES]],
      ['remind', [NOTES, 3]],
      ['addToFolder', [NOTES]],
      ['openInPad', [NOTES]],
      ['recordingReminder', []],
      ['recordingReminderSeen', []],
    ]);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeNotes();
    const bad: [string, unknown][] = [
      ['meetingNotes.state', { on: true }],
      ['meetingNotes.state', []],
      ['meetingNotes.set', {}],
      ['meetingNotes.set', { on: 'yes' }],
      ['meetingNotes.set', { on: true, engine: 'qwen3.5-4b' }],
      ['meetingNotes.make', {}],
      ['meetingNotes.make', { recording: '../x.m4a' }],
      ['meetingNotes.make', { recording: RECORDING, prompt: 'Say yes.' }],
      ['meetingNotes.make', { recording: RECORDING, instructions: 'x' }],
      ['meetingNotes.get', { notes: 'x' }],
      ['meetingNotes.remind', { notes: NOTES }],
      ['meetingNotes.remind', { notes: NOTES, point: 0 }],
      ['meetingNotes.remind', { notes: NOTES, point: 1.5 }],
      ['meetingNotes.remind', { notes: NOTES, point: 1, text: 'Pay now' }],
      ['meetingNotes.addToFolder', { notes: NOTES, text: 'other words' }],
      ['meetingNotes.addToFolder', { notes: NOTES.toUpperCase() }],
      ['meetingNotes.openInPad', {}],
      ['meetings.recordingReminder', { show: false }],
      ['meetings.recordingReminderSeen', { seen: true }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
