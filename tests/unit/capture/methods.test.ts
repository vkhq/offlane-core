// SPDX-License-Identifier: GPL-3.0-or-later
// Captures as methods, and as launcher commands: only Offlane's own app
// reaches them, every argument is checked for its shape, a capture is
// answered without its file, and the launcher's panel goes before one is
// taken.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { CaptureError, type Captures } from '../../../src/capture/captures';
import { CaptureCommands } from '../../../src/capture/launcher';
import {
  addCaptureMethods,
  captureMethods,
} from '../../../src/methods/capture';
import { CAPTURE_OVERLAY_ID } from '../../../shared/capture/launcher';
import { SCROLL_TOPIC, SCROLL_WORDS } from '../../../shared/capture/scroll';
import {
  CAPTURE_TOPIC,
  CAPTURE_WORDS,
  type Capture,
} from '../../../shared/capture/types';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import type { OverlayView } from '../../../shared/launcher/overlay';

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
  'capture.take',
  'capture.cancel',
  'capture.finish',
  'capture.preview',
  'capture.list',
  'capture.remove',
  'capture.options',
  'capture.setOptions',
];

const capture: Capture = {
  id: ID,
  kind: 'picture',
  width: 800,
  height: 600,
  scale: 2,
  at: 1,
};

/** Captures that note what they were asked. */
function fakeCaptures() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = undefined) =>
    async (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const captures = {
    take: note('take', capture),
    cancel: (...args: unknown[]) => {
      asked.push(['cancel', args]);
      return true;
    },
    finish: (...args: unknown[]) => {
      asked.push(['finish', args]);
      return true;
    },
    preview: note('preview', {
      jpeg: Buffer.from([0xff, 0xd8, 0xff]),
      width: 200,
      height: 900,
    }),
    list: note('list', [capture]),
    remove: note('remove'),
    options: note('options', { delay: 0, shadow: true }),
    setOptions: note('setOptions', { delay: 3, shadow: true }),
  } as unknown as Pick<
    Captures,
    | 'take'
    | 'cancel'
    | 'finish'
    | 'preview'
    | 'list'
    | 'remove'
    | 'options'
    | 'setOptions'
  >;
  const registry = new Registry({ hidden: [] });
  addCaptureMethods(registry, { captures });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = captureMethods({ captures: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeCaptures();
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

  test('captures are told only to those holding the launcher scope', () => {
    assert.deepEqual(topicRules[CAPTURE_TOPIC], {
      scope: 'launcher',
      kind: 'stream',
    });
  });
});

describe('what they take', () => {
  test('a capture, answered by id with no file', async () => {
    const { registry, asked } = fakeCaptures();
    const outcome = await registry.call('capture.take', app, {
      target: 'area',
      delay: 3,
    });
    assert.ok('result' in outcome);
    assert.deepEqual(outcome.result, { capture });
    const [name, [target, options]] = asked[0] as [
      string,
      [string, Record<string, unknown>],
    ];
    assert.equal(name, 'take');
    assert.equal(target, 'area');
    assert.equal(options.delay, 3);
    // The call's own signal, so closing the connection cancels it.
    assert.ok(options.signal instanceof AbortSignal);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeCaptures();
    const bad: [string, unknown][] = [
      ['capture.take', { target: 'everything' }],
      ['capture.take', { target: 'area', delay: 7 }],
      ['capture.take', { target: 'area', delay: '3' }],
      ['capture.take', { target: 'window', shadow: 'yes' }],
      ['capture.take', { target: 'area', out: '/tmp/x.png' }],
      ['capture.take', []],
      ['capture.remove', { id: '../../etc/passwd' }],
      ['capture.remove', {}],
      ['capture.list', { all: true }],
      ['capture.setOptions', { delay: 99 }],
      ['capture.setOptions', { shadow: 1 }],
      ['capture.setOptions', { folder: '/tmp' }],
      ['capture.finish', { keep: false }],
      ['capture.preview', {}],
      ['capture.preview', { width: 4 }],
      ['capture.preview', { width: 5000 }],
      ['capture.preview', { width: 200.5 }],
      ['capture.preview', { width: 200, file: '/tmp/x.jpg' }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });

  test('the rest pass on what they were given', async () => {
    const { registry, asked } = fakeCaptures();
    await registry.call('capture.remove', app, { id: ID });
    await registry.call('capture.setOptions', app, { shadow: false });
    await registry.call('capture.cancel', app, {});
    const listed = await registry.call('capture.list', app, {});
    assert.ok('result' in listed);
    assert.deepEqual(listed.result, { captures: [capture] });
    const options = await registry.call('capture.options', app, {});
    assert.ok('result' in options);
    assert.deepEqual(options.result, {
      options: { delay: 0, shadow: true },
      delays: [0, 3, 5, 10],
    });
    assert.deepEqual(asked.slice(0, 3), [
      ['remove', [ID]],
      ['setOptions', [{ shadow: false }]],
      ['cancel', []],
    ]);
  });
});

describe('a scrolling capture', () => {
  test('is taken as the others are, by its target', async () => {
    const { registry, asked } = fakeCaptures();
    const outcome = await registry.call('capture.take', app, {
      target: 'scrolling',
    });
    assert.ok('result' in outcome);
    assert.equal(asked[0][0], 'take');
    assert.equal((asked[0][1] as unknown[])[0], 'scrolling');
  });

  test('is finished, and looked at small as JPEG in base64', async () => {
    const { registry, asked } = fakeCaptures();
    const finished = await registry.call('capture.finish', app, {});
    assert.ok('result' in finished);
    assert.deepEqual(finished.result, { finished: true });
    const preview = await registry.call('capture.preview', app, {
      width: 200,
    });
    assert.ok('result' in preview);
    assert.deepEqual(preview.result, {
      preview: { jpeg: '/9j/', width: 200, height: 900 },
    });
    assert.deepEqual(asked, [
      ['finish', []],
      ['preview', [200]],
    ]);
  });

  test('its growth is told only to those holding the launcher scope', () => {
    assert.deepEqual(topicRules[SCROLL_TOPIC], {
      scope: 'launcher',
      kind: 'state',
    });
  });
});

describe('as launcher commands', () => {
  function setUp(take: Captures['take'] | null) {
    const order: string[] = [];
    const overlays: OverlayView[] = [];
    const commands = new CaptureCommands({
      captures: () =>
        take
          ? {
              take: (...args) => {
                order.push('take');
                return take(...args);
              },
            }
          : null,
      hidePanel: async () => {
        order.push('hide');
      },
      overlay: (view) => {
        overlays.push(view);
        return true;
      },
    });
    return { commands, order, overlays };
  }

  test('the panel goes first, then a note says it was taken', async () => {
    const { commands, order, overlays } = setUp(async () => capture);
    assert.deepEqual(await commands.run('command:capture-window'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(order, ['hide', 'take']);
    assert.equal(overlays.length, 1);
    assert.equal(overlays[0].id, CAPTURE_OVERLAY_ID);
    assert.deepEqual(overlays[0].content, {
      kind: 'hud',
      title: 'Capture Taken',
      detail: '800 × 600',
      tone: 'done',
    });
  });

  test('without Screen Recording, a toast says what to do', async () => {
    const { commands, overlays } = setUp(async () => {
      throw new CaptureError('allow');
    });
    assert.deepEqual(await commands.run('command:capture-area'), {
      kind: 'done',
      hide: true,
      toast: CAPTURE_WORDS.allow,
    });
    assert.deepEqual(overlays, []);
  });

  test('a scrolling capture that stopped by itself says why', async () => {
    const { commands, overlays } = setUp(async (target, options) => {
      assert.equal(target, 'scrolling');
      options?.onStopped?.('unsure');
      return capture;
    });
    assert.deepEqual(await commands.run('command:capture-scrolling-area'), {
      kind: 'done',
      hide: true,
      toast: SCROLL_WORDS.unsure,
    });
    assert.deepEqual(overlays, []);
  });

  test('Esc shows nothing', async () => {
    const { commands, overlays } = setUp(async () => null);
    await commands.run('command:capture-area');
    assert.deepEqual(overlays, []);
  });

  test('without captures here, or for another command, nothing is taken', async () => {
    const none = setUp(null);
    await assert.rejects(none.commands.run('command:capture-area'));
    assert.deepEqual(none.order, []);
    const other = setUp(async () => capture);
    await assert.rejects(other.commands.run('command:copy-screen-text'));
    assert.deepEqual(other.order, []);
  });
});
