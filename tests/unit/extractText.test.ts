// SPDX-License-Identifier: GPL-3.0-or-later
// Extract Text on pictures: the lines recognition finds become paragraphs
// in reading order (columns one after the other, headings by size), saved
// as plain text or Markdown; and the tool, run through the queue on the
// fake helper, saves what it read, says plainly when a picture has no
// text, and never shows the helper's own words.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { Engines, setEngines } from '../../src/engines';
import { type OsImage, RAW_UNREADABLE } from '../../src/images/os-image';
import { checkOp } from '../../src/images/messages';
import { ImageError } from '../../src/images/plan';
import { setImageRunner } from '../../src/images/pool';
import { processImage } from '../../src/images/work';
import { HelperRunner } from '../../src/helper/run';
import { LIMITS } from '../../shared/helper/checks';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import type {
  Capabilities,
  RecognizedLine,
} from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import {
  escapeMarkdown,
  joinLines,
  layoutParagraphs,
  layoutText,
} from '../../shared/text/layout';
import { type ToolJob, defaultValues } from '../../shared/tools';
import handler, {
  recognitionProblem,
} from '../../tools/text/extract-text/handler';
import launch from '../../tools/text/extract-text/launch';
import { options } from '../../tools/text/extract-text/options';
import { dngLike, tiff } from '../fixtures/tiff';

/** A line of `text` with its box: left, top, width, and a height that
 *  stands for the size of its text. */
const line = (
  text: string,
  x: number,
  y: number,
  w = 0.8,
  h = 0.03,
): RecognizedLine => ({ text, box: [x, y, w, h], confidence: 1 });

/** Lines of one column, `step` apart from top to bottom, from `y`. */
const column = (
  texts: string[],
  x: number,
  y: number,
  { w = 0.8, h = 0.03, step = 0.04 } = {},
) => texts.map((text, i) => line(text, x, y + i * step, w, h));

const plain = { format: 'Plain Text', keepLineBreaks: true } as const;
const joined = { format: 'Plain Text', keepLineBreaks: false } as const;
const markdown = { format: 'Markdown', keepLineBreaks: false } as const;

describe('paragraphs from boxes', () => {
  test('lines close together are one paragraph; a larger space starts the next', () => {
    const lines = [
      ...column(['The first paragraph', 'carries on here.'], 0.1, 0.1),
      ...column(['A second one', 'after a gap.'], 0.1, 0.25),
    ];
    assert.deepEqual(layoutParagraphs(lines), [
      { lines: ['The first paragraph', 'carries on here.'], heading: 0 },
      { lines: ['A second one', 'after a gap.'], heading: 0 },
    ]);
    assert.equal(
      layoutText(lines, plain),
      'The first paragraph\ncarries on here.\n\nA second one\nafter a gap.\n',
    );
    assert.equal(
      layoutText(lines, joined),
      'The first paragraph carries on here.\n\nA second one after a gap.\n',
    );
  });

  test('lines are read top to bottom, whatever order they come in', () => {
    const lines = column(['one', 'two', 'three'], 0.1, 0.1).reverse();
    assert.equal(layoutText(lines, joined), 'one two three\n');
  });

  test('an indented line starts a paragraph in flush-left text', () => {
    const lines = [
      line('It was a bright cold day in April,', 0.1, 0.1),
      line('and the clocks were striking.', 0.1, 0.14),
      line('Outside, even through the', 0.15, 0.18, 0.75),
      line('shut window, the world looked cold.', 0.1, 0.22),
    ];
    assert.deepEqual(
      layoutParagraphs(lines).map((one) => one.lines.length),
      [2, 2],
    );
  });

  test('centred lines of different widths stay one paragraph', () => {
    const lines = [
      line('A short line', 0.35, 0.1, 0.3),
      line('and a much longer line under it', 0.15, 0.14, 0.7),
      line('then short', 0.38, 0.18, 0.24),
    ];
    assert.equal(layoutParagraphs(lines).length, 1);
  });

  test('a line split in two by recognition is put back as one', () => {
    const lines = [
      line('Total', 0.1, 0.1, 0.2),
      line('£12.50', 0.31, 0.1, 0.1),
    ];
    assert.equal(layoutText(lines, plain), 'Total £12.50\n');
  });

  test('a line with a box taller than it reaches down past the next, and still comes first', () => {
    // Read from a page: the first line's box runs into the second's.
    const lines = [
      line(
        'It is a truth universally acknowledged,',
        0.029,
        0.068,
        0.832,
        0.031,
      ),
      line('of a good fortune.', 0.028, 0.085, 0.513, 0.016),
      line('However little known', 0.028, 0.115, 0.82, 0.017),
    ];
    assert.deepEqual(
      layoutParagraphs(lines).flatMap((one) => one.lines),
      [
        'It is a truth universally acknowledged,',
        'of a good fortune.',
        'However little known',
      ],
    );
  });

  test('a word broken over two lines with a hyphen is made whole', () => {
    assert.equal(
      joinLines(['a beauti-', 'ful day', 'and well-', 'Known names']),
      'a beautiful day and well- Known names',
    );
  });

  test('Chinese and Japanese lines are joined without spaces', () => {
    assert.equal(joinLines(['東京は', '晴れです']), '東京は晴れです');
  });

  test('line breaks and stray spaces inside a line become one space', () => {
    assert.equal(
      layoutText([line('  two\nwords\t here ', 0.1, 0.1)], plain),
      'two words here\n',
    );
  });
});

describe('two columns', () => {
  const left = ['Left one', 'left two', 'left three', 'left four'];
  const right = ['Right one', 'right two', 'right three', 'right four'];
  const columns = [
    ...column(left, 0.05, 0.3, { w: 0.4 }),
    ...column(right, 0.55, 0.3, { w: 0.4 }),
  ];

  test('are read one after the other, left first', () => {
    // Given in rows across the page, as they are found.
    const across = left.flatMap((_, i) => [columns[i], columns[i + 4]]);
    assert.equal(
      layoutText(across, joined),
      'Left one left two left three left four\n\nRight one right two right three right four\n',
    );
  });

  test('with a title across both above and a line across both below', () => {
    const lines = [
      line('A Title Over Both', 0.05, 0.1, 0.9, 0.06),
      ...columns,
      line('A footnote across the whole page.', 0.05, 0.6, 0.9),
    ];
    assert.deepEqual(
      layoutParagraphs(lines).map((one) => one.lines[0]),
      [
        'A Title Over Both',
        'Left one',
        'Right one',
        'A footnote across the whole page.',
      ],
    );
  });

  test('a shorter right column still follows the whole left one', () => {
    const lines = [
      ...column(left, 0.05, 0.3, { w: 0.4 }),
      ...column(right.slice(0, 2), 0.55, 0.3, { w: 0.4 }),
    ];
    assert.equal(
      layoutText(lines, joined),
      'Left one left two left three left four\n\nRight one right two\n',
    );
  });

  test('a one-column page with a short last line isn’t split', () => {
    const lines = [
      line('A full line of text across the page', 0.1, 0.1),
      line('and another full line under it', 0.1, 0.14),
      line('end.', 0.1, 0.18, 0.08),
    ];
    assert.equal(layoutParagraphs(lines).length, 1);
  });
});

describe('Markdown', () => {
  test('larger text becomes a heading: # at about twice the size, else ##', () => {
    const lines = [
      line('Big Title', 0.1, 0.05, 0.5, 0.06),
      ...column(['Some body text', 'that goes on.'], 0.1, 0.16),
      line('Smaller Heading', 0.1, 0.3, 0.5, 0.042),
      ...column(['More body text.'], 0.1, 0.38),
    ];
    assert.equal(
      layoutText(lines, markdown),
      '# Big Title\n\nSome body text that goes on.\n\n## Smaller Heading\n\nMore body text.\n',
    );
    // Plain text has no headings: the same paragraphs, as they are.
    assert.equal(
      layoutText(lines, joined),
      'Big Title\n\nSome body text that goes on.\n\nSmaller Heading\n\nMore body text.\n',
    );
  });

  test('a page all of one size has no headings', () => {
    const lines = column(['ONE', 'TWO'], 0.1, 0.1, { h: 0.1, step: 0.3 });
    assert.equal(layoutText(lines, markdown), 'ONE\n\nTWO\n');
  });

  test('kept line breaks show as breaks', () => {
    const lines = column(['first line', 'second line'], 0.1, 0.1);
    assert.equal(
      layoutText(lines, { format: 'Markdown', keepLineBreaks: true }),
      'first line  \nsecond line\n',
    );
  });

  test('what would be markup is escaped, so the text reads as written', () => {
    assert.equal(escapeMarkdown('# not a heading'), '\\# not a heading');
    assert.equal(escapeMarkdown('- not a list'), '\\- not a list');
    assert.equal(escapeMarkdown('1. not a list'), '1\\. not a list');
    assert.equal(escapeMarkdown('> not a quote'), '\\> not a quote');
    assert.equal(
      escapeMarkdown('*bold* _it_ `code` [link] <b> a\\b ~x~'),
      '\\*bold\\* \\_it\\_ \\`code\\` \\[link\\] \\<b> a\\\\b \\~x\\~',
    );
    assert.equal(escapeMarkdown('Price: 12.50'), 'Price: 12.50');
  });
});

describe('a page as full as the helper may send', () => {
  test('is laid out in well under the time a person waits', () => {
    // Scattered small lines chain into rows as wide as the page: the case
    // that once took minutes. The best of three, with room to spare.
    const lines = Array.from({ length: LIMITS.lines }, (_, i) =>
      line(
        `w${i}`,
        ((i * 7919) % 900) / 1000,
        ((i * 104729) % 990) / 1000,
        0.05,
        0.005,
      ),
    );
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      layoutText(lines, markdown);
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 3000, `${Math.round(best)} ms`);
  });
});

describe('an empty picture', () => {
  test('gives no text at all', () => {
    assert.deepEqual(layoutParagraphs([]), []);
    assert.equal(layoutText([], plain), '');
    assert.equal(layoutText([line('   ', 0.1, 0.1)], markdown), '');
  });
});

describe('Extract Text, run on the fake helper', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'extract-text-')));
  after(() => rmSync(root, { recursive: true, force: true }));
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const capabilities: Capabilities = {
    macos: '27.0.1',
    text: { available: true, languages: ['en-US', 'fr-FR'] },
    subject: { available: true },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  };
  const mac: MacState = { status: 'known', capabilities };

  let made = 0;
  /** Runs Extract Text on `file` with `values`, the fake helper set by
   *  `env`, and waits for it to end; with what the helper was sent. */
  async function extract(
    file: string,
    values: Record<string, unknown> = {},
    env: Record<string, string> = {},
  ) {
    made += 1;
    const out = path.join(root, `out-${made}`);
    const log = path.join(root, `log-${made}`);
    mkdirSync(out);
    const runner = new HelperRunner({
      program: () => ({ file: process.execPath, args: [fake] }),
      env: { FAKE_HELPER_LOG: log, ...env },
    });
    const engines = new Engines({
      tools: [{ id: 'extract-text', name: 'Extract Text', area: 'text' }],
      mac: () => mac,
      run: (command, request, more) => runner.run(command, request, more),
    });
    setEngines(engines);
    try {
      const tools = new ToolQueue({
        handlers: new Map([
          ['extract-text', handler as unknown as ToolHandler],
        ]),
        getFfmpeg: () => null,
        getOutputDir: () => out,
        macChoices: () => ({
          'text-languages': capabilities.text.languages,
          'speech-languages': [],
          'translation-languages': [],
        }),
        engineOffers: (id) => engines.offersFor(id),
      });
      const [job] = tools.run('extract-text', {
        files: [file],
        links: [],
        values: { ...defaultValues(options), ...values },
      });
      const ended = await new Promise<ToolJob>((resolve) => {
        const check = () => {
          const now = tools.list().find((one) => one.id === job.id)!;
          if (now.status !== 'queued' && now.status !== 'running') {
            tools.off('job-updated', check);
            resolve(now);
          }
        };
        tools.on('job-updated', check);
        check();
      });
      let sent: { command: string; request: Record<string, unknown> }[] = [];
      try {
        sent = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((entry) => {
            const at = entry.indexOf(' ');
            return {
              command: entry.slice(0, at),
              request: JSON.parse(entry.slice(at + 1)),
            };
          });
      } catch {
        // Nothing was sent.
      }
      return { job: ended, outputs: tools.outputsOf(job.id), out, sent };
    } finally {
      setEngines(null);
      runner.stop();
    }
  }

  const picture = path.join(root, 'Receipt.png');
  writeFileSync(picture, 'a picture');

  test('saves the text it read beside nothing else, as <name>.txt', async () => {
    const { job, outputs, sent } = await extract(picture);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(
      outputs.map((one) => path.basename(one)),
      ['Receipt.txt'],
    );
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
    assert.deepEqual(sent, [
      {
        command: 'recognize-text',
        request: { images: [picture], languages: 'auto' },
      },
    ]);
  });

  test('a camera RAW file is made a picture first, so no engine opens it', async () => {
    // sips stood in for: it decodes any RAW file to a 64 × 48 TIFF.
    const decoded: string[] = [];
    const rawOs: OsImage = {
      available: () => true,
      decode: () => Promise.reject(new Error('Not this.')),
      decodeRaw: async (input, output) => {
        decoded.push(path.basename(input));
        writeFileSync(
          output,
          tiff({ picture: { width: 64, height: 48 }, fields: [] }),
        );
      },
      encodeHeic: () => Promise.reject(new Error('Not this.')),
    };
    const made: string[] = [];
    setImageRunner({
      run: async (job, { signal }) => {
        const result = await processImage(job, { os: rawOs, signal });
        if (result.file) made.push(result.file);
        return result;
      },
    });
    try {
      const raw = path.join(root, 'Whiteboard.DNG');
      writeFileSync(raw, dngLike());
      const { job, outputs, sent } = await extract(raw);
      assert.equal(job.status, 'done', job.error ?? '');
      assert.deepEqual(decoded, ['source.dng']);
      assert.equal(made.length, 1);
      // The engine was given the PNG made of it, which is gone afterwards.
      assert.deepEqual(sent[0].request.images, [made[0]]);
      assert.equal(path.extname(made[0]), '.png');
      assert.ok(!existsSync(made[0]));
      assert.deepEqual(
        outputs.map((one) => path.basename(one)),
        ['Whiteboard.txt'],
      );
      // How the worker made it, as of a RAW file LibRaw made, is said
      // with the text.
      const said =
        'Made with LibRaw, as macOS can’t open this camera’s files yet.';
      setImageRunner({
        run: async (job, { signal }) => ({
          ...(await processImage(job, { os: rawOs, signal })),
          note: said,
        }),
      });
      const noted = await extract(raw);
      assert.equal(noted.job.status, 'done', noted.job.error ?? '');
      assert.equal(noted.job.note, said);
      // One macOS can't read is said plainly, and nothing reaches an engine.
      const refusing: OsImage = {
        ...rawOs,
        decodeRaw: () => Promise.reject(new ImageError(RAW_UNREADABLE)),
      };
      setImageRunner({
        run: (job, { signal }) => processImage(job, { os: refusing, signal }),
      });
      const failed = await extract(raw);
      assert.equal(failed.job.status, 'failed');
      assert.equal(
        failed.job.error,
        'macOS can’t open this camera’s RAW files yet.',
      );
      assert.deepEqual(failed.sent, []);
    } finally {
      setImageRunner(null);
    }
  });

  test('a picture with a transparent background is read on white', async () => {
    // Black text on nothing, as a screenshot of a label often is: read as
    // it is, it is black on black.
    const black = { r: 0, g: 0, b: 0, alpha: 1 };
    const clear = { r: 0, g: 0, b: 0, alpha: 0 };
    const label = path.join(root, 'Label.png');
    await sharp({
      create: { width: 40, height: 20, channels: 4, background: clear },
    })
      .composite([
        {
          input: {
            create: { width: 20, height: 6, channels: 4, background: black },
          },
          left: 10,
          top: 7,
        },
      ])
      .png()
      .toFile(label);
    const noOs: OsImage = {
      available: () => false,
      decode: () => Promise.reject(new Error('Not this.')),
      decodeRaw: () => Promise.reject(new Error('Not this.')),
      encodeHeic: () => Promise.reject(new Error('Not this.')),
    };
    // What the engine is given, looked at before it is deleted.
    const made: { file: string; corner: number[]; middle: number[] }[] = [];
    setImageRunner({
      run: async (job, { signal }) => {
        const result = await processImage(job, { os: noOs, signal });
        if (result.file) {
          const { data, info } = await sharp(result.file)
            .raw()
            .toBuffer({ resolveWithObject: true });
          const at = (x: number, y: number) => {
            const start = (y * info.width + x) * info.channels;
            return [...data.subarray(start, start + info.channels)];
          };
          made.push({
            file: result.file,
            corner: at(0, 0),
            middle: at(20, 10),
          });
        }
        return result;
      },
    });
    try {
      const { job, outputs, sent } = await extract(label);
      assert.equal(job.status, 'done', job.error ?? '');
      assert.equal(job.note, undefined);
      assert.equal(made.length, 1);
      const [one] = made;
      assert.deepEqual(sent[0].request.images, [one.file]);
      // White where it was clear, black where the text was, and nothing
      // left see-through.
      assert.deepEqual(one.corner.slice(0, 3), [255, 255, 255]);
      assert.deepEqual(one.middle.slice(0, 3), [0, 0, 0]);
      assert.ok(one.corner.length === 3 || one.corner[3] === 255);
      // The copy is gone once read; the picture is as it was.
      assert.ok(!existsSync(one.file));
      assert.ok(existsSync(label));
      assert.deepEqual(
        outputs.map((file) => path.basename(file)),
        ['Label.txt'],
      );

      // One with nothing see-through is read as it is.
      const opaque = path.join(root, 'Opaque.png');
      await sharp({
        create: { width: 40, height: 20, channels: 3, background: '#fff' },
      })
        .png()
        .toFile(opaque);
      const plain = await extract(opaque);
      assert.equal(plain.job.status, 'done', plain.job.error ?? '');
      assert.deepEqual(plain.sent[0].request.images, [opaque]);
      assert.equal(made.length, 1);

      // And so is one the worker can't open, for the engine to judge.
      setImageRunner({
        run: () => Promise.reject(new ImageError('This image is damaged.')),
      });
      const unopened = await extract(label);
      assert.equal(unopened.job.status, 'done', unopened.job.error ?? '');
      assert.deepEqual(unopened.sent[0].request.images, [label]);
    } finally {
      setImageRunner(null);
    }
  });

  test('the worker takes white behind a picture only as it is asked', () => {
    assert.deepEqual(checkOp({ kind: 'flatten' }), { kind: 'flatten' });
    assert.equal(checkOp({ kind: 'flatten', format: 'jpeg' }), null);
  });

  test('Markdown, in the language chosen', async () => {
    const lines = [
      line('Menu', 0.1, 0.05, 0.3, 0.07),
      ...column(['Soup of the day', 'with bread'], 0.1, 0.2),
    ];
    const { job, outputs, sent } = await extract(
      picture,
      { format: 'Markdown', language: 'fr-FR', keepLineBreaks: false },
      { FAKE_HELPER_LINES: JSON.stringify(lines) },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(path.basename(outputs[0]), 'Receipt.md');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      '# Menu\n\nSoup of the day with bread\n',
    );
    assert.deepEqual(sent[0].request.languages, ['fr-FR']);
  });

  test('a language this Mac can’t read is refused before anything runs', async () => {
    await assert.rejects(
      extract(picture, { language: 'xx-YY' }),
      /This Mac can’t work in that language/,
    );
  });

  test('a picture with no text is said plainly, and nothing is saved', async () => {
    const { job, outputs, out } = await extract(
      picture,
      {},
      { FAKE_HELPER_LINES: '[]' },
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'No text was found in Receipt.png.');
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(out), []);
  });

  test('the helper’s own words are never shown; the reason is', async () => {
    const { job } = await extract(
      picture,
      {},
      { FAKE_HELPER: 'error', FAKE_HELPER_ERROR: 'unreadable' },
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'Receipt.png can’t be read as a picture.');
  });

  test('a recognizer that wasn’t ready is tried once more by itself', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { job, outputs, sent } = await extract(
      picture,
      {},
      { FAKE_HELPER_NOT_READY: '[1]' },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
  });

  test('a name the helper can’t be sent is read through a plain link', async () => {
    const odd = path.join(root, 'line\nbreak.png');
    writeFileSync(odd, 'a picture');
    const { job, sent } = await extract(odd);
    assert.equal(job.status, 'done', job.error ?? '');
    const [image] = sent[0].request.images as string[];
    assert.notEqual(image, odd);
    assert.match(path.basename(image), /^file-0\.png$/);
    // The link is gone once it has been read, and the picture is still there.
    assert.throws(() => readFileSync(image));
    assert.equal(readFileSync(odd, 'utf8'), 'a picture');
  });
});

describe('Extract Text’s words and launch', () => {
  test('each reason in words, naming the picture', () => {
    assert.match(
      recognitionProblem('language-missing', 'a.png'),
      /Choose another under Language/,
    );
    assert.match(
      recognitionProblem('too-long', 'a.png'),
      /a\.png is too large/,
    );
    assert.equal(
      recognitionProblem('failed', 'a.png'),
      'The text in a.png couldn’t be read. Try again.',
    );
  });

  test('runs on a held picture or PDF; a locked PDF opens it', () => {
    const facts = { name: 'a', ext: 'png', count: 1 } as const;
    assert.equal(launch.refuses?.({ ...facts, kind: 'image' }) ?? null, null);
    assert.equal(
      launch.refuses?.({ ...facts, ext: 'pdf', kind: 'pdf' }) ?? null,
      null,
    );
    assert.ok(
      launch.needsPage?.({ ...facts, ext: 'pdf', kind: 'pdf', locked: true }),
    );
  });

  test('keeps line breaks unless told not to', () => {
    assert.equal(defaultValues(options).keepLineBreaks, true);
  });
});
