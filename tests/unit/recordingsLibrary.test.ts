// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library's rules, which are pure: what is listed and in
// which order, how the list is paged, what a recording may be called, which
// parts of one an edit keeps, and how long an MPEG-4 file says it is.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  boxStart,
  mp4Seconds,
  mvhdSeconds,
} from '../../shared/media/mp4Duration';
import {
  type Listed,
  MAX_LIBRARY_PAGE,
  MAX_TITLE,
  chooseMicrophone,
  cursorAfter,
  cutOutPlan,
  editKbps,
  freeName,
  isRecordingName,
  nameForTitle,
  pageOf,
  pieceSeconds,
  readCursor,
  splitPlan,
  titleOf,
  trimPlan,
} from '../../shared/recordings/library';
import { editArgs } from '../../src/recordings/library';

const problemOf = (plan: object) => {
  assert.ok('problem' in plan, JSON.stringify(plan));
  return plan.problem as string;
};

const piecesOf = (plan: ReturnType<typeof trimPlan>) => {
  assert.ok('pieces' in plan, JSON.stringify(plan));
  return plan.pieces;
};

describe('which files are recordings', () => {
  test('an M4A is one, whatever the case of its extension', () => {
    assert.equal(isRecordingName('Voice.m4a'), true);
    assert.equal(isRecordingName('Voice.M4A'), true);
    assert.equal(titleOf('Voice.m4a'), 'Voice');
  });

  test('other kinds, hidden files and a bare extension are not', () => {
    for (const name of ['Voice.mp3', 'Voice.m4a.txt', '.hidden.m4a', '.m4a']) {
      assert.equal(isRecordingName(name), false, name);
    }
  });
});

describe('paging the library', () => {
  const entries: Listed[] = Array.from({ length: 23 }, (_, index) => ({
    name: `Recording ${String(index).padStart(2, '0')}.m4a`,
    // Three share each moment, so the name must break the tie.
    modified: 1_000 + Math.floor(index / 3),
  }));

  test('the newest comes first, and a tie goes by name', () => {
    const { items } = pageOf(entries, null, 4);
    assert.deepEqual(
      items.map(({ name }) => name),
      [
        'Recording 21.m4a',
        'Recording 22.m4a',
        'Recording 18.m4a',
        'Recording 19.m4a',
      ],
    );
  });

  test('every recording is on exactly one page', () => {
    const seen: string[] = [];
    let cursor: Listed | null = null;
    for (let pages = 0; pages < 20; pages++) {
      const { items, next } = pageOf(entries, cursor, 5);
      seen.push(...items.map(({ name }) => name));
      if (next === null) break;
      cursor = readCursor(next);
      assert.ok(cursor);
    }
    assert.equal(seen.length, entries.length);
    assert.equal(new Set(seen).size, entries.length);
  });

  test('the last page says there is no more', () => {
    assert.equal(pageOf(entries, null, 23).next, null);
    assert.notEqual(pageOf(entries, null, 22).next, null);
    assert.deepEqual(pageOf([], null, 5), { items: [], next: null });
  });

  test('one made between two pages is neither repeated nor skipped', () => {
    const first = pageOf(entries, null, 5);
    const grown = [...entries, { name: 'New.m4a', modified: 9_999 }];
    const second = pageOf(grown, readCursor(first.next!), 5);
    const names = [...first.items, ...second.items].map(({ name }) => name);
    assert.equal(new Set(names).size, 10);
    assert.equal(names.includes('New.m4a'), false);
    assert.deepEqual(
      second.items.map(({ name }) => name),
      pageOf(entries, readCursor(first.next!), 5).items.map(({ name }) => name),
    );
  });

  test('one removed between two pages leaves the rest in place', () => {
    const first = pageOf(entries, null, 5);
    const last = first.items[4];
    const fewer = entries.filter(({ name }) => name !== last.name);
    const second = pageOf(fewer, readCursor(first.next!), 5);
    assert.deepEqual(
      second.items.map(({ name }) => name),
      pageOf(entries, readCursor(first.next!), 5).items.map(({ name }) => name),
    );
  });

  test('a page is never longer than the most allowed', () => {
    const many = Array.from({ length: MAX_LIBRARY_PAGE + 50 }, (_, index) => ({
      name: `${index}.m4a`,
      modified: index,
    }));
    assert.equal(pageOf(many, null, 100_000).items.length, MAX_LIBRARY_PAGE);
    assert.equal(pageOf(many, null, 0).items.length, 50);
  });

  test('a cursor is read back as it was written', () => {
    const at = { modified: 1_733_650_000_123, name: 'Tue 3 Dec, 10.15.m4a' };
    assert.deepEqual(readCursor(cursorAfter(at)), at);
  });

  test('what isn’t a cursor is refused', () => {
    for (const cursor of [
      '',
      'x',
      '12',
      '12/',
      '12/../secret.m4a',
      '12/notes.txt',
      '-5/a.m4a',
      '1e3/a.m4a',
      '99999999999999999999/a.m4a',
      '12/.hidden.m4a',
    ]) {
      assert.equal(readCursor(cursor), null, cursor);
    }
  });
});

describe('naming a recording', () => {
  test('a title becomes a file name, without the spaces around it', () => {
    assert.deepEqual(nameForTitle('  Interview with Ada  '), {
      name: 'Interview with Ada.m4a',
    });
  });

  test('a name that can’t be a file’s is refused, in words', () => {
    for (const title of [
      '',
      '   ',
      'a/b',
      'a:b',
      'a\\b',
      '.hidden',
      'line\nbreak',
      'x'.repeat(MAX_TITLE + 1),
    ]) {
      assert.match(problemOf(nameForTitle(title)), /\.$/, title);
    }
    assert.ok('name' in nameForTitle('x'.repeat(MAX_TITLE)));
  });

  test('a name that is taken gets the next number', () => {
    assert.equal(freeName('Memo.m4a', []), 'Memo.m4a');
    assert.equal(freeName('Memo.m4a', ['Other.m4a']), 'Memo.m4a');
    assert.equal(freeName('Memo.m4a', ['Memo.m4a']), 'Memo 2.m4a');
    assert.equal(
      freeName('Memo.m4a', ['Memo.m4a', 'Memo 2.m4a', 'Memo 3.m4a']),
      'Memo 4.m4a',
    );
  });

  test('names are compared as the Mac’s disk compares them', () => {
    assert.equal(freeName('Memo.m4a', ['MEMO.M4A']), 'Memo 2.m4a');
  });
});

describe('trimming', () => {
  test('keeps the part chosen', () => {
    const [piece] = piecesOf(trimPlan(10, 2, 7.5));
    assert.deepEqual(piece.keep, [{ from: 2, to: 7.5 }]);
    assert.equal(pieceSeconds(piece), 5.5);
  });

  test('an end past the recording’s is its end', () => {
    assert.deepEqual(piecesOf(trimPlan(10, 4, 99))[0].keep, [
      { from: 4, to: 10 },
    ]);
  });

  test('refuses what isn’t a part to keep', () => {
    for (const [start, end] of [
      [5, 5],
      [7, 2],
      [12, 14],
      [-1, 4],
      [Number.NaN, 4],
      [0, Number.NaN],
      [3, 3.05],
      [0, 10],
      [0, 50],
    ]) {
      problemOf(trimPlan(10, start, end));
    }
    assert.match(problemOf(trimPlan(null, 1, 2)), /how long/);
  });
});

describe('cutting a range out', () => {
  test('keeps what is on either side, in order', () => {
    const [piece] = piecesOf(cutOutPlan(10, 3, 4.5));
    assert.deepEqual(piece.keep, [
      { from: 0, to: 3 },
      { from: 4.5, to: 10 },
    ]);
    assert.equal(pieceSeconds(piece), 8.5);
  });

  test('a range at the start or the end leaves one stretch', () => {
    assert.deepEqual(piecesOf(cutOutPlan(10, 0, 4))[0].keep, [
      { from: 4, to: 10 },
    ]);
    assert.deepEqual(piecesOf(cutOutPlan(10, 6, 30))[0].keep, [
      { from: 0, to: 6 },
    ]);
  });

  test('refuses no range, and one that leaves nothing', () => {
    problemOf(cutOutPlan(10, 4, 4));
    problemOf(cutOutPlan(10, 8, 2));
    problemOf(cutOutPlan(10, 11, 12));
    assert.match(problemOf(cutOutPlan(10, 0, 10)), /whole recording/);
    assert.match(problemOf(cutOutPlan(10, 0.02, 9.97)), /whole recording/);
    problemOf(cutOutPlan(null, 1, 2));
  });
});

describe('splitting at the playhead', () => {
  test('makes two parts that add up to the whole', () => {
    const pieces = piecesOf(splitPlan(10, 3.25));
    assert.deepEqual(
      pieces.map(({ suffix }) => suffix),
      [' (Part 1)', ' (Part 2)'],
    );
    assert.equal(pieceSeconds(pieces[0]), 3.25);
    assert.equal(pieceSeconds(pieces[1]), 6.75);
  });

  test('refuses the start, the end and anywhere outside', () => {
    for (const at of [0, 0.05, 9.97, 10, 15, -2, Number.NaN]) {
      assert.match(problemOf(splitPlan(10, at)), /playhead/, String(at));
    }
    problemOf(splitPlan(null, 3));
  });
});

describe('the microphone to record from', () => {
  const built = { id: 'a1', label: 'MacBook Pro Microphone' };
  const usb = { id: 'b2', label: 'USB Microphone' };

  test('the one chosen last, if it is plugged in', () => {
    assert.deepEqual(chooseMicrophone([built, usb], usb), usb);
  });

  test('found by its name where its id has changed', () => {
    assert.deepEqual(
      chooseMicrophone([built, { id: 'new', label: usb.label }], usb),
      { id: 'new', label: usb.label },
    );
  });

  test('the Mac’s own choice when it is gone, or none was chosen', () => {
    assert.equal(chooseMicrophone([built], usb), null);
    assert.equal(chooseMicrophone([built, usb], null), null);
    // No name to go by is never a match for another with no name.
    assert.equal(
      chooseMicrophone([{ id: 'x', label: '' }], { id: 'y', label: '' }),
      null,
    );
  });
});

describe('the bitrate an edit is made at', () => {
  test('follows the original, within what AAC is made at', () => {
    // 128 kbps for a minute is 960 000 bytes.
    assert.equal(editKbps(960_000, 60), 128);
    assert.equal(editKbps(100, 60), 48);
    assert.equal(editKbps(50_000_000, 60), 256);
  });

  test('is 128 kbps where it can’t be worked out', () => {
    assert.equal(editKbps(960_000, null), 128);
    assert.equal(editKbps(0, 60), 128);
  });
});

describe('FFmpeg’s arguments for an edit', () => {
  test('one stretch is cut on the sample and encoded again', () => {
    const args = editArgs(
      '/in/a.m4a',
      '/in/.b.m4a',
      [{ from: 2, to: 7.5 }],
      'aac',
      128,
    );
    assert.deepEqual(args, [
      '-hide_banner',
      '-nostdin',
      '-v',
      'error',
      '-i',
      'file:/in/a.m4a',
      '-filter_complex',
      '[0:a:0]atrim=start=2.000000:end=7.500000,asetpts=PTS-STARTPTS[out]',
      '-map',
      '[out]',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-map_metadata',
      '0',
      '-movflags',
      '+faststart',
      'file:/in/.b.m4a',
    ]);
  });

  test('two stretches are joined into one', () => {
    const args = editArgs(
      '/in/a.m4a',
      '/in/.b.m4a',
      [
        { from: 0, to: 3 },
        { from: 4.5, to: 10 },
      ],
      'aac_at',
      96,
    );
    assert.equal(
      args[args.indexOf('-filter_complex') + 1],
      '[0:a:0]asplit=2[s0][s1];' +
        '[s0]atrim=start=0.000000:end=3.000000,asetpts=PTS-STARTPTS[p0];' +
        '[s1]atrim=start=4.500000:end=10.000000,asetpts=PTS-STARTPTS[p1];' +
        '[p0][p1]concat=n=2:v=0:a=1[out]',
    );
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac_at');
  });

  test('a name is never taken for an option', () => {
    const args = editArgs(
      '/in/-y.m4a',
      '/in/-n.m4a',
      [{ from: 0, to: 1 }],
      'aac',
      64,
    );
    assert.equal(
      args.filter((arg) => arg.startsWith('-') && arg.endsWith('.m4a')).length,
      0,
    );
  });
});

/** A box: its size, its type and what it holds. */
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

/** An `mvhd` of version 0: `length` units of `scale` to a second. */
function mvhd(scale: number, length: number): Uint8Array {
  const body = Buffer.alloc(100);
  body.writeUInt32BE(scale, 12);
  body.writeUInt32BE(length, 16);
  return box('mvhd', body);
}

const reader = (bytes: Uint8Array) => async (at: number, length: number) =>
  bytes.subarray(at, at + length);

describe('how long an MPEG-4 file says it is', () => {
  test('a box’s start gives its type and size', () => {
    assert.deepEqual(boxStart(box('ftyp', Buffer.alloc(12))), {
      type: 'ftyp',
      size: 20,
      header: 8,
    });
    assert.equal(boxStart(new Uint8Array(4)), null);
    // A size smaller than a box's own start is no box.
    const bad = Buffer.from(box('free'));
    bad.writeUInt32BE(5, 0);
    assert.equal(boxStart(bad), null);
  });

  test('a long box says its size in eight bytes', () => {
    const long = Buffer.alloc(16);
    long.writeUInt32BE(1, 0);
    long.write('mdat', 4, 'latin1');
    long.writeBigUInt64BE(5_000_000_000n, 8);
    assert.deepEqual(boxStart(long), {
      type: 'mdat',
      size: 5_000_000_000,
      header: 16,
    });
  });

  test('the length is found with the sound before it or after', async () => {
    const ftyp = box('ftyp', Buffer.from('M4A \0\0\0\0'));
    const moov = box('moov', mvhd(1000, 12_500), box('trak', Buffer.alloc(40)));
    const mdat = box('mdat', Buffer.alloc(3000));
    for (const file of [
      Buffer.concat([ftyp, moov, mdat]),
      Buffer.concat([ftyp, box('free'), mdat, moov]),
    ]) {
      assert.equal(await mp4Seconds(reader(file), file.length), 12.5);
    }
  });

  test('version 1 keeps its length in eight bytes', () => {
    const body = Buffer.alloc(112);
    body.writeUInt8(1, 0);
    body.writeUInt32BE(48_000, 20);
    body.writeBigUInt64BE(480_000n, 24);
    assert.equal(mvhdSeconds(body), 10);
  });

  test('a file that isn’t one, or doesn’t say, has no length', async () => {
    const text = Buffer.from('This is only some text, not sound at all.');
    assert.equal(await mp4Seconds(reader(text), text.length), null);
    const empty = Buffer.alloc(0);
    assert.equal(await mp4Seconds(reader(empty), 0), null);
    const noMoov = box('ftyp', Buffer.alloc(8));
    assert.equal(await mp4Seconds(reader(noMoov), noMoov.length), null);
    // A box that says it runs past the end of the file.
    const cut = Buffer.concat([box('moov', mvhd(1000, 5000))]).subarray(0, 30);
    assert.equal(await mp4Seconds(reader(cut), cut.length), null);
    assert.equal(mvhdSeconds(mvhd(0, 5000).subarray(8)), null);
    assert.equal(mvhdSeconds(mvhd(1000, 0).subarray(8)), null);
    assert.equal(mvhdSeconds(mvhd(1000, 0xffff_ffff).subarray(8)), null);
    assert.equal(mvhdSeconds(new Uint8Array(4)), null);
  });
});
