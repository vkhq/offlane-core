// SPDX-License-Identifier: GPL-3.0-or-later
// Whisper, the downloaded engine for speech: the languages each model
// hears, reading what `whisper-cli` prints and writes, the runner that
// starts it (on a fake `whisper-cli`), and Transcribe and Burn In
// Subtitles run end to end on it, with FFmpeg where it is here.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { EngineError, Engines, setEngines } from '../../src/engines';
import { Whisper, whisperTimeoutMs } from '../../src/engines/whisper';
import type { HelperRun } from '../../src/helper/run';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import {
  type EngineOffer,
  MACOS,
  engineDefinition,
  firstEngine,
  languageChoices,
} from '../../shared/engines';
import type { Capabilities, HelperWord } from '../../shared/helper/protocol';
import {
  type MacState,
  languageLabel,
  macChoices,
} from '../../shared/helper/reasons';
import { cantRun } from '../../shared/launcher/cantRun';
import type { Segment } from '../../shared/text/subtitles';
import { parseCues } from '../../shared/textResult';
import {
  type ToolJob,
  fitLanguage,
  macChoiceProblem,
  onEngines,
} from '../../shared/tools';
import {
  WHISPER_AUTOMATIC,
  WHISPER_LANGUAGES,
  WHISPER_V3_LANGUAGES,
  appCode,
  readWhisperJson,
  readWhisperLine,
  whisperArgs,
  whisperCode,
} from '../../shared/whisper';
import transcribeHandler from '../../tools/text/transcribe/handler';
import { options as transcribeOptions } from '../../tools/text/transcribe/options';
import burnHandler from '../../tools/video/burn-in-subtitles/handler';
import { options as burnOptions } from '../../tools/video/burn-in-subtitles/options';
import { clip, ffmpeg, ffprobe, noFfmpeg, tone } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

const fake = path.resolve(__dirname, '../fakes/whisper-cli.mjs');
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * A whisper.cpp "installed" in a fresh folder: a `whisper-cli` that runs
 * the fake in `mode` (the runner gives it no environment of the test's,
 * so its choices are written into it), and a model of a few bytes. Its
 * runs are logged, one JSON line each.
 */
function installed(mode = 'ok', env: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'whisper-test-')));
  const log = path.join(dir, 'runs.log');
  const program = path.join(dir, 'whisper-cli');
  const exports = Object.entries({
    FAKE_WHISPER: mode,
    FAKE_WHISPER_LOG: log,
    ...env,
  })
    .map(([name, value]) => `export ${name}=${quote(value)}`)
    .join('\n');
  writeFileSync(
    program,
    `#!/bin/sh\n${exports}\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`,
  );
  chmodSync(program, 0o755);
  const model = path.join(dir, 'model.bin');
  writeFileSync(model, 'a model of a few bytes');
  const asked: [string, string][] = [];
  const file = async (id: string, relative: string) => {
    asked.push([id, relative]);
    return id === 'whisper-cpp' ? program : model;
  };
  const runs = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                args: string[];
                started: number;
                ended: number;
              },
          )
      : [];
  return { dir, program, model, file, asked, runs };
}

/** A folder for runs' own JSON, to see nothing is left in it. */
const runFolder = () =>
  realpathSync(mkdtempSync(path.join(tmpdir(), 'whisper-runs-')));

/** A sound file to give it: the fake only checks it is there. */
function sound() {
  const file = path.join(freshDir('whisper-sound'), 'sound.wav');
  writeFileSync(file, 'RIFF');
  return file;
}

describe('the languages Whisper hears', () => {
  test('every model hears 99 languages; Large v3 Turbo Cantonese too', () => {
    assert.equal(WHISPER_LANGUAGES.length, 99);
    assert.equal(new Set(WHISPER_LANGUAGES).size, 99);
    assert.ok(!WHISPER_LANGUAGES.includes('yue'));
    assert.ok(WHISPER_V3_LANGUAGES.includes('yue'));
    for (const id of ['whisper-base', 'whisper-small']) {
      assert.equal(
        engineDefinition('speech', id)?.languages,
        WHISPER_LANGUAGES,
        id,
      );
      assert.equal(
        engineDefinition('speech', id)?.automatic,
        WHISPER_AUTOMATIC,
      );
    }
    assert.equal(
      engineDefinition('speech', 'whisper-large-v3-turbo')?.languages,
      WHISPER_V3_LANGUAGES,
    );
    assert.equal(engineDefinition('speech', MACOS)?.languages, undefined);
  });

  test('a language becomes Whisper’s code: regions dropped, Javanese as it says it', () => {
    assert.equal(whisperCode('', WHISPER_LANGUAGES), 'auto');
    assert.equal(whisperCode('fr', WHISPER_LANGUAGES), 'fr');
    assert.equal(whisperCode('fr-CA', WHISPER_LANGUAGES), 'fr');
    assert.equal(whisperCode('en_GB', WHISPER_LANGUAGES), 'en');
    assert.equal(whisperCode('jv', WHISPER_LANGUAGES), 'jw');
    assert.equal(whisperCode('haw', WHISPER_LANGUAGES), 'haw');
    // Cantonese where the model has it, else Chinese.
    assert.equal(whisperCode('zh-HK', WHISPER_V3_LANGUAGES), 'yue');
    assert.equal(whisperCode('yue', WHISPER_V3_LANGUAGES), 'yue');
    assert.equal(whisperCode('zh-HK', WHISPER_LANGUAGES), 'zh');
    assert.equal(whisperCode('zh-CN', WHISPER_V3_LANGUAGES), 'zh');
    assert.equal(appCode('jw'), 'jv');
    assert.equal(appCode('fr'), 'fr');
    assert.equal(appCode('auto!'), null);
    assert.equal(appCode(3), null);
  });

  test('every one has a name, even where the pages’ language data has none', () => {
    for (const code of WHISPER_V3_LANGUAGES) {
      assert.match(languageLabel(code), /^\p{Lu}/u, code);
    }
    assert.equal(languageLabel('ba'), 'Bashkir');
    assert.equal(languageLabel('bo'), 'Tibetan');
  });

  test('anything else is no language, never passed on', () => {
    for (const value of [
      'xx',
      'klingon',
      '--model',
      '-l',
      'en; rm -rf',
      'en\nfr',
      '../en',
      'auto',
      'e',
    ]) {
      assert.equal(whisperCode(value, WHISPER_V3_LANGUAGES), null, value);
    }
  });

  test('the arguments: the sound last, after its switch, JSON and progress asked for', () => {
    const args = whisperArgs({
      model: '/m/ggml-small.bin',
      audio: '/run/-sound.wav',
      language: 'auto',
      out: '/tmp/x/heard',
    });
    assert.deepEqual(args.slice(-2), ['--file', '/run/-sound.wav']);
    assert.equal(args[args.indexOf('--model') + 1], '/m/ggml-small.bin');
    assert.equal(args[args.indexOf('--language') + 1], 'auto');
    assert.equal(args[args.indexOf('--output-file') + 1], '/tmp/x/heard');
    assert.ok(args.includes('--output-json'));
    assert.ok(args.includes('--print-progress'));
  });
});

describe('what whisper-cli prints and writes', () => {
  test('a line heard, its progress, and nothing else', () => {
    assert.deepEqual(
      readWhisperLine('[00:00:01.000 --> 00:00:02.500]   Hello there.'),
      {
        type: 'segment',
        segment: { start: 1, end: 2.5, text: 'Hello there.' },
      },
    );
    assert.deepEqual(
      readWhisperLine('[01:02:03,456 --> 01:02:04,000]  Later.'),
      {
        type: 'segment',
        segment: { start: 3723.456, end: 3724, text: 'Later.' },
      },
    );
    assert.deepEqual(
      readWhisperLine('whisper_print_progress_callback: progress =  40%'),
      { type: 'progress', fraction: 0.4 },
    );
    for (const line of [
      '',
      'whisper_init_from_file: loading model',
      '[00:00:00.000 --> 00:00:02.000]   [BLANK_AUDIO]',
      '[00:00:00.000 --> 00:00:02.000]   ',
      '[99:99:99.999 --> 00:00:01.000] Not a time',
      '[nonsense --> lines]',
      'progress = 400%',
      `[00:00:00.000 --> 00:00:02.000] ${'x'.repeat(70_000)}`,
    ]) {
      assert.equal(readWhisperLine(line), null, line.slice(0, 60));
    }
  });

  test('control characters never reach the words, and an end never before its start', () => {
    assert.deepEqual(
      readWhisperLine(
        '[00:00:05.000 --> 00:00:04.000]  One\u0007 two\u001b[31m',
      ),
      { type: 'segment', segment: { start: 5, end: 5, text: 'One two[31m' } },
    );
  });

  test('its JSON: lines by their offsets, the language heard', () => {
    const json = readWhisperJson(
      JSON.stringify({
        result: { language: 'jw' },
        transcription: [
          { offsets: { from: 0, to: 1500 }, text: ' Hello.' },
          { offsets: { from: '0', to: 1 }, text: 'Not timed.' },
          { offsets: { from: 2000, to: 3000 }, text: 42 },
          { offsets: { from: 3000, to: 4000 }, text: ' [BLANK_AUDIO]' },
          null,
          { offsets: { from: 4000, to: 5000 }, text: ' Bye.' },
        ],
      }),
    );
    assert.deepEqual(json, {
      language: 'jv',
      segments: [
        { start: 0, end: 1.5, text: 'Hello.' },
        { start: 4, end: 5, text: 'Bye.' },
      ],
    });
    assert.equal(readWhisperJson('{ not json'), null);
    assert.equal(readWhisperJson('[]'), null);
    assert.equal(readWhisperJson('{"transcription": {}}'), null);
    assert.deepEqual(readWhisperJson('{"transcription": []}'), {
      language: null,
      segments: [],
    });
  });

  test('how long a run may take: the model’s loading, then three times the sound', () => {
    assert.equal(whisperTimeoutMs(60), 120_000 + 180_000);
    assert.equal(whisperTimeoutMs(undefined), whisperTimeoutMs(-1));
    assert.ok(whisperTimeoutMs(10 * 3600) <= 3 * 3600_000);
  });
});

describe('the Language option on Whisper', () => {
  const mac: MacState = {
    status: 'known',
    capabilities: {
      macos: '26.4',
      text: { available: true, languages: [] },
      subject: { available: true },
      speech: {
        available: true,
        languages: ['en-US', 'fr-FR'],
        installed: ['en-US'],
      },
      translation: { available: true, languages: [] },
      model: { availability: 'available', contextSize: 4096 },
    },
  };
  // As its offer has it once downloaded: the languages it works in.
  const whisper = {
    id: 'whisper-small',
    area: 'speech' as const,
    languages: WHISPER_LANGUAGES,
  };
  const macos = { id: MACOS, area: 'speech' as const };

  test('lists Whisper’s languages with Automatic; on macOS, the Mac’s', () => {
    const choices = macChoices(mac);
    assert.deepEqual(languageChoices('speech-languages', choices, whisper), {
      list: WHISPER_LANGUAGES,
      automatic: WHISPER_AUTOMATIC,
    });
    assert.deepEqual(languageChoices('speech-languages', choices, macos), {
      list: ['en-US', 'fr-FR'],
    });
    // An engine of other work changes nothing.
    assert.deepEqual(
      languageChoices('speech-languages', choices, {
        id: 'ffmpeg',
        area: 'media',
      }),
      { list: ['en-US', 'fr-FR'] },
    );
    // Before the Mac is known, Whisper's own list is there all the same.
    assert.equal(
      languageChoices('speech-languages', {}, whisper).list,
      WHISPER_LANGUAGES,
    );
  });

  test('a run on Whisper takes Automatic, its languages, and the Mac’s with their region', () => {
    const choices = macChoices(mac);
    const check = (language: string) => {
      const seen = onEngines(
        transcribeOptions,
        choices,
        { engine: 'whisper-small', language },
        () => whisper,
      );
      return {
        problem: macChoiceProblem(seen.options, seen.raw, seen.choices),
        sent: (seen.raw as { language: string }).language,
      };
    };
    assert.deepEqual(check(''), { problem: null, sent: '' });
    assert.deepEqual(check('sw'), { problem: null, sent: 'sw' });
    assert.deepEqual(check('fr-FR'), { problem: null, sent: 'fr' });
    assert.match(check('yue').problem ?? '', /can’t work in that language/);
    assert.match(check('xx').problem ?? '', /can’t work in that language/);
    // On macOS, none of that: '' must be chosen, Swahili isn't the Mac's.
    const onMac = (language: string) => {
      const seen = onEngines(
        transcribeOptions,
        choices,
        { language },
        () => macos,
      );
      return macChoiceProblem(seen.options, seen.raw, seen.choices);
    };
    assert.match(onMac('') ?? '', /can’t work in that language/);
    assert.match(onMac('sw') ?? '', /can’t work in that language/);
    assert.equal(onMac('fr-FR'), null);
  });

  test('a language is kept across engines where it can be', () => {
    assert.equal(fitLanguage(WHISPER_LANGUAGES, 'fr-FR'), 'fr');
    assert.equal(fitLanguage(WHISPER_LANGUAGES, 'fr'), 'fr');
    assert.equal(fitLanguage(['en-US', 'fr-FR'], 'fr'), 'fr');
    assert.equal(fitLanguage(WHISPER_LANGUAGES, 'xx-YY'), 'xx-YY');
  });

  test('the launcher never holds back a language Whisper hears', () => {
    const offer: EngineOffer = {
      id: 'whisper-small',
      kind: 'download',
      area: 'speech',
      name: 'Whisper Small',
      ready: true,
      reason: null,
      download: null,
      onDisk: 1,
    };
    // French is still to download from Apple, which Whisper doesn't need.
    assert.equal(
      cantRun({
        options: transcribeOptions,
        offers: [offer],
        macReason: null,
        values: { engine: 'whisper-small', language: 'fr-FR' },
        mac,
      }),
      null,
    );
    // Burn In's speech heard by Whisper: nothing held back either; by
    // macOS, French is.
    const burn = (speech: Pick<EngineOffer, 'kind'>) =>
      cantRun({
        options: burnOptions,
        offers: [{ ...offer, id: MACOS, kind: 'macos', area: 'media' }],
        macReason: null,
        values: {
          engine: MACOS,
          subtitles: 'Transcribe',
          language: 'fr-FR',
        },
        mac,
        speech,
      });
    assert.equal(burn({ kind: 'download' }), null);
    assert.match(burn({ kind: 'macos' })?.words ?? '', /French/);
  });
});

describe('the Whisper runner', () => {
  test('only the Whisper models are run by it', () => {
    const whisper = new Whisper({ file: async () => null });
    for (const id of [
      'whisper-base',
      'whisper-small',
      'whisper-large-v3-turbo',
    ]) {
      assert.ok(whisper.runner(id), id);
    }
    for (const id of [MACOS, 'tesseract', 'qwen3.5-4b', 'nonsense']) {
      assert.equal(whisper.runner(id), null, id);
    }
  });

  test('every language it hears is on this Mac already; others can’t be', async () => {
    const run = new Whisper({ file: async () => null }).runner('whisper-base')!;
    const status = (language: string) =>
      run('speech-language', { language, install: false });
    assert.deepEqual(await status('fr-FR'), { status: 'installed' });
    assert.deepEqual(await status(''), { status: 'installed' });
    assert.deepEqual(await status('yue'), { status: 'unsupported' });
    assert.deepEqual(await status('--model'), { status: 'unsupported' });
  });

  test('hears each line as it is printed, with its progress; leaves nothing', async () => {
    const fakeInstall = installed();
    const folder = runFolder();
    const run = new Whisper({
      file: fakeInstall.file,
      tmpdir: () => folder,
    }).runner('whisper-small')!;
    const segments: Segment[] = [];
    const progress: (number | null)[] = [];
    const result = await run(
      'transcribe',
      { audio: sound(), language: '' },
      {
        inputSeconds: 6,
        onSegment: (one) => segments.push(one),
        onProgress: (one) => progress.push(one),
      },
    );
    assert.deepEqual(segments, [
      { start: 0, end: 1.5, text: 'Hello.' },
      { start: 2, end: 3.5, text: 'This is a test.' },
      { start: 4, end: 5.5, text: 'Goodbye.' },
    ]);
    assert.deepEqual(result, { language: 'en', seconds: 6 });
    // Not known while the model loads; then rising, to the end.
    assert.equal(progress[0], null);
    assert.equal(progress.at(-1), 1);
    const known = progress.filter((one) => one !== null);
    assert.deepEqual(
      known,
      [...known].sort((a, b) => a - b),
    );
    assert.ok(known.includes(0.33));
    // Its program and model were asked for by their published names.
    assert.deepEqual(fakeInstall.asked, [
      ['whisper-cpp', 'bin/whisper-cli'],
      ['whisper-small', 'ggml-small.bin'],
    ]);
    const [one] = fakeInstall.runs();
    assert.equal(one.args[one.args.indexOf('--language') + 1], 'auto');
    assert.equal(one.args[one.args.indexOf('--model') + 1], fakeInstall.model);
    assert.deepEqual(readdirSync(folder), []);
  });

  test('a language chosen is the one it is told; Large v3 Turbo’s model is its own', async () => {
    const fakeInstall = installed();
    const run = new Whisper({
      file: fakeInstall.file,
      tmpdir: runFolder,
    }).runner('whisper-large-v3-turbo')!;
    const result = await run('transcribe', {
      audio: sound(),
      language: 'zh-HK',
    });
    assert.equal(result.language, 'yue');
    const [one] = fakeInstall.runs();
    assert.equal(one.args[one.args.indexOf('--language') + 1], 'yue');
    assert.deepEqual(fakeInstall.asked[1], [
      'whisper-large-v3-turbo',
      'ggml-large-v3-turbo-q5_0.bin',
    ]);
  });

  test('where it prints none it heard, its JSON’s lines are the transcript', async () => {
    const fakeInstall = installed('json-only');
    const run = new Whisper({
      file: fakeInstall.file,
      tmpdir: runFolder,
    }).runner('whisper-base')!;
    const segments: Segment[] = [];
    await run(
      'transcribe',
      { audio: sound(), language: 'en' },
      { onSegment: (one) => segments.push(one) },
    );
    assert.deepEqual(
      segments.map((one) => one.text),
      ['Hello.', 'This is a test.', 'Goodbye.'],
    );
  });

  test('words with times, where asked for, lined up and handed over at the end', async () => {
    const fakeInstall = installed();
    const folder = runFolder();
    const run = new Whisper({
      file: fakeInstall.file,
      tmpdir: () => folder,
    }).runner('whisper-base')!;
    const segments: Segment[] = [];
    const words: HelperWord[][] = [];
    await run(
      'transcribe',
      { audio: sound(), language: 'en', words: true },
      {
        onSegment: (one) => segments.push(one),
        onWords: (some) => words.push(some),
      },
    );
    // The lines still come as they are heard.
    assert.equal(segments.length, 3);
    assert.equal(words.length, 1);
    assert.deepEqual(
      words[0].map((one) => [one.text, one.start, one.end]),
      [
        ['Hello.', 0, 1.5],
        ['This', 2, 2.38],
        ['is', 2.38, 2.75],
        ['a', 2.75, 3.13],
        ['test.', 3.13, 3.5],
        ['Goodbye.', 4, 5.5],
      ],
    );
    const [one] = fakeInstall.runs();
    assert.equal(one.args[one.args.indexOf('--dtw') + 1], 'base');
    assert.ok(one.args.includes('--no-flash-attn'));
    assert.ok(one.args.includes('--output-json-full'));
    assert.deepEqual(readdirSync(folder), []);

    // Not asked for: neither lined up nor handed over.
    const plain = installed();
    let told = false;
    await new Whisper({ file: plain.file, tmpdir: runFolder }).runner(
      'whisper-base',
    )!(
      'transcribe',
      { audio: sound(), language: 'en' },
      { onWords: () => (told = true) },
    );
    assert.equal(told, false);
    const [plainRun] = plain.runs();
    assert.ok(!plainRun.args.includes('--dtw'));
    assert.ok(plainRun.args.includes('--output-json'));
  });

  test('silence is no lines; nonsense is no transcript, said in words', async () => {
    const quiet = installed('silence');
    const segments: Segment[] = [];
    await new Whisper({ file: quiet.file, tmpdir: runFolder }).runner(
      'whisper-base',
    )!(
      'transcribe',
      { audio: sound(), language: 'en' },
      {
        onSegment: (one) => segments.push(one),
      },
    );
    assert.deepEqual(segments, []);

    const garbage = installed('garbage');
    const folder = runFolder();
    await assert.rejects(
      new Whisper({ file: garbage.file, tmpdir: () => folder }).runner(
        'whisper-base',
      )!('transcribe', { audio: sound(), language: 'en' }),
      (error: unknown) =>
        error instanceof EngineError &&
        error.message.startsWith('Whisper Base couldn’t transcribe this file.'),
    );
    assert.deepEqual(readdirSync(folder), []);
  });

  test('a failure, a missing part and a forged request are said in words', async () => {
    const failing = installed('fail');
    const folder = runFolder();
    const run = new Whisper({
      file: failing.file,
      tmpdir: () => folder,
    }).runner('whisper-small')!;
    await assert.rejects(
      run('transcribe', { audio: sound(), language: 'en' }),
      /^EngineError: Whisper Small couldn’t transcribe this file\. Try again, or choose another engine under Engine\.$/,
    );
    assert.deepEqual(readdirSync(folder), []);

    const missing = new Whisper({ file: async () => null }).runner(
      'whisper-small',
    )!;
    await assert.rejects(
      missing('transcribe', { audio: sound(), language: 'en' }),
      /isn’t downloaded, or its files have changed\. Download it again in Settings › Engines\./,
    );
    // A program that isn't there at all.
    const gone = new Whisper({
      file: async (id) =>
        id === 'whisper-cpp' ? '/nowhere/whisper-cli' : sound(),
      tmpdir: runFolder,
    }).runner('whisper-small')!;
    await assert.rejects(
      gone('transcribe', { audio: sound(), language: 'en' }),
      /Whisper Small isn’t downloaded\./,
    );
    // A language it doesn't hear, or a sound named oddly, never starts it.
    const fakeInstall = installed();
    const forged = new Whisper({
      file: fakeInstall.file,
      tmpdir: runFolder,
    }).runner('whisper-small')!;
    await assert.rejects(
      forged('transcribe', { audio: sound(), language: '--model' }),
      /can’t hear that language/,
    );
    await assert.rejects(
      forged('transcribe', { audio: 'sound.wav', language: 'en' }),
      /couldn’t read the sound/,
    );
    await assert.rejects(
      forged('translate', { from: null, to: 'fr', texts: [] }),
      /can’t do that here/,
    );
    assert.deepEqual(fakeInstall.runs(), []);
  });

  test('cancelled, or too long: stopped, even if it won’t stop when asked', async () => {
    const hanging = installed('hang');
    const folder = runFolder();
    const whisper = new Whisper({
      file: hanging.file,
      tmpdir: () => folder,
      graceMs: 100,
    });
    const controller = new AbortController();
    const running = whisper.runner('whisper-small')!(
      'transcribe',
      { audio: sound(), language: 'en' },
      {
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(running, /^EngineError: Cancelled\.$/);
    assert.deepEqual(readdirSync(folder), []);

    const slow = new Whisper({
      file: hanging.file,
      tmpdir: () => folder,
      graceMs: 100,
      timeoutMs: 300,
    });
    await assert.rejects(
      slow.runner('whisper-small')!('transcribe', {
        audio: sound(),
        language: 'en',
      }),
      /Whisper Small took too long/,
    );
    assert.deepEqual(readdirSync(folder), []);
  });

  test('one runs at a time; one cancelled while it waits never starts', async () => {
    const fakeInstall = installed('slow', { FAKE_WHISPER_STEP_MS: '20' });
    const whisper = new Whisper({ file: fakeInstall.file, tmpdir: runFolder });
    const run = whisper.runner('whisper-small')!;
    const other = whisper.runner('whisper-base')!;
    const controller = new AbortController();
    const waiting = other(
      'transcribe',
      { audio: sound(), language: 'en' },
      { signal: controller.signal },
    );
    const results = Promise.all([
      run('transcribe', { audio: sound(), language: 'en' }),
      run('transcribe', { audio: sound(), language: 'fr' }),
    ]);
    // The first is running; the one behind it is let go.
    controller.abort();
    await assert.rejects(waiting, /Cancelled/);
    await results;
    const runs = fakeInstall.runs();
    assert.equal(runs.length, 2);
    const [a, b] = runs.sort((x, y) => x.started - y.started);
    assert.ok(a.ended <= b.started, 'they overlapped');
  });
});

describe('Engines, with Whisper downloaded', () => {
  const oldMac: MacState = {
    status: 'known',
    capabilities: {
      macos: '15.5',
      text: { available: true, languages: [] },
      subject: { available: true },
      speech: { available: false, languages: [], installed: [] },
      translation: { available: false, languages: [] },
      model: { availability: 'unsupported-os', contextSize: null },
    },
  };

  test('its requests go to Whisper; macOS’s to the helper; one not there is refused', async () => {
    const helperAsked: string[] = [];
    const engines = new Engines({
      tools: [{ id: 'transcribe', name: 'Transcribe', area: 'speech' }],
      mac: () => oldMac,
      run: (async (command: string) => {
        helperAsked.push(command);
        return { status: 'downloadable' };
      }) as HelperRun,
      installed: (id) =>
        ['whisper-cpp', 'whisper-small'].includes(id) ? 1000 : null,
      downloaded: (id) => new Whisper({ file: async () => null }).runner(id),
    });
    assert.deepEqual(
      await engines.run('speech', 'whisper-small', {
        command: 'speech-language',
        input: { language: 'sw', install: false },
      }),
      { status: 'installed' },
    );
    await engines.run('speech', MACOS, {
      command: 'speech-language',
      input: { language: 'sw', install: false },
    });
    assert.deepEqual(helperAsked, ['speech-language']);
    // On a Mac that can't hear speech, the one downloaded comes first.
    assert.equal(
      engines.first('speech', 'Burn In Subtitles')?.id,
      'whisper-small',
    );
    assert.equal(
      firstEngine(engines.offersFor('transcribe'))?.id,
      'whisper-small',
    );
    const none = new Engines({
      tools: [],
      mac: () => oldMac,
      run: engines.run as never,
    });
    await assert.rejects(
      none.run('speech', 'whisper-small', {
        command: 'speech-language',
        input: { language: 'sw', install: false },
      }),
      /Whisper Small isn’t downloaded yet/,
    );
  });
});

describe(
  'Transcribe and Burn In Subtitles on Whisper, run',
  { skip: noFfmpeg ?? false },
  () => {
    const oldMac: MacState = {
      status: 'known',
      capabilities: {
        macos: '15.5',
        text: { available: true, languages: [] },
        subject: { available: true },
        speech: { available: false, languages: [], installed: [] },
        translation: { available: false, languages: [] },
        model: { availability: 'unsupported-os', contextSize: null },
      } satisfies Capabilities,
    };
    const fakeInstall = installed();
    const whisper = new Whisper({ file: fakeInstall.file, tmpdir: runFolder });
    const helperAsked: string[] = [];
    const engines = new Engines({
      tools: [
        { id: 'transcribe', name: 'Transcribe', area: 'speech' },
        { id: 'burn-in-subtitles', name: 'Burn In Subtitles', area: 'media' },
      ],
      mac: () => oldMac,
      // macOS's speech can't run on this Mac; nothing should reach it.
      run: (async (command: string) => {
        helperAsked.push(command);
        throw new Error('macOS was asked');
      }) as HelperRun,
      installed: (id) =>
        ['whisper-cpp', 'whisper-small'].includes(id) ? 1000 : null,
      toolkit: () => ({ installed: 0, offered: null }),
      downloaded: (id) => whisper.runner(id),
    });
    setEngines(engines);
    after(() => setEngines(null));

    function queueFor(toolId: string, handler: unknown) {
      const out = freshDir('on-whisper');
      const queue = new ToolQueue({
        handlers: new Map([[toolId, handler as ToolHandler]]),
        getFfmpeg: () => ({
          dir: path.dirname(ffmpeg!),
          ffmpeg: ffmpeg!,
          ffprobe: ffprobe!,
          variant: 'lgpl',
          version: null,
        }),
        getOutputDir: () => out,
        macChoices: () => macChoices(oldMac),
        engineOffers: (id) => engines.offersFor(id),
        areaEngine: (_id, area) => engines.first(area, 'Burn In Subtitles'),
      });
      return { queue, out };
    }

    function ended(queue: ToolQueue, id: string) {
      return new Promise<ToolJob>((resolve) => {
        const look = () => {
          const job = queue.list().find((one) => one.id === id)!;
          if (['done', 'failed', 'cancelled'].includes(job.status)) {
            queue.off('job-updated', look);
            resolve(job);
          }
        };
        queue.on('job-updated', look);
        look();
      });
    }

    test('Transcribe on Whisper Small, Automatic: the same lines as macOS’s engine gives', async () => {
      const { queue, out } = queueFor('transcribe', transcribeHandler);
      const partials: string[] = [];
      queue.on(
        'job-updated',
        (one) => one.partial && partials.push(one.partial),
      );
      const [job] = queue.run('transcribe', {
        files: [tone(6)],
        links: [],
        values: { engine: 'whisper-small', language: '', format: 'SRT' },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      const [file] = queue.outputsOf(job.id);
      assert.deepEqual(readdirSync(out), [path.basename(file)]);
      assert.deepEqual(
        parseCues(readFileSync(file, 'utf8')).map((cue) => [
          cue.start,
          cue.end,
          cue.text,
        ]),
        [
          [0, 1.5, 'Hello.'],
          [2, 3.5, 'This is a test.'],
          [4, 5.5, 'Goodbye.'],
        ],
      );
      assert.ok(partials.some((text) => text.startsWith('Hello.')));
      assert.deepEqual(helperAsked, []);
    });

    test('a language from the launcher with its region is heard as Whisper names it', async () => {
      const before = fakeInstall.runs().length;
      const { queue } = queueFor('transcribe', transcribeHandler);
      const [job] = queue.run('transcribe', {
        files: [tone(2)],
        links: [],
        values: { engine: 'whisper-small', language: 'fr-FR', format: 'SRT' },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      const [one] = fakeInstall.runs().slice(before);
      assert.equal(one.args[one.args.indexOf('--language') + 1], 'fr');
    });

    test('a language Whisper doesn’t hear is refused at the start', () => {
      const { queue } = queueFor('transcribe', transcribeHandler);
      assert.throws(
        () =>
          queue.run('transcribe', {
            files: [tone(2)],
            links: [],
            values: { engine: 'whisper-small', language: 'xx', format: 'SRT' },
          }),
        /can’t work in that language/,
      );
    });

    test('Burn In’s Transcribe hears on Whisper where macOS can’t', async () => {
      const { queue, out } = queueFor('burn-in-subtitles', burnHandler);
      const before = fakeInstall.runs().length;
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 6 })],
        links: [],
        values: {
          engine: 'ffmpeg',
          subtitles: 'Transcribe',
          language: '',
          textSize: 'Large',
          style: 'Outline',
        },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(readdirSync(out), ['clip-subtitled.mp4']);
      assert.equal(fakeInstall.runs().length, before + 1);
      assert.deepEqual(helperAsked, []);
    });
  },
);
