// SPDX-License-Identifier: GPL-3.0-or-later
// The rules for recordings that need no disk or screen: the person's
// choices, the disk's verdict, the time a bar shows, the names of parts,
// what to do with a recording a core left behind, and the checks of what
// goes to the helper and every line it sends back.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkJoined,
  checkJoinRequest,
  checkRecordMessage,
  checkRecordRequest,
  recordLine,
} from '../../../shared/capture/recordChecks';
import {
  checkPending,
  diskVerdict,
  elapsedAt,
  isRecordTarget,
  LOW_FREE_BYTES,
  MAX_PARTS,
  partOf,
  RECORD_COMMANDS,
  RECORD_WORDS,
  recordCommandOf,
  recordingClock,
  recordingPartName,
  recordingSaveName,
  recordOptionsOf,
  recoveryOf,
  roomToStart,
  SETTLE_MS,
  START_FREE_BYTES,
  STOP_FREE_BYTES,
} from '../../../shared/capture/recording';
import { checkRecord } from '../../../shared/capture/types';
import {
  checkHelperPath,
  checkWatchMessage,
  checkWatchRequest,
  parseWatchLine,
} from '../../../shared/helper/checks';
import { helperTimeoutMs } from '../../../shared/helper/protocol';

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
const OTHER = '1b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';

describe('the person’s choices', () => {
  test('each field checked; what is missing or wrong is the default', () => {
    assert.deepEqual(recordOptionsOf(undefined), {
      systemAudio: true,
      microphone: false,
      camera: false,
      // Never noted unless chosen before recording.
      shortcuts: false,
    });
    assert.deepEqual(
      recordOptionsOf({
        systemAudio: 'yes',
        microphone: true,
        camera: 1,
        shortcuts: 'on',
      }),
      { systemAudio: true, microphone: true, camera: false, shortcuts: false },
    );
    assert.equal(recordOptionsOf({ shortcuts: true }).shortcuts, true);
    assert.deepEqual(recordOptionsOf([true]), recordOptionsOf({}));
  });

  test('what can be recorded', () => {
    assert.ok(isRecordTarget('area'));
    assert.ok(isRecordTarget('window'));
    assert.ok(isRecordTarget('screen'));
    // Last Area Again is a picture's alone.
    assert.ok(!isRecordTarget('last-area'));
    assert.ok(!isRecordTarget(undefined));
  });
});

describe('the disk', () => {
  test('room to start, nearly full, and time to stop', () => {
    assert.ok(roomToStart(START_FREE_BYTES));
    assert.ok(!roomToStart(START_FREE_BYTES - 1));
    // A disk that can't be asked doesn't stop anything.
    assert.ok(roomToStart(null));
    assert.ok(roomToStart(Number.NaN));
    assert.equal(diskVerdict(LOW_FREE_BYTES), 'room');
    assert.equal(diskVerdict(LOW_FREE_BYTES - 1), 'low');
    assert.equal(diskVerdict(STOP_FREE_BYTES), 'low');
    assert.equal(diskVerdict(STOP_FREE_BYTES - 1), 'stop');
    assert.equal(diskVerdict(0), 'stop');
    assert.equal(diskVerdict(null), 'room');
  });
});

describe('the time a bar shows', () => {
  test('goes on while recording, and stands still while paused', () => {
    assert.equal(
      elapsedAt({ state: 'recording', elapsed: 4000, at: 10_000 }, 12_500),
      6500,
    );
    assert.equal(
      elapsedAt({ state: 'paused', elapsed: 4000, at: 10_000 }, 99_000),
      4000,
    );
    // A clock set back never takes time away.
    assert.equal(
      elapsedAt({ state: 'recording', elapsed: 4000, at: 10_000 }, 5000),
      4000,
    );
  });

  test('in minutes and seconds, and hours once there are any', () => {
    assert.equal(recordingClock(0), '0:00');
    assert.equal(recordingClock(245_900), '4:05');
    assert.equal(recordingClock(3_729_000), '1:02:09');
    assert.equal(recordingClock(-5), '0:00');
  });
});

describe('parts on disk', () => {
  test('named by the recording and their number, and read back', () => {
    assert.equal(recordingPartName(ID, 3), `${ID}.part3.mov`);
    assert.deepEqual(partOf(`${ID}.part3.mov`), { id: ID, part: 3 });
    assert.deepEqual(partOf(`${ID}.part${MAX_PARTS}.mov`), {
      id: ID,
      part: MAX_PARTS,
    });
    for (const name of [
      `${ID}.part0.mov`,
      `${ID}.part01.mov`,
      `${ID}.part${MAX_PARTS + 1}.mov`,
      `${ID}.mov`,
      `${ID}.part1.mov.png`,
      `../${ID}.part1.mov`,
      'captures.json',
    ]) {
      assert.equal(partOf(name), null, name);
    }
  });

  test('a recording left behind: wait, drop, keep or join', () => {
    const now = 1_000_000;
    const old = now - SETTLE_MS - 1;
    assert.deepEqual(recoveryOf([], now), { kind: 'drop' });
    assert.deepEqual(
      recoveryOf([{ part: 1, bytes: 10, changed: now - 1000 }], now),
      { kind: 'wait', ms: SETTLE_MS - 1000 },
    );
    // A part a moment ahead of the clock is new, and waited for.
    assert.deepEqual(
      recoveryOf([{ part: 1, bytes: 10, changed: now + 1 }], now),
      {
        kind: 'wait',
        ms: SETTLE_MS,
      },
    );
    // One far ahead is of a clock set back: it is never waited for.
    assert.deepEqual(
      recoveryOf([{ part: 1, bytes: 10, changed: now + 10 * SETTLE_MS }], now),
      { kind: 'keep', part: 1 },
    );
    assert.deepEqual(recoveryOf([{ part: 2, bytes: 10, changed: old }], now), {
      kind: 'keep',
      part: 2,
    });
    assert.deepEqual(
      recoveryOf(
        [
          { part: 3, bytes: 10, changed: old },
          { part: 1, bytes: 10, changed: old },
          { part: 2, bytes: 0, changed: old },
        ],
        now,
      ),
      { kind: 'join', parts: [1, 3] },
    );
    assert.deepEqual(recoveryOf([{ part: 1, bytes: 0, changed: old }], now), {
      kind: 'drop',
    });
  });

  test('a pending recording as kept, checked', () => {
    assert.deepEqual(checkPending({ id: ID, at: 5 }), { id: ID, at: 5 });
    assert.deepEqual(
      checkPending({
        id: ID,
        at: 5,
        width: 800,
        height: 600,
        scale: 2,
        app: 'Notes\u0007',
      }),
      { id: ID, at: 5, width: 800, height: 600, scale: 2, app: 'Notes' },
    );
    // A size that doesn't fit is forgotten, not the recording.
    assert.deepEqual(
      checkPending({ id: ID, at: 5, width: 0, height: 600, scale: 2 }),
      { id: ID, at: 5 },
    );
    assert.equal(checkPending({ id: 'x', at: 5 }), null);
    assert.equal(checkPending({ id: ID, at: -1 }), null);
    assert.equal(checkPending(null), null);
  });

  test('a recording’s length is kept with it, and a picture has none', () => {
    const base = {
      id: ID,
      width: 800,
      height: 600,
      scale: 2,
      at: 5,
    };
    assert.deepEqual(
      checkRecord({
        ...base,
        kind: 'recording',
        file: `${ID}.mov`,
        seconds: 12.5,
      }),
      { ...base, kind: 'recording', file: `${ID}.mov`, seconds: 12.5 },
    );
    assert.deepEqual(
      checkRecord({
        ...base,
        kind: 'recording',
        file: `${ID}.mov`,
        seconds: -1,
      }),
      { ...base, kind: 'recording', file: `${ID}.mov` },
    );
    assert.deepEqual(
      checkRecord({ ...base, kind: 'picture', file: `${ID}.png`, seconds: 3 }),
      { ...base, kind: 'picture', file: `${ID}.png` },
    );
  });

  test('saved under a name that says it is a recording', () => {
    const at = new Date(2026, 11, 13, 14, 5, 32).getTime();
    assert.equal(recordingSaveName(at), 'Recording 2026-12-13 at 14.05.32.mov');
  });
});

describe('the launcher’s commands', () => {
  test('each says what it does; nothing else is a recording’s', () => {
    assert.deepEqual(
      RECORD_COMMANDS.map(({ id }) => recordCommandOf(id)),
      ['area', 'window', 'screen', 'pause', 'stop'],
    );
    assert.equal(recordCommandOf('command:capture-area'), null);
    assert.equal(recordCommandOf('command:record-everything'), null);
    for (const { title } of RECORD_COMMANDS) {
      // Titles in Title Case.
      assert.match(title, /^([A-Z][a-z]*)( (or|[A-Z][a-z]*))*$/, title);
    }
  });

  test('words for the person hold no path, and use British spelling', () => {
    const words = JSON.stringify(RECORD_WORDS);
    assert.ok(!/\//.test(words));
    assert.ok(!/\b(color|center|canceled)\b/i.test(words));
  });
});

describe('what the helper is sent and says', () => {
  const good = {
    target: { kind: 'area', display: 1, rect: [0, 0, 400, 300] },
    parts: `/u/captures/${ID}.part`,
    leaveOut: ['app.offlane.desktop'],
    systemAudio: true,
    microphone: false,
    camera: true,
    notes: `/u/captures/${ID}.notes`,
    keys: false,
  };

  test('a recording’s request, checked', () => {
    assert.deepEqual(checkRecordRequest({ ...good }, checkHelperPath), good);
    assert.deepEqual(checkWatchRequest('record-screen', good), good);
    const bad: unknown[] = [
      { ...good, extra: 1 },
      { ...good, parts: 'captures/x.part' },
      { ...good, parts: `/u/captures/${ID}.mov` },
      { ...good, parts: `/u/captures/../${ID}.part` },
      { ...good, parts: '/u/captures/notes.part' },
      { ...good, target: { kind: 'window', window: 0, shadow: false } },
      { ...good, target: { kind: 'last-area' } },
      { ...good, leaveOut: ['not an id'] },
      { ...good, microphone: 'yes' },
      { ...good, camera: undefined },
      { ...good, keys: 'yes' },
      { ...good, keys: undefined },
      // Notes only ever beside the same recording's parts.
      { ...good, notes: undefined },
      { ...good, notes: `/u/captures/${ID}.events.json` },
      { ...good, notes: `/u/elsewhere/${ID}.notes` },
      { ...good, notes: `/u/captures/${OTHER}.notes` },
      { ...good, notes: `/u/captures/../${ID}.notes` },
    ];
    for (const raw of bad) {
      assert.equal(
        checkWatchRequest('record-screen', raw),
        null,
        JSON.stringify(raw),
      );
    }
  });

  test('only a recording is told anything, and only to pause or resume', () => {
    assert.deepEqual(checkRecordMessage({ do: 'pause' }), { do: 'pause' });
    assert.deepEqual(checkWatchMessage('record-screen', { do: 'resume' }), {
      do: 'resume',
    });
    assert.equal(checkWatchMessage('record-screen', { do: 'stop' }), null);
    assert.equal(
      checkWatchMessage('record-screen', { do: 'pause', more: 1 }),
      null,
    );
    assert.equal(checkWatchMessage('record-screen', 'pause'), null);
    assert.equal(checkWatchMessage('watch-audio', { do: 'pause' }), null);
    assert.equal(checkWatchMessage('speak', { do: 'pause' }), null);
  });

  test('each line it writes, checked', () => {
    const lines: [unknown, unknown][] = [
      [
        {
          type: 'recording',
          width: 3024,
          height: 1964,
          scale: 2,
          app: 'Notes',
        },
        {
          type: 'recording',
          width: 3024,
          height: 1964,
          scale: 2,
          app: 'Notes',
        },
      ],
      [
        { type: 'recording', width: 3024, height: 1964, scale: 2, app: null },
        { type: 'recording', width: 3024, height: 1964, scale: 2, app: null },
      ],
      [
        {
          type: 'recording',
          width: 8,
          height: 8,
          scale: 2,
          app: null,
          keys: 'refused',
        },
        {
          type: 'recording',
          width: 8,
          height: 8,
          scale: 2,
          app: null,
          keys: 'refused',
        },
      ],
      [
        {
          type: 'recording',
          width: 8,
          height: 8,
          scale: 2,
          app: null,
          keys: true,
        },
        null,
      ],
      [{ type: 'paused' }, { type: 'paused' }],
      [{ type: 'resumed' }, { type: 'resumed' }],
      [
        { type: 'stopped', why: 'screen', parts: 2, seconds: 61.5 },
        { type: 'stopped', why: 'screen', parts: 2, seconds: 61.5 },
      ],
      [{ type: 'paused', extra: 1 }, null],
      [{ type: 'recording', width: 0, height: 1, scale: 2, app: null }, null],
      [{ type: 'recording', width: 1, height: 1, scale: 9, app: null }, null],
      [{ type: 'stopped', why: 'long', parts: 1, seconds: 1 }, null],
      [
        { type: 'stopped', why: 'asked', parts: MAX_PARTS + 1, seconds: 1 },
        null,
      ],
      [{ type: 'stopped', why: 'asked', parts: 1, seconds: -1 }, null],
      [{ type: 'stopped', why: 'asked', parts: 1, seconds: 1e9 }, null],
    ];
    for (const [raw, expected] of lines) {
      assert.deepEqual(
        recordLine(raw as Record<string, unknown>),
        expected,
        JSON.stringify(raw),
      );
      assert.deepEqual(
        parseWatchLine('record-screen', JSON.stringify(raw)),
        expected,
      );
    }
    // Another watch's lines are never a recording's, nor these theirs.
    assert.equal(
      parseWatchLine('capture-microphone', JSON.stringify({ type: 'paused' })),
      null,
    );
    assert.equal(
      parseWatchLine(
        'record-screen',
        JSON.stringify({ type: 'started', device: 'x', name: 'Mic' }),
      ),
      null,
    );
  });

  test('joining: two or more parts of one recording, into its own file', () => {
    const folder = '/u/captures/';
    const part = (id: string, n: number) => `${folder}${id}.part${n}.mov`;
    const good = {
      parts: [part(ID, 1), part(ID, 2)],
      out: `${folder}${ID}.mov`,
    };
    assert.deepEqual(checkJoinRequest({ ...good }, checkHelperPath), good);
    const bad: Record<string, unknown>[] = [
      { ...good, parts: [part(ID, 1)] },
      { ...good, parts: [part(ID, 1), part(ID, 1)] },
      { ...good, parts: [part(ID, 1), part(OTHER, 2)] },
      { ...good, parts: [part(ID, 1), `/elsewhere/${ID}.part2.mov`] },
      { ...good, out: `${folder}${OTHER}.mov` },
      { ...good, out: `${folder}${ID}.png` },
      { ...good, parts: [part(ID, 1), `${folder}notes.mov`] },
      { ...good, more: 1 },
    ];
    for (const raw of bad) {
      assert.equal(checkJoinRequest(raw, checkHelperPath), null);
    }
    assert.deepEqual(checkJoined({ seconds: 12 }), { seconds: 12 });
    assert.equal(checkJoined({ seconds: -1 }), null);
    assert.equal(checkJoined({ seconds: 1, path: '/x' }), null);
  });

  test('joining has time for a long recording', () => {
    const request = { parts: ['/a', '/b'], out: '/c' };
    assert.equal(
      helperTimeoutMs('join-recording', request, { inputSeconds: 600 }),
      60_000 + 600_000,
    );
    assert.ok(helperTimeoutMs('join-recording', request) >= 60 * 60_000);
  });
});
