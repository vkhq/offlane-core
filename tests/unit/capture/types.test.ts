// SPDX-License-Identifier: GPL-3.0-or-later
// What a capture is, and the decisions about them that need no disk or
// screen: areas on displays of different sharpness, the seven-day
// clean-up, the person's choices, and what the helper may send and be
// sent for one.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appNameOf,
  CAPTURE_COMMANDS,
  CAPTURE_KEEP_MS,
  captureFileName,
  captureOf,
  captureOptionsOf,
  captureTargetOf,
  checkArea,
  checkRecord,
  DEFAULT_CAPTURE_OPTIONS,
  expiredCaptures,
  MAX_CAPTURES,
  pixelsOf,
  takenOf,
} from '../../../shared/capture/types';
import {
  checkHelperRequest,
  checkHelperResult,
} from '../../../shared/helper/checks';
import { helperTimeoutMs } from '../../../shared/helper/protocol';
import { APP_COMMANDS } from '../../../shared/launcher/commands';

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
const DAY = 24 * 60 * 60_000;

describe('areas on two displays of different sharpness', () => {
  test('the same area makes twice the pixels on a Retina display', () => {
    const rect: [number, number, number, number] = [100, 50, 401, 301];
    assert.deepEqual(pixelsOf(rect, 2), { width: 802, height: 602 });
    assert.deepEqual(pixelsOf(rect, 1), { width: 401, height: 301 });
    // A display at a scaled resolution: each side rounded.
    assert.deepEqual(pixelsOf(rect, 1.5), { width: 602, height: 452 });
  });

  test('an area is whole points, inside its own display', () => {
    assert.deepEqual(checkArea({ display: 2, rect: [10.4, 20.6, 100, 50] }), {
      display: 2,
      rect: [10, 21, 100, 50],
    });
    const laptop = { width: 1512, height: 982 };
    assert.deepEqual(
      checkArea({ display: 1, rect: [0, 0, 1512, 982] }, laptop),
      { display: 1, rect: [0, 0, 1512, 982] },
    );
    // Picked on a larger display, it isn't on this one.
    assert.equal(
      checkArea({ display: 1, rect: [1000, 0, 1000, 500] }, laptop),
      null,
    );
  });

  test('anything else is no area', () => {
    for (const bad of [
      null,
      { display: -1, rect: [0, 0, 10, 10] },
      { display: 1.5, rect: [0, 0, 10, 10] },
      { display: 1, rect: [0, 0, 3, 10] },
      { display: 1, rect: [-1, 0, 10, 10] },
      { display: 1, rect: [0, 0, 10] },
      { display: 1, rect: [0, 0, 10, Number.NaN] },
      { display: 1, rect: '0,0,10,10' },
      { rect: [0, 0, 10, 10] },
    ]) {
      assert.equal(checkArea(bad), null, JSON.stringify(bad));
    }
  });
});

describe('the seven-day clean-up', () => {
  const now = 100 * DAY;
  const at = (id: string, age: number) => ({ id, at: now - age });

  test('captures go once seven days old, oldest first', () => {
    const records = [
      at('new', 0),
      at('six-days', 6 * DAY),
      at('eight-days', 8 * DAY),
      at('seven-days', CAPTURE_KEEP_MS),
    ];
    assert.deepEqual(expiredCaptures(records, now), [
      'eight-days',
      'seven-days',
    ]);
  });

  test('one dated far ahead by a clock set wrong is not kept for good', () => {
    assert.deepEqual(expiredCaptures([at('ahead', -8 * DAY)], now), ['ahead']);
    assert.deepEqual(expiredCaptures([at('soon', -60_000)], now), []);
  });

  test('past the most kept, the oldest go', () => {
    const records = Array.from({ length: MAX_CAPTURES + 2 }, (_, n) =>
      at(`c${n}`, n * 1000),
    );
    assert.deepEqual(expiredCaptures(records, now), [
      `c${MAX_CAPTURES + 1}`,
      `c${MAX_CAPTURES}`,
    ]);
  });
});

describe('what is kept and listed', () => {
  const record = {
    id: ID,
    kind: 'picture' as const,
    width: 2880,
    height: 1800,
    scale: 2,
    app: 'Safari',
    at: 1_700_000_000_000,
    file: `${ID}.png`,
  };

  test('a capture is listed without its file', () => {
    const listed = captureOf(record);
    assert.equal('file' in listed, false);
    assert.equal(JSON.stringify(listed).includes('.png'), false);
  });

  test('a record is read back only as it was written', () => {
    assert.deepEqual(checkRecord(record), record);
    for (const bad of [
      { ...record, id: 'not-an-id' },
      // A file named other than by its id could point anywhere.
      { ...record, file: '../../secret.png' },
      { ...record, file: `${ID}.mov` },
      { ...record, scale: 0 },
      { ...record, width: 0 },
      { ...record, at: -1 },
      { ...record, app: 7 },
    ]) {
      assert.equal(checkRecord(bad), null, JSON.stringify(bad));
    }
    assert.equal(captureFileName(ID), `${ID}.png`);
  });

  test('what a picture was taken of is kept, and read back as written', () => {
    for (const taken of ['area', 'window', 'screen'] as const) {
      const kept = { ...record, taken };
      assert.deepEqual(checkRecord(kept), kept);
      assert.equal(captureOf(kept).taken, taken);
    }
  });

  test('a record kept before it said what it was taken of stays good', () => {
    // As an older Offlane wrote it: no `taken` at all.
    const old = checkRecord({ ...record });
    assert.deepEqual(old, record);
    assert.equal(old !== null && 'taken' in old, false);
  });

  test('a record that says it was taken of something unknown is kept without it', () => {
    for (const taken of ['menu', 'last-area', 'scrolling', 7, null, {}]) {
      const read = checkRecord({ ...record, taken });
      assert.deepEqual(read, record, JSON.stringify(taken));
      assert.equal(read !== null && 'taken' in read, false);
    }
  });

  test('an app’s name is kept plain and short', () => {
    assert.equal(appNameOf('Safari'), 'Safari');
    assert.equal(appNameOf('Bad\u0000Name\n'), 'BadName');
    assert.equal(appNameOf(''), undefined);
    assert.equal(appNameOf(null), undefined);
    assert.equal(appNameOf('a'.repeat(500))?.length, 200);
  });

  test('choices fall back to the defaults, field by field', () => {
    assert.deepEqual(captureOptionsOf(undefined), DEFAULT_CAPTURE_OPTIONS);
    assert.deepEqual(captureOptionsOf({ delay: 5, shadow: false }), {
      delay: 5,
      shadow: false,
    });
    assert.deepEqual(captureOptionsOf({ delay: 7, shadow: 'no' }), {
      delay: 0,
      shadow: true,
    });
  });
});

describe('the launcher’s commands', () => {
  test('each is listed, and names what it takes', () => {
    for (const command of CAPTURE_COMMANDS) {
      assert.ok(
        APP_COMMANDS.some((one) => one.id === command.id),
        command.id,
      );
    }
    assert.equal(captureTargetOf('command:capture-area'), 'area');
    assert.equal(captureTargetOf('command:capture-window'), 'window');
    assert.equal(captureTargetOf('command:capture-screen'), 'screen');
    assert.equal(captureTargetOf('command:capture-last-area'), 'last-area');
    assert.equal(captureTargetOf('command:copy-screen-text'), null);
    assert.equal(captureTargetOf('constructor'), null);
  });

  test('the area taken again, and the one scrolled, count as areas', () => {
    assert.equal(takenOf('area'), 'area');
    assert.equal(takenOf('window'), 'window');
    assert.equal(takenOf('screen'), 'screen');
    assert.equal(takenOf('last-area'), 'area');
    assert.equal(takenOf('scrolling'), 'area');
  });
});

describe('what the helper is sent for a capture', () => {
  test('a pick and a take, with only the fields named', () => {
    assert.deepEqual(
      checkHelperRequest('capture-pick', {
        mode: 'window',
        leaveOut: ['app.offlane.desktop'],
      }),
      { mode: 'window', leaveOut: ['app.offlane.desktop'] },
    );
    assert.deepEqual(
      checkHelperRequest('capture-take', {
        target: { kind: 'area', display: 3, rect: [0, 0, 100, 100] },
        out: '/tmp/captures/a.png',
        leaveOut: [],
      }),
      {
        target: { kind: 'area', display: 3, rect: [0, 0, 100, 100] },
        out: '/tmp/captures/a.png',
        leaveOut: [],
      },
    );
  });

  test('anything else never starts the helper', () => {
    const take = (target: unknown, out = '/tmp/a.png', leaveOut = []) =>
      checkHelperRequest('capture-take', { target, out, leaveOut });
    assert.equal(take({ kind: 'screen' }, '/tmp/../a.png'), null);
    assert.equal(take({ kind: 'screen' }, '/tmp/a.txt'), null);
    assert.equal(take({ kind: 'screen', extra: 1 }), null);
    assert.equal(take({ kind: 'window', window: 0, shadow: true }), null);
    assert.equal(take({ kind: 'window', window: 4 }), null);
    assert.equal(take({ kind: 'area', display: 1, rect: [0, 0, 1, 1] }), null);
    assert.equal(take({ kind: 'everything' }), null);
    assert.equal(
      checkHelperRequest('capture-pick', { mode: 'area', leaveOut: ['x y'] }),
      null,
    );
    assert.equal(
      checkHelperRequest('capture-pick', { mode: 'screen', leaveOut: [] }),
      null,
    );
    assert.equal(
      checkHelperRequest('capture-pick', {
        mode: 'area',
        leaveOut: [],
        more: true,
      }),
      null,
    );
  });

  test('picking may take the person a while', () => {
    assert.ok(
      helperTimeoutMs('capture-pick', { mode: 'area', leaveOut: [] }) >=
        5 * 60_000,
    );
  });
});

describe('what the helper answers for a capture', () => {
  const pick = { mode: 'area' as const, leaveOut: [] };

  test('an area picked lies inside its display', () => {
    const answer = {
      picked: {
        kind: 'area',
        display: 2,
        rect: [10, 10, 200, 100],
        bounds: { width: 1920, height: 1080 },
      },
    };
    assert.deepEqual(checkHelperResult('capture-pick', pick, answer), answer);
    assert.equal(
      checkHelperResult('capture-pick', pick, {
        picked: { ...answer.picked, rect: [1900, 10, 200, 100] },
      }),
      null,
    );
    assert.deepEqual(
      checkHelperResult('capture-pick', pick, { picked: null }),
      { picked: null },
    );
    // A window wasn't asked for.
    assert.equal(
      checkHelperResult('capture-pick', pick, {
        picked: { kind: 'window', window: 5 },
      }),
      null,
    );
  });

  test('a picture of an area is the size its display’s sharpness makes', () => {
    const request = {
      target: {
        kind: 'area' as const,
        display: 1,
        rect: [0, 0, 300, 200] as [number, number, number, number],
      },
      out: '/tmp/a.png',
      leaveOut: [],
    };
    const retina = { width: 600, height: 400, scale: 2, app: 'Notes' };
    assert.deepEqual(
      checkHelperResult('capture-take', request, retina),
      retina,
    );
    const plain = { width: 300, height: 200, scale: 1, app: null };
    assert.deepEqual(checkHelperResult('capture-take', request, plain), plain);
    // Pixels that don't match the scale said: something is wrong.
    assert.equal(
      checkHelperResult('capture-take', request, { ...plain, scale: 2 }),
      null,
    );
    assert.equal(
      checkHelperResult('capture-take', request, { ...retina, scale: 9 }),
      null,
    );
    assert.equal(
      checkHelperResult('capture-take', request, { ...retina, path: '/x' }),
      null,
    );
  });
});
