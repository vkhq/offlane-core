// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' index: off until turned on, sealed on disk, found by
// words whatever their accents and endings, and gone from the disk, not
// only from the answers, when a recording is deleted, left out, or the
// search turned off.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { Passage, SaidSource } from '../../../shared/recordings/said';
import { LauncherDatabase } from '../../../src/launcher/database';
import { type KeySealer, RECORDING_WORDS_DIR } from '../../../src/launcher/db';
import {
  matchOf,
  type SaidCandidate,
  SaidIndex,
  type SaidLook,
} from '../../../src/recordings/saidIndex';
import { HELD_CHANGE, newerFiles } from '../../../src/storage/kept';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'said-index-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

/** A recording, as a source offers it. */
const recording = (
  key: string,
  passages: Passage[],
  extra: Partial<SaidCandidate> = {},
): SaidCandidate => ({
  key,
  source: 'library',
  title: key,
  // As a real print holds only sizes and times, never the words.
  print: createHash('sha256').update(JSON.stringify(passages)).digest('hex'),
  modified: 1,
  read: async () => passages,
  ...extra,
});

/** A world: a database, a source whose recordings a test changes, and
 *  the index. */
function world(dir = newDir()) {
  const database = new LauncherDatabase({ dir, sealer });
  const there: { candidates: SaidCandidate[]; unread: SaidSource[] } = {
    candidates: [],
    unread: [],
  };
  let looks = 0;
  const asked: boolean[] = [];
  const index = new SaidIndex({
    dir,
    database,
    sources: {
      look: async (transcribe): Promise<SaidLook> => {
        looks += 1;
        asked.push(transcribe);
        return {
          candidates: there.candidates.filter(
            (one) => transcribe || !one.transcribed,
          ),
          unread: there.unread,
        };
      },
    },
    log: () => {},
  });
  const folder = path.join(dir, RECORDING_WORDS_DIR);
  /** The files of words kept, by name. */
  const files = () =>
    existsSync(folder)
      ? readdirSync(folder).filter((name) => /^[0-9a-f]{64}$/.test(name))
      : [];
  /** Every byte in the folder. */
  const bytes = () =>
    existsSync(folder)
      ? Buffer.concat(
          readdirSync(folder).map((name) =>
            readFileSync(path.join(folder, name)),
          ),
        )
      : Buffer.alloc(0);
  return {
    dir,
    database,
    there,
    index,
    folder,
    files,
    bytes,
    looks: () => looks,
    asked,
  };
}

const texts = async (index: SaidIndex, query: string) =>
  (await index.find(query)).map(({ text }) => text);

describe('off until turned on', () => {
  test('nothing is looked at, read or kept', async () => {
    const { index, there, looks, dir } = world();
    there.candidates = [recording('a', [{ at: 1, text: 'private words' }])];
    await index.start();
    await index.changed();
    assert.equal(looks(), 0);
    assert.deepEqual(await index.find('private'), []);
    assert.equal(existsSync(dir), false);
    const state = await index.state();
    assert.equal(state.on, false);
    assert.equal(state.recordings, 0);
  });

  test('turned on, the recordings’ words are kept sealed and found', async () => {
    const { index, there, files, bytes } = world();
    there.candidates = [
      recording('a', [
        { at: 1, text: 'We met at the café on Friday' },
        { at: 4, text: 'the meetings ran long' },
      ]),
    ];
    await index.set({ on: true });
    await index.changed();
    assert.equal(files().length, 1);
    // Sealed: none of the words are on disk as they were said.
    assert.equal(bytes().includes(Buffer.from('café')), false);
    assert.equal(bytes().includes(Buffer.from('meetings')), false);
    const found = await index.find('cafe');
    assert.deepEqual(
      found.map(({ text, at, key }) => ({ text, at, key })),
      [{ text: 'We met at the café on Friday', at: 1, key: 'a' }],
    );
    const state = await index.state();
    assert.equal(state.recordings, 1);
    assert.equal(state.problem, null);
  });
});

describe('finding', () => {
  test('accents, endings, prefixes and every word typed', async () => {
    const { index, there } = world();
    there.candidates = [
      recording('a', [
        { at: 0, text: 'Résumé of the naïve plan' },
        { at: 1, text: 'We were talking about meetings' },
        { at: 2, text: 'The budget is approved' },
      ]),
    ];
    await index.set({ on: true });
    await index.changed();
    assert.deepEqual(await texts(index, 'resume naive'), [
      'Résumé of the naïve plan',
    ]);
    // English endings: "talked" and "meeting" find "talking" and
    // "meetings".
    assert.deepEqual(await texts(index, 'talked meeting'), [
      'We were talking about meetings',
    ]);
    // The start of a word.
    assert.deepEqual(await texts(index, 'budg'), ['The budget is approved']);
    // Every word must be there.
    assert.deepEqual(await texts(index, 'budget meeting'), []);
    // Nothing searchable typed finds nothing.
    assert.deepEqual(await texts(index, '  ?! '), []);
  });

  test('what is typed is never taken for the search’s own syntax', async () => {
    const { index, there } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'near or not' }])];
    await index.set({ on: true });
    await index.changed();
    for (const typed of ['"', 'NEAR(', 'a OR b', '*', 'col:x', "'); DROP"]) {
      await index.find(typed);
    }
    assert.equal(matchOf('a"b'), '"a"* AND "b"*');
    assert.equal(matchOf('***'), null);
  });

  test('the newest recording first', async () => {
    const { index, there } = world();
    there.candidates = [
      recording('old', [{ at: 0, text: 'launch plan' }], { modified: 1 }),
      recording('new', [{ at: 0, text: 'launch day' }], { modified: 9 }),
    ];
    await index.set({ on: true });
    await index.changed();
    assert.deepEqual(await texts(index, 'launch'), [
      'launch day',
      'launch plan',
    ]);
  });
});

describe('words go from the disk', () => {
  test('deleting a recording deletes its words', async () => {
    const { index, there, files } = world();
    there.candidates = [
      recording('a', [{ at: 0, text: 'keep this' }]),
      recording('b', [{ at: 0, text: 'delete this' }]),
    ];
    await index.set({ on: true });
    await index.changed();
    assert.equal(files().length, 2);
    there.candidates = [there.candidates[0]];
    await index.changed();
    assert.equal(files().length, 1);
    assert.deepEqual(await texts(index, 'this'), ['keep this']);
  });

  test('a source that can’t be looked at now keeps what it had', async () => {
    const { index, there, files } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'still here' }])];
    await index.set({ on: true });
    await index.changed();
    there.candidates = [];
    there.unread = ['library'];
    await index.changed();
    assert.equal(files().length, 1);
    assert.deepEqual(await texts(index, 'still'), ['still here']);
  });

  test('changed words replace the old ones', async () => {
    const { index, there, files } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'first draft' }])];
    await index.set({ on: true });
    await index.changed();
    there.candidates = [recording('a', [{ at: 0, text: 'second draft' }])];
    await index.changed();
    assert.equal(files().length, 1);
    assert.deepEqual(await texts(index, 'draft'), ['second draft']);
  });

  test('leaving one out deletes its words, and it stays out', async () => {
    const { index, there, database, dir } = world();
    there.candidates = [
      recording('a', [{ at: 0, text: 'secret plan' }], { title: 'Secret' }),
    ];
    await index.set({ on: true });
    await index.changed();
    assert.equal(await index.leaveOut('a'), true);
    assert.equal(await index.leaveOut('a'), false);
    assert.deepEqual(await texts(index, 'secret'), []);
    await index.changed();
    assert.deepEqual(await texts(index, 'secret'), []);
    // What is on disk holds its title, and none of its words.
    const db = await database.open('test', { create: false });
    assert.ok(db);
    const folder = path.join(dir, RECORDING_WORDS_DIR);
    const [name] = readdirSync(folder).filter((one) => one.length === 64);
    const kept = db.unseal(readFileSync(path.join(folder, name))).toString();
    assert.equal(kept.includes('secret plan'), false);
    assert.equal(kept.includes('Secret'), true);
    database.release('test');
    const state = await index.state();
    assert.equal(state.recordings, 0);
    assert.equal(state.leftOut, 1);
    // Put back, it is read again.
    const [out] = await index.leftOut();
    assert.equal(out.title, 'Secret');
    assert.equal(out.id, name);
    assert.equal(await index.putBack(out.id), true);
    await index.changed();
    assert.deepEqual(await texts(index, 'secret'), ['secret plan']);
  });

  test('a left-out recording that is deleted leaves nothing', async () => {
    const { index, there, files } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'gone soon' }])];
    await index.set({ on: true });
    await index.changed();
    await index.leaveOut('a');
    there.candidates = [];
    await index.changed();
    assert.deepEqual(files(), []);
    assert.deepEqual(await index.leftOut(), []);
  });

  test('turning the search off deletes every word, and the folder', async () => {
    const { index, there, folder } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'words' }])];
    await index.set({ on: true });
    await index.changed();
    assert.ok(existsSync(folder));
    const state = await index.set({ on: false });
    assert.equal(state.on, false);
    assert.equal(existsSync(folder), false);
    assert.deepEqual(await index.find('words'), []);
  });

  test('turned off while reading, nothing it read is written', async () => {
    const { index, there, folder } = world();
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    there.candidates = [
      recording('slow', [], {
        read: async () => {
          await waiting;
          return [{ at: 0, text: 'late words' }];
        },
      }),
    ];
    await index.set({ on: true });
    const looking = index.changed();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await index.set({ on: false });
    release();
    await looking;
    assert.equal(existsSync(folder), false);
  });

  test('transcribing turned off deletes what only it heard', async () => {
    const { index, there, files, asked } = world();
    there.candidates = [
      recording('t', [{ at: 0, text: 'heard words' }], { transcribed: true }),
      recording('m', [{ at: 0, text: 'meeting words' }]),
    ];
    await index.set({ on: true });
    await index.changed();
    // Not asked for: nothing is transcribed.
    assert.deepEqual(await texts(index, 'words'), ['meeting words']);
    assert.ok(asked.every((one) => one === false));
    await index.set({ transcribe: true });
    await index.changed();
    assert.equal(files().length, 2);
    assert.deepEqual((await texts(index, 'words')).sort(), [
      'heard words',
      'meeting words',
    ]);
    await index.set({ transcribe: false });
    assert.equal(files().length, 1);
    assert.deepEqual(await texts(index, 'words'), ['meeting words']);
  });

  test('erased with the database, it is off and keeps nothing', async () => {
    const { index, there, folder, database } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'words' }])];
    await index.set({ on: true });
    await index.changed();
    await database.erase();
    assert.equal(existsSync(folder), false);
    assert.equal(index.get().on, false);
    assert.deepEqual(await index.find('words'), []);
  });
});

describe('what is on disk is untrusted', () => {
  test('a file moved to another’s name, or damaged, is set aside', async () => {
    const { index, there, folder, dir, files } = world();
    there.candidates = [
      recording('a', [{ at: 0, text: 'alpha' }]),
      recording('b', [{ at: 0, text: 'beta' }]),
    ];
    await index.set({ on: true });
    await index.changed();
    index.stop();
    const [first, second] = files();
    // One put in place of the other, and a stray beside them.
    renameSync(path.join(folder, first), path.join(folder, second));
    writeFileSync(path.join(folder, 'f'.repeat(64)), 'not sealed');
    writeFileSync(path.join(folder, `${'e'.repeat(64)}.tmp`), 'half');
    const again = world(dir);
    again.there.candidates = [];
    again.there.unread = ['library'];
    await again.index.start();
    await again.index.changed();
    const left = again.files();
    assert.equal(left.length, 0);
    // The half-written one is gone; the two that can't be read are kept
    // under other names, with their bytes as they were.
    const names = readdirSync(folder).sort();
    assert.equal(names.length, 3);
    assert.ok(names.includes('state.json'));
    const aside = names.filter((name) => name.includes('.unreadable-'));
    assert.equal(aside.length, 2);
    assert.ok(aside.some((name) => name.startsWith('f'.repeat(64))));
    assert.ok(
      aside.some(
        (name) =>
          readFileSync(path.join(folder, name), 'utf8') === 'not sealed',
      ),
    );
  });

  test('words a newer Offlane kept hold the whole search, untouched', async () => {
    const { index, there, folder, dir } = world();
    there.candidates = [
      recording('a', [{ at: 0, text: 'alpha' }]),
      recording('b', [{ at: 0, text: 'beta' }]),
    ];
    await index.set({ on: true });
    await index.changed();
    index.stop();
    // One file sealed in a newer way, and a half-written one and a damaged
    // one beside it: none of them may be touched.
    const [first] = readdirSync(folder).filter((name) =>
      /^[0-9a-f]{64}$/.test(name),
    );
    const sealed = readFileSync(path.join(folder, first));
    sealed[0] = 2;
    writeFileSync(path.join(folder, first), sealed);
    writeFileSync(path.join(folder, 'f'.repeat(64)), 'not sealed');
    writeFileSync(path.join(folder, `${'e'.repeat(64)}.tmp`), 'half');
    const snapshot = () =>
      Object.fromEntries(
        readdirSync(folder)
          .sort()
          .map((name) => [name, readFileSync(path.join(folder, name))]),
      );
    const before = snapshot();
    const notes: string[] = [];
    newerFiles.reset();
    newerFiles.listen(() => notes.push('newer'));
    try {
      const again = world(dir);
      again.there.candidates = [recording('c', [{ at: 0, text: 'gamma' }])];
      await again.index.start();
      await again.index.changed();
      assert.equal(again.index.get().on, false);
      assert.equal((await again.index.state()).on, false);
      await assert.rejects(again.index.set({ on: true }), {
        message: HELD_CHANGE,
      });
      await assert.rejects(again.index.set({ on: false }), {
        message: HELD_CHANGE,
      });
      await again.index.changed();
      again.index.stop();
      assert.deepEqual(snapshot(), before);
      assert.equal(notes.length, 1);
    } finally {
      newerFiles.reset();
    }
  });

  test('turned off at once after a start, a newer words file is still kept', async () => {
    const { index, there, folder, dir } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'alpha' }])];
    await index.set({ on: true });
    await index.changed();
    index.stop();
    const [name] = readdirSync(folder).filter((one) =>
      /^[0-9a-f]{64}$/.test(one),
    );
    const sealed = readFileSync(path.join(folder, name));
    sealed[0] = 2;
    writeFileSync(path.join(folder, name), sealed);
    newerFiles.reset();
    try {
      const again = world(dir);
      await again.index.start();
      // Before the look the start began has read anything.
      await assert.rejects(again.index.set({ on: false }), {
        message: HELD_CHANGE,
      });
      await again.index.changed();
      assert.deepEqual(readFileSync(path.join(folder, name)), sealed);
      assert.equal(again.index.get().on, false);
    } finally {
      newerFiles.reset();
    }
  });

  test('a newer words file held while turning on writes nothing', async () => {
    const { index, there, folder, dir } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'alpha' }])];
    await index.set({ on: true });
    await index.changed();
    await index.set({ on: false });
    // Off, the folder went; put back one newer file with no switch beside
    // it, as a newer Offlane might have left it.
    mkdirSync(folder, { recursive: true });
    const name = 'a'.repeat(64);
    writeFileSync(path.join(folder, name), Buffer.from([3, 1, 2, 3]));
    newerFiles.reset();
    try {
      const again = world(dir);
      await again.index.start();
      await assert.rejects(again.index.set({ on: true }), {
        message: HELD_CHANGE,
      });
      assert.deepEqual(readdirSync(folder), [name]);
      assert.deepEqual(
        readFileSync(path.join(folder, name)),
        Buffer.from([3, 1, 2, 3]),
      );
    } finally {
      newerFiles.reset();
    }
  });

  test('kept over a restart, and still on', async () => {
    const { index, there, dir } = world();
    there.candidates = [recording('a', [{ at: 0, text: 'remembered' }])];
    await index.set({ on: true });
    await index.changed();
    index.stop();
    const again = world(dir);
    again.there.unread = ['library'];
    await again.index.start();
    assert.equal(again.index.get().on, true);
    assert.deepEqual(await texts(again.index, 'remembered'), ['remembered']);
  });

  test('a key that can’t be read: nothing is kept, and it says why', async () => {
    const dir = newDir();
    const good = world(dir);
    good.there.candidates = [recording('a', [{ at: 0, text: 'words' }])];
    await good.index.set({ on: true });
    await good.index.changed();
    good.index.stop();
    const broken = new LauncherDatabase({
      dir,
      sealer: {
        encrypt: sealer.encrypt,
        decrypt: async () => {
          throw new Error('no key');
        },
      },
    });
    const index = new SaidIndex({
      dir,
      database: broken,
      sources: {
        look: async () => ({
          candidates: [recording('b', [{ at: 0, text: 'new words' }])],
          unread: [],
        }),
      },
      log: () => {},
    });
    await index.start();
    await index.changed();
    const state = await index.state();
    assert.equal(state.on, true);
    assert.match(state.problem ?? '', /key/i);
    await assert.rejects(index.find('words'));
    // Nothing more was written, and nothing kept was lost.
    assert.equal(good.files().length, 1);
  });
});
