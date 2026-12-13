// SPDX-License-Identifier: GPL-3.0-or-later
// Read Aloud: the voice picked for each language, and none where no voice
// speaks it; the speeds; the helper's checks; and the feature with a
// pretend helper: it stops at once when stopped, interrupted or replaced,
// pauses and goes on from the word it was at, and changes speed there. A
// last part runs the fake helper, to see that stopping ends the process.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkHelperRequest,
  checkHelperResult,
  checkWatchRequest,
  parseWatchLine,
} from '../../shared/helper/checks';
import type { HelperWatchRequests, Voice } from '../../shared/helper/protocol';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import {
  MAX_READ_CHARS,
  READ_ALOUD_COMMANDS,
  languageOf,
  missingVoice,
  nextSpeed,
  pickVoice,
  readableText,
  readingTitle,
  resumeAt,
} from '../../shared/launcher/readAloud';
import { HelperError } from '../../src/helper/run';
import { watchHelper } from '../../src/helper/watch';
import {
  ReadAloud,
  type ReadAloudDeps,
  type StartSpeaking,
} from '../../src/launcher/features/readAloud';

const voice = (
  id: string,
  language: string,
  quality: Voice['quality'] = 'default',
): Voice => ({ id, name: id, language, quality });

const VOICES = [
  voice('Daniel', 'en-GB', 'enhanced'),
  voice('Samantha', 'en-US', 'premium'),
  voice('Karen', 'en-AU'),
  voice('Lekha', 'hi-IN'),
  voice('Anna', 'de-DE'),
  voice('Tingting', 'zh-CN'),
];

const ENGLISH =
  'The quick brown fox jumps over the lazy dog, and then it runs away into the woods before anyone sees it.';
const HINDI = 'आज मौसम बहुत अच्छा है और हम सब पार्क में घूमने जा रहे हैं ताकि बच्चे खेल सकें।';
const GERMAN =
  'Heute ist das Wetter sehr schön, und wir gehen alle zusammen in den Park, damit die Kinder spielen können.';
const FRENCH =
  'Aujourd’hui il fait très beau, et nous allons tous ensemble au parc pour que les enfants puissent jouer.';

describe('the voice for a text', () => {
  test('a voice of the language the text is in', () => {
    const hindi = pickVoice(HINDI, VOICES, ['en-GB']);
    assert.equal(hindi.kind === 'voice' && hindi.voice.id, 'Lekha');
    const german = pickVoice(GERMAN, VOICES, ['en-GB']);
    assert.equal(german.kind === 'voice' && german.voice.id, 'Anna');
  });

  test('the region the person reads comes before a better voice', () => {
    const british = pickVoice(ENGLISH, VOICES, ['en-GB']);
    assert.equal(british.kind === 'voice' && british.voice.id, 'Daniel');
    const australian = pickVoice(ENGLISH, VOICES, ['en-AU', 'en-GB']);
    assert.equal(australian.kind === 'voice' && australian.voice.id, 'Karen');
  });

  test('with no region to go by, the best sounding', () => {
    const any = pickVoice(ENGLISH, VOICES, ['hi-IN']);
    assert.equal(any.kind === 'voice' && any.voice.id, 'Samantha');
  });

  test('none for a language no voice here speaks, said plainly', () => {
    const french = pickVoice(FRENCH, VOICES, ['en-GB']);
    assert.deepEqual(french, { kind: 'missing', language: 'fr' });
    assert.equal(
      missingVoice('fr'),
      'There’s no French voice on this Mac. Add one in System Settings › Accessibility › Spoken Content.',
    );
  });

  test('none installed at all', () => {
    assert.deepEqual(pickVoice(ENGLISH, [], ['en-GB']), {
      kind: 'missing',
      language: 'en',
    });
    assert.deepEqual(pickVoice('Hi', [], ['en-GB']), { kind: 'default' });
  });

  test('a language too short to tell goes by the languages the person reads', () => {
    const short = pickVoice('OK', VOICES, ['de-DE', 'en-GB']);
    assert.equal(short.kind === 'voice' && short.voice.id, 'Anna');
    const none = pickVoice('OK', VOICES, ['fr-FR']);
    assert.deepEqual(none, { kind: 'default' });
  });

  test('Chinese is told apart by its script', () => {
    assert.equal(languageOf('zh-CN'), 'zh-Hans');
    assert.equal(languageOf('zh-TW'), 'zh-Hant');
    assert.equal(languageOf('zh-Hant-HK'), 'zh-Hant');
    assert.equal(languageOf('EN-gb'), 'en');
  });
});

describe('speeds and text', () => {
  test('a step up or down, and the same at either end', () => {
    assert.equal(nextSpeed(1, 'faster'), 1.25);
    assert.equal(nextSpeed(1, 'slower'), 0.75);
    assert.equal(nextSpeed(2, 'faster'), 2);
    assert.equal(nextSpeed(0.75, 'slower'), 0.75);
  });

  test('long text is read up to a word near the most', () => {
    assert.deepEqual(readableText('short'), { text: 'short', cut: false });
    const long = 'word '.repeat(MAX_READ_CHARS / 4);
    const { text, cut } = readableText(long);
    assert.equal(cut, true);
    assert.ok(text.length <= MAX_READ_CHARS);
    assert.ok(text.endsWith('word'));
  });

  test('the menu’s title, and where reading goes on from', () => {
    assert.equal(readingTitle('  a\n\nb  '), 'a b');
    assert.equal(readingTitle('x'.repeat(50)).length, 40);
    assert.equal(resumeAt('one two', { from: 4, length: 3 }), 4);
    assert.equal(resumeAt('one two', null), 0);
    assert.equal(resumeAt('one two', { from: 99, length: 1 }), 0);
  });

  test('its commands are the launcher’s', () => {
    const ids = new Set(APP_COMMANDS.map(({ id }) => id));
    for (const command of READ_ALOUD_COMMANDS) assert.ok(ids.has(command.id));
  });
});

describe('the helper’s checks', () => {
  test('a request to read', () => {
    const good = { text: 'Hello', voice: 'com.apple.voice.Daniel', speed: 1 };
    assert.deepEqual(checkWatchRequest('speak', good), good);
    assert.deepEqual(checkWatchRequest('speak', { ...good, voice: null }), {
      ...good,
      voice: null,
    });
    for (const bad of [
      { ...good, text: '' },
      { ...good, text: '   ' },
      { ...good, text: 'x'.repeat(200_001) },
      { ...good, speed: 0.1 },
      { ...good, speed: 9 },
      { ...good, speed: '1' },
      { ...good, voice: '' },
      { ...good, voice: 'a\nb' },
      { ...good, voice: 5 },
      { ...good, extra: true },
    ]) {
      assert.equal(checkWatchRequest('speak', bad), null, JSON.stringify(bad));
    }
  });

  test('its lines', () => {
    assert.deepEqual(
      parseWatchLine('speak', '{"type":"speaking","from":4,"length":3}'),
      { type: 'speaking', from: 4, length: 3 },
    );
    assert.deepEqual(parseWatchLine('speak', '{"type":"spoken"}'), {
      type: 'spoken',
    });
    for (const bad of [
      '{"type":"speaking","from":-1,"length":3}',
      '{"type":"speaking","from":1.5,"length":3}',
      '{"type":"speaking","from":1}',
      'not json',
    ]) {
      assert.equal(parseWatchLine('speak', bad), null, bad);
    }
    // A capture's lines aren't reading's, nor reading's a capture's.
    assert.equal(
      parseWatchLine('capture-microphone', '{"type":"spoken"}'),
      null,
    );
  });

  test('the voices', () => {
    assert.deepEqual(checkHelperRequest('voices', {}), {});
    assert.equal(checkHelperRequest('voices', { all: true }), null);
    const voices = [voice('Daniel', 'en-GB')];
    assert.deepEqual(checkHelperResult('voices', {}, { voices }), { voices });
    for (const bad of [
      { voices: 'Daniel' },
      { voices: [{ ...voices[0], quality: 'best' }] },
      { voices: [{ ...voices[0], id: '' }] },
      { voices: Array.from({ length: 2001 }, () => voices[0]) },
    ]) {
      assert.equal(checkHelperResult('voices', {}, bad), null);
    }
  });
});

/** A pretend helper: what it was asked to read, and whether it was
 *  stopped. */
interface Spoken {
  request: HelperWatchRequests['speak'];
  stopped: boolean;
  say: (from: number, length: number) => void;
  done: () => void;
  fail: (message: string) => void;
}

function setup(over: Partial<ReadAloudDeps> = {}) {
  const spoken: Spoken[] = [];
  const told: string[] = [];
  let changes = 0;
  let hides = 0;
  const speak: StartSpeaking = (request, listener) => {
    const one: Spoken = {
      request,
      stopped: false,
      say: (from, length) =>
        listener.onState({ type: 'speaking', from, length }),
      done: () => listener.onState({ type: 'spoken' }),
      fail: (message) => listener.onEnd(new HelperError('failed', message)),
    };
    spoken.push(one);
    return {
      stop: () => {
        one.stopped = true;
      },
    };
  };
  const reader = new ReadAloud({
    voices: async () => VOICES,
    speak,
    preferred: () => ['en-GB'],
    selectedText: async () => null,
    clipboardText: async () => '',
    changed: () => {
      changes += 1;
    },
    hide: () => {
      hides += 1;
    },
    tell: (title, body) => told.push(`${title}: ${body}`),
    ...over,
  });
  return {
    reader,
    spoken,
    told,
    changes: () => changes,
    hides: () => hides,
  };
}

describe('reading aloud', () => {
  test('the panel is hidden each time it is said to be', async () => {
    const { reader, hides } = setup({ clipboardText: async () => ENGLISH });
    const each = [
      () => reader.start(),
      () => reader.pauseOrResume(),
      () => reader.pauseOrResume(),
      () => reader.stop(),
    ];
    for (const [at, act] of each.entries()) {
      assert.deepEqual(await act(), { kind: 'done', hide: true });
      assert.equal(hides(), at + 1);
    }
    // Nothing is read now: that is said in the panel, so it stays.
    const answer = reader.stop();
    assert.equal(answer.kind === 'done' && answer.hide, false);
    assert.equal(hides(), each.length);
  });

  test('the selected text, else what was copied, else it says so', async () => {
    const selected = setup({ selectedText: async () => ENGLISH });
    await selected.reader.start();
    assert.equal(selected.spoken[0].request.text, ENGLISH);
    assert.equal(selected.spoken[0].request.voice, 'Daniel');
    assert.equal(selected.spoken[0].request.speed, 1);

    const copied = setup({ clipboardText: async () => GERMAN });
    await copied.reader.start();
    assert.equal(copied.spoken[0].request.voice, 'Anna');

    const empty = setup();
    await assert.rejects(empty.reader.start(), /Select or copy some text/);
    assert.equal(empty.spoken.length, 0);
  });

  test('a language with no voice is said, and nothing is read', async () => {
    const { reader, spoken } = setup();
    await assert.rejects(reader.read(FRENCH), /no French voice/);
    assert.equal(spoken.length, 0);
    assert.equal(reader.menuLine(), null);
  });

  test('where nothing can speak, it says so', async () => {
    const { reader } = setup({ speak: null });
    await assert.rejects(reader.read(ENGLISH), /can’t be read aloud here/);
  });

  test('where the voices can’t be listed, the Mac’s default reads', async () => {
    const { reader, spoken } = setup({
      voices: async () => {
        throw new Error('no helper');
      },
    });
    await assert.rejects(reader.read(ENGLISH), /no English voice/);
    await reader.read('Hi');
    assert.equal(spoken[0].request.voice, null);
  });

  test('stop and interrupt end the helper at once', async () => {
    const { reader, spoken } = setup();
    await reader.read(ENGLISH);
    assert.equal(reader.stop().kind, 'done');
    assert.equal(spoken[0].stopped, true);
    assert.equal(reader.menuLine(), null);
    // Nothing to stop is said so.
    const again = reader.stop();
    assert.equal(again.kind === 'done' && again.toast, 'Nothing is being read');

    await reader.read(ENGLISH);
    reader.interrupt();
    assert.equal(spoken[1].stopped, true);
    assert.equal(reader.menuLine(), null);
  });

  test('an interrupt while the voice is chosen leaves nothing to start', async () => {
    let release = () => {};
    const { reader, spoken } = setup({
      voices: () =>
        new Promise<Voice[]>((resolve) => {
          release = () => resolve(VOICES);
        }),
    });
    const reading = reader.read(ENGLISH);
    reader.interrupt();
    release();
    await reading;
    assert.equal(spoken.length, 0);
    assert.equal(reader.menuLine(), null);
  });

  test('a new text takes the place of the last', async () => {
    const { reader, spoken } = setup();
    await reader.read(ENGLISH);
    await reader.read(GERMAN);
    assert.equal(spoken[0].stopped, true);
    assert.equal(spoken[1].stopped, false);
    assert.equal(spoken[1].request.voice, 'Anna');
    // A late word of the first moves nothing.
    spoken[0].say(50, 3);
    spoken[0].done();
    assert.ok(reader.menuLine());
  });

  test('pause keeps the place, and resuming goes on from the word', async () => {
    const { reader, spoken } = setup();
    await reader.read('one two three four');
    spoken[0].say(8, 5);
    reader.pauseOrResume();
    assert.equal(spoken[0].stopped, true);
    assert.equal(reader.menuLine()?.paused, true);
    // A line of the stopped helper doesn't move the place.
    spoken[0].say(14, 4);
    reader.pauseOrResume();
    assert.equal(spoken[1].request.text, 'three four');
    assert.equal(reader.menuLine()?.paused, false);
    // A word of the second is counted from where it began.
    spoken[1].say(6, 4);
    reader.pauseOrResume();
    reader.pauseOrResume();
    assert.equal(spoken[2].request.text, 'four');
  });

  test('a new speed reads on from the word at once, and is kept', async () => {
    const { reader, spoken } = setup();
    await reader.read('one two three');
    spoken[0].say(4, 3);
    const faster = reader.speed('faster');
    assert.equal(faster.kind === 'done' && faster.toast, 'Reading at 1.25×');
    assert.equal(spoken[0].stopped, true);
    assert.deepEqual(spoken[1].request, {
      text: 'two three',
      voice: 'Daniel',
      speed: 1.25,
    });
    assert.equal(reader.menuLine()?.speedText, '1.25×');
    await reader.read('again');
    assert.equal(spoken[2].request.speed, 1.25);
  });

  test('a speed changed while paused waits for resuming', async () => {
    const { reader, spoken } = setup();
    await reader.read('one two');
    reader.pauseOrResume();
    reader.speed('slower');
    assert.equal(spoken.length, 1);
    reader.pauseOrResume();
    assert.equal(spoken[1].request.speed, 0.75);
  });

  test('once all is read, the menu forgets it', async () => {
    const { reader, spoken, changes } = setup();
    await reader.read('one two');
    const before = changes();
    spoken[0].done();
    assert.equal(reader.menuLine(), null);
    assert.ok(changes() > before);
  });

  test('a helper that ends badly is said', async () => {
    const { reader, spoken, told } = setup();
    await reader.read('one two');
    spoken[0].fail('The helper stopped.');
    assert.deepEqual(told, ['Read Aloud Stopped: The helper stopped.']);
    assert.equal(reader.menuLine(), null);
  });

  test('long text reads the first part, and says so', async () => {
    const { reader, spoken } = setup();
    const done = await reader.read(`${ENGLISH} `.repeat(MAX_READ_CHARS / 50));
    assert.equal(done.kind === 'done' && done.toast, 'Reading the first part');
    assert.ok(spoken[0].request.text.length <= MAX_READ_CHARS);
  });

  test('pause, stop and speed with nothing read say so', () => {
    const { reader } = setup();
    for (const result of [
      reader.pauseOrResume(),
      reader.speed('faster'),
      reader.stop(),
    ]) {
      assert.equal(
        result.kind === 'done' && result.toast,
        'Nothing is being read',
      );
    }
  });
});

describe('the helper reading', () => {
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const program = () => ({ file: process.execPath, args: [fake] });
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'read-aloud-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('stopping ends it at once, with nothing more said', async () => {
    const log = path.join(dir, 'stop.log');
    const words: number[] = [];
    let ended: (() => void) | null = null;
    const end = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const handle = watchHelper(
      {
        program,
        env: { FAKE_HELPER_LOG: log, FAKE_HELPER_STEP_MS: '100' },
        graceMs: 500,
      },
      'speak',
      {
        onState: (line) => {
          if (line.type === 'speaking') words.push(line.from);
          if (words.length === 2) {
            handle.stop();
            ended?.();
          }
        },
        onEnd: () => ended?.(),
      },
      {
        text: 'one two three four five six seven eight',
        voice: null,
        speed: 1,
      },
    );
    await end;
    // Long enough for a few more words, had it gone on.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const said = readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(said.length <= 3, said.join(', '));
    assert.deepEqual(words, [0, 4]);
  });
});
