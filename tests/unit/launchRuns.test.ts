// SPDX-License-Identifier: GPL-3.0-or-later
// Every row the launcher can run, run through the tool's own handler, as
// the queue runs it from a page: with stand-ins for FFmpeg (scripts that
// note what they were asked and write an empty file) and for the image
// worker. Each choice's values must be taken without the tool's editor, and
// must ask for something to be done; what does nothing must be refused.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { Engines, setEngines } from '../../src/engines';
import type { HelperRun } from '../../src/helper/run';
import { setImageRunner } from '../../src/images/pool';
import type { ImageJob } from '../../src/images/messages';
import { setDocumentConverter } from '../../src/engines/documents';
import {
  type PandocConverter,
  setPandocConverter,
} from '../../src/engines/pandoc';
import { setSheetRunner } from '../../src/sheets/run';
import { convertSheets } from '../../src/sheets/work';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import {
  checkLaunch,
  launchValues,
  runs,
  type Values,
  withLanguages,
} from '../../shared/launcher/launch';
import type { ToolJob } from '../../shared/tools';
import { loadTools, type ToolFiles } from './toolLaunches';

const tools = loadTools();
const withHandler = tools.filter((tool) => tool.hasHandler);
const byId = new Map(tools.map((tool) => [tool.id, tool]));

/** What each tool is, and the choices it offers before anything is typed
 *  (its first two), as the launcher is meant to offer them. */
const expected: Record<string, { kind: string; first?: string[] }> = {
  'compress-video': { kind: 'instant' },
  'mute-video': { kind: 'instant' },
  'clean-up-audio': { kind: 'instant' },
  'convert-audio': {
    kind: 'choice',
    first: ['Convert to MP3', 'Convert to M4A'],
  },
  'extract-audio': {
    kind: 'choice',
    first: ['Extract Original Audio', 'Extract Audio as MP3'],
  },
  'change-speed': {
    kind: 'choice',
    first: ['Speed Up to 1.5×', 'Speed Up to 2×'],
  },
  'resize-video': {
    kind: 'choice',
    first: ['Resize to 1920 × 1080', 'Resize to 1280 × 720'],
  },
  'rotate-video': {
    kind: 'choice',
    first: ['Rotate 90° Right', 'Rotate 90° Left'],
  },
  'change-aspect-ratio': {
    kind: 'choice',
    first: ['Change to 9:16 with Bars', 'Change to 1:1 with Bars'],
  },
  'trim-video': { kind: 'editor' },
  'trim-audio': { kind: 'editor' },
  'cut-silences': { kind: 'editor' },
  'cut-by-words': { kind: 'editor' },
  'record-audio': { kind: 'editor' },
  'crop-video': { kind: 'editor' },
  'video-to-gif': { kind: 'editor' },
  'replace-audio': { kind: 'editor' },
  'burn-in-subtitles': { kind: 'editor' },
  transcribe: {
    kind: 'choice',
    first: ['Transcribe as Plain Text', 'Transcribe as SRT'],
  },
  // Its choices are this Mac's languages: none until they are known.
  translate: { kind: 'choice' },
  summarize: { kind: 'instant' },
  'compress-images': { kind: 'instant' },
  'extract-text': { kind: 'instant' },
  'convert-images': {
    kind: 'choice',
    first: ['Convert to JPEG', 'Convert to PNG'],
  },
  'resize-images': {
    kind: 'choice',
    first: ['Resize to 1920 px', 'Resize to 1280 px'],
  },
  'rotate-images': {
    kind: 'choice',
    first: ['Rotate 90° Right', 'Rotate 90° Left'],
  },
  'remove-metadata': { kind: 'instant' },
  'remove-background': { kind: 'instant' },
  'mark-up-image': { kind: 'editor' },
  'easier-to-follow': { kind: 'editor' },
  'add-backdrop': { kind: 'instant' },
  'convert-video': {
    kind: 'choice',
    first: ['Convert to MP4', 'Convert to MOV'],
  },
  'merge-videos': { kind: 'combine' },
  'pdf-to-images': {
    kind: 'choice',
    first: ['Export as PNG', 'Export as JPEG'],
  },
  'add-password': { kind: 'editor' },
  'remove-password': { kind: 'editor' },
  'organize-pdf': { kind: 'editor' },
  'delete-pages': { kind: 'editor' },
  'extract-pages': { kind: 'editor' },
  'split-pdf': { kind: 'choice', first: ['Split into Single Pages'] },
  'images-to-pdf': { kind: 'combine' },
  'compress-pdf': { kind: 'instant' },
  'merge-pdfs': { kind: 'combine' },
  'sign-pdf': { kind: 'editor' },
  'remove-pdf-metadata': { kind: 'editor' },
  'add-page-numbers': { kind: 'editor' },
  'add-watermark': { kind: 'editor' },
  'crop-pdf': { kind: 'editor' },
  'redact-pdf': { kind: 'editor' },
  'batch-rename': { kind: 'editor' },
  'create-archive': { kind: 'editor' },
  'extract-archive': { kind: 'editor' },
  'convert-spreadsheet': {
    kind: 'choice',
    first: ['Convert to CSV', 'Convert to Excel'],
  },
  'convert-to-pdf': {
    kind: 'choice',
    first: ['Convert Word to PDF', 'Convert PowerPoint to PDF'],
  },
  'convert-pdf': {
    kind: 'choice',
    first: ['Convert PDF to Word', 'Convert PDF to Excel'],
  },
  'convert-document': {
    kind: 'choice',
    first: ['Convert to Word', 'Convert to Markdown'],
  },
};

describe('every tool with a back end', () => {
  test('has a launch.ts, as listed here', () => {
    assert.deepEqual(
      withHandler.map(({ id }) => id).sort(),
      Object.keys(expected).sort(),
    );
    for (const tool of withHandler) {
      assert.ok(tool.launch, tool.id);
      assert.equal(tool.launch.kind, expected[tool.id].kind, tool.id);
    }
    // A tool with no back end has nothing to launch.
    for (const tool of tools.filter((one) => !one.hasHandler)) {
      assert.equal(tool.launch, undefined, tool.id);
    }
  });

  test('passes the checks', () => {
    for (const { id, launch, options } of withHandler) {
      assert.ok(launch);
      assert.deepEqual(checkLaunch(options, launch), [], id);
    }
  });

  test('offers its first choices in first-use order', () => {
    for (const { id, launch } of withHandler) {
      const titles = launch?.choices?.slice(0, 2).map(({ title }) => title);
      assert.deepEqual(titles, expected[id].first, id);
    }
  });
});

/** A folder with stand-ins for ffmpeg and ffprobe, and the files run on. */
let root = '';
let log = '';
const ops: ImageJob['op'][] = [];

before(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'launch-runs-')));
  log = path.join(root, 'ffmpeg.log');
  mkdirSync(path.join(root, 'bin'));
  mkdirSync(path.join(root, 'in'));
  mkdirSync(path.join(root, 'out'));
  const video = {
    format: { duration: '10.0', bit_rate: '4000000', nb_streams: 2 },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'h264',
        width: 1920,
        height: 1080,
        avg_frame_rate: '30/1',
        bit_rate: '3800000',
        disposition: { default: 1, attached_pic: 0 },
      },
      {
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        sample_rate: '48000',
        bit_rate: '128000',
        disposition: { default: 1, attached_pic: 0 },
        tags: { language: 'eng' },
      },
    ],
  };
  const sound = {
    format: { duration: '10.0', bit_rate: '1411200', nb_streams: 1 },
    streams: [
      {
        codec_type: 'audio',
        codec_name: 'pcm_s16le',
        channels: 2,
        sample_rate: '44100',
        bit_rate: '1411200',
        bits_per_sample: 16,
        disposition: { default: 1, attached_pic: 0 },
      },
    ],
  };
  const script = (file: string, text: string) => {
    writeFileSync(path.join(root, 'bin', file), `#!/bin/sh\n${text}`);
    chmodSync(path.join(root, 'bin', file), 0o755);
  };
  script(
    'ffprobe',
    `for a in "$@"; do last="$a"; done
case "$last" in
  *.wav) printf '%s\\n' '${JSON.stringify(sound)}' ;;
  *) printf '%s\\n' '${JSON.stringify(video)}' ;;
esac
`,
  );
  const encoders = [
    'libx264',
    'aac',
    'libmp3lame',
    'libopus',
    'libvorbis',
    'libvpx-vp9',
    'flac',
    'alac',
    'pcm_s16le',
    'pcm_s24le',
    'pcm_s16be',
    'pcm_s24be',
    'mpeg4',
  ]
    .map((name) => ` A..... ${name} x\\n`)
    .join('');
  script(
    'ffmpeg',
    `for a in "$@"; do
  if [ "$a" = "-encoders" ]; then printf '${encoders}'; exit 0; fi
done
{ for a in "$@"; do printf '%s\\n' "$a"; done; echo '--end--'; } >> '${log}'
for a in "$@"; do
  case "$a" in '${root}/'*) : > "$a" ;; esac
done
exit 0
`,
  );
  writeFileSync(path.join(root, 'in', 'clip.mov'), 'not a real video');
  writeFileSync(path.join(root, 'in', 'song.wav'), 'not a real sound');
  writeFileSync(path.join(root, 'in', 'table.csv'), 'Name,Count\nPears,3\n');
  writeFileSync(path.join(root, 'in', 'notes.rst'), 'Notes\n=====\n');
  writeFileSync(
    path.join(root, 'in', 'notes.txt'),
    'Everything stays on this Mac.\n\nNothing is sent anywhere.\n',
  );
  // A PNG's first bytes, as the image tools look at them.
  writeFileSync(
    path.join(root, 'in', 'photo.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  );
  // The image worker, as a stand-in that notes what it was asked.
  setImageRunner({
    run: async (job) => {
      ops.push(job.op);
      const file = path.join(job.dir, 'made.png');
      writeFileSync(file, 'made');
      return { file, ext: 'png' };
    },
  });
  // The Office document converter, as a stand-in that notes the kind of
  // file it was asked to make into a PDF.
  setDocumentConverter({
    available: () => true,
    toPdf: async (input, out) => {
      writeFileSync(log, `to-pdf ${path.extname(input)}\n`, { flag: 'a' });
      writeFileSync(out, '%PDF-1.7\n', { flag: 'wx' });
    },
    toOffice: () => Promise.reject(new Error('Not asked')),
    toPdfa: () => Promise.reject(new Error('Not asked')),
  });
  // The document converter, as a stand-in that notes the kinds of file it
  // was asked to make one into the other.
  setPandocConverter({
    available: () => true,
    convert: async (input: string, out: string) => {
      writeFileSync(
        log,
        `convert-document ${path.extname(input)} ${path.extname(out)}\n`,
        { flag: 'a' },
      );
      writeFileSync(out, 'made', { flag: 'wx' });
      return { pictures: null };
    },
  } as unknown as PandocConverter);
  // The spreadsheet worker's own work, done here rather than in a process
  // of its own, noting the format it was asked for.
  setSheetRunner({
    run: (job) => {
      writeFileSync(log, `convert-sheet ${job.to}\n`, { flag: 'a' });
      return convertSheets(job);
    },
  });
});

/** A stand-in for the Mac helper: notes what it was asked, as the FFmpeg
 *  scripts do, and answers each command as the Mac would: one line of text
 *  in any picture, one subject, one sentence heard from two seconds of
 *  video, every text translated and every summary written. */
const helperRun = ((
  command: string,
  request: Record<string, unknown>,
  options?: {
    onSegment?: (segment: { start: number; end: number; text: string }) => void;
  },
) => {
  writeFileSync(log, `${command}\n${JSON.stringify(request)}\n`, {
    flag: 'a',
  });
  switch (command) {
    case 'lift-subject':
      writeFileSync(String(request.out), 'a cut-out');
      return Promise.resolve({ width: 4, height: 4, subjects: 1 });
    case 'speech-language':
    case 'translation-language':
      return Promise.resolve({ status: 'installed' });
    // What macOS's engine measures, and the sound it takes out for speech.
    case 'probe-media':
      return Promise.resolve({
        seconds: 2,
        video: { width: 1920, height: 1080 },
        audio: true,
      });
    case 'extract-audio':
      writeFileSync(String(request.out), 'RIFF');
      return Promise.resolve({ seconds: 2 });
    case 'transcribe':
      options?.onSegment?.({ start: 0, end: 2, text: 'Hello there.' });
      return Promise.resolve({ language: 'en-US', seconds: 2 });
    case 'translate':
      // Never the language asked for: that would be nothing to do.
      return Promise.resolve({
        from: request.to === 'en' ? 'fr' : 'en',
        texts: (request.texts as string[]).map((text) => `[fr] ${text}`),
      });
    case 'count-tokens':
      return Promise.resolve({ tokens: 20 });
    case 'generate':
      return Promise.resolve({ text: 'A short summary.' });
    default:
      return Promise.resolve({
        pages: [
          {
            lines: [
              { text: 'Hello', box: [0.1, 0.1, 0.5, 0.1], confidence: 1 },
            ],
            language: 'en-US',
          },
        ],
      });
  }
}) as unknown as HelperRun;

/** What main knows of the Mac's languages, for the values only it gives. */
const mac = {
  choices: {
    'text-languages': ['en-US'],
    'speech-languages': ['en-US'],
    'translation-languages': ['en', 'fr'],
  },
  preferred: ['fr-FR'],
};

/** Engines on a Mac that can do everything, through the stand-in. */
const engines = new Engines({
  tools: withHandler.flatMap(({ id, name, options }) => {
    const found = Object.values(options).find(
      (setting) => setting.kind === 'engine',
    );
    return found?.kind === 'engine' ? [{ id, name, area: found.area }] : [];
  }),
  mac: () => ({
    status: 'known',
    capabilities: {
      macos: '27.0.1',
      text: { available: true, languages: ['en-US'] },
      subject: { available: true },
      speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
      translation: { available: true, languages: ['en', 'fr'] },
      model: { availability: 'available', contextSize: 4096 },
    },
  }),
  run: helperRun,
  // The document converter is downloaded.
  installed: (id) => (id === 'pandoc' ? 1 : null),
});

before(() => setEngines(engines));

after(() => {
  setEngines(null);
  setImageRunner(null);
  setSheetRunner(null);
  setDocumentConverter(null);
  setPandocConverter(null);
  rmSync(root, { recursive: true, force: true });
});

/** Runs a tool's handler with these values, as the queue does, and says
 *  how it ended, with what FFmpeg was asked to do or the image worker. */
async function runTool(
  tool: ToolFiles,
  values: Values,
): Promise<{ job: ToolJob; args: string; op?: ImageJob['op'] }> {
  const handler = (
    require(path.join(tool.dir, 'handler.ts')) as { default: ToolHandler }
  ).default;
  writeFileSync(log, '');
  ops.length = 0;
  const queue = new ToolQueue({
    handlers: new Map([[tool.id, handler]]),
    getFfmpeg: () => ({
      dir: path.join(root, 'bin'),
      ffmpeg: path.join(root, 'bin', 'ffmpeg'),
      ffprobe: path.join(root, 'bin', 'ffprobe'),
      variant: 'lgpl',
      version: null,
    }),
    getOutputDir: () => path.join(root, 'out'),
    engineOffers: (toolId) => engines.offersFor(toolId),
    // Every toolkit's program is in, as the converter's stand-in is.
    program: (_toolkit, name) => path.join(root, 'bin', name),
  });
  // Documents have no kind of their own: a text tool reads a .txt,
  // Convert Spreadsheet and Convert to PDF a CSV, and Convert Document
  // reStructuredText, which it makes into every format.
  const input = tool.readsText
    ? 'notes.txt'
    : tool.id === 'convert-spreadsheet' || tool.id === 'convert-to-pdf'
      ? 'table.csv'
      : tool.id === 'convert-document'
        ? 'notes.rst'
        : {
            video: 'clip.mov',
            audio: 'song.wav',
            image: 'photo.png',
          }[tool.accepts[0] as 'video' | 'audio' | 'image'];
  const ended = new Promise<ToolJob>((resolve) =>
    queue.on('job-updated', (job) => {
      if (job.status !== 'queued' && job.status !== 'running') resolve(job);
    }),
  );
  queue.run(tool.id, {
    files: [path.join(root, 'in', input)],
    links: [],
    values,
  });
  const job = await ended;
  // What the image worker was asked last: what was written.
  return { job, args: readFileSync(log, 'utf8'), op: ops.at(-1) };
}

/** What a run of each choice must have asked for, to have done something. */
const proof: Record<
  string,
  (run: { args: string; op?: ImageJob['op'] }, values: Values) => boolean
> = {
  'compress-video': ({ args }) => /\n-b:v\n/.test(args),
  'mute-video': ({ args }) => /\n-an\n/.test(args) && /\ncopy\n/.test(args),
  'clean-up-audio': ({ args }) => /highpass=f=80/.test(args),
  'convert-audio': ({ args }, { format }) =>
    new RegExp(
      `\\.${{ MP3: 'mp3', M4A: 'm4a', WAV: 'wav', FLAC: 'flac', OGG: 'ogg', Opus: 'opus', AIFF: 'aiff', ALAC: 'm4a' }[String(format)]}\\n`,
    ).test(args),
  'extract-audio': ({ args }, { format }) =>
    /\n0:a:0\n/.test(args) &&
    (format === 'Original' ? /\ncopy\n/.test(args) : !/\ncopy\n/.test(args)),
  'change-speed': ({ args }, { speed }) =>
    args.includes(`setpts=PTS/${Number.parseFloat(String(speed))}`),
  'resize-video': ({ args }) => /scale=\d+:\d+:flags=lanczos/.test(args),
  'rotate-video': ({ args }, { rotate }) =>
    args.includes(
      {
        '90° Right': 'transpose=clock',
        '90° Left': 'transpose=cclock',
        '180°': 'hflip,vflip',
      }[String(rotate)] ?? '?',
    ),
  'change-aspect-ratio': ({ args }) => /pad=\d+:\d+:\d+:\d+:black/.test(args),
  'convert-video': ({ args }, { format }) =>
    new RegExp(`video\\.${String(format).toLowerCase()}\\n`).test(args),
  'compress-images': ({ op }) => op?.kind === 'compress' && op.quality === 80,
  'convert-images': ({ op }, { format }) =>
    op?.kind === 'convert' &&
    op.format ===
      {
        JPEG: 'jpeg',
        PNG: 'png',
        WebP: 'webp',
        HEIC: 'heic',
        AVIF: 'avif',
        TIFF: 'tiff',
      }[String(format)],
  'resize-images': ({ op }, { width }) =>
    op?.kind === 'resize' && op.width === Number.parseInt(String(width), 10),
  'rotate-images': ({ op }) => op?.kind === 'rotate' && op.turn !== 0,
  'extract-text': ({ args }) => args.startsWith('recognize-text\n'),
  'remove-background': ({ args, op }) =>
    args.startsWith('lift-subject\n') &&
    op?.kind === 'cutout' &&
    op.background === null &&
    op.format === 'png',
  // Heard in the person's own language of those this Mac has.
  transcribe: ({ args }) => args.includes('transcribe\n{"audio":'),
  // Into the language the choice names.
  translate: ({ args }, { to }) =>
    args.includes(`translate\n{"from":null,"to":"${String(to)}"`),
  summarize: ({ args }) =>
    args.includes('generate\n') && args.includes('one paragraph'),
  'add-backdrop': ({ op }) =>
    op?.kind === 'backdrop' &&
    op.backdrop.fill === 'sky' &&
    op.backdrop.shadow === 'soft',
  'convert-spreadsheet': ({ args }, { format }) =>
    args === `convert-sheet ${String(format)}\n`,
  'convert-to-pdf': ({ args }) => args === 'to-pdf .csv\n',
  // Into the format the choice names.
  'convert-document': ({ args }, { format }) =>
    args ===
    `convert-document .rst .${
      {
        Word: 'docx',
        Markdown: 'md',
        HTML: 'html',
        EPUB: 'epub',
        'Plain Text': 'txt',
        OpenDocument: 'odt',
        RTF: 'rtf',
      }[String(format)]
    }\n`,
  'remove-metadata': ({ op }) =>
    op?.kind === 'strip' &&
    op.drop.location &&
    op.drop.camera &&
    op.drop.dateTime,
};

/** What the file tells, as the launcher would know it: one sound. */
const facts = {
  name: 'clip.mov',
  ext: 'mov',
  kind: 'video' as const,
  count: 1,
  audioTracks: 1,
  width: 1920,
  height: 1080,
};

describe('every row that runs', () => {
  // A PDF tool's rows run through the PDF engine itself, with real
  // documents, in pdf/launch.test.ts; Convert PDF's read their PDF with the
  // PDF reader first, so they run with real ones in convertPdf.test.ts.
  const runners = withHandler.filter(
    ({ id, launch, group }) =>
      launch && runs(launch.kind) && group !== 'pdf' && id !== 'convert-pdf',
  );

  test('is proved here', () => {
    assert.deepEqual(
      runners.map(({ id }) => id).sort(),
      Object.keys(proof).sort(),
    );
  });

  for (const tool of runners) {
    const { launch } = tool;
    if (!launch) continue;
    // A choice of language is one of the Mac's (Translate's).
    const made = launch.languages
      ? withLanguages(launch, tool.options, mac)
      : launch;
    const choices = made.choices?.map(({ id }) => id) ?? [undefined];
    for (const choice of choices) {
      test(`${tool.id}${choice ? `: ${choice}` : ''} runs, and does something`, async () => {
        const values = launchValues(tool.options, made, {
          choice,
          facts,
          mac,
        });
        assert.ok(values);
        const run = await runTool(tool, values);
        assert.equal(run.job.status, 'done', run.job.error ?? '');
        assert.ok(
          proof[tool.id](run, values),
          run.args || (run.op?.kind ?? ''),
        );
      });
    }
  }
});

describe('doing nothing is refused', () => {
  const nothing: [string, Values][] = [
    ['rotate-video', { rotate: 'None' }],
    ['change-aspect-ratio', { aspect: 'None' }],
    ['change-speed', { speed: '1×' }],
    [
      'clean-up-audio',
      { reduceNoise: false, normalizeVolume: false, removeSilence: false },
    ],
    ['extract-audio', { tracks: '' }],
  ];
  for (const [id, values] of nothing) {
    test(id, async () => {
      const tool = byId.get(id);
      assert.ok(tool);
      const { job } = await runTool(tool, values);
      assert.equal(job.status, 'failed');
    });
  }

  test('and a remembered clean-up that does nothing gives way', () => {
    for (const id of ['clean-up-audio', 'remove-metadata']) {
      const tool = byId.get(id);
      assert.ok(tool?.launch);
      const off = Object.fromEntries(
        (tool.launch.remember ?? []).map((key) => [key, false]),
      );
      const values = launchValues(tool.options, tool.launch, {
        remembered: off,
      });
      assert.ok(tool.launch.runnable?.(values ?? {}), id);
    }
  });
});
