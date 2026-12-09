// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's rules for writing what was heard: where the sound is cut
// into pieces, how the pieces' words are joined, the vocabulary, the engine
// and language, the sound file, and how the vocabulary reaches each engine.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { EngineOffer } from '../../shared/engines';
import { checkHelperRequest } from '../../shared/helper/checks';
import {
  isSpeakEngineId,
  isVocabulary,
  joinPieces,
  OVERLAP_MS,
  PAD_AFTER_MS,
  PAD_BEFORE_MS,
  pieceText,
  PIECE_MOST_MS,
  SpeechCutter,
  type SpeechPiece,
  speakEngine,
  speakLanguage,
  typingNoteHud,
  VOCABULARY_MOST,
  VOCABULARY_PROMPT_MOST,
  vocabularyPrompt,
  vocabularyWords,
  wavOf,
  writingHud,
} from '../../shared/launcher/speakText';
import { whisperArgs } from '../../shared/whisper';

const RATE = 16_000;
const ms = (value: number) => (value / 1000) * RATE;
/** A voice: loud enough to be one. */
const voice = (length: number) => new Int16Array(ms(length)).fill(3000);
/** A quiet room: a little noise, never silent. */
const room = (length: number) => new Int16Array(ms(length)).fill(30);

/** Everything pushed in tenths of a second, as the helper sends it, then
 *  ended: every piece, in order. */
function cutAll(...parts: Int16Array[]): SpeechPiece[] {
  const all = new Int16Array(parts.reduce((sum, one) => sum + one.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  const cutter = new SpeechCutter();
  const pieces: SpeechPiece[] = [];
  for (let from = 0; from < all.length; from += 1600) {
    pieces.push(...cutter.push(all.subarray(from, from + 1600)));
  }
  pieces.push(...cutter.end());
  return pieces;
}

describe('cutting what is heard into pieces', () => {
  test('silence alone gives no piece: an engine would write words nobody said', () => {
    assert.deepEqual(cutAll(room(3000)), []);
    assert.deepEqual(cutAll(new Int16Array(ms(2000))), []);
  });

  test('a click is not a voice', () => {
    assert.deepEqual(cutAll(room(1000), voice(60), room(1000)), []);
  });

  test('one short phrase is one piece, without the silence around it', () => {
    const [piece, ...rest] = cutAll(room(1000), voice(1500), room(2000));
    assert.deepEqual(rest, []);
    // It starts a moment before the voice, and ends a moment after.
    assert.ok(Math.abs(piece.start - ms(1000 - PAD_BEFORE_MS)) <= ms(30));
    const end = piece.start + piece.samples.length;
    assert.ok(Math.abs(end - ms(2500 + PAD_AFTER_MS)) <= ms(30));
    assert.equal(piece.overlaps, false);
  });

  test('a pause cuts a piece once it is long enough, while the person speaks on', () => {
    const cutter = new SpeechCutter();
    // Two seconds, a pause: too short to cut.
    let pieces = cutter.push(voice(2000));
    pieces = pieces.concat(cutter.push(room(600)));
    assert.deepEqual(pieces, []);
    // Three more, and a pause: four seconds and more, so it is cut, before
    // the key comes up.
    pieces = cutter.push(voice(3000));
    assert.deepEqual(pieces, []);
    pieces = cutter.push(room(600));
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0].start, 0);
    assert.equal(pieces[0].overlaps, false);
    // The last words come with the end.
    cutter.push(voice(1000));
    const last = cutter.end();
    assert.equal(last.length, 1);
    assert.ok(last[0].start >= ms(5600));
    assert.equal(last[0].overlaps, false);
  });

  test('a short breath doesn’t cut', () => {
    const pieces = cutAll(voice(3000), room(200), voice(3000), room(200));
    assert.equal(pieces.length, 1);
  });

  test('with no pause, the longest piece is cut, and the next shares its end', () => {
    const pieces = cutAll(voice(PIECE_MOST_MS + 5000));
    assert.equal(pieces.length, 2);
    const [first, second] = pieces;
    assert.equal(first.start, 0);
    // Cut at the end of the moment that reaches the longest.
    const length = first.samples.length;
    assert.ok(length >= ms(PIECE_MOST_MS) && length < ms(PIECE_MOST_MS + 30));
    assert.equal(first.overlaps, false);
    assert.equal(second.overlaps, true);
    assert.equal(second.start, length - ms(OVERLAP_MS));
    assert.equal(
      second.start + second.samples.length,
      ms(PIECE_MOST_MS + 5000),
    );
  });

  test('pushed in any sizes, the pieces are the same', () => {
    const sound = [room(500), voice(4500), room(700), voice(2000)];
    const whole = cutAll(...sound);
    const cutter = new SpeechCutter();
    const odd: SpeechPiece[] = [];
    for (const part of sound) {
      for (let from = 0; from < part.length; from += 777) {
        odd.push(...cutter.push(part.subarray(from, from + 777)));
      }
    }
    odd.push(...cutter.end());
    assert.deepEqual(
      odd.map((piece) => [piece.start, piece.samples.length]),
      whole.map((piece) => [piece.start, piece.samples.length]),
    );
  });

  test('a loud room still hears the voice above it', () => {
    const noisy = (length: number) => new Int16Array(ms(length)).fill(400);
    const pieces = cutAll(noisy(1000), voice(2000), noisy(1000));
    assert.equal(pieces.length, 1);
    assert.ok(pieces[0].start >= ms(700));
  });
});

describe('joining the pieces’ words', () => {
  test('pieces cut at a pause are put one after another', () => {
    assert.equal(
      joinPieces([
        { text: 'Hello there.', overlaps: false },
        { text: ' How are you? ', overlaps: false },
      ]),
      'Hello there. How are you?',
    );
  });

  test('words heard twice in an overlap are said once', () => {
    assert.equal(
      joinPieces([
        { text: 'We should meet on Tuesday at the', overlaps: false },
        { text: 'Tuesday at the office, at ten.', overlaps: true },
      ]),
      'We should meet on Tuesday at the office, at ten.',
    );
  });

  test('case and punctuation don’t stop the match', () => {
    assert.equal(
      joinPieces([
        { text: 'send it to the team.', overlaps: false },
        { text: 'The team, then the client.', overlaps: true },
      ]),
      'send it to the team, then the client.',
    );
  });

  test('a word split by the cut is passed over', () => {
    assert.equal(
      joinPieces([
        { text: 'the report is nearly fin', overlaps: false },
        { text: 'is nearly finished now', overlaps: true },
      ]),
      'the report is nearly finished now',
    );
    assert.equal(
      joinPieces([
        { text: 'the report is nearly finished', overlaps: false },
        { text: 'ly finished and sent', overlaps: true },
      ]),
      'the report is nearly finished and sent',
    );
  });

  test('a word said twice on purpose, across a pause, is kept', () => {
    assert.equal(
      joinPieces([
        { text: 'No.', overlaps: false },
        { text: 'No one came.', overlaps: false },
      ]),
      'No. No one came.',
    );
  });

  test('an overlap with nothing in common keeps both', () => {
    assert.equal(
      joinPieces([
        { text: 'first part', overlaps: false },
        { text: 'second part', overlaps: true },
      ]),
      'first part second part',
    );
  });

  test('empty pieces are passed over, and writing without spaces gets none', () => {
    assert.equal(
      joinPieces([
        { text: '', overlaps: false },
        { text: '今日は', overlaps: false },
        { text: '  ', overlaps: true },
        { text: '晴れです', overlaps: false },
      ]),
      '今日は晴れです',
    );
  });

  test('a piece’s lines are one line', () => {
    assert.equal(
      pieceText([{ text: ' Hello ' }, { text: '' }, { text: 'world.' }]),
      'Hello world.',
    );
  });
});

describe('the vocabulary', () => {
  test('words and names on one line, not too many, can be kept', () => {
    assert.equal(isVocabulary([]), true);
    assert.equal(isVocabulary(['Offlane', 'Kubernetes', 'Siobhán']), true);
    for (const bad of [
      'Offlane',
      [''],
      ['  '],
      ['a\nb'],
      ['x'.repeat(51)],
      [7],
      Array(VOCABULARY_MOST + 1).fill('word'),
      null,
    ]) {
      assert.equal(isVocabulary(bad), false, JSON.stringify(bad));
    }
  });

  test('each word once, trimmed, in the order given', () => {
    assert.deepEqual(
      vocabularyWords([' Offlane ', 'offlane', 'Kubernetes  Engine', 3]),
      ['Offlane', 'Kubernetes Engine'],
    );
  });

  test('Whisper reads them as a list, as many as fit whole', () => {
    assert.equal(vocabularyPrompt([]), '');
    assert.equal(vocabularyPrompt(['Offlane', 'Siobhán']), 'Offlane, Siobhán');
    const many = Array.from({ length: 100 }, (_, i) => `Name${i}abcdefghij`);
    const prompt = vocabularyPrompt(many);
    assert.ok(prompt.length <= VOCABULARY_PROMPT_MOST);
    assert.ok(prompt.endsWith('abcdefghij'));
  });

  test('Whisper is given the prompt as one argument, after its switch', () => {
    const args = whisperArgs({
      model: '/m/base.bin',
      audio: '/t/piece.wav',
      language: 'en',
      out: '/t/heard',
      prompt: '--help, Offlane',
    });
    assert.equal(args[args.indexOf('--prompt') + 1], '--help, Offlane');
    assert.deepEqual(args.slice(-2), ['--file', '/t/piece.wav']);
    assert.ok(
      !whisperArgs({ model: '/m', audio: '/a', language: 'en', out: '/o' })
        .join(' ')
        .includes('--prompt'),
    );
  });

  test('the helper is sent the vocabulary only when it is words', () => {
    const base = { audio: '/t/piece.wav', language: 'en-GB' };
    assert.deepEqual(checkHelperRequest('transcribe', base), base);
    assert.deepEqual(
      checkHelperRequest('transcribe', { ...base, vocabulary: ['Offlane'] }),
      { ...base, vocabulary: ['Offlane'] },
    );
    for (const vocabulary of ['Offlane', [7], ['x'.repeat(51)]]) {
      assert.equal(
        checkHelperRequest('transcribe', { ...base, vocabulary }),
        null,
      );
    }
  });
});

const offer = (id: string, ready: boolean, name = id): EngineOffer => ({
  id,
  kind: id === 'macos' ? 'macos' : 'download',
  area: 'speech',
  name,
  ready,
  reason: null,
  download: null,
  onDisk: null,
});

describe('the engine and its language', () => {
  test('the one chosen, while it can run', () => {
    const offers = [
      offer('macos', true),
      offer('whisper-small', true),
      offer('whisper-base', true),
    ];
    assert.equal(speakEngine(offers, 'whisper-small')?.id, 'whisper-small');
    assert.equal(speakEngine(offers, null)?.id, 'macos');
  });

  test('else macOS’s, else the quickest Whisper downloaded', () => {
    const offers = [
      offer('macos', false),
      offer('whisper-small', true),
      offer('whisper-large-v3-turbo', true),
      offer('whisper-base', true),
    ];
    assert.equal(speakEngine(offers, null)?.id, 'whisper-base');
    // One chosen but removed gives way.
    assert.equal(
      speakEngine(
        [offer('macos', false), offer('whisper-small', true)],
        'whisper-base',
      )?.id,
      'whisper-small',
    );
  });

  test('none that can run is none', () => {
    assert.equal(speakEngine([offer('macos', false)], 'macos'), null);
    assert.equal(speakEngine([], null), null);
  });

  test('only a speech engine can be chosen', () => {
    assert.equal(isSpeakEngineId('macos'), true);
    assert.equal(isSpeakEngineId('whisper-base'), true);
    for (const bad of ['tesseract', 'ffmpeg', '', null, 3]) {
      assert.equal(isSpeakEngineId(bad), false, String(bad));
    }
  });

  test('the Mac’s language, or Whisper finds it', () => {
    assert.equal(speakLanguage('en_GB', undefined), 'en-GB');
    assert.equal(speakLanguage('fr-CA', ['en', 'fr']), 'fr-CA');
    assert.equal(speakLanguage('tlh', ['en', 'fr']), '');
    assert.equal(speakLanguage('not a tag', undefined), 'en');
  });
});

describe('the sound file', () => {
  test('a WAV of 16-bit mono samples', () => {
    const file = wavOf(new Int16Array([0, 1, -1, 32767]), RATE);
    const view = new DataView(file.buffer);
    const text = (at: number) =>
      String.fromCharCode(...file.subarray(at, at + 4));
    assert.equal(file.length, 44 + 8);
    assert.equal(text(0), 'RIFF');
    assert.equal(view.getUint32(4, true), 36 + 8);
    assert.equal(text(8), 'WAVE');
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(24, true), RATE);
    assert.equal(view.getUint16(34, true), 16);
    assert.equal(view.getUint32(40, true), 8);
    assert.equal(view.getInt16(46, true), 1);
    assert.equal(view.getInt16(48, true), -1);
    assert.equal(view.getInt16(50, true), 32767);
  });
});

describe('what the person sees', () => {
  test('a HUD while the last words are written, and notes that go', () => {
    assert.equal(writingHud().content.kind, 'hud');
    assert.equal(writingHud().ms, undefined);
    const note = typingNoteHud('copied');
    assert.equal(note.ms, 3000);
    assert.equal(
      note.content.kind === 'hud' && note.content.detail,
      'It couldn’t be typed there. Press ⌘V to paste it.',
    );
  });
});
