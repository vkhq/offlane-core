// SPDX-License-Identifier: GPL-3.0-or-later
// Recordings as methods, and as launcher commands: only Offlane's own app
// reaches them, every argument is checked for its shape, a recording is
// answered without its file, one stopped comes back with the effects that
// take it to What's Next?, and the launcher's panel goes before one starts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  RECORD_COMMANDS,
  RECORD_WORDS,
  RECORDING_TOPIC,
  type RecordingState,
} from '../../../shared/capture/recording';
import type { RecordingEvents } from '../../../shared/capture/notes';
import type { Capture } from '../../../shared/capture/types';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import { APP_COMMANDS } from '../../../shared/launcher/commands';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { RecordCommands } from '../../../src/capture/recordLauncher';
import {
  RecordError,
  type ScreenRecordings,
} from '../../../src/capture/recording';
import {
  addScreenRecordingMethods,
  screenRecordingMethods,
} from '../../../src/methods/screenRecording';

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';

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

const names = [
  'capture.record.start',
  'capture.record.cancel',
  'capture.record.pause',
  'capture.record.resume',
  'capture.record.stop',
  'capture.record.state',
  'capture.record.noted',
  'capture.record.options',
  'capture.record.setOptions',
];

const recording: Capture = {
  id: ID,
  kind: 'recording',
  width: 3024,
  height: 1964,
  scale: 2,
  at: 1,
  seconds: 12,
};

const going: RecordingState = {
  state: 'recording',
  id: ID,
  elapsed: 0,
  at: 1,
  sound: {
    systemAudio: true,
    microphone: false,
    camera: false,
    shortcuts: false,
  },
};

type Methods = Pick<
  ScreenRecordings,
  | 'start'
  | 'cancel'
  | 'pause'
  | 'resume'
  | 'stop'
  | 'state'
  | 'options'
  | 'setOptions'
>;

/** Recordings that note what they were asked. */
function fakeRecordings(
  stopped: Capture | null = recording,
  noted: RecordingEvents | null = null,
) {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = undefined) =>
    (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const recordings = {
    start: note('start', Promise.resolve(going)),
    cancel: note('cancel', true),
    pause: note('pause', going),
    resume: note('resume', going),
    stop: note('stop', Promise.resolve(stopped)),
    state: note('state', going),
    options: note('options', Promise.resolve({})),
    setOptions: note('setOptions', Promise.resolve({})),
  } as unknown as Methods;
  const shown: Capture[] = [];
  const registry = new Registry({ hidden: [] });
  addScreenRecordingMethods(registry, {
    recordings,
    whatsNext: async (capture) => {
      shown.push(capture);
      return [{ kind: 'show' }];
    },
    events: async (id) => {
      asked.push(['events', [id]]);
      return noted;
    },
  });
  return { registry, asked, shown };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = screenRecordingMethods({
      recordings: {} as never,
      whatsNext: async () => [],
      events: async () => null,
    });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeRecordings();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { junk: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });

  test('its state is told only to those holding the launcher scope', () => {
    assert.deepEqual(topicRules[RECORDING_TOPIC], {
      scope: 'launcher',
      kind: 'state',
    });
  });
});

describe('what they take', () => {
  test('a start, with the call’s own signal and the sound asked for', async () => {
    const { registry, asked } = fakeRecordings();
    const outcome = await registry.call('capture.record.start', app, {
      target: 'window',
      microphone: true,
    });
    assert.ok('result' in outcome);
    assert.deepEqual(outcome.result, { state: going });
    const [name, [target, sound, signal]] = asked[0] as [
      string,
      [string, unknown, unknown],
    ];
    assert.equal(name, 'start');
    assert.equal(target, 'window');
    assert.deepEqual(sound, { microphone: true });
    assert.ok(signal instanceof AbortSignal);
  });

  test('stopped, the recording by id, and the way to What’s Next?', async () => {
    const { registry, shown } = fakeRecordings();
    const outcome = await registry.call('capture.record.stop', app, {});
    assert.ok('result' in outcome);
    assert.deepEqual(outcome.result, {
      capture: recording,
      effects: [{ kind: 'show' }],
    });
    assert.deepEqual(shown, [recording]);
    // Nothing recorded: nothing to show.
    const none = fakeRecordings(null);
    const empty = await none.registry.call('capture.record.stop', app, {});
    assert.ok('result' in empty);
    assert.deepEqual(empty.result, { capture: null, effects: [] });
    assert.deepEqual(none.shown, []);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeRecordings();
    const bad: [string, unknown][] = [
      ['capture.record.start', { target: 'everything' }],
      ['capture.record.start', { target: 'last-area' }],
      ['capture.record.start', { target: 'screen', microphone: 'yes' }],
      ['capture.record.start', { target: 'screen', parts: '/tmp/x.part' }],
      ['capture.record.start', []],
      ['capture.record.pause', { now: true }],
      ['capture.record.stop', { keep: false }],
      ['capture.record.setOptions', { camera: 1 }],
      ['capture.record.setOptions', { folder: '/tmp' }],
      ['capture.record.setOptions', { shortcuts: 'on' }],
      ['capture.record.noted', {}],
      ['capture.record.noted', { id: '../captures.json' }],
      ['capture.record.noted', { id: ID, path: '/tmp/x.events.json' }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });

  test('the rest pass on what they were given', async () => {
    const { registry, asked } = fakeRecordings();
    for (const name of [
      'capture.record.cancel',
      'capture.record.pause',
      'capture.record.resume',
      'capture.record.state',
      'capture.record.options',
    ]) {
      const outcome = await registry.call(name, app, {});
      assert.ok('result' in outcome, name);
    }
    await registry.call('capture.record.setOptions', app, {
      systemAudio: false,
    });
    assert.deepEqual(
      asked.map(([name]) => name),
      ['cancel', 'pause', 'resume', 'state', 'options', 'setOptions'],
    );
    assert.deepEqual(asked[5][1], [{ systemAudio: false }]);
  });

  test('a refusal is said in words, with no path', async () => {
    const registry = new Registry({ hidden: [] });
    addScreenRecordingMethods(registry, {
      recordings: {
        pause: () => {
          throw new RecordError('none');
        },
      } as unknown as Methods,
      whatsNext: async () => [],
      events: async () => null,
    });
    const outcome = await registry.call('capture.record.pause', app, {});
    assert.ok('error' in outcome);
    assert.equal(outcome.error.message, RECORD_WORDS.none);
  });
});

describe('what was noted', () => {
  const events: RecordingEvents = {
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
  };

  test('says how many clicks and shortcuts, and lists the zooms, never the keys', async () => {
    const { registry, asked } = fakeRecordings(recording, events);
    const outcome = await registry.call('capture.record.noted', app, {
      id: ID,
    });
    assert.ok('result' in outcome);
    const { noted } = outcome.result as {
      noted: {
        keys: string;
        clicks: number;
        shortcuts: number;
        zooms: unknown[];
      };
    };
    assert.equal(noted.keys, 'on');
    assert.equal(noted.clicks, 2);
    assert.equal(noted.shortcuts, 1);
    assert.equal(noted.zooms.length, 2);
    assert.doesNotMatch(JSON.stringify(outcome.result), /"S"|command/);
    assert.deepEqual(asked, [['events', [ID]]]);
  });

  test('is null for a recording with nothing noted', async () => {
    const { registry } = fakeRecordings(recording, null);
    const outcome = await registry.call('capture.record.noted', app, {
      id: ID,
    });
    assert.deepEqual(outcome, { result: { noted: null } });
  });

  test('takes the choice to note shortcuts', async () => {
    const { registry, asked } = fakeRecordings();
    await registry.call('capture.record.setOptions', app, { shortcuts: true });
    assert.deepEqual(asked, [['setOptions', [{ shortcuts: true }]]]);
  });
});

describe('as launcher commands', () => {
  test('each is one of the launcher’s commands', () => {
    const ids = new Set(APP_COMMANDS.map(({ id }) => id));
    for (const { id } of RECORD_COMMANDS) assert.ok(ids.has(id), id);
  });

  function setUp(
    over: Partial<{
      start: () => Promise<RecordingState | null>;
      toggle: () => RecordingState;
      stop: () => Promise<Capture | null>;
    }> = {},
    on = true,
  ) {
    const order: string[] = [];
    const commands = new RecordCommands({
      recordings: () =>
        on
          ? {
              start: async (target) => {
                order.push(`start ${target}`);
                return (over.start ?? (async () => going))();
              },
              toggle: () => {
                order.push('toggle');
                return (over.toggle ?? (() => going))();
              },
              stop: async () => {
                order.push('stop');
                return (over.stop ?? (async () => recording))();
              },
              fileOf: async (id) => `/u/captures/named/${id}/Recording.mov`,
            }
          : null,
      hidePanel: async () => {
        order.push('hide');
      },
      whatsNext: async (file) => {
        order.push(`next ${file}`);
      },
    });
    return { commands, order };
  }

  test('the panel goes first, then it records', async () => {
    const { commands, order } = setUp();
    assert.deepEqual(await commands.run('command:record-area'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(order, ['hide', 'start area']);
  });

  test('stopped, the launcher shows holding it: What’s Next?', async () => {
    const { commands, order } = setUp();
    assert.deepEqual(await commands.run('command:stop-recording'), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(order, [
      'hide',
      'stop',
      `next /u/captures/named/${ID}/Recording.mov`,
    ]);
    // Nothing recorded: nothing is shown.
    const none = setUp({ stop: async () => null });
    assert.deepEqual(await none.commands.run('command:stop-recording'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(none.order, ['hide', 'stop']);
  });

  test('pause or resume says which, as it was asked', async () => {
    const pausing = setUp();
    assert.deepEqual(await pausing.commands.run('command:pause-recording'), {
      kind: 'done',
      hide: true,
      toast: 'Pausing',
    });
    const resuming = setUp({ toggle: () => ({ ...going, state: 'paused' }) });
    assert.equal(
      (await resuming.commands.run('command:pause-recording')).kind,
      'done',
    );
    assert.deepEqual(await resuming.commands.run('command:pause-recording'), {
      kind: 'done',
      hide: true,
      toast: 'Resuming',
    });
  });

  test('a refusal is a toast', async () => {
    const { commands } = setUp({
      start: async () => {
        throw new RecordError('tooOld');
      },
    });
    assert.deepEqual(await commands.run('command:record-screen'), {
      kind: 'done',
      hide: true,
      toast: RECORD_WORDS.tooOld,
    });
    const none = setUp({
      toggle: () => {
        throw new RecordError('none');
      },
    });
    assert.deepEqual(await none.commands.run('command:pause-recording'), {
      kind: 'done',
      hide: true,
      toast: RECORD_WORDS.none,
    });
  });

  test('without recordings here, or for another command, nothing is done', async () => {
    const off = setUp({}, false);
    await assert.rejects(off.commands.run('command:record-screen'));
    assert.deepEqual(off.order, []);
    const other = setUp();
    await assert.rejects(other.commands.run('command:capture-area'));
    assert.deepEqual(other.order, []);
  });
});
