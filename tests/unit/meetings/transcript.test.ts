// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_MEETING_LINES_PAGE,
  MeetingTranscript,
  meetingName,
  meetingTime,
  NOTHING_SAID,
  transcriptText,
} from '../../../shared/meetings/transcript';

describe('the transcript as it is written', () => {
  test('each stream’s pieces become lines, numbered as written', () => {
    const transcript = new MeetingTranscript();
    const one = transcript.add({
      source: 'system',
      start: 4000,
      end: 6000,
      text: ' Morning. ',
      overlaps: false,
    });
    const two = transcript.add({
      source: 'microphone',
      start: 1000,
      end: 3000,
      text: 'Hello, everyone.',
      overlaps: false,
    });
    assert.deepEqual(one, {
      id: 1,
      source: 'system',
      start: 4000,
      end: 6000,
      text: 'Morning.',
    });
    assert.equal(two?.id, 2);
    // In the order said, not the order written.
    assert.deepEqual(
      transcript.lines().map((line) => line.id),
      [2, 1],
    );
  });

  test('a piece cut without a pause grows its stream’s last line, its shared words once', () => {
    const transcript = new MeetingTranscript();
    transcript.add({
      source: 'microphone',
      start: 0,
      end: 25_000,
      text: 'we should ship the build on',
      overlaps: false,
    });
    transcript.add({
      source: 'system',
      start: 2000,
      end: 3000,
      text: 'Right.',
      overlaps: false,
    });
    const grown = transcript.add({
      source: 'microphone',
      start: 24_000,
      end: 30_000,
      text: 'build on Friday.',
      overlaps: true,
    });
    assert.deepEqual(grown, {
      id: 1,
      source: 'microphone',
      start: 0,
      end: 30_000,
      text: 'we should ship the build on Friday.',
    });
    assert.equal(transcript.length, 2);
  });

  test('a piece with no words adds no line', () => {
    const transcript = new MeetingTranscript();
    assert.equal(
      transcript.add({
        source: 'microphone',
        start: 0,
        end: 1,
        text: '  ',
        overlaps: false,
      }),
      null,
    );
    assert.equal(transcript.length, 0);
  });

  test('lines are paged in the order written, never more than the most', () => {
    const transcript = new MeetingTranscript();
    for (let at = 0; at < 5; at += 1) {
      transcript.add({
        source: 'microphone',
        start: at * 1000,
        end: at * 1000 + 500,
        text: `Line ${at + 1}.`,
        overlaps: false,
      });
    }
    const first = transcript.page(0, 2);
    assert.deepEqual(
      first.lines.map((line) => line.id),
      [1, 2],
    );
    assert.equal(first.next, 2);
    const last = transcript.page(4, 2);
    assert.deepEqual(
      last.lines.map((line) => line.id),
      [5],
    );
    assert.equal(last.next, null);
    assert.equal(transcript.page(0, 10 ** 9).lines.length, 5);
    assert.ok(MAX_MEETING_LINES_PAGE <= 500);
  });
});

describe('the transcript file', () => {
  test('a title, then each thing said with when and who, in the order said', () => {
    const title = meetingName(new Date(2026, 11, 9, 10, 15, 32));
    assert.equal(title, 'Meeting 2026-12-09 at 10.15.32');
    const text = transcriptText(title, [
      {
        id: 2,
        source: 'system',
        start: 65_400,
        end: 66_000,
        text: 'Morning.',
      },
      {
        id: 1,
        source: 'microphone',
        start: 3200,
        end: 5000,
        text: 'Morning,\neveryone.',
      },
      {
        id: 3,
        source: 'microphone',
        start: 3_725_000,
        end: 3_726_000,
        text: 'Bye.',
      },
    ]);
    assert.equal(
      text,
      [
        'Meeting 2026-12-09 at 10.15.32',
        '',
        '[0:00:03] Me: Morning, everyone.',
        '[0:01:05] Others: Morning.',
        '[1:02:05] Me: Bye.',
        '',
      ].join('\n'),
    );
  });

  test('says so when nothing was heard', () => {
    assert.equal(transcriptText('Meeting', []), `Meeting\n\n${NOTHING_SAID}\n`);
  });

  test('times are whole seconds, never below nothing', () => {
    assert.equal(meetingTime(0), '0:00:00');
    assert.equal(meetingTime(999), '0:00:00');
    assert.equal(meetingTime(-5), '0:00:00');
    assert.equal(meetingTime(36_000_000), '10:00:00');
  });
});
