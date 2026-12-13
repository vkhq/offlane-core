// SPDX-License-Identifier: GPL-3.0-or-later
// The words Cut by Words' page reads: kept beside a recording of the
// Recordings Library, or heard only once the person asks; handed over a
// page at a time, each well under the most one answer may hold; heard once
// and shared; and never for an AI app, a launcher or a path.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  FileWords,
  type FileWordsDeps,
  knownWordsOf,
  NO_FFMPEG,
  NO_SPEECH_ENGINE,
  setFileWords,
} from '../../../src/media/fileWords';
import {
  addCutWordsMethods,
  pageOf,
  WORDS_PAGE_BYTES,
  type WordsPage,
} from '../../../src/methods/cutWords';
import { errorCodes } from '../../../shared/core/errors';
import { wordsPrint } from '../../../shared/media/cutWords';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { MACOS } from '../../../shared/engines';
import {
  type TimedWord,
  wordTimesJson,
  type WordTimes,
} from '../../../shared/text/words';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cut-words-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const context = (
  principal: Principal,
  signal = new AbortController().signal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal,
  audit: () => {},
});

const app = context({ kind: 'app' });

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};
const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const wordsOf = (count: number, text = 'word'): TimedWord[] =>
  Array.from({ length: count }, (_, index) => ({
    text: `${text}${index}`,
    start: index * 0.4,
    end: index * 0.4 + 0.3,
  }));

const heardTimes: WordTimes = {
  words: wordsOf(5, 'heard'),
  language: 'en-US',
  engine: MACOS,
};

/** A library folder, a file in it (with words beside it if given), and
 *  the methods over a token for that file. */
function made({
  beside,
  inLibrary = true,
  hear,
  ffmpeg = '/fake/ffmpeg',
  ready = true,
}: {
  beside?: string;
  inLibrary?: boolean;
  hear?: FileWordsDeps['hear'];
  ffmpeg?: string | null;
  ready?: boolean;
} = {}) {
  const library = path.join(dir, randomUUID());
  const elsewhere = path.join(dir, randomUUID());
  mkdirSync(library);
  mkdirSync(elsewhere);
  const folder = inLibrary ? library : elsewhere;
  const file = path.join(folder, 'Talk.m4a');
  writeFileSync(file, 'sound');
  if (beside !== undefined) {
    writeFileSync(path.join(folder, 'Talk.words.json'), beside);
  }
  const heard: string[] = [];
  const words = new FileWords({
    libraryFolder: () => library,
    ffmpeg: () => ffmpeg,
    engines: {
      offers: () => [
        {
          id: MACOS,
          name: 'macOS',
          ready,
          languages: ['en-US'],
        } as never,
      ],
      transcribe: () => Promise.resolve(null),
    },
    settings: () => ({ engine: null, vocabulary: [] }),
    locale: () => 'en-US',
    dir: path.join(dir, 'sound'),
    hear:
      hear ??
      (async (at) => {
        heard.push(at);
        return heardTimes;
      }),
  });
  const registry = new Registry({ hidden: [dir] });
  addCutWordsMethods(registry, {
    fileOfToken: (token) => (token === 'tok' ? file : null),
    queue: { outputsOf: () => [], ownerOf: () => undefined },
    download: () => undefined,
    words,
  });
  return { registry, words, heard, file };
}

const media = { source: 'file', token: 'tok' };

describe('the words of a file, for Cut by Words', () => {
  test('a recording’s words kept beside it are read, and nothing heard', async () => {
    const kept: WordTimes = {
      words: wordsOf(3, 'kept'),
      language: 'en',
      engine: 'whisper-base',
    };
    const { registry, heard } = made({ beside: wordTimesJson(kept) });
    const page = value<WordsPage>(
      await registry.call('media.words', app, { media }),
    );
    assert.equal(page.source, 'kept');
    assert.equal(page.total, 3);
    assert.deepEqual(page.words, kept.words);
    assert.equal(page.next, null);
    assert.equal(page.print, wordsPrint(kept));
    assert.deepEqual(heard, []);
  });

  test('words beside a file outside the library aren’t read', async () => {
    const kept: WordTimes = {
      words: wordsOf(3),
      language: 'en',
      engine: 'whisper-base',
    };
    const { registry, heard } = made({
      beside: wordTimesJson(kept),
      inLibrary: false,
    });
    assert.equal(
      value(await registry.call('media.words', app, { media })),
      null,
    );
    assert.deepEqual(heard, []);
  });

  test('a words file that can’t be read counts as none', async () => {
    for (const beside of ['not json', '{"v":9}', '']) {
      const { registry } = made({ beside });
      assert.equal(
        value(await registry.call('media.words', app, { media })),
        null,
        beside,
      );
    }
  });

  test('a file with no words is heard only once the person asks', async () => {
    const { registry, heard, file } = made();
    assert.equal(
      value(await registry.call('media.words', app, { media })),
      null,
    );
    assert.deepEqual(heard, []);
    const page = value<WordsPage>(
      await registry.call('media.words', app, { media, hear: true }),
    );
    assert.equal(page.source, 'heard');
    assert.deepEqual(page.words, heardTimes.words);
    assert.deepEqual(heard, [file]);
    // Heard once: asked again, or for its next page, it isn't heard again.
    value(await registry.call('media.words', app, { media }));
    value(await registry.call('media.words', app, { media, hear: true }));
    assert.deepEqual(heard, [file]);
  });

  test('no FFmpeg, no speech engine or no words heard are said in words', async () => {
    const noFfmpeg = made({ ffmpeg: null });
    assert.equal(
      errorOf(
        await noFfmpeg.registry.call('media.words', app, { media, hear: true }),
      ).message,
      NO_FFMPEG,
    );
    const noEngine = made({ ready: false });
    assert.equal(
      errorOf(
        await noEngine.registry.call('media.words', app, { media, hear: true }),
      ).message,
      NO_SPEECH_ENGINE,
    );
    assert.deepEqual([...noFfmpeg.heard, ...noEngine.heard], []);
    const nothing = made({ hear: async () => null });
    assert.equal(
      errorOf(
        await nothing.registry.call('media.words', app, { media, hear: true }),
      ).message,
      'No words could be heard in this file.',
    );
  });

  test('a transcript over 1 MiB is handed over in pages, each under it', async () => {
    // Long words of letters written in three bytes each: well over 1 MiB.
    const long: WordTimes = {
      words: Array.from({ length: 30_000 }, (_, index) => ({
        text: `${'語'.repeat(40)}${index}`,
        start: index,
        end: index + 0.5,
      })),
      language: 'ja',
      engine: 'whisper-base',
    };
    assert.ok(new TextEncoder().encode(JSON.stringify(long)).length > 1 << 20);
    const { registry } = made({ beside: wordTimesJson(long) });
    const got: TimedWord[] = [];
    let from: number | null = 0;
    let pages = 0;
    while (from !== null) {
      const page: WordsPage = value<WordsPage>(
        await registry.call('media.words', app, { media, from }),
      );
      assert.equal(page.from, from);
      assert.equal(page.total, long.words.length);
      const bytes = new TextEncoder().encode(JSON.stringify(page)).length;
      assert.ok(bytes < 1 << 20, `${bytes} bytes`);
      got.push(...page.words);
      from = page.next;
      pages += 1;
    }
    assert.ok(pages > 2, String(pages));
    assert.deepEqual(got, long.words);
  });

  test('a page always holds at least one word, and none past the end', () => {
    const huge = [{ text: 'x'.repeat(WORDS_PAGE_BYTES), start: 0, end: 1 }];
    assert.deepEqual(pageOf(huge, 0), { words: huge, next: null });
    assert.deepEqual(pageOf(huge, 5), { words: [], next: null });
  });

  test('an AI app or a launcher may not ask, and nothing is heard', async () => {
    const { registry, heard } = made();
    for (const caller of [
      context(
        { kind: 'grant', grant: 'g1', name: 'An AI App' },
        undefined,
        new Set(scopes),
      ),
      context({ kind: 'launcher' }, undefined, new Set(scopes)),
    ]) {
      assert.equal(
        errorOf(
          await registry.call('media.words', caller, { media, hear: true }),
        ).code,
        errorCodes.forbidden,
      );
    }
    assert.deepEqual(heard, []);
  });

  test('a path, a bad place or a bad switch is refused', async () => {
    const { registry, heard } = made();
    for (const params of [
      { media: { source: 'file', path: '/etc/passwd' } },
      { media, from: -1 },
      { media, from: 1.5 },
      { media, from: '2' },
      { media, hear: 'yes' },
    ]) {
      assert.equal(
        errorOf(await registry.call('media.words', app, params)).code,
        errorCodes.badParams,
        JSON.stringify(params),
      );
    }
    const gone = errorOf(
      await registry.call('media.words', app, {
        media: { source: 'file', token: 'nope' },
      }),
    );
    assert.equal(gone.message, 'That file is no longer available.');
    assert.deepEqual(heard, []);
  });

  test('a hearing nobody waits for any more is stopped', async () => {
    let stopped = false;
    let began!: () => void;
    const started = new Promise<void>((resolve) => (began = resolve));
    const { registry } = made({
      hear: (_, signal) =>
        new Promise((resolve) => {
          began();
          signal.addEventListener('abort', () => {
            stopped = true;
            resolve(null);
          });
        }),
    });
    const leave = new AbortController();
    const asked = registry.call(
      'media.words',
      context({ kind: 'app' }, leave.signal),
      { media, hear: true },
    );
    await started;
    leave.abort();
    assert.equal(errorOf(await asked).message, 'Cancelled');
    assert.ok(stopped);
  });
});

describe('the words a run cuts by', () => {
  test('are those kept or already heard; a run never hears a file', async () => {
    const { words, heard, file } = made();
    setFileWords(words);
    try {
      assert.equal(await knownWordsOf(file), null);
      await words.words(file, {
        hear: true,
        signal: new AbortController().signal,
      });
      assert.deepEqual(await knownWordsOf(file), heardTimes);
      assert.deepEqual(heard, [file]);
      // Gone once the core stops.
      words.stopAll();
      assert.equal(await knownWordsOf(file), null);
    } finally {
      setFileWords(null);
    }
    assert.equal(await knownWordsOf(file), null);
  });

  test('a file changed since it was heard is heard again', async () => {
    const { words, heard, file } = made();
    const signal = new AbortController().signal;
    await words.words(file, { hear: true, signal });
    writeFileSync(file, 'another sound, longer');
    assert.equal(await words.known(file), null);
    await words.words(file, { hear: true, signal });
    assert.equal(heard.length, 2);
  });
});
