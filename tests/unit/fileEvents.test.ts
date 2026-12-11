// SPDX-License-Identifier: GPL-3.0-or-later
// What the file index makes of macOS's numbered changes, and whether it
// looks through its folders as it starts: pure decisions, no disk.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  EVENT,
  LOOK_EVERY_MS,
  markHolds,
  meaningOf,
  planStart,
  readEventsMark,
  untilWeeklyLook,
} from '../../shared/launcher/fileEvents';

const HOME = '/Users/sam';
const WORK = '/Volumes/Work/Projects';
const mark = { id: 500, volumes: { [HOME]: 'VOL-A', [WORK]: 'VOL-B' } };
const same = { [HOME]: 'VOL-A', [WORK]: 'VOL-B' };

describe('what a change means', () => {
  test('a change to a file or folder is looked at', () => {
    for (const flags of [0, 0x100, 0x200, 0x800, 0x1000, 0x10000 | 0x100]) {
      assert.equal(meaningOf(flags), 'path', String(flags));
    }
  });

  test('too much changed in a folder: that folder is looked through', () => {
    assert.equal(meaningOf(EVENT.mustScanSubDirs), 'folder');
  });

  test('changes lost, numbers started again, or a folder moved: everything', () => {
    for (const flags of [
      EVENT.userDropped | EVENT.mustScanSubDirs,
      EVENT.kernelDropped | EVENT.mustScanSubDirs,
      EVENT.idsWrapped,
      EVENT.rootChanged,
    ]) {
      assert.equal(meaningOf(flags), 'everything', String(flags));
    }
  });

  test('the end of what was missed, and volumes coming and going, name no file', () => {
    for (const flags of [EVENT.historyDone, EVENT.mount, EVENT.unmount]) {
      assert.equal(meaningOf(flags), 'none', String(flags));
    }
  });

  test('flags that aren’t a number name nothing', () => {
    for (const flags of [-1, 1.5, Number.NaN]) {
      assert.equal(meaningOf(flags), 'none');
    }
  });
});

describe('the saved mark', () => {
  test('a whole one is read back', () => {
    assert.deepEqual(readEventsMark(JSON.stringify(mark)), mark);
  });

  test('anything else is none, which means a look through everything', () => {
    for (const text of [
      null,
      42,
      '',
      'not json',
      '[]',
      JSON.stringify({ id: -1, volumes: {} }),
      JSON.stringify({ id: 1.5, volumes: {} }),
      JSON.stringify({ id: 2 ** 60, volumes: {} }),
      JSON.stringify({ id: '5', volumes: {} }),
      JSON.stringify({ id: 5 }),
      JSON.stringify({ id: 5, volumes: [] }),
      JSON.stringify({ id: 5, volumes: { 'not/absolute': 'X' } }),
      JSON.stringify({ id: 5, volumes: { [HOME]: 7 } }),
      JSON.stringify({ id: 5, volumes: { [HOME]: '' } }),
      JSON.stringify({ id: 5, volumes: { [HOME]: 'x'.repeat(65) } }),
      JSON.stringify({
        id: 5,
        volumes: Object.fromEntries(
          Array.from({ length: 65 }, (_, at) => [`/f${at}`, 'V']),
        ),
      }),
    ]) {
      assert.equal(readEventsMark(text), null, String(text));
    }
  });
});

describe('whether the mark holds', () => {
  test('every folder on the volume it was on, and the number not past now', () => {
    assert.equal(markHolds(mark, same, 900), true);
    assert.equal(markHolds(mark, same, 500), true);
  });

  test('a volume changed, as on another Mac or a disk erased, does not', () => {
    assert.equal(markHolds(mark, { ...same, [WORK]: 'VOL-C' }, 900), false);
  });

  test('a volume that can’t be told, or a folder added since, does not', () => {
    assert.equal(markHolds(mark, { ...same, [WORK]: null }, 900), false);
    assert.equal(
      markHolds(mark, { ...same, '/Users/sam/Elsewhere': 'VOL-A' }, 900),
      false,
    );
  });

  test('a folder taken off the list since is no matter', () => {
    assert.equal(markHolds(mark, { [HOME]: 'VOL-A' }, 900), true);
  });

  test('numbers that started again, or can’t be read, do not', () => {
    assert.equal(markHolds(mark, same, 499), false);
    assert.equal(markHolds(mark, same, null), false);
    assert.equal(markHolds(null, same, 900), false);
    assert.equal(markHolds(mark, {}, 900), false);
  });
});

describe('as it starts', () => {
  const now = 10 * LOOK_EVERY_MS;
  const base = {
    mark,
    volumes: same,
    latest: 900,
    looked: now - 3_600_000,
    lookSaved: false,
    now,
  };

  test('looked through lately: it only hears what changed since the mark', () => {
    assert.deepEqual(planStart(base), { look: 'none', since: 500 });
  });

  test('a look under way carries on, hearing what changed since it began', () => {
    assert.deepEqual(planStart({ ...base, lookSaved: true }), {
      look: 'resume',
      since: 500,
    });
    assert.deepEqual(planStart({ ...base, lookSaved: true, looked: null }), {
      look: 'resume',
      since: 500,
    });
  });

  test('no mark, or one that doesn’t hold: a look afresh, even with one under way', () => {
    for (const changed of [
      { mark: null },
      { volumes: { ...same, [HOME]: 'VOL-Z' } },
      { latest: 10 },
      { mark: null, lookSaved: true },
      { volumes: { ...same, [HOME]: 'VOL-Z' }, lookSaved: true },
    ]) {
      assert.deepEqual(
        planStart({ ...base, ...changed }),
        { look: 'afresh', since: null },
        JSON.stringify(changed),
      );
    }
  });

  test('never looked through to the end: a look afresh', () => {
    assert.deepEqual(planStart({ ...base, looked: null }), {
      look: 'afresh',
      since: null,
    });
  });

  test('a week since the last look: a look afresh', () => {
    assert.deepEqual(planStart({ ...base, looked: now - LOOK_EVERY_MS }), {
      look: 'afresh',
      since: null,
    });
    assert.equal(
      planStart({ ...base, looked: now - LOOK_EVERY_MS + 1 }).look,
      'none',
    );
  });

  test('the weekly look comes a week after the last', () => {
    assert.equal(
      untilWeeklyLook(now - 3_600_000, now),
      LOOK_EVERY_MS - 3_600_000,
    );
    assert.equal(untilWeeklyLook(now - 2 * LOOK_EVERY_MS, now), 0);
    assert.equal(untilWeeklyLook(null, now), 0);
    // A clock set back counts the week from now, never longer.
    assert.equal(untilWeeklyLook(now + LOOK_EVERY_MS, now), LOOK_EVERY_MS);
  });
});
