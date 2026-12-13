// SPDX-License-Identifier: GPL-3.0-or-later
// What goes to the helper for a scrolling capture, and each line it sends
// back, checked as every other watch's are: anything that doesn't fit is
// refused, and nothing more than the protocol names gets through.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkWatchRequest,
  parseWatchLine,
} from '../../../shared/helper/checks';
import { HELPER_WATCHES } from '../../../shared/helper/protocol';
import { MAX_FRAME_ROWS } from '../../../shared/capture/scroll';

const request = {
  display: 1,
  rect: [10, 20, 300, 400],
  folder:
    '/Users/someone/Library/Application Support/Offlane/captures/scrolling-1',
  leaveOut: ['app.offlane.desktop'],
};

const line = (value: unknown) =>
  parseWatchLine('capture-scroll', JSON.stringify(value));

describe('what the helper is sent', () => {
  test('is a watch, as it runs until it is finished', () => {
    assert.ok(HELPER_WATCHES.includes('capture-scroll'));
  });

  test('an area, a folder and the apps left out', () => {
    assert.deepEqual(checkWatchRequest('capture-scroll', request), request);
  });

  test('anything else is refused', () => {
    const bad = [
      { ...request, folder: 'captures/scrolling-1' },
      { ...request, folder: '/Users/someone/../../etc' },
      { ...request, rect: [0, 0, 2, 2] },
      { ...request, rect: [-5, 0, 300, 400] },
      { ...request, display: -1 },
      { ...request, leaveOut: ['not a bundle id'] },
      { ...request, leaveOut: 'app.offlane.desktop' },
      { ...request, out: '/tmp/x.png' },
      { display: 1, rect: [10, 20, 300, 400], leaveOut: [] },
    ];
    for (const one of bad) {
      assert.equal(
        checkWatchRequest('capture-scroll', one),
        null,
        JSON.stringify(one),
      );
    }
  });
});

describe('what the helper tells', () => {
  test('each kind of line, as written', () => {
    const good = [
      { type: 'shown', app: 'Safari' },
      { type: 'shown', app: null },
      {
        type: 'frame',
        seq: 0,
        width: 600,
        height: 800,
        scale: 2,
        scrolled: null,
      },
      {
        type: 'frame',
        seq: 12,
        width: 600,
        height: 800,
        scale: 2,
        scrolled: -240,
      },
      { type: 'finish' },
      { type: 'cancel' },
      { type: 'bottom' },
      { type: 'scroll-refused' },
      { type: 'error', code: 'not-enabled', message: 'Not allowed.' },
    ];
    for (const one of good) assert.deepEqual(line(one), one);
  });

  test('a line that doesn’t fit ends the watch', () => {
    const frame = {
      type: 'frame',
      seq: 1,
      width: 600,
      height: 800,
      scale: 2,
      scrolled: null,
    };
    const bad = [
      { ...frame, seq: -1 },
      { ...frame, seq: 1.5 },
      { ...frame, width: 0 },
      { ...frame, height: MAX_FRAME_ROWS + 1 },
      { ...frame, scale: 0.5 },
      { ...frame, scale: 8 },
      { ...frame, scrolled: 'down' },
      { ...frame, file: '/etc/passwd' },
      { type: 'shown', app: 3 },
      { type: 'shown' },
      { type: 'finish', now: true },
      { type: 'started', device: 'm', name: 'Microphone' },
      { type: 'devices', value: { devices: [], output: null, input: null } },
      { type: 'spoken' },
    ];
    for (const one of bad) assert.equal(line(one), null, JSON.stringify(one));
    assert.equal(parseWatchLine('capture-scroll', 'not json'), null);
  });

  test('another watch never takes a scrolling capture’s lines', () => {
    for (const watch of [
      'watch-audio',
      'capture-microphone',
      'speak',
    ] as const) {
      assert.equal(
        parseWatchLine(watch, JSON.stringify({ type: 'finish' })),
        null,
      );
    }
  });
});
