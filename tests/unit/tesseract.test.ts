// SPDX-License-Identifier: GPL-3.0-or-later
// Extract Text on Tesseract, the downloaded engine: its languages under the
// app's own codes, which language files a run reads, its TSV turned into
// the lines with boxes macOS's engine gives, and runs of a fake `tesseract`
// that checks what the real one would: only checked files, only a PNG of
// the run's own, nothing left behind, and failures in the tool's own
// words. Then the Language option with it, and Extract Text run on it.
import assert from 'node:assert/strict';
import {
  chmodSync,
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
import { after, beforeEach, describe, test } from 'node:test';

import { EngineError, Engines, setEngines } from '../../main/engines';
import { Tesseract } from '../../main/engines/tesseract';
import { HelperError } from '../../main/helper/run';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import { publishedParts } from '../../main/toolkits/publishedParts';
import {
  type DownloadPart,
  MACOS,
  engineOffers,
  languageChoices,
} from '../../shared/engines';
import type {
  Capabilities,
  RecognizedLine,
} from '../../shared/helper/protocol';
import { type MacState, languageLabel } from '../../shared/helper/reasons';
import { isLanguageCode } from '../../shared/languages';
import {
  TESSERACT_LANGUAGES,
  languageParts,
  linesFromTsv,
  runLanguages,
  tessdataPart,
  tesseractArgs,
  tesseractChoices,
  tesseractCode,
  tesseractFailure,
  tesseractTag,
} from '../../shared/text/tesseract';
import {
  type ToolJob,
  defaultValues,
  macChoiceProblem,
  onEngines,
} from '../../shared/tools';
import handler from '../../tools/text/extract-text/handler';
import { options } from '../../tools/text/extract-text/options';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `lines`, with each share in their boxes and confidence rounded, so
 *  they compare without the last bits of a division. */
const rounded = (lines: RecognizedLine[]) =>
  lines.map((line) => ({
    ...line,
    box: line.box.map((value) => Math.round(value * 1e6) / 1e6),
    confidence: Math.round(line.confidence * 1e6) / 1e6,
  }));

/** A row of Tesseract's TSV. */
const row = (...cells: (string | number)[]) => cells.join('\t');
const HEADER = row(
  'level',
  'page_num',
  'block_num',
  'par_num',
  'line_num',
  'word_num',
  'left',
  'top',
  'width',
  'height',
  'conf',
  'text',
);

describe('Tesseract’s languages', () => {
  test('each is named by the app’s own code, once, and has a name', () => {
    const tags = Object.values(TESSERACT_LANGUAGES);
    assert.equal(new Set(tags).size, tags.length);
    for (const [code, tag] of Object.entries(TESSERACT_LANGUAGES)) {
      assert.ok(isLanguageCode(tag), tag);
      assert.notEqual(languageLabel(tag), tag, `${tag} has no name`);
      assert.equal(tesseractCode(tag), code);
      assert.equal(tesseractTag(code), tag);
    }
    assert.equal(tesseractTag('chi_sim'), 'zh-Hans');
    assert.equal(tesseractCode('en'), 'eng');
  });

  test('each is published, fast and better', () => {
    const ids = new Set(publishedParts.map((part) => part.id));
    for (const code of Object.keys(TESSERACT_LANGUAGES)) {
      assert.ok(ids.has(`tessdata-fast-${code}`), code);
      assert.ok(ids.has(`tessdata-best-${code}`), code);
    }
  });

  test('files that aren’t a language a person reads aren’t offered', () => {
    for (const code of ['osd', 'equ', 'jpn_vert', 'ita_old', 'frk']) {
      assert.equal(tesseractTag(code), null);
      assert.equal(tessdataPart(`tessdata-fast-${code}`), null);
    }
    assert.equal(tessdataPart('tessdata-fast-script-Latin'), null);
    assert.equal(tessdataPart('tesseract'), null);
    assert.equal(tesseractTag('constructor'), null);
    assert.equal(tesseractCode('xx'), null);
    assert.deepEqual(tessdataPart('tessdata-best-chi_sim'), {
      kind: 'best',
      code: 'chi_sim',
    });
  });

  test('the better file is read where both are downloaded', () => {
    const chosen = languageParts([
      'tessdata-best-eng',
      'tessdata-fast-eng',
      'tessdata-fast-fra',
      'tessdata-fast-osd',
      'whisper-small',
    ]);
    assert.deepEqual(
      [...chosen],
      [
        ['eng', 'tessdata-best-eng'],
        ['fra', 'tessdata-fast-fra'],
      ],
    );
    assert.deepEqual(
      [...languageParts(['tessdata-fast-eng', 'tessdata-best-eng'])],
      [['eng', 'tessdata-best-eng']],
    );
  });

  test('the Language option offers those downloaded', () => {
    assert.deepEqual(tesseractChoices(['eng', 'chi_sim', 'osd']), [
      'en',
      'zh-Hans',
    ]);
  });

  test('Automatic reads English first, then every other one downloaded', () => {
    const have = new Set(['fra', 'deu', 'eng']);
    assert.deepEqual(runLanguages('auto', have), ['eng', 'deu', 'fra']);
    assert.deepEqual(runLanguages('auto', new Set(['fra'])), ['fra']);
    assert.equal(runLanguages('auto', new Set()), null);
  });

  test('a language chosen must be downloaded', () => {
    const have = new Set(['eng', 'fra']);
    assert.deepEqual(runLanguages(['fr'], have), ['fra']);
    assert.deepEqual(runLanguages(['fr', 'en', 'fr'], have), ['fra', 'eng']);
    assert.equal(runLanguages(['de'], have), null);
    assert.equal(runLanguages(['fr-FR'], have), null);
    assert.equal(runLanguages([], have), null);
  });
});

describe('what Tesseract is run with', () => {
  test('the picture, its TSV on stdout, and the files to read with', () => {
    assert.deepEqual(
      tesseractArgs('/run/picture-0.png', '/run/tessdata', ['eng', 'fra']),
      [
        '/run/picture-0.png',
        'stdout',
        '--tessdata-dir',
        '/run/tessdata',
        '-l',
        'eng+fra',
        '-c',
        'tessedit_create_tsv=1',
      ],
    );
  });

  test('never a path that could be read as an option', () => {
    assert.throws(() => tesseractArgs('-l', '/run/tessdata', ['eng']));
    assert.throws(() => tesseractArgs('/a.png', 'tessdata', ['eng']));
  });
});

describe('lines from Tesseract’s TSV', () => {
  const page = row(1, 1, 0, 0, 0, 0, 0, 0, 2000, 1000, -1, '');

  test('words are joined into their line, with its box as shares', () => {
    const lines = rounded(
      linesFromTsv(
        [
          HEADER,
          page,
          row(2, 1, 1, 0, 0, 0, 200, 100, 1000, 200, -1, ''),
          row(3, 1, 1, 1, 0, 0, 200, 100, 1000, 200, -1, ''),
          row(4, 1, 1, 1, 1, 0, 200, 100, 1000, 50, -1, ''),
          row(5, 1, 1, 1, 1, 1, 200, 100, 300, 50, 96, 'Total'),
          row(5, 1, 1, 1, 1, 2, 600, 100, 200, 50, 80, '£12.50'),
          row(4, 1, 1, 1, 2, 0, 200, 200, 500, 50, -1, ''),
          row(5, 1, 1, 1, 2, 1, 200, 200, 500, 50, 70, 'Thanks'),
        ].join('\n'),
      ),
    );
    assert.deepEqual(lines, [
      { text: 'Total £12.50', box: [0.1, 0.1, 0.5, 0.05], confidence: 0.88 },
      { text: 'Thanks', box: [0.1, 0.2, 0.25, 0.05], confidence: 0.7 },
    ]);
  });

  test('lines with no words, and words of only spaces, are left out', () => {
    const lines = linesFromTsv(
      [
        page,
        row(4, 1, 1, 1, 1, 0, 0, 0, 10, 10, -1, ''),
        row(5, 1, 1, 1, 1, 1, 0, 0, 10, 10, 95, ' '),
        row(4, 1, 2, 1, 1, 0, 0, 20, 10, 10, -1, ''),
      ].join('\r\n'),
    );
    assert.deepEqual(lines, []);
  });

  test('a word with no confidence counts for none', () => {
    const [line] = linesFromTsv(
      [
        page,
        row(4, 1, 1, 1, 1, 0, 0, 0, 100, 10, -1, ''),
        row(5, 1, 1, 1, 1, 1, 0, 0, 50, 10, -1, 'a'),
        row(5, 1, 1, 1, 1, 2, 50, 0, 50, 10, 60, 'b'),
      ].join('\n'),
    );
    assert.equal(line.confidence, 0.6);
  });

  test('a box is kept inside the picture, whatever the table says', () => {
    const [line] = rounded(
      linesFromTsv(
        [
          page,
          row(4, 1, 1, 1, 1, 0, 1900, -50, 400, 100, -1, ''),
          row(5, 1, 1, 1, 1, 1, 1900, -50, 400, 100, 250, 'edge'),
        ].join('\n'),
      ),
    );
    assert.deepEqual(line.box, [0.95, 0, 0.05, 0.05]);
    assert.equal(line.confidence, 1);
    for (const value of line.box) assert.ok(value >= 0 && value <= 1);
  });

  test('anything not a row of the table, or of a second page, is ignored', () => {
    const lines = linesFromTsv(
      [
        'Estimating resolution as 300',
        page,
        row(4, 'x', 1, 1, 1, 0, 0, 0, 10, 10, -1, ''),
        row(4, 2, 1, 1, 1, 0, 0, 0, 10, 10, -1, ''),
        row(5, 2, 1, 1, 1, 1, 0, 0, 10, 10, 90, 'other'),
        '5\t1\t1',
      ].join('\n'),
    );
    assert.deepEqual(lines, []);
  });

  test('without the page’s size there are no lines', () => {
    assert.deepEqual(
      linesFromTsv(
        [
          row(4, 1, 1, 1, 1, 0, 0, 0, 10, 10, -1, ''),
          row(5, 1, 1, 1, 1, 1, 0, 0, 10, 10, 90, 'word'),
        ].join('\n'),
      ),
      [],
    );
    assert.deepEqual(linesFromTsv(''), []);
  });
});

describe('why Tesseract failed, as the helper says it', () => {
  test('by what it wrote', () => {
    assert.equal(
      tesseractFailure(["Failed loading language 'fra'"]),
      'language-missing',
    );
    assert.equal(
      tesseractFailure(['Error in pixReadStream: Unknown format']),
      'unreadable',
    );
    assert.equal(
      tesseractFailure(['Error, cannot read input file /x.png']),
      'unreadable',
    );
    assert.equal(tesseractFailure(['Segmentation fault']), 'failed');
    assert.equal(tesseractFailure([]), 'failed');
  });
});

/** A place with a fake `tesseract` installed, and the language files asked
 *  for, as InstalledEngines would give them. */
function setUp(languages: string[] = ['tessdata-fast-eng']) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tesseract-')));
  const fake = path.resolve(__dirname, '../fakes/tesseract.mjs');
  const program = path.join(root, 'parts', 'tesseract', 'bin', 'tesseract');
  mkdirSync(path.dirname(program), { recursive: true });
  writeFileSync(
    program,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
  );
  chmodSync(program, 0o755);
  const installed = new Set(['tesseract', ...languages]);
  /** Parts whose files no longer match their hash. */
  const changed = new Set<string>();
  const files = (id: string, relative: string) =>
    path.join(root, 'parts', id, relative);
  for (const id of languages) {
    const code = tessdataPart(id)?.code ?? '';
    mkdirSync(path.join(root, 'parts', id), { recursive: true });
    writeFileSync(files(id, `${code}.traineddata`), `${id} model`);
  }
  const tmp = path.join(root, 'tmp');
  mkdirSync(tmp);
  const log = path.join(root, 'log');
  const parts = {
    installed: (id: string) =>
      installed.has(id)
        ? {
            id,
            release: 'r1',
            version: '1',
            dir: path.join(root, 'parts', id),
            files: {},
            bytes: 1,
          }
        : null,
    file: async (id: string, relative: string) => {
      if (!installed.has(id) || changed.has(id)) return null;
      if (id === 'tesseract')
        return relative === 'bin/tesseract' ? program : null;
      const full = files(id, relative);
      return existsSync(full) ? full : null;
    },
  };
  const picture = (name: string, text: string) => {
    const file = path.join(root, name);
    writeFileSync(file, Buffer.concat([PNG, Buffer.from(text)]));
    return file;
  };
  const runs = (): { args: string[]; files: Record<string, string> }[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  return {
    root,
    tmp,
    parts,
    installed,
    changed,
    picture,
    runs,
    files,
    cleanUp: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('Tesseract, run', () => {
  const before = process.env.FAKE_TESSERACT_LOG;
  // Each test that wants the fake's log says where.
  beforeEach(() => {
    delete process.env.FAKE_TESSERACT_LOG;
  });
  after(() => {
    if (before === undefined) delete process.env.FAKE_TESSERACT_LOG;
    else process.env.FAKE_TESSERACT_LOG = before;
  });
  /** The fake writes what it was run with here. */
  const logTo = (place: ReturnType<typeof setUp>) => {
    process.env.FAKE_TESSERACT_LOG = path.join(place.root, 'log');
  };

  test('each picture’s lines, in order, read with checked files only', async () => {
    const place = setUp(['tessdata-fast-eng']);
    after(place.cleanUp);
    logTo(place);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const fractions: (number | null)[] = [];
    const result = await tesseract.recognize(
      {
        images: [
          place.picture('one.png', 'Offlane\non this Mac'),
          place.picture('two.png', 'Page two'),
        ],
        languages: 'auto',
      },
      { onProgress: (fraction) => fractions.push(fraction) },
    );
    assert.deepEqual(result, {
      pages: [
        {
          lines: [
            { text: 'Offlane', box: [0.1, 0.1, 0.8, 0.03], confidence: 0.905 },
            {
              text: 'on this Mac',
              box: [0.1, 0.15, 0.8, 0.03],
              confidence: 0.905,
            },
          ],
          language: 'en',
        },
        {
          lines: [
            { text: 'Page two', box: [0.1, 0.1, 0.8, 0.03], confidence: 0.905 },
          ],
          language: 'en',
        },
      ],
    });
    assert.deepEqual(fractions, [0, 0.5, 1]);
    const runs = place.runs();
    assert.equal(runs.length, 2);
    for (const [index, run] of runs.entries()) {
      // A copy of the run's own, under a plain name, never the picture.
      assert.equal(path.basename(run.args[0]), `picture-${index}.png`);
      assert.ok(run.args[0].startsWith(place.tmp + path.sep));
      assert.deepEqual(run.args.slice(1, 2), ['stdout']);
      assert.deepEqual(run.args.slice(4), [
        '-l',
        'eng',
        '-c',
        'tessedit_create_tsv=1',
      ]);
      assert.deepEqual(run.files, {
        'eng.traineddata': place.files('tessdata-fast-eng', 'eng.traineddata'),
      });
    }
    // Nothing of the run is left.
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('Automatic reads English and every other language, the better file first', async () => {
    const place = setUp([
      'tessdata-fast-eng',
      'tessdata-best-eng',
      'tessdata-fast-fra',
    ]);
    after(place.cleanUp);
    logTo(place);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const { pages } = await tesseract.recognize({
      images: [place.picture('menu.png', 'Soupe du jour')],
      languages: 'auto',
    });
    assert.equal(pages[0].language, null);
    const [run] = place.runs();
    assert.deepEqual(run.args.slice(4), [
      '-l',
      'eng+fra',
      '-c',
      'tessedit_create_tsv=1',
    ]);
    assert.equal(
      run.files['eng.traineddata'],
      place.files('tessdata-best-eng', 'eng.traineddata'),
    );
  });

  test('a language chosen is the only one read', async () => {
    const place = setUp(['tessdata-fast-eng', 'tessdata-fast-fra']);
    after(place.cleanUp);
    logTo(place);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const { pages } = await tesseract.recognize({
      images: [place.picture('menu.png', 'Soupe')],
      languages: ['fr'],
    });
    assert.equal(pages[0].language, 'fr');
    assert.deepEqual(place.runs()[0].args.slice(4), [
      '-l',
      'fra',
      '-c',
      'tessedit_create_tsv=1',
    ]);
    assert.deepEqual(Object.keys(place.runs()[0].files), ['fra.traineddata']);
  });

  test('a language not downloaded is missing; one not as downloaded is said so; nothing runs', async () => {
    const place = setUp(['tessdata-fast-eng']);
    after(place.cleanUp);
    logTo(place);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const picture = place.picture('a.png', 'words');
    await assert.rejects(
      tesseract.recognize({ images: [picture], languages: ['de'] }),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'language-missing',
    );
    place.changed.add('tessdata-fast-eng');
    await assert.rejects(
      tesseract.recognize({ images: [picture], languages: 'auto' }),
      (error: unknown) =>
        error instanceof EngineError &&
        /as it was downloaded\. Download it again/.test(error.message),
    );
    assert.deepEqual(place.runs(), []);
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('a program not there, or not as downloaded, is said in words', async () => {
    const place = setUp();
    after(place.cleanUp);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const picture = place.picture('a.png', 'words');
    place.changed.add('tesseract');
    await assert.rejects(
      tesseract.recognize({ images: [picture], languages: 'auto' }),
      (error: unknown) =>
        error instanceof EngineError &&
        /Tesseract isn’t downloaded any more/.test(error.message),
    );
    place.changed.clear();
    place.installed.delete('tesseract');
    await assert.rejects(
      tesseract.recognize({ images: [picture], languages: 'auto' }),
      EngineError,
    );
  });

  test('a picture that isn’t a PNG is copied as one first, in the run’s folder', async () => {
    const place = setUp();
    after(place.cleanUp);
    logTo(place);
    const asked: string[] = [];
    const tesseract = new Tesseract({
      parts: place.parts,
      tmp: place.tmp,
      toPng: async (input, dir) => {
        asked.push(input);
        assert.deepEqual(readdirSync(dir), []);
        const made = path.join(dir, 'image.png');
        writeFileSync(made, Buffer.concat([PNG, Buffer.from('From a JPEG')]));
        return made;
      },
    });
    const jpeg = path.join(place.root, '-l eng.jpg');
    writeFileSync(jpeg, 'not a PNG');
    const { pages } = await tesseract.recognize({
      images: [jpeg],
      languages: 'auto',
    });
    assert.deepEqual(asked, [jpeg]);
    assert.equal(pages[0].lines[0].text, 'From a JPEG');
    const [run] = place.runs();
    assert.equal(path.basename(run.args[0]), 'image.png');
    assert.ok(run.args[0].startsWith(place.tmp + path.sep));
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('a PNG named as a list of pictures is still read as a picture', async () => {
    const place = setUp();
    after(place.cleanUp);
    logTo(place);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const { pages } = await tesseract.recognize({
      images: [place.picture('notes.txt', 'Listed')],
      languages: 'auto',
    });
    assert.equal(pages[0].lines[0].text, 'Listed');
    assert.equal(path.basename(place.runs()[0].args[0]), 'picture-0.png');
  });

  test('a picture that can’t be copied, or read, is unreadable', async () => {
    const place = setUp();
    after(place.cleanUp);
    const failing = new Tesseract({
      parts: place.parts,
      tmp: place.tmp,
      toPng: async () => {
        throw new Error('This image couldn’t be worked on.');
      },
    });
    const notPng = path.join(place.root, 'broken.heic');
    writeFileSync(notPng, 'broken');
    await assert.rejects(
      failing.recognize({ images: [notPng], languages: 'auto' }),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'unreadable',
    );
    // A copy made anywhere but the folder it was given isn't used.
    const elsewhere = new Tesseract({
      parts: place.parts,
      tmp: place.tmp,
      toPng: async () => path.join(place.root, 'outside.png'),
    });
    await assert.rejects(
      elsewhere.recognize({ images: [notPng], languages: 'auto' }),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'unreadable',
    );
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('Tesseract’s own failures are the helper’s codes, its words kept for logs', async () => {
    const place = setUp();
    after(place.cleanUp);
    const missing = new Tesseract({
      parts: place.parts,
      tmp: place.tmp,
      run: (program, args, more) =>
        import('../../main/engine/runner').then(({ run }) =>
          // A language file Tesseract can't load, though it was linked.
          run(
            program,
            args.map((arg) => (arg === 'eng' ? 'xyz' : arg)),
            more,
          ),
        ),
    });
    await assert.rejects(
      missing.recognize({
        images: [place.picture('a.png', 'words')],
        languages: 'auto',
      }),
      (error: unknown) =>
        error instanceof HelperError &&
        error.code === 'language-missing' &&
        /Failed loading language 'xyz'/.test(error.stderr),
    );
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('cancelling stops Tesseract, and leaves nothing', async () => {
    const place = setUp();
    after(place.cleanUp);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    const controller = new AbortController();
    const running = tesseract.recognize(
      { images: [place.picture('slow.png', 'HANG')], languages: 'auto' },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(
      running,
      (error: unknown) =>
        error instanceof HelperError && error.code === 'cancelled',
    );
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('one that takes too long is stopped', async () => {
    const place = setUp();
    after(place.cleanUp);
    const tesseract = new Tesseract({
      parts: place.parts,
      tmp: place.tmp,
      timeoutMs: 300,
    });
    await assert.rejects(
      tesseract.recognize({
        images: [place.picture('slow.png', 'HANG')],
        languages: 'auto',
      }),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'failed',
    );
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('its languages are those downloaded, once it is', () => {
    const place = setUp(['tessdata-fast-eng', 'tessdata-best-deu']);
    after(place.cleanUp);
    const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
    // In the order they are published; the menu puts them in the person's.
    assert.deepEqual(tesseract.languages(), ['en', 'de']);
    place.installed.delete('tesseract');
    assert.equal(tesseract.languages(), null);
  });
});

/** A Mac that reads English and French as macOS has them. */
const capabilities: Capabilities = {
  macos: '27.0.1',
  text: { available: true, languages: ['en-US', 'fr-FR'] },
  subject: { available: true },
  speech: { available: false, languages: [], installed: [] },
  translation: { available: false, languages: [] },
  model: { availability: 'unsupported-os', contextSize: null },
};
const mac: MacState = { status: 'known', capabilities };
const macLists = {
  'text-languages': capabilities.text.languages,
  'speech-languages': [],
  'translation-languages': [],
};

describe('the Language option with Tesseract', () => {
  // As its offer has it once downloaded: the languages it reads now.
  const tesseract = {
    id: 'tesseract',
    area: 'text' as const,
    languages: ['en', 'cy'],
  };
  const macos = { id: MACOS, area: 'text' as const };

  test('lists its languages in place of the Mac’s, with Automatic', () => {
    assert.deepEqual(
      languageChoices('text-languages', macLists, tesseract, 'Automatic'),
      { list: ['en', 'cy'], automatic: 'Automatic', adds: true },
    );
    assert.deepEqual(
      languageChoices('text-languages', macLists, macos, 'Automatic'),
      { list: ['en-US', 'fr-FR'], automatic: 'Automatic' },
    );
    // Another option's list is the Mac's still.
    assert.deepEqual(
      languageChoices('speech-languages', macLists, tesseract).list,
      [],
    );
  });

  test('lists nothing while the engine isn’t known, so a choice is kept', () => {
    assert.equal(
      languageChoices('text-languages', macLists, undefined, 'Automatic').list,
      undefined,
    );
    // A tool with no engine for the work has the Mac's.
    assert.deepEqual(languageChoices('text-languages', macLists, null).list, [
      'en-US',
      'fr-FR',
    ]);
  });

  test('offers Add Language… with Tesseract only', () => {
    assert.equal(
      languageChoices('text-languages', macLists, tesseract).adds,
      true,
    );
    assert.equal(
      languageChoices('text-languages', macLists, macos).adds,
      undefined,
    );
    assert.equal(
      languageChoices('speech-languages', macLists, {
        id: 'whisper-small',
        area: 'speech',
        languages: ['en', 'fr'],
      }).adds,
      undefined,
    );
  });

  test('the offer carries the languages read now; Whisper’s its own', () => {
    const sources = {
      mac,
      part: () => null,
      installed: () => 1,
      toolkit: () => null,
    };
    const text = engineOffers('text', 'Extract Text', {
      ...sources,
      languages: (id: string) => (id === 'tesseract' ? ['en', 'cy'] : null),
    });
    assert.deepEqual(text.find((one) => one.id === 'tesseract')?.languages, [
      'en',
      'cy',
    ]);
    // macOS's has none of its own: the Mac's list holds.
    assert.equal(text[0].languages, undefined);
    const speech = engineOffers('speech', 'Transcribe', sources);
    assert.ok(
      speech
        .find((one) => one.id === 'whisper-small')
        ?.languages?.includes('sw'),
    );
  });

  test('a run on Tesseract takes its languages, and the Mac’s with their region where it has them', () => {
    const check = (language: string) => {
      const seen = onEngines(
        options,
        macLists,
        { engine: 'tesseract', language },
        () => tesseract,
      );
      return {
        problem: macChoiceProblem(seen.options, seen.raw, seen.choices),
        sent: (seen.raw as { language: string }).language,
      };
    };
    assert.deepEqual(check(''), { problem: null, sent: '' });
    assert.deepEqual(check('cy'), { problem: null, sent: 'cy' });
    assert.deepEqual(check('en-US'), { problem: null, sent: 'en' });
    assert.match(check('fr-FR').problem ?? '', /can’t work in that language/);
  });
});

describe('Extract Text on Tesseract', () => {
  const place = setUp(['tessdata-fast-eng', 'tessdata-fast-cym']);
  after(place.cleanUp);
  const before = process.env.FAKE_TESSERACT_LOG;
  after(() => {
    if (before === undefined) delete process.env.FAKE_TESSERACT_LOG;
    else process.env.FAKE_TESSERACT_LOG = before;
  });

  const tesseract = new Tesseract({ parts: place.parts, tmp: place.tmp });
  /** Tesseract's parts as the download sheet would list them. */
  const part = (id: string): DownloadPart | null =>
    id === 'tesseract' || id === 'tessdata-fast-eng'
      ? {
          id,
          name: id,
          role: id === 'tesseract' ? 'program' : 'language',
          version: '1',
          bytes: 1_000_000,
          licence: { name: 'Apache-2.0', url: 'https://example.com' },
          madeBy: 'tesseract-ocr',
          sha256: '',
        }
      : null;
  const engines = new Engines({
    tools: [{ id: 'extract-text', name: 'Extract Text', area: 'text' }],
    mac: () => mac,
    run: () => Promise.reject(new Error('The helper isn’t used here.')),
    part,
    installed: (id) => (place.parts.installed(id) ? 1_000_000 : null),
    downloaded: (id) => (id === 'tesseract' ? tesseract.run : null),
    languages: (id) => (id === 'tesseract' ? tesseract.languages() : null),
  });
  let made = 0;

  /** Runs Extract Text on `file` with `values`, on these engines. */
  async function extract(file: string, values: Record<string, unknown>) {
    made += 1;
    const out = path.join(place.root, `out-${made}`);
    mkdirSync(out);
    process.env.FAKE_TESSERACT_LOG = path.join(place.root, `log-${made}`);
    setEngines(engines);
    try {
      const tools = new ToolQueue({
        handlers: new Map([
          ['extract-text', handler as unknown as ToolHandler],
        ]),
        getFfmpeg: () => null,
        getOutputDir: () => out,
        macChoices: () => macLists,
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
      return { job: ended, outputs: tools.outputsOf(job.id) };
    } finally {
      setEngines(null);
    }
  }

  test('offers Tesseract with the languages downloaded', () => {
    const offers = engines.offersFor('extract-text');
    const offer = offers.find((one) => one.id === 'tesseract');
    assert.equal(offer?.ready, true);
    assert.deepEqual(offer?.languages, ['cy', 'en']);
    // macOS's list is the Mac's.
    assert.equal(offers[0].languages, undefined);
  });

  test('saves the text Tesseract read, in a language only it has', async () => {
    const picture = place.picture('Arwydd.png', 'Croeso i Gymru');
    const { job, outputs } = await extract(picture, {
      engine: 'tesseract',
      language: 'cy',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(
      outputs.map((one) => path.basename(one)),
      ['Arwydd.txt'],
    );
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Croeso i Gymru\n');
    assert.deepEqual(readdirSync(place.tmp), []);
  });

  test('a language of the Mac’s that Tesseract hasn’t is refused before anything runs', async () => {
    const picture = place.picture('Menu.png', 'Soupe');
    await assert.rejects(
      extract(picture, { engine: 'tesseract', language: 'fr-FR' }),
      /This Mac can’t work in that language/,
    );
  });

  test('a language only Tesseract has is refused on macOS', async () => {
    const picture = place.picture('Arwydd.png', 'Croeso');
    await assert.rejects(
      extract(picture, { engine: 'macos', language: 'cy' }),
      /This Mac can’t work in that language/,
    );
  });

  test('a language removed since is said in the tool’s words', async () => {
    const picture = place.picture('Sign.png', 'Hello');
    const changed = new Tesseract({
      parts: {
        ...place.parts,
        // Removed after the languages were listed.
        file: async (id: string, relative: string) =>
          id === 'tessdata-fast-eng' ? null : place.parts.file(id, relative),
        installed: (id: string) =>
          id === 'tessdata-fast-eng' ? null : place.parts.installed(id),
      },
      tmp: place.tmp,
    });
    await assert.rejects(
      changed.run('recognize-text', { images: [picture], languages: ['en'] }),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'language-missing',
    );
  });

  test('Tesseract does text recognition only', async () => {
    await assert.rejects(
      engines.run('text', 'tesseract', {
        command: 'lift-subject',
        input: { image: '/a.png', out: '/b.png', crop: false },
      }),
      EngineError,
    );
    await assert.rejects(
      tesseract.run('count-tokens', { text: 'x' }),
      EngineError,
    );
  });
});
