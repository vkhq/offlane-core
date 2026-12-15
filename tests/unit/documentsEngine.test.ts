// SPDX-License-Identifier: GPL-3.0-or-later
// The Office document converter: run with fixed arguments in a folder of
// its own inside the job's folder, one conversion at a time, stopped by
// SIGTERM when cancelled or past its time; every exit told in plain words
// that never carry what the converter said; and nothing left behind but
// the file asked for. The program is a fake: a fake runner for each exit,
// and a small script run for real for cancelling.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  OFFICE_TO_PDF_EXTENSIONS,
  PDF_TO_OFFICE_FORMATS,
  PDFA_LEVELS,
} from '../../shared/documentFormats';
import type { run, RunOptions, RunResult } from '../../src/engine/runner';
import {
  type DocumentConverter,
  DocumentConvertError,
  documentConverterAvailable,
  officeToPdf,
  pdfaLevelOf,
  pdfToOffice,
  pdfToPdfa,
  setDocumentConverter,
  ToolkitDocumentConverter,
  Turns,
} from '../../src/engines/documents';
import { EngineError } from '../../src/engines/index';
import { ToolkitMissingError } from '../../src/toolkits/store';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'documents-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const PROGRAM = '/toolkits/documents/standard/bin/office-convert';

/** What each kind of output starts with, as the converter writes it. */
const BYTES: Record<string, string> = {
  pdf: '%PDF-1.7\n',
  rtf: '{\\rtf1\\ansi hello}',
  zip: 'PK\x03\x04rest of a zip',
};
const bytesFor = (file: string) => {
  const extension = path.extname(file).slice(1);
  return BYTES[extension] ?? BYTES.zip;
};

/** What a fake run does once started: given its arguments and options. */
type Behaviour = (args: string[], options: RunOptions) => Promise<RunResult>;

const ended = (code: number | null, more: Partial<RunResult> = {}) => ({
  code,
  killed: false,
  timedOut: false,
  // What the converter says is its own: none of it may reach a person.
  stderrTail: [
    'office-convert: can’t read: /Users/someone/Secret Plans.docx',
    'Exception in thread "main" java.lang.OutOfMemoryError',
  ],
  ...more,
});

/** Writes the output asked for, as the converter would, and ends 0. */
const converts: Behaviour = async (args) => {
  const out = args.at(-1)!;
  writeFileSync(out, bytesFor(out));
  return ended(0);
};

/** Ends with `code`, having made nothing. */
const exits =
  (code: number | null): Behaviour =>
  async () =>
    ended(code);

/** Never ends of itself: only a stop (resolving as killed) or the time
 *  limit (as timed out) ends it. */
const hangs: Behaviour = (_args, options) =>
  new Promise((resolve) => {
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => resolve(ended(null, { killed: true, timedOut: true })),
            options.timeoutMs,
          );
    const stop = () => {
      clearTimeout(timer);
      resolve(ended(null, { killed: true }));
    };
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener('abort', stop, { once: true });
  });

type Call = { program: string; args: string[]; options: RunOptions };

/** A runner that records each call and does `behaviour`. */
function fakeRunner(behaviour: Behaviour = converts) {
  const calls: Call[] = [];
  let running = 0;
  let most = 0;
  const runner = (async (program, args, options = {}) => {
    calls.push({ program, args, options });
    running += 1;
    most = Math.max(most, running);
    try {
      return await behaviour(args, options);
    } finally {
      running -= 1;
    }
  }) as typeof run;
  return { runner, calls, most: () => most };
}

let jobs = 0;
/** A job's folder, with an input file of `name` in it. */
function job(name = 'Report.docx', bytes = 'some document') {
  jobs += 1;
  const dir = path.join(tmp, `job-${jobs}`);
  mkdirSync(dir);
  const input = path.join(dir, name);
  writeFileSync(input, bytes);
  return { dir, input };
}

/** A converter over a fake runner, with a line of its own. */
function converter(
  behaviour: Behaviour = converts,
  more: { program?: () => string | null; timeoutMs?: number } = {},
) {
  const fake = fakeRunner(behaviour);
  const made = new ToolkitDocumentConverter({
    program: more.program ?? (() => PROGRAM),
    run: fake.runner,
    timeoutMs: more.timeoutMs,
    turns: new Turns(),
  });
  return { converter: made, ...fake };
}

/** Rejects with a DocumentConvertError of `code` and exactly `message`. */
async function refuses(
  promise: Promise<unknown>,
  code: string,
  message: string | RegExp,
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DocumentConvertError, String(error));
    assert.ok(error instanceof EngineError);
    assert.equal(error.code, code);
    if (typeof message === 'string') assert.equal(error.message, message);
    else assert.match(error.message, message);
    // Never the converter's words, a path, or a stack.
    for (const text of [error.message, error.detail]) {
      assert.doesNotMatch(text, /Secret|Users|java|Exception|\/(tmp|toolkits)/);
      assert.ok(!text.includes(tmp));
    }
    return true;
  });
}

describe('making an Office file into a PDF', () => {
  test('runs to-pdf with fixed arguments, in a folder of its own, and leaves only the PDF', async () => {
    const { converter: documents, calls } = converter();
    const { dir, input } = job('Q3 Report.DOCX');
    const out = path.join(dir, 'Q3 Report.pdf');
    await documents.toPdf(input, out);

    assert.equal(calls.length, 1);
    const [{ program, args, options }] = calls;
    assert.equal(program, PROGRAM);
    assert.equal(args.length, 3);
    assert.equal(args[0], 'to-pdf');
    // Plain names, with the extension that says the input's kind, in a
    // folder made for the run inside the job's own.
    const work = path.dirname(args[1]);
    assert.equal(path.dirname(work), dir);
    assert.match(path.basename(work), /^\.document-convert-/);
    assert.equal(args[1], path.join(work, 'input.docx'));
    assert.equal(args[2], path.join(work, 'output.pdf'));
    assert.equal(options.cwd, work);
    assert.equal(options.stopSignal, 'SIGTERM');
    assert.ok(options.timeoutMs! > 330_000, 'past its own limit');

    assert.equal(readFileSync(out, 'utf8'), BYTES.pdf);
    assert.deepEqual(readdirSync(dir).sort(), [
      'Q3 Report.DOCX',
      'Q3 Report.pdf',
    ]);
  });

  test('the input is linked in, never copied or changed', async () => {
    let linked = '';
    const { converter: documents } = converter(async (args) => {
      linked = readlinkSync(args[1]);
      return converts(args, {});
    });
    const { dir, input } = job('notes.txt');
    await documents.toPdf(input, path.join(dir, 'notes.pdf'));
    assert.equal(linked, input);
    assert.equal(readFileSync(input, 'utf8'), 'some document');
  });

  test('every kind it reads is taken; another is refused before anything runs', async () => {
    for (const extension of OFFICE_TO_PDF_EXTENSIONS) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job(`file.${extension}`);
      await documents.toPdf(input, path.join(dir, 'file.pdf'));
      assert.equal(path.basename(calls[0].args[1]), `input.${extension}`);
    }
    for (const name of ['file.pdf', 'file.pages', 'file.exe', 'file']) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job(name);
      await refuses(
        documents.toPdf(input, path.join(dir, 'out.pdf')),
        'unsupported',
        'This kind of file can’t be made into a PDF.',
      );
      assert.equal(calls.length, 0, name);
    }
  });
});

describe('making a PDF into an Office file', () => {
  test('runs from-pdf for each format the build makes', async () => {
    for (const format of PDF_TO_OFFICE_FORMATS) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job('scan.pdf', BYTES.pdf);
      const out = path.join(dir, `scan.${format}`);
      await documents.toOffice(input, out, format);
      assert.equal(calls[0].args[0], 'from-pdf');
      assert.equal(path.basename(calls[0].args[1]), 'input.pdf');
      assert.equal(path.basename(calls[0].args[2]), `output.${format}`);
      assert.ok(existsSync(out), format);
    }
  });

  test('a format it doesn’t make is refused before anything runs', async () => {
    for (const format of ['csv', 'md', 'html', 'epub', 'doc', '../x', '-o']) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job('scan.pdf', BYTES.pdf);
      await refuses(
        documents.toOffice(input, path.join(dir, 'x'), format as never),
        'failed',
        'The Office document converter couldn’t convert this file.',
      );
      assert.equal(calls.length, 0, format);
    }
  });
});

describe('making a PDF/A copy', () => {
  /** A converter that writes a PDF/A copy saying it is `made`. */
  const pdfa = (made: string) =>
    converter(async (args) => {
      const [part, conformance] = [made[0], made.slice(1)];
      writeFileSync(
        args.at(-1)!,
        `%PDF-1.7\n${'x'.repeat(70_000)}<x:xmpmeta><pdfaid:part>${part}</pdfaid:part>` +
          (conformance
            ? `<pdfaid:conformance>${conformance}</pdfaid:conformance>`
            : '') +
          '</x:xmpmeta>',
      );
      return ended(0);
    });

  test('runs to-pdfa with the level, and says the level made', async () => {
    const { converter: documents, calls } = pdfa('2B');
    const { dir, input } = job('scan.pdf', BYTES.pdf);
    const out = path.join(dir, 'scan PDFA.pdf');
    assert.deepEqual(await documents.toPdfa(input, out, '2b'), {
      level: '2b',
    });
    assert.equal(calls[0].args[0], 'to-pdfa');
    assert.equal(calls[0].args[1], '2b');
    assert.equal(path.basename(calls[0].args[2]), 'input.pdf');
    assert.equal(path.basename(calls[0].args[3]), 'output.pdf');
  });

  test('an untagged PDF asked for level a comes back at level b, and says so', async () => {
    const { converter: documents } = pdfa('2B');
    const { dir, input } = job('scan.pdf', BYTES.pdf);
    const made = await documents.toPdfa(input, path.join(dir, 'a.pdf'), '2a');
    assert.equal(made.level, '2b');
  });

  test('PDF/A-4 has no conformance letter; a copy that says nothing is null', async () => {
    const four = pdfa('4');
    const one = job('scan.pdf', BYTES.pdf);
    assert.equal(
      (await four.converter.toPdfa(one.input, path.join(one.dir, 'a.pdf'), '4'))
        .level,
      '4',
    );
    const silent = converter();
    const two = job('scan.pdf', BYTES.pdf);
    assert.equal(
      (
        await silent.converter.toPdfa(
          two.input,
          path.join(two.dir, 'a.pdf'),
          '1b',
        )
      ).level,
      null,
    );
  });

  test('the level is read from attributes too, and an unknown one is null', async () => {
    const file = path.join(tmp, 'attributes.pdf');
    writeFileSync(file, '%PDF-1.7 pdfaid:part="3" pdfaid:conformance="U"');
    assert.equal(await pdfaLevelOf(file), '3u');
    writeFileSync(file, '%PDF-1.7 pdfaid:part="5" pdfaid:conformance="B"');
    assert.equal(await pdfaLevelOf(file), null);
    assert.equal(await pdfaLevelOf(path.join(tmp, 'missing.pdf')), null);
  });

  test('every level is offered, and only those are taken', async () => {
    for (const level of PDFA_LEVELS) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job('scan.pdf', BYTES.pdf);
      await documents.toPdfa(input, path.join(dir, 'a.pdf'), level);
      assert.equal(calls[0].args[1], level);
    }
    for (const level of ['5b', '--overwrite', '2B', '']) {
      const { converter: documents, calls } = converter();
      const { dir, input } = job('scan.pdf', BYTES.pdf);
      await refuses(
        documents.toPdfa(input, path.join(dir, 'a.pdf'), level as never),
        'failed',
        /couldn’t convert/,
      );
      assert.equal(calls.length, 0, level);
    }
  });
});

describe('each way it can end, in plain words', () => {
  const cases: [string, Behaviour, string, string][] = [
    [
      'a file it couldn’t convert (1)',
      exits(1),
      'unreadable',
      'This file couldn’t be made into a PDF. It may be damaged, empty or protected by a password.',
    ],
    [
      'its arguments refused (2)',
      exits(2),
      'failed',
      'The Office document converter couldn’t convert this file.',
    ],
    [
      'past its own time limit (3)',
      exits(3),
      'too-long',
      'The Office document converter took too long, so it was stopped.',
    ],
    [
      'unable to start (4)',
      exits(4),
      'failed',
      'The Office document converter couldn’t start. Install the Documents toolkit again in Settings › Toolkits.',
    ],
    [
      'stopped by someone else (5)',
      exits(5),
      'failed',
      'The Office document converter couldn’t convert this file.',
    ],
    [
      'a status it doesn’t give (70)',
      exits(70),
      'failed',
      'The Office document converter couldn’t convert this file.',
    ],
    [
      'killed by a signal',
      exits(null),
      'failed',
      'The Office document converter couldn’t convert this file.',
    ],
    [
      'unable to be run at all',
      () => Promise.reject(new Error('spawn EACCES /toolkits/x')),
      'failed',
      'The Office document converter couldn’t start. Install the Documents toolkit again in Settings › Toolkits.',
    ],
    [
      'a success with nothing written',
      exits(0),
      'failed',
      'The Office document converter made no usable file.',
    ],
    [
      'a success with an empty file',
      async (args) => {
        writeFileSync(args.at(-1)!, '');
        return ended(0);
      },
      'failed',
      'The Office document converter made no usable file.',
    ],
    [
      'a success with something that isn’t a PDF',
      async (args) => {
        writeFileSync(args.at(-1)!, '<html>not a pdf</html>');
        return ended(0);
      },
      'failed',
      'The Office document converter made no usable file.',
    ],
  ];

  for (const [what, behaviour, code, message] of cases) {
    test(what, async () => {
      const { converter: documents } = converter(behaviour);
      const { dir, input } = job();
      await refuses(
        documents.toPdf(input, path.join(dir, 'Report.pdf')),
        code,
        message,
      );
      // Nothing made, and the run's folder gone.
      assert.deepEqual(readdirSync(dir), ['Report.docx']);
    });
  }

  test('a file it couldn’t convert is worded for what was asked', async () => {
    const pdf = converter(exits(1));
    const one = job('scan.pdf', BYTES.pdf);
    await refuses(
      pdf.converter.toOffice(one.input, path.join(one.dir, 'x.docx'), 'docx'),
      'unreadable',
      'This PDF couldn’t be converted. It may be damaged, empty or protected by a password.',
    );
    const two = job('scan.pdf', BYTES.pdf);
    await refuses(
      pdf.converter.toPdfa(two.input, path.join(two.dir, 'x.pdf'), '2b'),
      'unreadable',
      'This PDF couldn’t be made into a PDF/A copy. It may be damaged, empty or protected by a password.',
    );
  });

  test('a Word file that comes back as a zip without being one is refused', async () => {
    const { converter: documents } = converter(async (args) => {
      writeFileSync(args.at(-1)!, 'plain text, not a document');
      return ended(0);
    });
    const { dir, input } = job('scan.pdf', BYTES.pdf);
    await refuses(
      documents.toOffice(input, path.join(dir, 'x.docx'), 'docx'),
      'failed',
      'The Office document converter made no usable file.',
    );
  });

  test('a file already where the output goes is left as it is', async () => {
    const { converter: documents } = converter();
    const { dir, input } = job();
    const out = path.join(dir, 'Report.pdf');
    writeFileSync(out, 'mine');
    await refuses(
      documents.toPdf(input, out),
      'failed',
      'A file of that name is there already.',
    );
    assert.equal(readFileSync(out, 'utf8'), 'mine');
    assert.deepEqual(readdirSync(dir).sort(), ['Report.docx', 'Report.pdf']);
  });
});

describe('a folder it can’t work in', () => {
  test('is said plainly, never with the file system’s words', async () => {
    const { converter: documents, calls } = converter();
    const { dir, input } = job();
    await refuses(
      documents.toPdf(input, path.join(dir, 'gone', 'Report.pdf')),
      'failed',
      'The converted file couldn’t be saved in this folder.',
    );
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(dir), ['Report.docx']);
  });
});

describe('what it is given', () => {
  test('a path that isn’t absolute and plain is refused before anything runs', async () => {
    const { converter: documents, calls } = converter();
    const { dir, input } = job();
    for (const [from, to] of [
      ['Report.docx', path.join(dir, 'a.pdf')],
      [input, 'a.pdf'],
      [`${dir}/../${path.basename(dir)}/Report.docx`, path.join(dir, 'a.pdf')],
      [`${input}\0.docx`, path.join(dir, 'a.pdf')],
      [input, `${dir}//a.pdf`],
    ]) {
      await refuses(
        documents.toPdf(from, to),
        'failed',
        'Can’t read that file.',
      );
    }
    assert.equal(calls.length, 0);
  });

  test('a missing, empty or not plain file is refused before anything runs', async () => {
    const { converter: documents, calls } = converter();
    const { dir } = job();
    const empty = path.join(dir, 'empty.docx');
    writeFileSync(empty, '');
    const folder = path.join(dir, 'folder.docx');
    mkdirSync(folder);
    for (const input of [path.join(dir, 'missing.docx'), empty, folder]) {
      await refuses(
        documents.toPdf(input, path.join(dir, 'a.pdf')),
        'unreadable',
        /couldn’t be made into a PDF/,
      );
    }
    assert.equal(calls.length, 0);
  });
});

describe('the toolkit not installed', () => {
  test('is a ToolkitMissingError naming the Documents toolkit, and nothing runs', async () => {
    const { converter: documents, calls } = converter(converts, {
      program: () => null,
    });
    assert.equal(documents.available(), false);
    const { dir, input } = job();
    await assert.rejects(
      documents.toPdf(input, path.join(dir, 'a.pdf')),
      (error: unknown) =>
        error instanceof ToolkitMissingError &&
        error.toolkit === 'documents' &&
        error.message === 'Install the Documents toolkit to use this.',
    );
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(dir), ['Report.docx']);
  });

  test('a lookup that refuses (a Mac it isn’t built for) is passed on as it is', async () => {
    const { converter: documents } = converter(converts, {
      program: () => {
        throw new Error(
          'The Documents toolkit needs a Mac with Apple silicon.',
        );
      },
    });
    assert.equal(documents.available(), false);
    const { dir, input } = job();
    await assert.rejects(
      documents.toPdf(input, path.join(dir, 'a.pdf')),
      /needs a Mac with Apple silicon/,
    );
  });

  test('installed is available', () => {
    assert.equal(converter().converter.available(), true);
  });
});

describe('a hang, and cancelling', () => {
  test('a conversion that never ends is stopped at the time limit, in words', async () => {
    const { converter: documents, calls } = converter(hangs, {
      timeoutMs: 50,
    });
    const { dir, input } = job();
    await refuses(
      documents.toPdf(input, path.join(dir, 'a.pdf')),
      'too-long',
      'The Office document converter took too long, so it was stopped.',
    );
    assert.equal(calls[0].options.timeoutMs, 50);
    assert.deepEqual(readdirSync(dir), ['Report.docx']);
  });

  test('cancelling stops the program and leaves nothing behind', async () => {
    const { converter: documents, calls } = converter(hangs);
    const { dir, input } = job();
    const controller = new AbortController();
    const converting = documents.toPdf(input, path.join(dir, 'a.pdf'), {
      signal: controller.signal,
    });
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    // The program is given the signal, to stop by.
    assert.equal(calls[0].options.signal, controller.signal);
    controller.abort();
    await refuses(converting, 'cancelled', 'Cancelled.');
    assert.deepEqual(readdirSync(dir), ['Report.docx']);
  });

  test('cancelled before it starts, nothing runs', async () => {
    const { converter: documents, calls } = converter();
    const { dir, input } = job();
    await refuses(
      documents.toPdf(input, path.join(dir, 'a.pdf'), {
        signal: AbortSignal.abort(),
      }),
      'cancelled',
      'Cancelled.',
    );
    assert.equal(calls.length, 0);
  });
});

describe('one conversion at a time', () => {
  /** Waits until the first conversion is running, so it is the one
   *  holding the turn. */
  const running = async (calls: Call[]) => {
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
  };

  test('a second waits for the first to end, and runs after it', async () => {
    let release: () => void = () => {};
    const first = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const {
      converter: documents,
      calls,
      most,
    } = converter(async (args) => {
      started += 1;
      if (started === 1) await first;
      return converts(args, {});
    });
    const one = job();
    const two = job();
    const a = documents.toPdf(one.input, path.join(one.dir, 'a.pdf'));
    await running(calls);
    const b = documents.toPdf(two.input, path.join(two.dir, 'b.pdf'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 1, 'the second waits');
    release();
    await Promise.all([a, b]);
    assert.equal(calls.length, 2);
    assert.equal(most(), 1);
  });

  test('cancelling one that waits takes it out of the line at once; the rest go on', async () => {
    let release: () => void = () => {};
    const first = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const { converter: documents, calls } = converter(async (args) => {
      started += 1;
      if (started === 1) await first;
      return converts(args, {});
    });
    const [one, two, three] = [job(), job(), job()];
    const controller = new AbortController();
    const a = documents.toPdf(one.input, path.join(one.dir, 'a.pdf'));
    await running(calls);
    const b = documents.toPdf(two.input, path.join(two.dir, 'b.pdf'), {
      signal: controller.signal,
    });
    const c = documents.toPdf(three.input, path.join(three.dir, 'c.pdf'));
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    await refuses(b, 'cancelled', 'Cancelled.');
    assert.equal(calls.length, 1, 'the first still runs');
    release();
    await Promise.all([a, c]);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => !call.args[1].startsWith(two.dir)));
    assert.deepEqual(readdirSync(two.dir), ['Report.docx']);
  });

  test('a conversion that fails still gives the next its turn', async () => {
    const turns = new Turns();
    const failing = new ToolkitDocumentConverter({
      program: () => PROGRAM,
      run: fakeRunner(exits(1)).runner,
      turns,
    });
    const working = new ToolkitDocumentConverter({
      program: () => PROGRAM,
      run: fakeRunner().runner,
      turns,
    });
    const one = job();
    await assert.rejects(failing.toPdf(one.input, path.join(one.dir, 'a.pdf')));
    const two = job();
    await working.toPdf(two.input, path.join(two.dir, 'b.pdf'));
    assert.ok(existsSync(path.join(two.dir, 'b.pdf')));
  });
});

describe('the functions tools call', () => {
  test('before a converter is set, they refuse in words', async () => {
    setDocumentConverter(null);
    assert.equal(documentConverterAvailable(), false);
    await refuses(
      officeToPdf('/a.docx', '/a.pdf'),
      'failed',
      'The Office document converter isn’t ready yet.',
    );
  });

  test('they go to the converter set, whichever it is', async () => {
    const asked: string[] = [];
    const other: DocumentConverter = {
      available: () => true,
      toPdf: async (input, out) => void asked.push(`pdf ${input} ${out}`),
      toOffice: async (input, out, format) =>
        void asked.push(`${format} ${input} ${out}`),
      toPdfa: async (input, out, level) => {
        asked.push(`${level} ${input} ${out}`);
        return { level };
      },
    };
    setDocumentConverter(other);
    try {
      assert.equal(documentConverterAvailable(), true);
      await officeToPdf('/a.docx', '/a.pdf');
      await pdfToOffice('/a.pdf', '/a.odt', 'odt');
      assert.deepEqual(await pdfToPdfa('/a.pdf', '/b.pdf', '3u'), {
        level: '3u',
      });
      assert.deepEqual(asked, [
        'pdf /a.docx /a.pdf',
        'odt /a.pdf /a.odt',
        '3u /a.pdf /b.pdf',
      ]);
    } finally {
      setDocumentConverter(null);
    }
  });
});

describe('with the real runner and a stand-in program', () => {
  /** A stand-in for office-convert: does as `first` says, makes its
   *  temporary folder beside the output, as the real one does, and then
   *  does as `body` says. */
  function program(body: string, first = '') {
    const file = path.join(tmp, `office-convert-${(jobs += 1)}`);
    writeFileSync(
      file,
      `#!/bin/sh\nout="$3"\n${first}\nmkdir "$(dirname "$out")/.office-convert-tmp"\n${body}\n`,
      { mode: 0o755 },
    );
    return file;
  }

  test('a conversion makes the file, and its temporary files go', async () => {
    const documents = new ToolkitDocumentConverter({
      program: () => program(`printf '%%PDF-1.7\\n' > "$out"`),
      turns: new Turns(),
    });
    const { dir, input } = job();
    await documents.toPdf(input, path.join(dir, 'Report.pdf'));
    assert.equal(
      readFileSync(path.join(dir, 'Report.pdf'), 'utf8'),
      '%PDF-1.7\n',
    );
    assert.deepEqual(readdirSync(dir).sort(), ['Report.docx', 'Report.pdf']);
  });

  test('cancelling sends it SIGTERM, and what it was making goes', async () => {
    const marker = path.join(tmp, `stopped-${jobs}`);
    const documents = new ToolkitDocumentConverter({
      program: () =>
        program(
          `: > "$out"\nwhile :; do sleep 0.05; done`,
          `trap 'echo TERM > "${marker}"; exit 5' TERM`,
        ),
      turns: new Turns(),
    });
    const { dir, input } = job();
    const controller = new AbortController();
    const converting = documents.toPdf(input, path.join(dir, 'Report.pdf'), {
      signal: controller.signal,
    });
    // Once it has started, which can take a while with the whole suite
    // running at once.
    let started = false;
    for (let tries = 0; tries < 3000 && !started; tries += 1) {
      const work = readdirSync(dir).find((name) =>
        name.startsWith('.document'),
      );
      started =
        work !== undefined &&
        existsSync(path.join(dir, work, '.office-convert-tmp'));
      if (!started) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(started, 'the program started');
    controller.abort();
    await refuses(converting, 'cancelled', 'Cancelled.');
    assert.equal(readFileSync(marker, 'utf8').trim(), 'TERM');
    assert.deepEqual(readdirSync(dir), ['Report.docx']);
  });
});
