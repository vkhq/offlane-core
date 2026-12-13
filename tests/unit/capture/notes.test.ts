// SPDX-License-Identifier: GPL-3.0-or-later
// What is noted while recording the screen: the helper's lines read with
// typed text never getting through, times matched to the recording's own
// file with the paused time taken out, and the events kept checked again as
// they are read back.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkEvents,
  checkKey,
  checkShortcut,
  eventsFileOf,
  eventsOf,
  fileTime,
  MAX_CLICKS,
  partTimes,
  type RecordingEvents,
  readNotes,
  shortcutLabel,
  shortcutModifiers,
} from '../../../shared/capture/notes';

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';

const lines = (...items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join('\n');

const begin = { t: 'begin', w: 800, h: 450, keys: 'on' };

describe('the helper’s notes, read', () => {
  test('a shortcut needs Command, Control or Option: typed text never gets through', () => {
    const notes = readNotes(
      lines(
        begin,
        { t: 'k', at: 1, m: [], k: 'h' },
        { t: 'k', at: 2, m: ['shift'], k: 'i' },
        { t: 'k', at: 3, m: ['command'], k: 's' },
        { t: 'k', at: 4, m: ['option', 'control'], k: 'return' },
        { t: 'k', at: 5, m: ['shift', 'option'], k: 'e' },
        { t: 'k', at: 6, m: ['command', 'command'], k: 'c' },
        { t: 'k', at: 7, m: ['command', 'fn'], k: 'c' },
        { t: 'k', at: 8, m: ['command'], k: 'ab' },
        { t: 'k', at: 9, m: ['command'], k: ' ' },
        { t: 'k', at: 10, m: ['command'], k: '\u0007' },
        { t: 'k', at: 11, m: 'command', k: 'c' },
        { t: 'k', at: 12, m: ['control'], k: 'notAKey' },
      ),
    );
    assert.ok(notes);
    assert.deepEqual(notes.shortcuts, [
      [3, ['command'], 'S'],
      [4, ['control', 'option'], 'return'],
    ]);
  });

  test('each modifier list, and each key, checked', () => {
    assert.equal(shortcutModifiers([]), null);
    assert.equal(shortcutModifiers(['shift']), null);
    assert.deepEqual(shortcutModifiers(['command', 'shift']), [
      'shift',
      'command',
    ]);
    assert.equal(shortcutModifiers(['command', 'shift', 'x']), null);
    assert.equal(checkKey('a'), 'A');
    assert.equal(checkKey('4'), '4');
    // Kept as it is where its capital is two letters.
    assert.equal(checkKey('ß'), 'ß');
    assert.equal(checkKey(checkKey('é')), 'É');
    assert.equal(checkKey('tab'), 'tab');
    assert.equal(checkKey('\t'), null);
    assert.equal(checkKey(''), null);
    assert.equal(checkKey(4), null);
  });

  test('a letter typed with Option is never a shortcut', () => {
    for (const held of [['option'], ['option', 'shift']]) {
      for (const letter of ['a', 'l', 'e', '@', '7']) {
        assert.equal(checkShortcut(held, letter), null);
      }
      assert.ok(checkShortcut(held, 'left'));
    }
    assert.deepEqual(checkShortcut(['option', 'command'], 'a'), [
      ['option', 'command'],
      'A',
    ]);
    assert.ok(checkShortcut(['control'], 'a'));
    const read = readNotes(
      [
        { t: 'begin', w: 10, h: 10, keys: 'on' },
        { t: 'k', at: 1, m: ['option'], k: 'l' },
        { t: 'k', at: 2, m: ['command'], k: 'l' },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
    assert.deepEqual(read?.shortcuts, [[2, ['command'], 'L']]);
  });

  test('lines that don’t fit are dropped, one by one', () => {
    const notes = readNotes(
      [
        JSON.stringify(begin),
        'not json',
        '[1,2]',
        JSON.stringify({ t: 'c', at: 1, x: 1, y: 1, b: 7 }),
        JSON.stringify({ t: 'c', at: 'soon', x: 1, y: 1, b: 0 }),
        JSON.stringify({ t: 'c', at: 2, x: 1e9, y: 1, b: 0 }),
        JSON.stringify({ t: 'c', at: 3, x: 4, y: 5, b: 1 }),
        JSON.stringify({ t: 'm', at: 4, x: 1 }),
        JSON.stringify({ t: 'part', n: 0, at: 1 }),
        JSON.stringify({ t: 'part', n: 1, at: 1 }),
        JSON.stringify({ t: 'part', n: 1, at: 9 }),
        JSON.stringify({ t: 'end', n: 2, s: 3 }),
        JSON.stringify({ t: 'end', n: 1, s: -1 }),
        JSON.stringify({ t: 'begin', w: 1, h: 1, keys: 'off' }),
      ].join('\n'),
    );
    assert.ok(notes);
    assert.deepEqual(notes.clicks, [[3, 4, 5, 1]]);
    assert.deepEqual(notes.moves, []);
    assert.deepEqual([...notes.parts], [[1, { start: 1, seconds: null }]]);
    // The first beginning counts.
    assert.equal(notes.width, 800);
  });

  test('nothing said of what was recorded: nothing can be placed', () => {
    assert.equal(readNotes(lines({ t: 'c', at: 1, x: 1, y: 1, b: 0 })), null);
    assert.equal(readNotes(''), null);
    assert.equal(readNotes(lines({ ...begin, keys: 'maybe' })), null);
    assert.equal(readNotes(lines({ ...begin, w: 0 })), null);
  });

  test('a hostile file can’t fill the memory', () => {
    const many = Array.from({ length: MAX_CLICKS + 10 }, (_, at) =>
      JSON.stringify({ t: 'c', at, x: 1, y: 1, b: 0 }),
    );
    const notes = readNotes([JSON.stringify(begin), ...many].join('\n'));
    assert.equal(notes?.clicks.length, MAX_CLICKS);
  });
});

describe('matched to the recording', () => {
  const noted = (more: unknown[]) =>
    readNotes(
      lines(
        begin,
        { t: 'part', n: 1, at: 100 },
        { t: 'end', n: 1, s: 4 },
        { t: 'part', n: 2, at: 200 },
        { t: 'end', n: 2, s: 6 },
        { t: 'part', n: 3, at: 300 },
        ...more,
      ),
    )!;

  test('paused time taken out; what happened while paused dropped', () => {
    const notes = noted([
      { t: 'c', at: 101, x: 100, y: 100, b: 0 },
      // Paused between parts one and two.
      { t: 'c', at: 150, x: 100, y: 100, b: 0 },
      { t: 'c', at: 201, x: 200, y: 50, b: 0 },
      { t: 'c', at: 305, x: 10, y: 10, b: 2 },
      // Before it began.
      { t: 'c', at: 50, x: 1, y: 1, b: 0 },
    ]);
    const events = eventsOf(notes, [1, 2, 3], {
      width: 1600,
      height: 900,
      seconds: 20,
    });
    assert.ok(events);
    assert.deepEqual(events.clicks, [
      [1, 200, 200, 0],
      [5, 400, 100, 0],
      [15, 20, 20, 2],
    ]);
    assert.equal(events.scale, 2);
  });

  test('the last part lasts to the end of the file; past it is dropped', () => {
    const notes = noted([
      { t: 'k', at: 309, m: ['command'], k: 'z' },
      { t: 'k', at: 330, m: ['command'], k: 'z' },
    ]);
    const events = eventsOf(notes, [1, 2, 3], {
      width: 800,
      height: 450,
      seconds: 20,
    })!;
    assert.deepEqual(events.shortcuts, [[19, ['command'], 'Z']]);
  });

  test('a part kept alone starts at nothing', () => {
    const notes = noted([{ t: 'c', at: 202, x: 1, y: 1, b: 0 }]);
    const events = eventsOf(notes, [2], {
      width: 800,
      height: 450,
      seconds: 6,
    })!;
    assert.deepEqual(events.clicks, [[2, 1, 1, 0]]);
  });

  test('a part whose start wasn’t noted ends the matching there', () => {
    const notes = readNotes(
      lines(
        begin,
        { t: 'part', n: 1, at: 0 },
        { t: 'end', n: 1, s: 2 },
        { t: 'part', n: 3, at: 300 },
      ),
    )!;
    assert.deepEqual(partTimes(notes.parts, [1, 2, 3]), [
      { start: 0, offset: 0, seconds: 2 },
    ]);
    assert.equal(fileTime(partTimes(notes.parts, [1, 2, 3]), 301, 10), null);
    assert.equal(
      eventsOf(notes, [2], { width: 8, height: 8, seconds: 2 }),
      null,
    );
  });

  test('nothing matched where its length is unknown', () => {
    const notes = noted([]);
    assert.equal(
      eventsOf(notes, [1], { width: 8, height: 8, seconds: Number.NaN }),
      null,
    );
  });
});

describe('the events kept', () => {
  const good: RecordingEvents = {
    v: 1,
    width: 1600,
    height: 900,
    scale: 2,
    seconds: 12,
    keys: 'on',
    pointer: [[0.5, 10, 10]],
    clicks: [[1, 20, 20, 0]],
    shortcuts: [[2, ['command'], 'S']],
  };

  test('read back as they were written', () => {
    assert.deepEqual(checkEvents(JSON.parse(JSON.stringify(good))), good);
  });

  test('a key typed without a modifier is dropped even from the kept file', () => {
    const events = checkEvents({
      ...good,
      shortcuts: [
        [1, [], 'A'],
        [2, ['shift'], 'B'],
        [3, ['command'], 'C'],
        [4, ['command'], 'notAKey'],
      ],
    });
    assert.deepEqual(events?.shortcuts, [[3, ['command'], 'C']]);
  });

  test('entries out of time or shape are dropped; a file of something else is none', () => {
    const events = checkEvents({
      ...good,
      pointer: [[13, 1, 1], [-1, 1, 1], [1, 'x', 1], 'p', [2, 3, 4]],
      clicks: [
        [1, 1, 1, 3],
        [1, 1, 1],
      ],
    });
    assert.deepEqual(events?.pointer, [[2, 3, 4]]);
    assert.deepEqual(events?.clicks, []);
    assert.equal(checkEvents({ ...good, v: 2 }), null);
    assert.equal(checkEvents({ ...good, width: 0 }), null);
    assert.equal(checkEvents({ ...good, scale: 99 }), null);
    assert.equal(checkEvents({ ...good, keys: 'yes' }), null);
    assert.equal(checkEvents([good]), null);
  });

  test('their files are known by the recording’s id', () => {
    assert.deepEqual(eventsFileOf(`${ID}.events.json`), {
      id: ID,
      kind: 'events',
    });
    assert.deepEqual(eventsFileOf(`${ID}.notes`), { id: ID, kind: 'notes' });
    assert.equal(eventsFileOf(`${ID}.mov`), null);
    assert.equal(eventsFileOf('captures.json'), null);
  });
});

describe('a shortcut as a person reads it', () => {
  test('modifiers in the Mac’s order, keys as symbols', () => {
    assert.equal(shortcutLabel(['shift', 'command'], '4'), '⇧⌘4');
    assert.equal(
      shortcutLabel(['control', 'option', 'shift', 'command'], 'return'),
      '⌃⌥⇧⌘↵',
    );
    assert.equal(shortcutLabel(['control'], 'space'), '⌃Space');
    assert.equal(shortcutLabel(['command'], 'f5'), '⌘F5');
  });
});
