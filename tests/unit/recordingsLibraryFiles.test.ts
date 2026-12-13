// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library on a real folder: what it lists and pages, what
// renaming and keeping a take do to the files, and, with FFmpeg, that a
// trim, a cut and a split make recordings of the right lengths. Those skip,
// saying why, where there is no FFmpeg.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { LibraryRecording } from '../../shared/recordings/library';
import { readWordTimes } from '../../shared/text/words';
import { RecordingsLibrary } from '../../src/recordings/library';
import { ffmpeg, noFfmpeg, probe, tone } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

/** A box of an MPEG-4 file: its size, its type and what it holds. */
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

/** The least an M4A needs to say how long it is: no sound in it. */
function m4a(seconds: number): Uint8Array {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A \0\0\0\0')),
    box('moov', box('mvhd', mvhd)),
  ]);
}

/** Writes a recording, changed `age` seconds before a fixed moment. */
function put(folder: string, name: string, seconds: number, age: number) {
  const file = path.join(folder, name);
  writeFileSync(file, m4a(seconds));
  const when = 1_750_000_000 - age;
  utimesSync(file, when, when);
  return file;
}

type World = {
  library: RecordingsLibrary;
  folder: string;
  state: string;
  converted: string[];
};

function world(options: { ffmpeg?: string | null; now?: number } = {}): World {
  const folder = freshDir('library');
  const state = path.join(freshDir('state'), 'recordings-library.json');
  const converted: string[] = [];
  const library = new RecordingsLibrary({
    file: state,
    ffmpeg: () => options.ffmpeg ?? null,
    // What afconvert would make of a take: here, a file that says it is
    // three seconds long.
    convert: async (input, output) => {
      converted.push(input);
      if (readFileSync(input, 'utf8') === 'broken') {
        throw new Error('macOS couldn’t convert the recording.');
      }
      writeFileSync(output, m4a(3));
    },
    now: () => options.now ?? Date.now(),
  });
  library.setFolder(folder);
  return { library, folder, state, converted };
}

const never = new AbortController().signal;

const titles = (recordings: readonly LibraryRecording[]) =>
  recordings.map(({ title }) => title);

describe('listing the library', () => {
  test('with no folder chosen, it says to choose one', async () => {
    const library = new RecordingsLibrary({
      file: path.join(freshDir('state'), 'library.json'),
      ffmpeg: () => null,
      convert: async () => {},
    });
    const page = await library.list(null, 50);
    assert.equal(page.ready, false);
    assert.match(page.problem ?? '', /Choose a folder/);
    assert.deepEqual(page.recordings, []);
  });

  test('a folder that has gone says so, without its path', async () => {
    const { library, folder } = world();
    library.setFolder(path.join(folder, 'gone'));
    const page = await library.list(null, 50);
    assert.equal(page.ready, false);
    assert.ok(page.problem);
    assert.equal(page.problem.includes(folder), false);
  });

  test('recordings come newest first, with their lengths', async () => {
    const { library, folder } = world();
    put(folder, 'Old.m4a', 4, 300);
    put(folder, 'New.m4a', 61.5, 10);
    put(folder, 'Middle.M4A', 9, 100);
    const page = await library.list(null, 50);
    assert.equal(page.ready, true);
    assert.equal(page.total, 3);
    assert.equal(page.next, null);
    assert.deepEqual(titles(page.recordings), ['New', 'Middle', 'Old']);
    assert.deepEqual(
      page.recordings.map(({ duration }) => duration),
      [61.5, 9, 4],
    );
    for (const recording of page.recordings) {
      assert.match(recording.id, /^[0-9a-f-]{36}$/);
      // Nothing of where it is kept.
      assert.equal(JSON.stringify(recording).includes(folder), false);
    }
  });

  test('only plain M4A files are listed', async () => {
    const { library, folder } = world();
    const real = put(folder, 'Real.m4a', 2, 10);
    writeFileSync(path.join(folder, 'notes.txt'), 'x');
    writeFileSync(path.join(folder, '.hidden.m4a'), m4a(2));
    mkdirSync(path.join(folder, 'Folder.m4a'));
    symlinkSync(real, path.join(folder, 'Link.m4a'));
    assert.deepEqual(titles((await library.list(null, 50)).recordings), [
      'Real',
    ]);
  });

  test('a file that isn’t sound is listed without a length', async () => {
    const { library, folder } = world();
    writeFileSync(path.join(folder, 'Odd.m4a'), 'not an MPEG-4 file');
    const [odd] = (await library.list(null, 50)).recordings;
    assert.equal(odd.duration, null);
  });

  test('pages hold every recording once, and ids last between them', async () => {
    const { library, folder } = world();
    for (let index = 0; index < 12; index++) {
      put(folder, `Take ${String(index).padStart(2, '0')}.m4a`, 1, index);
    }
    const seen: LibraryRecording[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await library.list(cursor, 5);
      assert.equal(page.total, 12);
      seen.push(...page.recordings);
      cursor = page.next;
      pages++;
    } while (cursor !== null && pages < 10);
    assert.equal(pages, 3);
    assert.deepEqual(
      titles(seen),
      Array.from(
        { length: 12 },
        (_, index) => `Take ${String(index).padStart(2, '0')}`,
      ),
    );
    const again = await library.list(null, 5);
    assert.deepEqual(
      again.recordings.map(({ id }) => id),
      seen.slice(0, 5).map(({ id }) => id),
    );
  });

  test('a cursor that isn’t one is refused', async () => {
    const { library } = world();
    await assert.rejects(library.list('../../etc', 5), /Invalid request/);
  });
});

describe('renaming a recording', () => {
  test('it has the new name, and the same id', async () => {
    const { library, folder } = world();
    put(folder, 'Recording 1.m4a', 5, 10);
    const [first] = (await library.list(null, 50)).recordings;
    const renamed = await library.rename(first.id, '  Interview  ');
    assert.equal(renamed.id, first.id);
    assert.equal(renamed.title, 'Interview');
    assert.equal(renamed.duration, 5);
    assert.deepEqual(readdirSync(folder), ['Interview.m4a']);
    const file = await library.fileOf(first.id);
    assert.equal(file.name, 'Interview.m4a');
  });

  test('another recording’s name is refused, and nothing is written over', async () => {
    const { library, folder } = world();
    put(folder, 'One.m4a', 1, 20);
    put(folder, 'Two.m4a', 2, 10);
    const page = await library.list(null, 50);
    const one = page.recordings.find(({ title }) => title === 'One')!;
    await assert.rejects(
      library.rename(one.id, 'Two'),
      /already has that name/,
    );
    await assert.rejects(
      library.rename(one.id, 'TWO'),
      /already has that name/,
    );
    const after = await library.list(null, 50);
    assert.deepEqual(
      after.recordings.map(({ title, duration }) => [title, duration]),
      [
        ['Two', 2],
        ['One', 1],
      ],
    );
  });

  test('a name a file can’t have is refused, in words', async () => {
    const { library, folder } = world();
    put(folder, 'One.m4a', 1, 20);
    const [one] = (await library.list(null, 50)).recordings;
    for (const title of ['', '../up', 'a:b', '.hidden']) {
      await assert.rejects(library.rename(one.id, title), (error: Error) => {
        assert.equal(error.message.includes(folder), false);
        return true;
      });
    }
    assert.deepEqual(readdirSync(folder), ['One.m4a']);
  });

  test('one that has gone, or was never listed, is refused', async () => {
    const { library, folder } = world();
    const file = put(folder, 'One.m4a', 1, 20);
    const [one] = (await library.list(null, 50)).recordings;
    const { rmSync } = await import('node:fs');
    rmSync(file);
    await assert.rejects(library.rename(one.id, 'Two'), /no longer there/);
    await assert.rejects(
      library.rename('00000000-0000-4000-8000-000000000000', 'Two'),
      /no longer there/,
    );
  });
});

describe('keeping a take', () => {
  const take = (text = 'sound') => {
    const file = path.join(freshDir('take'), 'take.wav');
    writeFileSync(file, text);
    return { path: file, name: 'Recording 2026-11-20 at 10.15.32.wav' };
  };

  test('it becomes an M4A in the folder, named as the take was', async () => {
    const { library, folder, converted } = world();
    const mine = take();
    const kept = await library.keep(mine, never);
    assert.equal(kept.title, 'Recording 2026-11-20 at 10.15.32');
    assert.equal(kept.duration, 3);
    assert.deepEqual(converted, [mine.path]);
    assert.deepEqual(readdirSync(folder), [
      'Recording 2026-11-20 at 10.15.32.m4a',
    ]);
    assert.deepEqual(titles((await library.list(null, 50)).recordings), [
      kept.title,
    ]);
  });

  test('a second of the same name is "name 2", never written over', async () => {
    const { library, folder } = world();
    await library.keep(take(), never);
    const second = await library.keep(take(), never);
    assert.equal(second.title, 'Recording 2026-11-20 at 10.15.32 2');
    assert.equal(readdirSync(folder).length, 2);
  });

  test('one that can’t be converted leaves nothing in the folder', async () => {
    const { library, folder } = world();
    await assert.rejects(library.keep(take('broken'), never), /convert/);
    assert.deepEqual(readdirSync(folder), []);
  });

  test('with no folder chosen it is refused', async () => {
    const { library } = world();
    library.forget();
    await assert.rejects(library.keep(take(), never), /Choose a folder/);
  });
});

describe('keeping a transcript beside a recording', () => {
  test('it is a text file of the recording’s name, never listed', async () => {
    const { library, folder } = world();
    put(folder, 'Meeting 2026-12-09 at 10.15.32.m4a', 3, 5);
    await library.keepText('Meeting 2026-12-09 at 10.15.32', 'Said.\n');
    assert.equal(
      readFileSync(
        path.join(folder, 'Meeting 2026-12-09 at 10.15.32.txt'),
        'utf8',
      ),
      'Said.\n',
    );
    assert.deepEqual(titles((await library.list(null, 50)).recordings), [
      'Meeting 2026-12-09 at 10.15.32',
    ]);
  });

  test('a file of that name already there is never written over', async () => {
    const { library, folder } = world();
    writeFileSync(path.join(folder, 'Meeting.txt'), 'Mine.');
    await library.keepText('Meeting', 'Said.');
    assert.equal(
      readFileSync(path.join(folder, 'Meeting.txt'), 'utf8'),
      'Mine.',
    );
    assert.equal(
      readFileSync(path.join(folder, 'Meeting 2.txt'), 'utf8'),
      'Said.',
    );
  });

  test('a link in its place is never written through', async () => {
    const { library, folder } = world();
    const outside = path.join(freshDir('outside'), 'target.txt');
    symlinkSync(outside, path.join(folder, 'Meeting.txt'));
    await library.keepText('Meeting', 'Said.');
    assert.equal(existsSync(outside), false);
    assert.equal(
      readFileSync(path.join(folder, 'Meeting 2.txt'), 'utf8'),
      'Said.',
    );
  });

  test('its words with their times are kept beside it, under its name', async () => {
    const { library, folder } = world();
    const times = {
      words: [{ text: 'Said.', start: 0.5, end: 1 }],
      language: 'en-GB',
      engine: 'macos',
    };
    await library.keepText('Meeting', 'Said.', times);
    assert.deepEqual(
      readWordTimes(
        readFileSync(path.join(folder, 'Meeting.words.json'), 'utf8'),
      ),
      times,
    );
    assert.deepEqual(titles((await library.list(null, 50)).recordings), []);
  });

  test('words left from before are never taken for a new transcript’s', async () => {
    const { library, folder } = world();
    writeFileSync(path.join(folder, 'Meeting.words.json'), 'Old.');
    await library.keepText('Meeting', 'Said.', {
      words: [{ text: 'Said.', start: 0, end: 1 }],
      language: 'en',
      engine: 'macos',
    });
    assert.equal(
      readFileSync(path.join(folder, 'Meeting.words.json'), 'utf8'),
      'Old.',
    );
    assert.equal(existsSync(path.join(folder, 'Meeting.txt')), false);
    assert.equal(
      readFileSync(path.join(folder, 'Meeting 2.txt'), 'utf8'),
      'Said.',
    );
    assert.ok(
      readWordTimes(
        readFileSync(path.join(folder, 'Meeting 2.words.json'), 'utf8'),
      ),
    );
  });

  test('without words, no words file', async () => {
    const { library, folder } = world();
    await library.keepText('Meeting', 'Said.');
    assert.deepEqual(readdirSync(folder), ['Meeting.txt']);
  });

  test('with no folder chosen, or a title that can’t be a name, it is refused', async () => {
    const { library } = world();
    await assert.rejects(library.keepText('a/b', 'Said.'), /slash|name/i);
    library.forget();
    await assert.rejects(
      library.keepText('Meeting', 'Said.'),
      /Choose a folder/,
    );
  });
});

describe('what the library remembers', () => {
  test('the folder and the microphone are kept between runs', () => {
    const { library, folder, state } = world();
    library.setMicrophone({ id: 'abc', label: 'USB Microphone' });
    library.flush();
    const next = new RecordingsLibrary({
      file: state,
      ffmpeg: () => null,
      convert: async () => {},
    });
    assert.deepEqual(next.state(), {
      folder,
      microphone: { id: 'abc', label: 'USB Microphone' },
    });
  });

  test('forgetting leaves neither, and the recordings stay', async () => {
    const { library, folder, state } = world();
    put(folder, 'One.m4a', 1, 20);
    library.setMicrophone({ id: 'abc', label: 'USB Microphone' });
    const [one] = (await library.list(null, 50)).recordings;
    library.forget();
    assert.deepEqual(library.state(), { folder: null, microphone: null });
    assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')), {
      folder: null,
      microphone: null,
    });
    assert.deepEqual(readdirSync(folder), ['One.m4a']);
    // An id from before names nothing now.
    await assert.rejects(library.fileOf(one.id));
  });

  test('a kept file changed by hand is not trusted', () => {
    const state = path.join(freshDir('state'), 'library.json');
    writeFileSync(
      state,
      JSON.stringify({ folder: 'relative/path', microphone: { id: 7 } }),
    );
    const library = new RecordingsLibrary({
      file: state,
      ffmpeg: () => null,
      convert: async () => {},
    });
    assert.deepEqual(library.state(), { folder: null, microphone: null });
  });
});

describe('files left half made', () => {
  const partial = '.offlane-0f8fad5b-d9cb-469f-a165-70867728950e.m4a';

  test('old ones of ours are removed; anything else stays', async () => {
    const { library, folder } = world({ now: 1_750_000_000_000 });
    put(folder, partial, 1, 2 * 60 * 60);
    put(folder, '.offlane-notes.m4a', 1, 2 * 60 * 60);
    put(folder, '.hidden.m4a', 1, 2 * 60 * 60);
    put(folder, 'Kept.m4a', 1, 2 * 60 * 60);
    await library.sweep();
    assert.deepEqual(readdirSync(folder).sort(), [
      '.hidden.m4a',
      '.offlane-notes.m4a',
      'Kept.m4a',
    ]);
  });

  test('one being made now is left alone', async () => {
    const { library, folder } = world({ now: 1_750_000_000_000 });
    put(folder, partial, 1, 60);
    await library.sweep();
    assert.deepEqual(readdirSync(folder), [partial]);
  });
});

describe('editing without FFmpeg', () => {
  test('is refused, saying it isn’t installed, and makes nothing', async () => {
    const { library, folder } = world();
    put(folder, 'One.m4a', 10, 20);
    const [one] = (await library.list(null, 50)).recordings;
    await assert.rejects(library.trim(one.id, 1, 2, never), /FFmpeg/);
    await assert.rejects(library.waveform(one.id, 100), /FFmpeg/);
    assert.deepEqual(readdirSync(folder), ['One.m4a']);
  });

  test('a range that can’t be is refused before anything runs', async () => {
    const { library, folder } = world({ ffmpeg: '/nowhere/ffmpeg' });
    put(folder, 'One.m4a', 10, 20);
    writeFileSync(path.join(folder, 'Odd.m4a'), 'not sound');
    const page = await library.list(null, 50);
    const one = page.recordings.find(({ title }) => title === 'One')!;
    const odd = page.recordings.find(({ title }) => title === 'Odd')!;
    await assert.rejects(library.trim(one.id, 5, 5, never), /part to keep/);
    await assert.rejects(library.cutOut(one.id, 0, 10, never), /whole/);
    await assert.rejects(library.split(one.id, 0, never), /playhead/);
    await assert.rejects(library.split(odd.id, 3, never), /how long/);
  });
});

describe('editing with FFmpeg', { skip: noFfmpeg ?? false }, () => {
  /** A library holding one recording of ten seconds. */
  async function withTone() {
    const made = world({ ffmpeg });
    copyFileSync(tone(10), path.join(made.folder, 'Memo.m4a'));
    const [memo] = (await made.library.list(null, 50)).recordings;
    return { ...made, memo };
  }

  /** Within a twentieth of a second: AAC comes in frames of about a
   *  fiftieth. */
  const near = (found: number | null, wanted: number) =>
    assert.ok(
      found !== null && Math.abs(found - wanted) < 0.05,
      `${found} is not near ${wanted}`,
    );

  test('the fixture’s length is read from the file itself', async () => {
    const { memo } = await withTone();
    near(memo.duration, 10);
  });

  test('a trim keeps the part chosen, beside the original', async () => {
    const { library, folder, memo } = await withTone();
    const [trimmed] = await library.trim(memo.id, 2, 6.5, never);
    assert.equal(trimmed.title, 'Memo (Trimmed)');
    near(trimmed.duration, 4.5);
    near(probe(path.join(folder, 'Memo (Trimmed).m4a')).seconds, 4.5);
    assert.equal(
      probe(path.join(folder, 'Memo (Trimmed).m4a')).audio?.codec,
      'aac',
    );
    near(probe(path.join(folder, 'Memo.m4a')).seconds, 10);
    assert.deepEqual(readdirSync(folder).sort(), [
      'Memo (Trimmed).m4a',
      'Memo.m4a',
    ]);
  });

  test('cutting a range out leaves what was either side of it', async () => {
    const { library, folder, memo } = await withTone();
    const [cut] = await library.cutOut(memo.id, 3, 4.25, never);
    assert.equal(cut.title, 'Memo (Cut)');
    near(cut.duration, 8.75);
    near(probe(path.join(folder, 'Memo (Cut).m4a')).seconds, 8.75);
    near(probe(path.join(folder, 'Memo.m4a')).seconds, 10);
  });

  test('cutting the start or the end out leaves the rest', async () => {
    const { library, memo } = await withTone();
    const [noStart] = await library.cutOut(memo.id, 0, 2, never);
    near(noStart.duration, 8);
    const [noEnd] = await library.cutOut(memo.id, 7, 10, never);
    assert.equal(noEnd.title, 'Memo (Cut) 2');
    near(noEnd.duration, 7);
  });

  test('a split makes two parts that add up to the whole', async () => {
    const { library, folder, memo } = await withTone();
    const parts = await library.split(memo.id, 3.2, never);
    assert.deepEqual(titles(parts), ['Memo (Part 1)', 'Memo (Part 2)']);
    near(parts[0].duration, 3.2);
    near(parts[1].duration, 6.8);
    near(probe(path.join(folder, 'Memo (Part 1).m4a')).seconds, 3.2);
    near(probe(path.join(folder, 'Memo (Part 2).m4a')).seconds, 6.8);
    assert.equal(readdirSync(folder).length, 3);
    // The newest are listed first, and each can be edited in turn.
    const page = await library.list(null, 50);
    assert.equal(page.total, 3);
    const [again] = await library.trim(parts[1].id, 1, 2, never);
    near(again.duration, 1);
  });

  test('an edit that is stopped leaves nothing behind', async () => {
    const { library, folder, memo } = await withTone();
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(library.split(memo.id, 4, stop.signal));
    assert.deepEqual(readdirSync(folder), ['Memo.m4a']);
  });

  test('a file FFmpeg can’t read fails in words, and leaves nothing', async () => {
    const { library, folder } = world({ ffmpeg });
    // It says it is ten seconds long, but holds no sound.
    put(folder, 'Empty.m4a', 10, 5);
    const [empty] = (await library.list(null, 50)).recordings;
    await assert.rejects(
      library.trim(empty.id, 1, 2, never),
      (error: Error) => {
        assert.equal(error.message, 'Offlane couldn’t edit the recording.');
        return true;
      },
    );
    assert.deepEqual(readdirSync(folder), ['Empty.m4a']);
  });

  test('a waveform has the peaks asked for', async () => {
    const { library, memo } = await withTone();
    const peaks = await library.waveform(memo.id, 40);
    assert.equal(peaks?.length, 40);
    assert.ok(peaks.every((peak) => peak >= 0 && peak <= 1));
    assert.ok(existsSync((await library.fileOf(memo.id)).path));
  });
});
