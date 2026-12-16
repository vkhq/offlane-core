// SPDX-License-Identifier: GPL-3.0-or-later
// What a day of History is in the Offlane folder, decided without a disk:
// its day, what of each session is saved, paths as places, and what is
// made of a day read back, which is untrusted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import {
  checkDay,
  DAY_BUDGET,
  type DayFile,
  type DaySession,
  dayBounds,
  dayOf,
  dayToSave,
  isPlainPath,
  MAX_SAVED_PICTURE,
  pathHere,
  tokensIn,
} from '../../../shared/folder/history';
import { itemPath } from '../../../shared/folder/kinds';
import { checkMeta } from '../../../src/methods/sessions';

const roots = { home: '/Users/ann', folder: '/Users/ann/Offlane' };
const otherMac = { home: '/Users/bo', folder: '/Volumes/Work/Offlane' };

const TOKEN = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const at = Date.UTC(2026, 11, 13, 22, 30);

function session(over: Partial<DaySession> = {}): DaySession {
  return {
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    toolId: 'compress-video',
    title: 'film.mp4',
    summary: 'Smaller',
    meta: { jobs: { j1: 'done' }, done: 'Compressed' },
    state: JSON.stringify({
      items: [{ kind: 'saved-file', token: TOKEN, name: 'film.mp4' }],
      values: { quality: 'high' },
    }),
    createdAt: at,
    updatedAt: at + 1000,
    results: { j1: ['/Users/ann/Offlane/data/film small.mp4'] },
    ...over,
  };
}

const file: DayFile = {
  token: TOKEN,
  path: '/Users/ann/Movies/film.mp4',
  name: 'film.mp4',
  size: 1234,
  type: 'video/mp4',
};

describe('the day a session belongs to', () => {
  test('is its start’s day in UTC, as its file is named', () => {
    assert.equal(dayOf(at), '2026-12-13');
    assert.equal(dayOf(Date.UTC(2026, 11, 13, 23, 59, 59, 999)), '2026-12-13');
    assert.equal(dayOf(Date.UTC(2026, 11, 14)), '2026-12-14');
    assert.equal(
      itemPath('history', '2026-12-13'),
      'history/2026/2026-12-13.locked',
    );
  });

  test('a day’s bounds, and none for a day that isn’t one', () => {
    assert.deepEqual(dayBounds('2026-12-13'), {
      start: Date.UTC(2026, 11, 13),
      end: Date.UTC(2026, 11, 14),
    });
    assert.equal(dayBounds('2026-02-30'), null);
    assert.equal(dayBounds('2026-13-01'), null);
    assert.equal(dayBounds('26-12-13'), null);
  });
});

describe('what is saved of a day', () => {
  test('sessions in order, with paths as places and only the files they name', () => {
    const later = session({
      id: 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      createdAt: at + 60_000,
      updatedAt: at + 60_000,
      state: '{}',
      results: {},
    });
    const unnamed = { ...file, token: OTHER, path: '/Users/ann/x.mov' };
    const saved = dayToSave([later, session()], [unnamed, file], roots)!;
    const sessions = saved.value.sessions as Fields[];
    assert.deepEqual(
      sessions.map((each) => each.id),
      [session().id, later.id],
    );
    assert.deepEqual(sessions[0]!.results, {
      j1: ['offlane:/data/film small.mp4'],
    });
    assert.equal('results' in sessions[1]!, false);
    assert.deepEqual(saved.value.files, [
      {
        token: TOKEN,
        path: 'home:/Movies/film.mp4',
        name: 'film.mp4',
        size: 1234,
        type: 'video/mp4',
      },
    ]);
    assert.equal(saved.changed, at + 60_000);
    assert.equal(saved.leftOut, 0);
  });

  test('the same working copy always gives the same value', () => {
    const a = dayToSave([session()], [file], roots);
    const b = dayToSave([session()], [file], roots);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  });

  test('none for a day with no session', () => {
    assert.equal(dayToSave([], [file], roots), null);
  });

  test('work under way is never saved: runs still going or paused', () => {
    const saved = dayToSave(
      [
        session({
          meta: {
            jobs: { a: 'running', b: 'paused', c: 'done', d: 'failed' },
          },
        }),
      ],
      [],
      roots,
    )!;
    const meta = (saved.value.sessions as Fields[])[0]!.meta as Fields;
    assert.deepEqual(meta.jobs, { c: 'done', d: 'failed' });
  });

  test('a large picture is left out, a small one kept', () => {
    const small = `data:image/jpeg;base64,${'A'.repeat(1000)}`;
    const large = `data:image/jpeg;base64,${'A'.repeat(MAX_SAVED_PICTURE)}`;
    const metaOf = (thumbnail: string) =>
      (
        (
          dayToSave([session({ meta: { thumbnail } })], [], roots)!.value
            .sessions as Fields[]
        )[0]!.meta as Fields
      ).thumbnail;
    assert.equal(metaOf(small), small);
    assert.equal(metaOf(large), undefined);
  });

  test('a day too large leaves its largest sessions out, on this Mac only', () => {
    const big = (n: number) =>
      session({
        id: `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`,
        createdAt: at + n,
        state: JSON.stringify({ text: 'x'.repeat(DAY_BUDGET / 2) }),
      });
    const small = session({ state: '{}' });
    const saved = dayToSave([big(1), small, big(2)], [], roots)!;
    assert.equal(saved.leftOut, 1);
    assert.equal(
      JSON.stringify(saved.value).length < DAY_BUDGET + 10_000,
      true,
    );
    assert.equal((saved.value.sessions as Fields[]).length, 2);
  });

  test('a day of which nothing fits isn’t saved at all', () => {
    const huge = session({
      state: JSON.stringify({ text: 'x'.repeat(DAY_BUDGET + 1) }),
    });
    assert.equal(dayToSave([huge], [], roots), null);
  });

  test('a path that can’t be saved is left out', () => {
    const saved = dayToSave(
      [session({ results: { j1: ['relative/path', '/a/../b'] } })],
      [{ ...file, path: 'not/absolute' }],
      roots,
    )!;
    assert.equal('results' in (saved.value.sessions as Fields[])[0]!, false);
    assert.deepEqual(saved.value.files, []);
  });

  test('only saved files’ tokens are found in a state', () => {
    const state = JSON.stringify({
      token: OTHER,
      deep: [[{ kind: 'saved-file', token: TOKEN }]],
      notAFile: { kind: 'other', token: OTHER },
    });
    assert.deepEqual(tokensIn(state), [TOKEN]);
    assert.deepEqual(tokensIn('not json'), []);
  });
});

describe('a day read back from the folder', () => {
  const saved = () => dayToSave([session()], [file], roots)!.value;

  test('what was saved reads back the same', () => {
    assert.deepEqual(checkDay('2026-12-13', saved(), checkMeta), saved());
  });

  test('a session in another day’s file is left out', () => {
    assert.equal(checkDay('2026-12-14', saved(), checkMeta), null);
  });

  test('a session that isn’t whole is left out, the rest kept', () => {
    const value = saved();
    const sessions = value.sessions as Fields[];
    const bad = [
      { ...sessions[0], id: '../../etc' },
      { ...sessions[0], id: OTHER, toolId: 7 },
      { ...sessions[0], id: OTHER, state: { not: 'text' } },
      { ...sessions[0], id: OTHER, createdAt: '1' },
      'not a session',
      null,
    ];
    const read = checkDay(
      '2026-12-13',
      { ...value, sessions: [...bad, ...sessions, sessions[0]] },
      checkMeta,
    )!;
    assert.equal((read.sessions as Fields[]).length, 1);
  });

  test('a day with nothing that can be used is left as it is', () => {
    assert.equal(checkDay('2026-12-13', { sessions: [] }, checkMeta), null);
    assert.equal(checkDay('2026-12-13', { sessions: 'x' }, checkMeta), null);
    assert.equal(checkDay('2026-12-13', {}, checkMeta), null);
    assert.equal(checkDay('not-a-day', saved(), checkMeta), null);
  });

  test('a meta is checked by History’s own rules', () => {
    const value = saved();
    const [one] = value.sessions as Fields[];
    const read = checkDay(
      '2026-12-13',
      {
        sessions: [
          {
            ...one,
            meta: { thumbnail: 'javascript:alert(1)', jobs: { j: 'odd' } },
          },
        ],
      },
      checkMeta,
    )!;
    assert.deepEqual((read.sessions as Fields[])[0]!.meta, { jobs: {} });
  });

  test('a path that tries to leave its place is refused', () => {
    const value = saved();
    const [one] = value.sessions as Fields[];
    const read = checkDay(
      '2026-12-13',
      {
        sessions: [
          {
            ...one,
            results: { j1: ['home:/../bo/secret', 'offlane:/data/ok.mp4'] },
          },
        ],
        files: [
          { ...file, path: 'offlane:/../../etc/passwd' },
          { ...file, token: OTHER, path: '/Users/ann/plain.mp4' },
        ],
      },
      checkMeta,
    )!;
    assert.deepEqual((read.sessions as Fields[])[0]!.results, {
      j1: ['offlane:/data/ok.mp4'],
    });
    assert.deepEqual(read.files, []);
  });

  test('paths are found on a Mac with another user name and another folder', () => {
    assert.equal(
      pathHere('home:/Movies/film.mp4', otherMac),
      '/Users/bo/Movies/film.mp4',
    );
    assert.equal(
      pathHere('offlane:/data/film small.mp4', otherMac),
      '/Volumes/Work/Offlane/data/film small.mp4',
    );
    assert.equal(
      pathHere('disk:/Volumes/X/a.mp4', otherMac),
      '/Volumes/X/a.mp4',
    );
    assert.equal(
      pathHere('offlane:/data/a', { home: '/Users/bo', folder: null }),
      null,
    );
  });

  test('a hidden path names no file here', () => {
    assert.equal(pathHere('home:/.ssh/id_ed25519', otherMac), null);
    assert.equal(pathHere('disk:/Users/bo/Library/.x/y', otherMac), null);
    assert.equal(isPlainPath('/Users/bo/Movies/a.mp4'), true);
  });
});
