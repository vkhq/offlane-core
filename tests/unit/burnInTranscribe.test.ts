// Burn In Subtitles with Transcribe: the video's own speech heard as
// Transcribe hears it, made into subtitles, and burned in, as one run with
// one bar. Run end to end on the fake helper, with FFmpeg where it is here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { Engines, setEngines } from '../../main/engines';
import { HelperRunner, type HelperRun } from '../../main/helper/run';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import { MACOS } from '../../shared/engines';
import type {
  Capabilities,
  HelperErrorCode,
} from '../../shared/helper/protocol';
import { type MacState, macChoices } from '../../shared/helper/reasons';
import {
  NONE_HEARD,
  SAMPLE_LINE,
  SAMPLE_NOTE,
  heardSubtitles,
  previewTime,
  sampleSubtitles,
} from '../../shared/media/subtitles';
import { CUE_LINE_CHARS } from '../../shared/text/subtitles';
import {
  defaultValues,
  isShown,
  offeredLater,
  parseValues,
  type ToolJob,
} from '../../shared/tools';
import { languageProblem } from '../../tools/text/transcribe/problems';
import handler, {
  HEARD,
  NO_SOUND,
  heardProblem,
} from '../../tools/video/burn-in-subtitles/handler';
import { options } from '../../tools/video/burn-in-subtitles/options';
import { clip, ffmpeg, ffprobe, noFfmpeg, probe } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

const heardLines = [
  { start: 0, end: 1.5, text: 'Hello.' },
  { start: 2, end: 3.5, text: 'This is a test.' },
  { start: 4, end: 5.5, text: 'Goodbye.' },
];

describe('subtitles heard from a video', () => {
  test('the lines heard become SRT cues, as Transcribe makes them', () => {
    const made = heardSubtitles(heardLines)!;
    assert.equal(made.kind, 'srt');
    assert.deepEqual(
      made.cues.map((cue) => [cue.start, cue.end, cue.text]),
      heardLines.map((line) => [line.start, line.end, line.text]),
    );
    assert.match(made.text, /^1\n00:00:00,000 --> 00:00:01,500\nHello\.\n/);
  });

  test('nothing heard, or only blanks, is nothing to burn in', () => {
    assert.equal(heardSubtitles([]), null);
    assert.equal(heardSubtitles([{ start: 0, end: 1, text: '  ' }]), null);
    assert.match(NONE_HEARD, /No speech was heard/);
  });

  test('the preview’s sample is one cue from the start, wrapped as heard lines are', () => {
    const sample = sampleSubtitles();
    assert.equal(sample.cues.length, 1);
    assert.equal(sample.cues[0].start, 0);
    assert.equal(previewTime(sample.cues, 2), 0.25);
    const lines = sample.cues[0].text.split('\n');
    assert.ok(lines.length <= 2);
    for (const line of lines) assert.ok(line.length <= CUE_LINE_CHARS);
    assert.equal(lines.join(' '), SAMPLE_LINE);
  });

  test('every reason of the speech engine is a sentence of the person’s', () => {
    const codes: HelperErrorCode[] = [
      'unsupported-os',
      'not-enabled',
      'not-eligible',
      'model-not-ready',
      'language-missing',
      'language-unsupported',
      'unreadable',
      'refused-by-model',
      'too-long',
      'cancelled',
      'failed',
    ];
    for (const code of codes) {
      const words = heardProblem(code, 'fr-FR');
      assert.match(words, /^[A-Za-z].*\.$/, code);
      assert.ok(!/helper|error|code/i.test(words), code);
      // Engine here chooses what burns the subtitles in, never what hears.
      assert.ok(!/under Engine/.test(words), code);
    }
    assert.match(heardProblem('unsupported-os', 'fr-FR'), /From File/);
    assert.equal(
      heardProblem('language-missing', 'fr-FR'),
      languageProblem('fr-FR', 'downloadable'),
    );
  });
});

describe('Burn In Subtitles’ Transcribe choice', () => {
  test('can be chosen, with Language shown for it alone', () => {
    assert.equal(defaultValues(options).subtitles, 'From File');
    assert.equal(offeredLater(options.subtitles, 'Transcribe'), false);
    const choices = { 'speech-languages': ['en-US', 'fr-FR'] };
    const values = parseValues(
      options,
      { subtitles: 'Transcribe', language: 'fr-FR' },
      choices,
    );
    assert.equal(values.subtitles, 'Transcribe');
    assert.equal(values.language, 'fr-FR');
    assert.ok(isShown(options, 'language', values));
    assert.ok(!isShown(options, 'subtitleFile', values));
    const fromFile = { ...values, subtitles: 'From File' };
    assert.ok(!isShown(options, 'language', fromFile));
    assert.ok(isShown(options, 'subtitleFile', fromFile));
  });
});

describe(
  'Burn In Subtitles with Transcribe, run',
  { skip: noFfmpeg ?? false },
  () => {
    const fake = path.resolve(__dirname, '../fakes/helper.mjs');
    const caps: Capabilities = {
      macos: '27.0.1',
      text: { available: false, languages: [] },
      subject: { available: false },
      speech: {
        available: true,
        languages: ['en-US', 'fr-FR'],
        installed: ['en-US'],
      },
      translation: { available: false, languages: [] },
      model: { availability: 'unsupported-os', contextSize: null },
    };
    const state: MacState = { status: 'known', capabilities: caps };
    const runners: HelperRunner[] = [];
    after(() => {
      setEngines(null);
      for (const runner of runners) runner.stop();
    });

    type Asked = { command: string; text?: string; heard?: unknown };

    /**
     * A queue for the tool, on the fake helper with `env`, saving into a
     * fresh folder. What the helper is asked is written down as it is
     * asked: for burn-subtitles, the subtitles it was given to draw; for
     * transcribe, what the sound FFmpeg made for it is (the fake helper's
     * own, on macOS's engine, is a stand-in with nothing to look at).
     * `silent` hears nothing.
     */
    function queueFor(env: Record<string, string> = {}, silent = false) {
      const runner = new HelperRunner({
        program: () => ({ file: process.execPath, args: [fake] }),
        env,
      });
      runners.push(runner);
      const asked: Asked[] = [];
      const run: HelperRun = (command, request, opts) => {
        const one: Asked = { command };
        if (command === 'burn-subtitles') {
          one.text = readFileSync(
            (request as { subtitles: string }).subtitles,
            'utf8',
          );
        }
        if (command === 'transcribe') {
          const byMacos = asked.some((was) => was.command === 'extract-audio');
          if (!byMacos) {
            one.heard = probe((request as { audio: string }).audio).audio;
          }
          if (silent) {
            asked.push(one);
            return Promise.resolve({ language: 'en-US', seconds: 2 }) as never;
          }
        }
        asked.push(one);
        return runner.run(command, request, opts);
      };
      const engines = new Engines({
        tools: [
          { id: 'burn-in-subtitles', name: 'Burn In Subtitles', area: 'media' },
        ],
        mac: () => state,
        run,
        toolkit: () => ({ installed: 0, offered: null }),
      });
      setEngines(engines);
      const out = freshDir('burned');
      const queue = new ToolQueue({
        handlers: new Map([
          ['burn-in-subtitles', handler as unknown as ToolHandler],
        ]),
        getFfmpeg: () => ({
          dir: path.dirname(ffmpeg!),
          ffmpeg: ffmpeg!,
          ffprobe: ffprobe!,
          variant: 'lgpl',
          version: null,
        }),
        getOutputDir: () => out,
        macChoices: () => macChoices(state),
        engineOffers: (id) => engines.offersFor(id),
      });
      return { queue, out, asked };
    }

    const values = (more: Record<string, unknown> = {}) => ({
      engine: 'ffmpeg',
      subtitles: 'Transcribe',
      language: 'en-US',
      textSize: 'Large',
      style: 'Outline',
      ...more,
    });

    /** The job's end, however it ends, and every percent the bar showed. */
    function ended(queue: ToolQueue, id: string) {
      const bar: number[] = [];
      return new Promise<{ job: ToolJob; bar: number[] }>((resolve) => {
        const look = () => {
          const job = queue.list().find((one) => one.id === id)!;
          if (typeof job.progress === 'number') bar.push(job.progress);
          if (['done', 'failed', 'cancelled'].includes(job.status)) {
            queue.off('job-updated', look);
            resolve({ job, bar });
          }
        };
        queue.on('job-updated', look);
        look();
      });
    }

    /** The bottom third of a frame at `seconds`, in grey, as bytes. */
    const footOf = (file: string, seconds: number) => {
      const made = spawnSync(
        ffmpeg!,
        [
          '-v',
          'error',
          '-ss',
          String(seconds),
          '-i',
          file,
          '-vf',
          'scale=320:240,crop=iw:ih/3:0:ih*2/3,format=gray',
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-',
        ],
        { maxBuffer: 1 << 24 },
      );
      assert.equal(made.status, 0, String(made.stderr));
      return made.stdout;
    };
    /** The share of the foot's pixels that differ by more than a codec's
     *  noise between `before` and `after` at `seconds`. */
    const changed = (before: string, after: string, seconds: number) => {
      const [a, b] = [footOf(before, seconds), footOf(after, seconds)];
      assert.equal(a.length, b.length);
      let count = 0;
      for (let i = 0; i < a.length; i++) {
        if (Math.abs(a[i] - b[i]) > 64) count += 1;
      }
      return count / a.length;
    };
    const leftovers = () =>
      readdirSync(tmpdir()).filter((name) =>
        name.startsWith('offlane-subtitles-'),
      );

    test('FFmpeg burns in what was heard; one bar, rising, through both', async () => {
      const already = leftovers();
      const { queue, out, asked } = queueFor();
      const video = clip({ seconds: 6 });
      const [job] = queue.run('burn-in-subtitles', {
        files: [video],
        links: [],
        values: values(),
      });
      const { job: done, bar } = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(readdirSync(out), ['clip-subtitled.mp4']);
      const made = path.join(out, 'clip-subtitled.mp4');
      assert.equal(probe(made).video?.codec, 'h264');
      // The language was asked first, then the speech heard, as 16 kHz mono.
      assert.deepEqual(
        asked.map((one) => one.command),
        ['speech-language', 'transcribe'],
      );
      assert.deepEqual(asked[1].heard, {
        codec: 'pcm_s16le',
        channels: 1,
        sampleRate: 16000,
      });
      // "Hello." shows from 0 to 1.5 seconds.
      assert.ok(changed(video, made, 0.7) > 0.005);
      // Nothing is said from 1.5 to 2 seconds.
      assert.ok(changed(video, made, 1.75) < 0.005);
      // The bar never went back, and passed where hearing ends.
      for (let i = 1; i < bar.length; i++)
        assert.ok(bar[i] >= bar[i - 1], `${bar}`);
      // Updates are sent a few times a second, so on a busy Mac the
      // burning can finish between two: a step past hearing is looked for
      // only when the bar had room to show one.
      if (bar.length > 3) {
        assert.ok(
          bar.some((percent) => percent >= HEARD && percent < 100),
          `${bar}`,
        );
      }
      assert.equal(bar.at(-1), 100, `${bar}`);
      // Neither the sound nor the subtitles are left behind.
      assert.deepEqual(leftovers(), already);
    });

    test('on macOS’s engine, the helper draws the heard lines as SRT', async () => {
      const { queue, out, asked } = queueFor();
      // A subtitle file chosen before Transcribe was is hidden, and an ASS
      // one doesn't hold macOS's engine back.
      const ass = path.join(freshDir('subs'), 'old.ass');
      writeFileSync(ass, 'x');
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 4 })],
        links: [],
        values: values({ engine: MACOS }),
        attachments: { subtitleFile: ass },
      });
      const { job: done } = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(readdirSync(out), ['clip-subtitled.mp4']);
      // Measured, and its sound taken out, by macOS too: no FFmpeg.
      assert.deepEqual(
        asked.map((one) => one.command),
        [
          'speech-language',
          'probe-media',
          'extract-audio',
          'transcribe',
          'burn-subtitles',
        ],
      );
      assert.equal(asked[4].text, heardSubtitles(heardLines)!.text);
    });

    test('a language still to download stops it before any work', async () => {
      const { queue, out, asked } = queueFor();
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 2 })],
        links: [],
        values: values({ language: 'fr-FR' }),
      });
      const { job: done } = await ended(queue, job.id);
      assert.equal(done.status, 'failed');
      assert.equal(done.error, languageProblem('fr-FR', 'downloadable'));
      assert.deepEqual(
        asked.map((one) => one.command),
        ['speech-language'],
      );
      assert.deepEqual(readdirSync(out), []);
    });

    test('a language this Mac doesn’t list is refused at the start', () => {
      const { queue } = queueFor();
      assert.throws(
        () =>
          queue.run('burn-in-subtitles', {
            files: [clip({ seconds: 2 })],
            links: [],
            values: values({ language: 'xx-XX' }),
          }),
        /can’t work in that language/,
      );
    });

    test('a video with no sound, or no speech, is said so, and nothing is made', async () => {
      for (const [video, silent, words] of [
        [clip({ seconds: 2, audio: false }), false, NO_SOUND],
        [clip({ seconds: 2 }), true, NONE_HEARD],
      ] as const) {
        const { queue, out } = queueFor({}, silent);
        const [job] = queue.run('burn-in-subtitles', {
          files: [video],
          links: [],
          values: values(),
        });
        const { job: done } = await ended(queue, job.id);
        assert.equal(done.status, 'failed');
        assert.equal(done.error, words);
        assert.deepEqual(readdirSync(out), []);
      }
    });

    test('a Mac that can’t transcribe says to use a subtitle file', async () => {
      const { queue, out } = queueFor({
        FAKE_HELPER: 'error',
        FAKE_HELPER_ERROR: 'unsupported-os',
      });
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 2 })],
        links: [],
        values: values(),
      });
      const { job: done } = await ended(queue, job.id);
      assert.equal(done.status, 'failed');
      assert.equal(done.error, heardProblem('unsupported-os', 'en-US'));
      assert.deepEqual(readdirSync(out), []);
    });

    test('cancelled while it listens: nothing is left', async () => {
      const already = leftovers();
      const { queue, out } = queueFor({
        FAKE_HELPER: 'slow',
        FAKE_HELPER_STEP_MS: '200',
      });
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 2 })],
        links: [],
        values: values(),
      });
      const done = await new Promise<ToolJob>((resolve) => {
        queue.on('job-updated', (now) => {
          if (now.id !== job.id) return;
          // Past the sound's tenth of hearing: the engine is listening.
          if (now.status === 'running' && (now.progress ?? 0) > HEARD / 10) {
            queue.cancel(job.id);
          }
          if (['done', 'failed', 'cancelled'].includes(now.status))
            resolve(now);
        });
      });
      assert.equal(done.status, 'cancelled');
      assert.deepEqual(readdirSync(out), []);
      // Its folder may take a moment to go once the run has stopped.
      for (let i = 0; i < 50 && leftovers().length > already.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(leftovers(), already);
    });

    test('the preview shows a sample line, without hearing anything', async () => {
      const { queue, asked } = queueFor();
      const into = freshDir('preview');
      const made = await queue.preview(
        'burn-in-subtitles',
        { file: clip({ seconds: 2 }), values: values() },
        { dir: into, signal: new AbortController().signal },
      );
      assert.match(made.output, /\.jpg$/);
      assert.ok(existsSync(made.output));
      assert.equal(made.note, SAMPLE_NOTE);
      assert.deepEqual(asked, []);
      // A video with no sound is said so before the run.
      await assert.rejects(
        queue.preview(
          'burn-in-subtitles',
          { file: clip({ seconds: 2, audio: false }), values: values() },
          { dir: into, signal: new AbortController().signal },
        ),
        { message: NO_SOUND },
      );
    });
  },
);
