// SPDX-License-Identifier: GPL-3.0-or-later
// The media tools on their two engines, worked out without running either:
// which choices and files each takes, how a file macOS can't read holds
// its engine back on the page and in main alike, afconvert's arguments,
// and the WAV a take is recorded as.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AFCONVERT_EXTENSIONS,
  AFCONVERT_FORMATS,
  aacBitrate,
  afconvertArgs,
  isAfconvertFormat,
} from '../../../main/media/afconvert';
import {
  MACOS,
  engineForRun,
  offerState,
  resolveEngine,
} from '../../../shared/engines';
import {
  type EngineFiles,
  macosCantRead,
  offersForFiles,
  replaceAudioGain,
  subtitleSize,
} from '../../../shared/media/engines';
import { TEXT_SIZES } from '../../../shared/media/subtitles';
import {
  MAX_WAV_DATA_BYTES,
  WAV_HEADER_BYTES,
  parseWavType,
  pcm16,
  wavDataBytes,
  wavFormatOf,
  wavHeader,
  wavType,
} from '../../../shared/media/wav';
import {
  type Options,
  choiceUnavailable,
  defaultValues,
  engineChoiceProblem,
  parseValues,
} from '../../../shared/tools';
import { options as recordOptions } from '../../../tools/audio/record-audio/options';
import { options as burnOptions } from '../../../tools/video/burn-in-subtitles/options';
import { options as replaceOptions } from '../../../tools/video/replace-audio/options';
import { knownMac, mediaOffers } from '../../fixtures/engines';

const files = (
  inputs: string[],
  attachments: Record<string, string> = {},
): EngineFiles => ({ inputs, attachments });

const macos = { kind: 'macos', name: 'macOS' } as const;
const ffmpeg = { kind: 'download', name: 'FFmpeg' } as const;

describe('the choices each engine makes', () => {
  const tools: [string, Options, string, string][] = [
    ['Record Audio', recordOptions, 'format', 'MP3'],
    ['Burn In Subtitles', burnOptions, 'style', 'Box'],
    ['Replace Audio', replaceOptions, 'volume', 'Louder'],
  ];

  test('each tool’s Engine option comes first, on the media engines', () => {
    for (const [name, options] of tools) {
      const [first, setting] = Object.entries(options)[0];
      assert.equal(first, 'engine', name);
      assert.equal(setting.kind === 'engine' && setting.area, 'media', name);
    }
  });

  test('what only FFmpeg makes is greyed on macOS’s engine, saying so', () => {
    for (const [name, options, key, choice] of tools) {
      assert.equal(
        choiceUnavailable(options[key], choice, macos),
        'Not with macOS’s engine',
        name,
      );
      assert.equal(choiceUnavailable(options[key], choice, ffmpeg), null);
    }
  });

  test('every other choice is made by both', () => {
    for (const [name, options, key, only] of tools) {
      const setting = options[key];
      assert.ok(setting.kind === 'select');
      for (const choice of setting.options.filter((one) => one !== only)) {
        assert.equal(choiceUnavailable(setting, choice, macos), null, name);
      }
    }
  });

  test('a run refuses a choice its engine can’t make, in words', () => {
    const values = {
      ...defaultValues(recordOptions),
      format: 'MP3',
    } as Record<string, unknown>;
    assert.equal(
      engineChoiceProblem(recordOptions, values, macos),
      'MP3 can’t be made with macOS’s engine. Choose another Format.',
    );
    assert.equal(engineChoiceProblem(recordOptions, values, ffmpeg), null);
    // Hidden, Quality is never in question.
    values.format = 'WAV';
    assert.equal(engineChoiceProblem(recordOptions, values, macos), null);
  });

  test('the defaults run on either engine', () => {
    for (const [name, options] of tools) {
      const values = defaultValues(options) as Record<string, unknown>;
      assert.equal(engineChoiceProblem(options, values, macos), null, name);
    }
  });

  test('a page may send either engine, and nothing else', () => {
    for (const [, options] of tools) {
      for (const engine of [MACOS, 'ffmpeg', '']) {
        const values = parseValues(options, { engine }) as Record<
          string,
          unknown
        >;
        assert.equal(values.engine, engine);
      }
      const forged = parseValues(options, {
        engine: '/usr/bin/ffmpeg',
      }) as Record<string, unknown>;
      assert.equal(forged.engine, '');
    }
  });
});

describe('files macOS can’t read', () => {
  test('MP4, MOV and M4V videos with sound macOS reads', () => {
    for (const video of ['a.mp4', 'b.MOV', 'c.m4v']) {
      for (const audio of ['s.m4a', 's.mp3', 's.wav', 's.aiff', 's.flac']) {
        assert.equal(
          macosCantRead('replace-audio', files([video], { audio })),
          null,
          `${video} ${audio}`,
        );
      }
    }
  });

  test('anything else is named, with what to use instead', () => {
    assert.equal(
      macosCantRead(
        'replace-audio',
        files(['holiday.mkv'], { audio: 'a.m4a' }),
      ),
      'macOS can’t read MKV: use FFmpeg.',
    );
    assert.equal(
      macosCantRead('replace-audio', files(['a.mp4'], { audio: 'song.opus' })),
      'macOS can’t read OPUS: use FFmpeg.',
    );
    assert.equal(
      macosCantRead(
        'burn-in-subtitles',
        files(['a.mov'], { subtitleFile: 'film.ass' }),
      ),
      'macOS can’t read ASS: use FFmpeg.',
    );
    assert.equal(
      macosCantRead('record-audio', files(['Recording.webm'])),
      'macOS can’t read WEBM: use FFmpeg.',
    );
  });

  test('a name with no extension, or an odd one, isn’t repeated', () => {
    for (const name of ['clip', '.mp4', 'a.<script>', 'a.verylongext']) {
      assert.equal(
        macosCantRead('burn-in-subtitles', files([name])),
        'macOS can’t read this file: use FFmpeg.',
        name,
      );
    }
  });

  test('one file of several is enough to hold it back', () => {
    assert.match(
      macosCantRead('burn-in-subtitles', files(['a.mp4', 'b.webm'])) ?? '',
      /WEBM/,
    );
  });

  test('a second file not chosen yet, or another tool, says nothing', () => {
    assert.equal(
      macosCantRead('replace-audio', files(['a.mp4'], { audio: '' })),
      null,
    );
    assert.equal(macosCantRead('transcribe', files(['a.mkv'])), null);
    // A file option the tool doesn't have isn't asked about.
    assert.equal(
      macosCantRead('record-audio', files(['a.wav'], { other: 'x.mkv' })),
      null,
    );
  });

  test('macOS’s engine is greyed for the file, with the words why', () => {
    const offers = offersForFiles(
      'replace-audio',
      mediaOffers(knownMac),
      files(['a.mkv'], { audio: 'a.m4a' }),
    );
    const mac = offers.find((offer) => offer.id === MACOS)!;
    assert.equal(mac.ready, false);
    assert.deepEqual(mac.reason, {
      code: 'unreadable-file',
      words: 'macOS can’t read MKV: use FFmpeg.',
      action: null,
    });
    assert.equal(offerState(mac), 'Can’t read this file');
    // FFmpeg is untouched, and is what runs when none is chosen.
    assert.equal(offers.find((offer) => offer.id === 'ffmpeg')?.ready, true);
    assert.equal(resolveEngine(offers, '')?.id, 'ffmpeg');
  });

  test('main refuses macOS’s engine for it, chosen, and runs FFmpeg else', () => {
    const offers = offersForFiles(
      'burn-in-subtitles',
      mediaOffers(knownMac),
      files(['a.mp4'], { subtitleFile: 'a.ass' }),
    );
    assert.deepEqual(engineForRun('media', offers, MACOS), {
      problem: 'macOS can’t read ASS: use FFmpeg.',
    });
    const chosen = engineForRun('media', offers, '');
    assert.ok('offer' in chosen && chosen.offer.id === 'ffmpeg');
  });

  test('files it reads leave the offers as they are', () => {
    const offers = mediaOffers(knownMac);
    assert.deepEqual(
      offersForFiles('record-audio', offers, files(['Recording.wav'])),
      offers,
    );
    const chosen = engineForRun('media', offers, '');
    assert.ok('offer' in chosen && chosen.offer.id === MACOS);
  });
});

describe('Replace Audio and Burn In on macOS’s engine', () => {
  test('the new sound’s level, never above its own', () => {
    assert.equal(replaceAudioGain('Same', false), 1);
    assert.equal(replaceAudioGain('Quieter', false), 0.501);
    // Louder is FFmpeg's: here it is as it is.
    assert.equal(replaceAudioGain('Louder', false), 1);
    // 12 dB under the video's own sound, as FFmpeg mixes it.
    assert.equal(replaceAudioGain('Same', true), 0.251);
    assert.equal(replaceAudioGain('Quieter', true), 0.126);
  });

  test('the letters’ height as FFmpeg draws it', () => {
    for (const [size, share] of Object.entries(TEXT_SIZES)) {
      assert.equal(subtitleSize(size), share);
    }
    assert.equal(subtitleSize('Huge'), TEXT_SIZES.Medium);
  });
});

describe('afconvert', () => {
  test('M4A at each Quality, WAV whatever it says', () => {
    assert.deepEqual(afconvertArgs('/in.wav', '/out.m4a', 'M4A', 256_000), [
      '-f',
      'm4af',
      '-d',
      'aac',
      '-b',
      '256000',
      '-q',
      '127',
      '/in.wav',
      '/out.m4a',
    ]);
    assert.deepEqual(afconvertArgs('/in.wav', '/out.wav', 'WAV', 96_000), [
      '-f',
      'WAVE',
      '-d',
      'LEI16',
      '/in.wav',
      '/out.wav',
    ]);
  });

  test('a mono take gets half the bitrate', () => {
    assert.equal(aacBitrate(256, 2), 256_000);
    assert.equal(aacBitrate(160, 2), 160_000);
    assert.equal(aacBitrate(96, 2), 96_000);
    assert.equal(aacBitrate(256, 1), 128_000);
    assert.equal(aacBitrate(160, 1), 80_000);
    assert.equal(aacBitrate(96, 1), 48_000);
  });

  test('only whole paths, so no name is taken for an option', () => {
    assert.throws(() => afconvertArgs('-d', '/out.m4a', 'M4A', 1));
    assert.throws(() => afconvertArgs('/in.wav', 'out.m4a', 'WAV', 1));
  });

  test('M4A and WAV only: MP3 is FFmpeg’s', () => {
    assert.deepEqual([...AFCONVERT_FORMATS], ['M4A', 'WAV']);
    assert.equal(isAfconvertFormat('MP3'), false);
    assert.equal(isAfconvertFormat('M4A'), true);
    assert.deepEqual(AFCONVERT_EXTENSIONS, { M4A: 'm4a', WAV: 'wav' });
  });
});

describe('a take as WAV', () => {
  const stereo = { sampleRate: 48_000, channels: 2 };

  test('its type names its format, and only one it can be', () => {
    assert.equal(wavType(stereo), 'audio/wav;rate=48000;channels=2');
    assert.deepEqual(parseWavType(wavType(stereo)), stereo);
    assert.deepEqual(parseWavType('audio/WAV; rate=44100; channels=1'), {
      sampleRate: 44_100,
      channels: 1,
    });
    for (const bad of [
      'audio/wav',
      'audio/wav;rate=48000',
      'audio/wav;rate=48000;channels=3',
      'audio/wav;rate=4000;channels=1',
      'audio/wav;rate=999999;channels=1',
      'audio/wav;rate=48000;channels=2;rate=8000',
      'audio/wav;rate=48000.5;channels=2',
      'audio/wav;rate=48000;channels=2;x=1',
      'audio/webm;rate=48000;channels=2',
    ]) {
      assert.equal(parseWavType(bad), null, bad);
    }
  });

  test('its header reads back, whatever lengths it holds', () => {
    const header = wavHeader(stereo, 192_000);
    assert.equal(header.byteLength, WAV_HEADER_BYTES);
    const view = new DataView(header.buffer);
    assert.equal(view.getUint32(4, true), 36 + 192_000);
    assert.equal(view.getUint32(40, true), 192_000);
    assert.equal(view.getUint32(28, true), 192_000);
    assert.deepEqual(wavFormatOf(header), stereo);
    assert.deepEqual(wavFormatOf(wavHeader(stereo)), stereo);
  });

  test('a header this app didn’t write is left alone', () => {
    assert.equal(wavFormatOf(new Uint8Array(44)), null);
    assert.equal(wavFormatOf(wavHeader(stereo).subarray(0, 40)), null);
    const float = wavHeader(stereo);
    new DataView(float.buffer).setUint16(20, 3, true);
    assert.equal(wavFormatOf(float), null);
  });

  test('its samples are whole blocks, a cut-off one dropped', () => {
    assert.equal(wavDataBytes(stereo, 44), 0);
    assert.equal(wavDataBytes(stereo, 10), 0);
    assert.equal(wavDataBytes(stereo, 44 + 4003), 4000);
    assert.equal(wavDataBytes({ ...stereo, channels: 1 }, 44 + 4003), 4002);
    assert.ok(wavDataBytes(stereo, 2 ** 33) <= MAX_WAV_DATA_BYTES);
  });

  test('samples become 16-bit, channels in turn, held at full scale', () => {
    const left = new Float32Array([0, 1, -1, 2, Number.NaN]);
    const right = new Float32Array([0.5, -0.5, -2, 0, 0]);
    const bytes = pcm16([left, right]);
    const view = new DataView(bytes.buffer);
    const read = Array.from({ length: 10 }, (_, i) =>
      view.getInt16(i * 2, true),
    );
    assert.deepEqual(
      read,
      [0, 16384, 32767, -16384, -32768, -32768, 32767, 0, 0, 0],
    );
    assert.equal(pcm16([]).byteLength, 0);
  });
});
