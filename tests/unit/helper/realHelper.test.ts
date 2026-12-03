// The helper itself, as the app runs it: only on a Mac, and only where it
// has been built (scripts/build-helper.sh). Elsewhere these tests are
// skipped, saying why.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { HelperError, HelperRunner } from '../../../main/helper/run';
import { checkCapabilities } from '../../../shared/helper/checks';

const binary = path.resolve(
  __dirname,
  '../../../main/helper/bin/offlane-helper',
);
const skip =
  process.platform !== 'darwin'
    ? 'the helper runs only on macOS'
    : !existsSync(binary)
      ? 'the helper isn’t built here'
      : false;

describe('the Mac helper', { skip }, () => {
  const runner = new HelperRunner({ program: () => ({ file: binary }) });

  test('says what this Mac can do, in a shape main accepts', async () => {
    const answer = await runner.run('capabilities', {}, {});
    const checked = checkCapabilities(answer);
    assert.ok(checked);
    assert.match(checked.macos, /^\d+\.\d+\.\d+$/);
    // Vision's text recognition is on every Mac the app runs on.
    assert.equal(checked.text.available, true);
    assert.ok(checked.text.languages.includes('en-US'));
  });

  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'helper-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('reads the words in a picture, and where they are', async () => {
    const picture = path.join(dir, 'words.png');
    await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200">' +
          '<rect width="800" height="200" fill="white"/>' +
          '<text x="40" y="120" font-family="Helvetica" font-size="72">Offline 2026</text>' +
          '</svg>',
      ),
    )
      .png()
      .toFile(picture);
    const { pages } = await runner.run(
      'recognize-text',
      { images: [picture], languages: 'auto' },
      {},
    );
    assert.equal(pages.length, 1);
    const words = pages[0].lines.map(({ text }) => text).join(' ');
    assert.match(words, /Offline\s*2026/);
    const [x, y, width, height] = pages[0].lines[0].box;
    // Near where it was drawn: left, in the middle band, from the top left.
    assert.ok(x < 0.2 && y > 0.2 && y < 0.7, `${x}, ${y}`);
    assert.ok(width > 0.3 && height > 0.1);
  });

  test('a picture it can’t open is said in words', async () => {
    await assert.rejects(
      runner.run(
        'recognize-text',
        { images: [path.join(dir, 'gone.png')], languages: 'auto' },
        {},
      ),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'unreadable',
    );
  });

  const eagle = '/Library/User Pictures/Animals/Eagle.heic';
  test(
    'cuts the subject out of a photo, on a clear background',
    { skip: existsSync(eagle) ? false : 'no sample photo on this Mac' },
    async () => {
      const out = path.join(dir, 'eagle.png');
      const made = await runner.run(
        'lift-subject',
        { image: eagle, out, crop: false },
        {},
      );
      assert.equal(made.subjects, 1);
      const meta = await sharp(out).metadata();
      assert.equal(meta.hasAlpha, true);
      assert.equal(meta.width, made.width);
      // A corner is background: clear.
      const { data } = await sharp(out)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .raw()
        .toBuffer({ resolveWithObject: true });
      assert.equal(data[3], 0);
    },
  );

  // The media commands need clips to work on, made with this checkout's
  // FFmpeg and macOS's own H.264 encoder.
  const ffmpeg = path.resolve(
    __dirname,
    '../../../../vendor/mac-arm64/bin/ffmpeg',
  );
  const ffprobe = path.resolve(
    __dirname,
    '../../../../vendor/mac-arm64/bin/ffprobe',
  );
  const noClips = existsSync(ffmpeg)
    ? false
    : 'no FFmpeg in vendor/ to make clips';
  const make = (...args: string[]) =>
    assert.equal(
      spawnSync(ffmpeg, ['-y', '-loglevel', 'error', ...args]).status,
      0,
      args.join(' '),
    );
  const streams = (file: string) =>
    spawnSync(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,duration',
        '-of',
        'json',
        file,
      ],
      { encoding: 'utf8' },
    ).stdout;
  const durations = (file: string) =>
    Object.fromEntries(
      (
        JSON.parse(streams(file)) as {
          streams: { codec_type: string; duration: string }[];
        }
      ).streams.map((one) => [one.codec_type, Number(one.duration)]),
    );
  const clip = () => {
    const video = path.join(dir, 'clip.mp4');
    if (!existsSync(video)) {
      make(
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=640x360:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=f=440',
        '-t',
        '6',
        '-c:v',
        'h264_videotoolbox',
        '-b:v',
        '2M',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        video,
      );
    }
    return video;
  };

  test(
    'puts a short sound on a video, with silence to its end',
    { skip: noClips },
    async () => {
      const song = path.join(dir, 'song.m4a');
      make('-f', 'lavfi', '-i', 'sine=f=1000', '-t', '3', '-c:a', 'aac', song);
      for (const loop of [false, true]) {
        const out = path.join(dir, `new-audio-${loop}.mp4`);
        const made = await runner.run(
          'replace-audio',
          {
            video: clip(),
            audio: song,
            out,
            loop,
            keepOriginal: false,
            gain: 1,
          },
          {},
        );
        assert.ok(Math.abs(made.seconds - 6) < 0.1);
        const { video, audio } = durations(out);
        assert.ok(Math.abs(video - 6) < 0.1, `video ${video}`);
        // Repeated, or padded with silence: as long as the picture.
        assert.ok(Math.abs(audio - 6) < 0.1, `audio ${audio}, loop ${loop}`);
      }
    },
  );

  test(
    'draws subtitles on the frames they belong to',
    { skip: noClips },
    async () => {
      const cues = path.join(dir, 'cues.srt');
      writeFileSync(
        cues,
        '1\n00:00:01,000 --> 00:00:03,000\nÇa va très bien\n',
      );
      const out = path.join(dir, 'subtitled.mp4');
      await runner.run(
        'burn-subtitles',
        { video: clip(), subtitles: cues, out, size: 0.07 },
        {},
      );
      /** How many more white pixels the band at the frame's foot has than
       *  the clip's: the letters. The export encodes the picture again, so
       *  every colour shifts a little; white letters stand out from that. */
      const letters = async (at: string) => {
        const before = path.join(dir, `before-${at}.png`);
        const after = path.join(dir, `after-${at}.png`);
        make('-ss', at, '-i', clip(), '-frames:v', '1', before);
        make('-ss', at, '-i', out, '-frames:v', '1', after);
        // Below the pattern's moving bar, where the words sit.
        const band = { left: 0, top: 318, width: 640, height: 42 };
        const [a, b] = await Promise.all(
          [before, after].map(async (file) => {
            const pixels = await sharp(file)
              .extract(band)
              .removeAlpha()
              .raw()
              .toBuffer();
            let white = 0;
            for (let i = 0; i < pixels.length; i += 3) {
              if (pixels[i] > 230 && pixels[i + 1] > 230 && pixels[i + 2] > 230)
                white += 1;
            }
            return white;
          }),
        );
        return b - a;
      };
      const on = await letters('2');
      const off = await letters('4.5');
      assert.ok(on > 300, `the cue is drawn while it is on (${on})`);
      assert.ok(Math.abs(off) < 100, `and not after it (${off})`);
    },
  );

  // Speech made with macOS's own voice, as 16 kHz mono WAV as Transcribe
  // makes it.
  const speech = () => {
    const wav = path.join(dir, 'speech.wav');
    if (!existsSync(wav)) {
      const aiff = path.join(dir, 'speech.aiff');
      assert.equal(
        spawnSync('say', [
          '-o',
          aiff,
          'This is a short test of speech on this computer.',
        ]).status,
        0,
      );
      make('-i', aiff, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav);
    }
    return wav;
  };
  const english = async () => {
    const { status } = await runner.run(
      'speech-language',
      { language: 'en-US', install: false },
      {},
    );
    return status;
  };

  test(
    'transcribes speech, in timed segments',
    { skip: noClips },
    async (t) => {
      const status = await english().catch(() => 'unsupported');
      if (status !== 'installed')
        return t.skip(`English speech is ${status} here`);
      const segments: { start: number; end: number; text: string }[] = [];
      const done = await runner.run(
        'transcribe',
        { audio: speech(), language: 'en-US' },
        { onSegment: (segment) => segments.push(segment) },
      );
      assert.equal(done.language, 'en-US');
      assert.ok(done.seconds > 1);
      const words = segments
        .map(({ text }) => text)
        .join(' ')
        .toLowerCase();
      assert.match(words, /short test/);
      for (const { start, end } of segments) assert.ok(end >= start);
    },
  );

  test('a language not on this Mac is said, never fetched', async () => {
    const { status } = await runner.run(
      'speech-language',
      { language: 'xx-XX', install: false },
      {},
    );
    assert.equal(status, 'unsupported');
  });

  test('measures a video as macOS reads it', { skip: noClips }, async () => {
    const found = await runner.run('probe-media', { file: clip() }, {});
    assert.ok(Math.abs(found.seconds - 6) < 0.1);
    assert.deepEqual(found.video, { width: 640, height: 360 });
    assert.equal(found.audio, true);
    await assert.rejects(
      runner.run('probe-media', { file: path.join(dir, 'gone.mov') }, {}),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'unreadable',
    );
  });

  test(
    'takes a video’s sound out as 16 kHz mono WAV',
    { skip: noClips },
    async () => {
      const out = path.join(dir, 'sound.wav');
      const made = await runner.run(
        'extract-audio',
        { media: clip(), out },
        {},
      );
      assert.ok(Math.abs(made.seconds - 6) < 0.1);
      const info = JSON.parse(
        spawnSync(
          ffprobe,
          [
            '-v',
            'error',
            '-show_entries',
            'stream=codec_name,sample_rate,channels',
            '-of',
            'json',
            out,
          ],
          { encoding: 'utf8' },
        ).stdout,
      ) as {
        streams: {
          codec_name: string;
          sample_rate: string;
          channels: number;
        }[];
      };
      assert.deepEqual(info.streams[0], {
        codec_name: 'pcm_s16le',
        sample_rate: '16000',
        channels: 1,
      });
    },
  );

  test('says whether a pair of languages can be translated here', async () => {
    const { status } = await runner.run(
      'translation-language',
      { from: 'en', to: 'xx', install: false },
      {},
    );
    assert.equal(status, 'unsupported');
  });

  test('translates each text, keeping their order', async (t) => {
    const { status } = await runner.run(
      'translation-language',
      { from: 'en', to: 'fr', install: false },
      {},
    );
    if (status !== 'installed') return t.skip(`English → French is ${status}`);
    try {
      const { from, texts } = await runner.run(
        'translate',
        {
          from: null,
          to: 'fr',
          texts: ['Good morning.', '', 'Thank you very much.'],
        },
        {},
      );
      assert.equal(from, 'en');
      assert.equal(texts.length, 3);
      assert.match(texts[0], /bonjour/i);
      assert.equal(texts[1], '');
      assert.match(texts[2], /merci/i);
    } catch (error) {
      // macOS's translation can be unavailable for a while (being updated):
      // said, and not this code's fault.
      if (error instanceof HelperError && /right now/.test(error.message)) {
        return t.skip(error.message);
      }
      throw error;
    }
  });

  test('writes with the on-device model, or says why not', async (t) => {
    try {
      const { text } = await runner.run(
        'generate',
        {
          instructions: 'Answer with one word.',
          prompt: 'What colour is the sky on a clear day?',
          maxTokens: 20,
          temperature: 0,
        },
        {},
      );
      assert.match(text, /blue/i);
    } catch (error) {
      if (
        error instanceof HelperError &&
        [
          'not-enabled',
          'not-eligible',
          'model-not-ready',
          'unsupported-os',
        ].includes(error.code)
      ) {
        return t.skip(error.message);
      }
      throw error;
    }
  });

  test('counts a text’s tokens', async () => {
    const { tokens } = await runner.run(
      'count-tokens',
      { text: 'Offlane keeps everything on this Mac, and it is quick.' },
      {},
    );
    assert.ok(tokens > 5 && tokens < 40, String(tokens));
  });
});
