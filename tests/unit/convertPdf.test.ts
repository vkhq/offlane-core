// SPDX-License-Identifier: GPL-3.0-or-later
// Convert PDF as the core runs it: through the queue, a job for each PDF.
// The PDF reader and the PDF worker are the real ones, their code run in
// this process over the real engine, so a scan, a locked PDF and one that
// asks not to have its text copied are told as they would be. The Office
// document converter is a stand-in that notes what it was asked and writes
// a file of the kind asked for, with the PDF's first words in it or, as the
// real one gives for a searchable scan, nothing; the spreadsheet worker's
// own work makes CSV of the workbooks it writes.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { localOwner } from '../../shared/core/owner';
import { checkLaunch } from '../../shared/launcher/launch';
import { recipeUses } from '../../shared/recipes/tools';
import type { SearchPage } from '../../shared/pdf/searchable';
import type { ToolJob } from '../../shared/tools';
import { catalog } from '../../shared/tools/catalog';
import { zip } from '../../src/diagnostics/zip';
import { documentContent } from '../../src/engines/documentContent';
import {
  type DocumentConverter,
  DocumentConvertError,
  setDocumentConverter,
} from '../../src/engines/documents';
import {
  PAGES_COPY_LIMITED,
  PAGES_LOCKED,
  PAGES_WRONG_PASSWORD,
} from '../../src/pdf/facts';
import {
  PdfJobs,
  type WorkerHandle,
  pdfJobs,
  setPdfJobs,
} from '../../src/pdf/pool';
import { PdfReader, setPdfReader } from '../../src/pdf/reader';
import { pdfSecrets } from '../../src/pdf/secrets';
import {
  epubDocument,
  escapeXml,
  htmlDocument,
} from '../../src/pdf/textDocuments';
import { loadEngine } from '../../src/pdf/worker/engine';
import { serveJob, serveReader } from '../../src/pdf/worker/serve';
import { setSheetRunner } from '../../src/sheets/run';
import { type Sheet, convertSheets, workbookOf } from '../../src/sheets/work';
import { ToolkitMissingError } from '../../src/toolkits/store';
import { workFolderPrefix } from '../../src/tools/output';
import { ToolQueue } from '../../src/tools/queue';
import { bundledTools } from '../../src/tools/registry';
import handler, {
  FROM_SCANS,
  FROM_TEXT_LAYER,
  PAGE_BREAKS,
  PDFA_SUFFIX,
  TABLES_NEED_LINES,
  NOT_PDF,
  TEXT_ONLY,
  UNKNOWN_FORMAT,
  noSheet,
  noSlideText,
  noTable,
  noText,
  picturesLeftOut,
  scannedWords,
  someScanned,
} from '../../tools/documents/convert-pdf/handler';
import launch from '../../tools/documents/convert-pdf/launch';
import manifest from '../../tools/documents/convert-pdf/manifest';
import {
  FORMATS,
  FORMAT_NAMES,
  type PdfFormat,
  TEXT_FORMATS,
  options,
} from '../../tools/documents/convert-pdf/options';
import { unzip } from './diagnostics/unzip';
import * as made from './pdf/documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'convert-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** A worker whose code runs in this process, with every message copied as
 *  it would be between processes. */
function inProcess(
  serve: (send: (message: unknown) => void) => (raw: unknown) => void,
): WorkerHandle {
  const events = new EventEmitter();
  const take = serve((message) =>
    setImmediate(() => events.emit('message', structuredClone(message))),
  );
  return {
    postMessage: (message) => take(structuredClone(message)),
    kill: () => {
      setImmediate(() => events.emit('exit', 0));
      return true;
    },
    on: events.on.bind(events) as WorkerHandle['on'],
  };
}

/** What the stand-in for the converter was asked, in order. */
type Asked = {
  command: 'to-office' | 'to-pdfa';
  format: string;
  /** The PDF it was given, as it was then. */
  bytes: Buffer;
  input: string;
};
const asked: Asked[] = [];

/** The sheets the stand-in puts in a workbook it is asked for. */
let sheets: Sheet[] = [];
/** The text the stand-in puts in what it makes, or null for a document
 *  with nothing in it, as the real converter gives of a searchable scan. */
let gives: string | null = 'converted';

/** What the stand-in writes of the PDF: `text` in a document of `format`
 *  as its kind keeps text, or, for null, the kind's empty document. */
function officeFile(format: string, text: string | null): Buffer {
  const at = new Date(2026, 0, 1);
  const part = (name: string, xml: string) =>
    zip([{ name, data: Buffer.from(xml) }], at);
  switch (format) {
    case 'xlsx':
      return workbookOf(
        text ? sheets : [{ name: 'Page 1', rows: [] }],
        'Excel',
      );
    case 'rtf':
      return Buffer.from(
        text
          ? `{\\rtf1 ${text}}`
          : '{\\rtf1\\ansi{\\fonttbl{\\f0 Helvetica;}}\\pard\\par\\page\\pard\\par}',
      );
    case 'docx':
      // As seen: empty paragraphs with a page break, and no runs of text.
      return part(
        'word/document.xml',
        `<w:document><w:body>${
          text
            ? `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
            : '<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p/>'
        }</w:body></w:document>`,
      );
    case 'pptx':
      return part(
        'ppt/slides/slide1.xml',
        `<p:sld>${text ? `<a:t>${text}</a:t>` : ''}</p:sld>`,
      );
    default:
      return part(
        'content.xml',
        `<office:document-content><office:body><office:text>${
          text ? `<text:p>${text}</text:p>` : '<text:p/>'
        }</office:text></office:body></office:document-content>`,
      );
  }
}
/** Waited for while it converts, when set: to cancel half way. */
let converting: ((signal?: AbortSignal) => Promise<void>) | null = null;

/** A stand-in for the Office document converter: an Office file is a zip's
 *  first bytes, or, for Excel, a real workbook of `sheets`. */
const converter: DocumentConverter = {
  available: () => true,
  toPdf: () => Promise.reject(new Error('Not asked')),
  toOffice: async (input, out, format, { signal } = {}) => {
    asked.push({
      command: 'to-office',
      format,
      bytes: readFileSync(input),
      input,
    });
    if (converting) await converting(signal);
    if (signal?.aborted) throw new DocumentConvertError('cancelled', 'No');
    writeFileSync(out, officeFile(format, gives), {
      flag: 'wx',
    });
  },
  toPdfa: async (input, out, level, { signal } = {}) => {
    asked.push({
      command: 'to-pdfa',
      format: level,
      bytes: readFileSync(input),
      input,
    });
    if (converting) await converting(signal);
    if (signal?.aborted) throw new DocumentConvertError('cancelled', 'No');
    // As the real one leaves it: readable by its owner alone, as a
    // temporary file of its own is.
    writeFileSync(out, '%PDF-1.7 archival\n', { flag: 'wx', mode: 0o600 });
    return { level };
  },
};

const table: Sheet[] = [
  {
    name: 'Page 1',
    rows: [
      ['Item', 'Price'],
      ['Tea', 3],
    ],
  },
];

before(() => {
  setPdfReader(
    new PdfReader({
      fork: () => inProcess((send) => serveReader(send, () => 1)),
    }),
  );
  setPdfJobs(new PdfJobs({ fork: () => inProcess(serveJob) }));
  setSheetRunner({ run: (job) => convertSheets(job) });
  setDocumentConverter(converter);
});
after(() => {
  setPdfReader(null);
  setPdfJobs(null);
  setSheetRunner(null);
  setDocumentConverter(null);
});
afterEach(() => {
  asked.length = 0;
  sheets = table;
  gives = 'converted';
  converting = null;
  setDocumentConverter(converter);
});

let places = 0;
/** `bytes` saved as `name` in a folder of its own, beside an empty save
 *  folder. */
function setup(bytes: Uint8Array | string, name = 'Lease.pdf') {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, name);
  writeFileSync(input, bytes);
  return { input, save };
}

const installed = () => '/Toolkits/documents/bin/office-convert';

/** Runs Convert PDF on `input`; how its job ended, and what it made. */
async function convert(
  input: string,
  save: string,
  values: Record<string, unknown>,
  { cancel = false, program = installed } = {},
) {
  const queue = new ToolQueue({
    handlers: new Map([['convert-pdf', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
    program,
  });
  const [job] = queue.run('convert-pdf', {
    files: [input],
    links: [],
    values,
  });
  if (cancel) {
    converting = async () => {
      queue.cancel(job.id);
    };
  }
  const ended = await new Promise<ToolJob>((resolve) => {
    const check = () => {
      const now = queue.list().find((one) => one.id === job.id)!;
      if (now.status !== 'queued' && now.status !== 'running') {
        queue.off('job-updated', check);
        resolve(now);
      }
    };
    queue.on('job-updated', check);
    check();
  });
  return { job: ended, outputs: queue.outputsOf(job.id) };
}

/** What is in a folder, sorted, hidden work folders included. */
const listed = (dir: string) => readdirSync(dir).sort();

/** A ticket for `password`, as a page would claim one for a run. */
function ticketFor(password: string) {
  const ticket = pdfSecrets().ticket(localOwner(1), password);
  assert.ok(pdfSecrets().claim(localOwner(1), ticket));
  return ticket;
}

/** A PDF whose pages are, in order, `kinds`: a page of text or a scan. */
async function mixed(kinds: ('text' | 'scan')[]): Promise<Uint8Array> {
  const engine = await loadEngine();
  type Doc = InstanceType<typeof engine.PDFDocument>;
  const words = engine.PDFDocument.openDocument(
    await made.text(kinds.length),
    'application/pdf',
  ) as Doc;
  const scanned = engine.PDFDocument.openDocument(
    await made.scan(1),
    'application/pdf',
  ) as Doc;
  const pdf = new engine.PDFDocument();
  for (const [at, kind] of kinds.entries()) {
    pdf.graftPage(
      -1,
      kind === 'text' ? words : scanned,
      kind === 'text' ? at : 0,
    );
  }
  const bytes = pdf.saveToBuffer('').asUint8Array().slice();
  for (const doc of [words, scanned, pdf]) doc.destroy();
  return bytes;
}

/** What each format's file is called, made of "Lease.pdf". */
const nameOf = (format: PdfFormat) =>
  format === 'PDF/A' ? `Lease${PDFA_SUFFIX}.pdf` : `Lease.${FORMATS[format]}`;

/** The note each format's result carries, on a PDF that is all text. */
const notesOf: Record<PdfFormat, string> = {
  Word: PAGE_BREAKS,
  Excel: TABLES_NEED_LINES,
  PowerPoint: '',
  'PDF/A': 'Saved as PDF/A-2b.',
  CSV: TABLES_NEED_LINES,
  Markdown: TEXT_ONLY,
  HTML: TEXT_ONLY,
  EPUB: TEXT_ONLY,
  RTF: PAGE_BREAKS,
  'OpenDocument Text': PAGE_BREAKS,
  'OpenDocument Spreadsheet': TABLES_NEED_LINES,
  'OpenDocument Presentation': '',
};

describe('what it is', () => {
  test('a Documents tool for PDFs, which needs the Documents toolkit', () => {
    assert.deepEqual(manifest.accepts, ['pdf']);
    assert.deepEqual(manifest.requires, ['documents']);
    const entry = catalog.find(({ manifest: one }) => one.id === manifest.id);
    assert.equal(entry?.group, 'documents');
    assert.ok(bundledTools().handlers.has('convert-pdf'));
    // A recipe can't tell what a step of it would make.
    assert.ok('refused' in recipeUses['convert-pdf']);
  });

  test('a Format for each format, as its launcher rows', () => {
    assert.deepEqual(options.format.options, FORMAT_NAMES);
    assert.equal(options.format.value, 'Word');
    assert.equal(options.password.kind, 'password');
    assert.deepEqual(checkLaunch(options, launch), []);
    const rows = launch.choices ?? [];
    assert.deepEqual(
      rows.map(({ title }) => title),
      FORMAT_NAMES.map((format) => `Convert PDF to ${format}`),
    );
    for (const row of rows) {
      const format = String(row.values.format);
      assert.ok(row.words?.length, format);
    }
    // Each is found by the conversion people search for.
    const wordsOf = (format: string) =>
      rows.find((row) => row.values.format === format)?.words ?? [];
    assert.ok(wordsOf('Word').includes('pdf to word'));
    assert.ok(wordsOf('Excel').includes('pdf to excel'));
    assert.ok(wordsOf('PowerPoint').includes('pdf to powerpoint'));
    assert.ok(wordsOf('PDF/A').includes('pdf to pdf/a'));
    assert.ok(wordsOf('CSV').includes('pdf to csv'));
    for (const words of ['pdf to word', 'pdf to excel', 'pdf to pdf/a']) {
      assert.ok(manifest.keywords?.includes(words), words);
    }
  });

  test('its subtitle names every format it makes', () => {
    // The three OpenDocument formats are named once, together.
    for (const format of FORMAT_NAMES) {
      const named = format.startsWith('OpenDocument') ? 'OpenDocument' : format;
      assert.ok(manifest.description.includes(named), format);
    }
  });

  test('a locked PDF’s rows open its page, for its password', () => {
    const facts = { ext: 'pdf', locked: true } as Parameters<
      NonNullable<typeof launch.needsPage>
    >[0];
    assert.equal(launch.needsPage?.(facts), 'Needs its password');
    assert.equal(launch.needsPage?.({ ...facts, locked: false }), null);
  });

  test('the converter’s program is held only for what it makes', () => {
    for (const format of FORMAT_NAMES) {
      const needs = handler.programs?.({ format, password: '' }, [
        '/a/Lease.pdf',
      ]);
      assert.equal(
        needs?.length,
        TEXT_FORMATS.includes(format) ? 0 : 1,
        format,
      );
    }
  });
});

describe('each format', () => {
  for (const format of FORMAT_NAMES) {
    test(`${format}: made, named after the PDF, with its note, leaving nothing else`, async () => {
      const { input, save } = setup(await made.text(2));
      const { job, outputs } = await convert(input, save, { format });
      assert.equal(job.status, 'done', job.error ?? '');
      assert.deepEqual(
        outputs.map((file) => path.basename(file)),
        [nameOf(format)],
      );
      assert.deepEqual(listed(save), [nameOf(format)]);
      assert.equal(job.note ?? '', notesOf[format]);
      const out = readFileSync(outputs[0]);
      if (TEXT_FORMATS.includes(format)) {
        // Made of the text alone: the converter isn't asked.
        assert.deepEqual(asked, []);
      } else {
        assert.equal(asked.length, 1);
        // Given the PDF itself, unlocked as it is.
        assert.equal(asked[0].input, input);
      }
      switch (format) {
        case 'PDF/A':
          assert.equal(asked[0].command, 'to-pdfa');
          assert.equal(asked[0].format, '2b');
          assert.equal(out.toString(), '%PDF-1.7 archival\n');
          break;
        case 'CSV':
          // Through an Excel workbook, which isn't kept.
          assert.equal(asked[0].format, 'xlsx');
          // With the mark Convert Spreadsheet writes, so Excel reads it as UTF-8.
          assert.equal(out.toString(), '\uFEFFItem,Price\nTea,3\n');
          break;
        case 'Markdown':
          assert.equal(out.toString(), 'Page 1\n\nPage 2\n');
          break;
        case 'HTML': {
          const page = out.toString();
          assert.match(page, /<title>Lease<\/title>/);
          assert.match(page, /<p>Page 1<\/p>/);
          assert.match(page, /<p>Page 2<\/p>/);
          break;
        }
        case 'EPUB': {
          const files = unzip(out);
          // The book's kind first, stored as it is.
          assert.equal([...files.keys()][0], 'mimetype');
          assert.equal(out.readUInt16LE(8), 0);
          assert.equal(
            files.get('mimetype')?.toString(),
            'application/epub+zip',
          );
          assert.match(
            files.get('META-INF/container.xml')!.toString(),
            /full-path="OEBPS\/content.opf"/,
          );
          const opf = files.get('OEBPS/content.opf')!.toString();
          assert.match(opf, /<dc:title>Lease<\/dc:title>/);
          assert.match(
            opf,
            /<dc:identifier id="book-id">urn:uuid:[0-9a-f-]{36}</,
          );
          assert.match(
            opf,
            /dcterms:modified">\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ</,
          );
          assert.match(
            files.get('OEBPS/text.xhtml')!.toString(),
            /<p>Page 1<\/p>/,
          );
          assert.ok(files.has('OEBPS/nav.xhtml'));
          break;
        }
        default:
          assert.equal(asked[0].command, 'to-office');
          assert.equal(asked[0].format, FORMATS[format]);
      }
    });
  }
});

describe('permissions', () => {
  test('every result has a new file’s, the archival copy’s as the rest', async () => {
    const before = process.umask(0o022);
    try {
      for (const format of ['PDF/A', 'Markdown', 'Word'] as const) {
        const { input, save } = setup(await made.text(1));
        const { job, outputs } = await convert(input, save, { format });
        assert.equal(job.status, 'done', job.error ?? '');
        assert.equal(statSync(outputs[0]).mode & 0o777, 0o644, format);
      }
    } finally {
      process.umask(before);
    }
  });
});

describe('a scan', () => {
  test('is said plainly, offering a searchable copy, and nothing is converted', async () => {
    for (const format of ['Word', 'Excel', 'Markdown'] as const) {
      const { input, save } = setup(await made.scan(2), 'Scan.pdf');
      const { job } = await convert(input, save, { format });
      assert.equal(job.status, 'failed', format);
      assert.equal(job.error, scannedWords('Scan.pdf'));
      assert.match(job.error ?? '', /Extract Text’s Searchable PDF/);
      assert.deepEqual(asked, []);
      assert.deepEqual(listed(save), []);
    }
  });

  test('is refused in the launcher for each format a run refuses, and only those', async () => {
    const facts = {
      name: 'Scan.pdf',
      ext: 'pdf',
      kind: 'pdf',
      count: 1,
      pages: 1,
      locked: false,
      scanned: true,
    } as const;
    for (const choice of launch.choices ?? []) {
      const format = String(choice.values.format);
      const { input, save } = setup(await made.scan(1), 'Scan.pdf');
      const { job } = await convert(input, save, { format });
      const refused = job.error === scannedWords('Scan.pdf');
      assert.equal(refused, format !== 'PDF/A', format);
      assert.equal(
        choice.refuses?.(facts) ?? null,
        refused ? scannedWords('Scan.pdf') : null,
        format,
      );
      // Nothing is refused of a PDF with text, or before it is known.
      assert.equal(
        choice.refuses?.({ ...facts, scanned: false }) ?? null,
        null,
      );
      assert.equal(
        choice.refuses?.({ ...facts, scanned: undefined }) ?? null,
        null,
      );
    }
  });

  test('an archival copy is made of one all the same', async () => {
    const { input, save } = setup(await made.scan(1), 'Scan.pdf');
    const { job } = await convert(input, save, { format: 'PDF/A' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(asked[0].command, 'to-pdfa');
  });

  test('some scanned pages are converted, and said', async () => {
    const bytes = await mixed(['text', 'scan', 'text']);
    const { input, save } = setup(bytes);
    const word = await convert(input, save, { format: 'Word' });
    assert.equal(word.job.status, 'done', word.job.error ?? '');
    assert.equal(word.job.note, `${someScanned(1, false)} ${PAGE_BREAKS}`);
    assert.match(word.job.note ?? '', /^1 page is a picture with no text/);
    const markdown = await convert(input, save, { format: 'Markdown' });
    assert.equal(markdown.job.status, 'done', markdown.job.error ?? '');
    assert.equal(markdown.job.note, `${TEXT_ONLY} ${someScanned(1, true)}`);
    assert.equal(
      readFileSync(markdown.outputs[0], 'utf8'),
      'Page 1\n\nPage 3\n',
    );
    // A CSV holds no pictures, so the page is said to be left out of it.
    sheets = table;
    const csv = await convert(input, save, { format: 'CSV' });
    assert.equal(csv.job.status, 'done', csv.job.error ?? '');
    assert.equal(csv.job.note, `${someScanned(1, true)} ${TABLES_NEED_LINES}`);
  });

  test('says how many pictures couldn’t be kept', () => {
    assert.equal(
      picturesLeftOut(1),
      'The picture of 1 page couldn’t be kept, so only its text is there.',
    );
    assert.equal(
      picturesLeftOut(4),
      'The pictures of 4 pages couldn’t be kept, so only their text is there.',
    );
  });

  test('says how many', () => {
    assert.equal(
      someScanned(3, false),
      '3 pages are pictures with no text, so they came out as pictures. Extract Text’s Searchable PDF can give them text first.',
    );
    assert.equal(
      someScanned(1, true),
      '1 page is a picture with no text, so it was left out. Extract Text’s Searchable PDF can give it text first.',
    );
  });
});

/** The words written unseen over page `k` (from 1) of `searchable`. */
const scanWords = (k: number) => `Scanned page ${k} words`;

/**
 * A searchable scan, as Extract Text's Searchable PDF makes one: each page
 * of `bytes` that `onPages` names (from 0) gets its words written over it
 * unseen, by the core's own searchable job.
 */
async function searchable(
  bytes: Uint8Array,
  onPages: readonly number[],
  words: (k: number) => string = scanWords,
): Promise<Uint8Array> {
  return searchableOf(
    bytes,
    onPages.map((page) => ({
      page,
      lines: [{ text: words(page + 1), box: [0.1, 0.1, 0.6, 0.04] }],
    })),
  );
}

/** A searchable scan of `bytes`, with the lines of `pages` written unseen
 *  over its pages, by the core's own searchable job. */
async function searchableOf(
  bytes: Uint8Array,
  pages: SearchPage[],
): Promise<Uint8Array> {
  const at = path.join(root, `searchable-${places++}`);
  mkdirSync(path.join(at, 'out'), { recursive: true });
  const input = path.join(at, 'scan.pdf');
  writeFileSync(input, bytes);
  const { files } = await pdfJobs().run(
    { kind: 'searchable', input, pages },
    { dir: path.join(at, 'out'), signal: new AbortController().signal },
  );
  return new Uint8Array(readFileSync(files[0]));
}

/** The lines of a searchable scan's page, as recognition gives them: three
 *  close together, then two further down. */
const scanLines: SearchPage['lines'] = [
  { text: 'The first line of the scan', box: [0.1, 0.1, 0.6, 0.04] },
  { text: 'The second line of it', box: [0.1, 0.15, 0.5, 0.04] },
  { text: 'The third line ends it', box: [0.1, 0.2, 0.55, 0.04] },
  { text: 'A block further down', box: [0.1, 0.4, 0.5, 0.04] },
  { text: 'Its last line', box: [0.1, 0.45, 0.3, 0.04] },
];

/** Whether `bytes` are a JPEG's. */
const isJpeg = (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xd8;

describe('a searchable scan', () => {
  test('to Word, when the converter leaves its text out, is made of its text and its pages’ pictures', async () => {
    gives = null;
    const { input, save } = setup(await searchable(await made.scan(2), [0, 1]));
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, `${FROM_SCANS} ${PAGE_BREAKS}`);
    assert.equal(asked.length, 1);
    // Only the document is left: no pictures, no work folder.
    assert.deepEqual(listed(save), ['Lease.docx']);
    const files = unzip(readFileSync(outputs[0]));
    const document = files.get('word/document.xml')?.toString('utf8') ?? '';
    assert.match(document, />Scanned page 1 words</);
    assert.match(document, />Scanned page 2 words</);
    // The second page starts a page of its own.
    assert.equal(document.match(/<w:pageBreakBefore\/>/g)?.length, 1);
    const media = [...files.keys()].filter((name) =>
      name.startsWith('word/media/'),
    );
    assert.equal(media.length, 2);
    for (const name of media) assert.ok(isJpeg(files.get(name)!), name);
    // Each picture is linked from the document, and its kind is known.
    const links = files.get('word/_rels/document.xml.rels')!.toString();
    for (const name of media) {
      assert.ok(links.includes(`Target="${name.slice('word/'.length)}"`));
    }
    assert.match(
      files.get('[Content_Types].xml')!.toString(),
      /Extension="jpg" ContentType="image\/jpeg"/,
    );
    assert.match(
      files.get('docProps/core.xml')!.toString(),
      /<dc:title>Lease<\/dc:title>/,
    );
    const held = await documentContent(outputs[0], 'docx');
    assert.equal(held?.pictures, true);
    assert.match(held?.text ?? '', /Scanned page 1 words .*Scanned page 2/);
  });

  for (const format of ['OpenDocument Text', 'RTF'] as const) {
    test(`to ${format}, the same`, async () => {
      gives = null;
      const { input, save } = setup(
        await searchable(await made.scan(2), [0, 1]),
      );
      const { job, outputs } = await convert(input, save, { format });
      assert.equal(job.status, 'done', job.error ?? '');
      assert.equal(job.note, `${FROM_SCANS} ${PAGE_BREAKS}`);
      assert.deepEqual(listed(save), [nameOf(format)]);
      const ext = FORMATS[format];
      const held = await documentContent(outputs[0], ext);
      assert.equal(held?.pictures, true);
      assert.match(held?.text ?? '', /Scanned page 1 words .*Scanned page 2/);
      const out = readFileSync(outputs[0]);
      if (ext === 'odt') {
        const files = unzip(out);
        assert.equal([...files.keys()][0], 'mimetype');
        const content = files.get('content.xml')!.toString('utf8');
        assert.match(content, />Scanned page 1 words</);
        assert.match(content, />Scanned page 2 words</);
        const pictures = [...files.keys()].filter((name) =>
          name.startsWith('Pictures/'),
        );
        assert.equal(pictures.length, 2);
        for (const name of pictures) {
          assert.ok(isJpeg(files.get(name)!), name);
          assert.ok(content.includes(`xlink:href="${name}"`), name);
        }
      } else {
        const rtf = out.toString('latin1');
        assert.match(rtf, /^\{\\rtf1/);
        assert.match(rtf, / Scanned page 1 words\\par/);
        assert.match(rtf, /\\pagebb/);
        assert.equal(rtf.match(/\{\\pict\\jpegblip/g)?.length, 2);
      }
    });
  }

  test('to Markdown, has its text', async () => {
    const { input, save } = setup(await searchable(await made.scan(2), [0, 1]));
    const { job, outputs } = await convert(input, save, { format: 'Markdown' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      `${scanWords(1)}\n\n${scanWords(2)}\n`,
    );
    assert.deepEqual(asked, []);
  });

  test('to Markdown, keeps a line break for each of its lines, and a blank line between blocks', async () => {
    const { input, save } = setup(
      await searchableOf(await made.scan(1), [{ page: 0, lines: scanLines }]),
    );
    const { job, outputs } = await convert(input, save, { format: 'Markdown' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      'The first line of the scan  \nThe second line of it  \nThe third line ends it\n\nA block further down  \nIts last line\n',
    );
    // A page of HTML of it, made of the same Markdown, breaks there too.
    const html = await convert(input, save, { format: 'HTML' });
    assert.equal(html.job.status, 'done', html.job.error ?? '');
    assert.match(
      readFileSync(html.outputs[0], 'utf8'),
      /<p>The first line of the scan<br \/>\nThe second line of it<br \/>\nThe third line ends it<\/p>/,
    );
  });

  test('typed and scanned, to Markdown, keeps the scan’s lines and joins the typed page’s', async () => {
    const scan = await searchableOf(await mixed(['text', 'scan']), [
      { page: 1, lines: scanLines },
    ]);
    const { input, save } = setup(scan);
    const { job, outputs } = await convert(input, save, { format: 'Markdown' });
    assert.equal(job.status, 'done', job.error ?? '');
    const markdown = readFileSync(outputs[0], 'utf8');
    assert.match(markdown, /The first line of the scan {2}\nThe second line/);
    assert.match(markdown, /A block further down {2}\nIts last line\n$/);
    // The typed page's own text has no break kept in it.
    assert.doesNotMatch(markdown.split('The first line')[0], / {2}\n/);
  });

  test('to Markdown, has a title on every page that has one, not only the first', async () => {
    // Each page has a title of one size; the second's body text was read
    // a little larger, so on its own its title isn't set apart enough.
    const page = (title: string, body: string[], size: number) => [
      { text: title, box: [0.1, 0.05, 0.4, 0.04] as const },
      ...body.map((text, i) => ({
        text,
        box: [0.1, 0.15 + i * (size + 0.008), 0.6, size] as const,
      })),
    ];
    const { input, save } = setup(
      await searchableOf(await made.scan(2), [
        {
          page: 0,
          lines: page(
            'Garden Notes for Spring',
            ['Sow peas in March', 'Lift the leeks', 'Mulch the beds'],
            0.028,
          ),
        },
        {
          page: 1,
          lines: page(
            'Shed Inventory',
            ['Two spades', 'One rake', 'A coiled hose'],
            0.032,
          ),
        },
      ]),
    );
    const { job, outputs } = await convert(input, save, { format: 'Markdown' });
    assert.equal(job.status, 'done', job.error ?? '');
    const markdown = readFileSync(outputs[0], 'utf8');
    assert.match(markdown, /^## Garden Notes for Spring\n\nSow peas/);
    assert.match(markdown, /\n\n## Shed Inventory\n\nTwo spades {2}\n/);
    // A document built of its text has them as headings too.
    gives = null;
    const word = await convert(input, save, { format: 'Word' });
    assert.equal(word.job.status, 'done', word.job.error ?? '');
    const document = unzip(readFileSync(word.outputs[0]))
      .get('word/document.xml')!
      .toString('utf8');
    for (const title of ['Garden Notes for Spring', 'Shed Inventory']) {
      assert.match(
        document,
        new RegExp(
          `<w:pStyle w:val="Heading2"/>(<w:pageBreakBefore/>)?</w:pPr><w:r><w:t xml:space="preserve">${title}<`,
        ),
      );
    }
  });

  test('to Word, when built of its text, keeps a break for each of its lines', async () => {
    gives = null;
    const { input, save } = setup(
      await searchableOf(await made.scan(1), [{ page: 0, lines: scanLines }]),
    );
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, `${FROM_SCANS} ${PAGE_BREAKS}`);
    const document = unzip(readFileSync(outputs[0]))
      .get('word/document.xml')!
      .toString('utf8');
    // A paragraph for each block, its lines parted by breaks.
    assert.match(
      document,
      /<w:p><w:r><w:t xml:space="preserve">The first line of the scan<\/w:t><w:br\/><w:t xml:space="preserve">The second line of it<\/w:t><w:br\/><w:t xml:space="preserve">The third line ends it<\/w:t><\/w:r><\/w:p>/,
    );
    assert.match(
      document,
      />A block further down<\/w:t><w:br\/><w:t xml:space="preserve">Its last line</,
    );
    // What is read of it has each line's words apart.
    const held = await documentContent(outputs[0], 'docx');
    assert.match(
      held?.text ?? '',
      /of the scan The second line of it The third/,
    );
  });

  test('to OpenDocument Text and RTF, when built of its text, keeps a break for each of its lines', async () => {
    gives = null;
    const { input, save } = setup(
      await searchableOf(await made.scan(1), [{ page: 0, lines: scanLines }]),
    );
    const odt = await convert(input, save, { format: 'OpenDocument Text' });
    assert.equal(odt.job.status, 'done', odt.job.error ?? '');
    const content = unzip(readFileSync(odt.outputs[0]))
      .get('content.xml')!
      .toString('utf8');
    assert.match(
      content,
      />The first line of the scan<text:line-break\/>The second line of it<text:line-break\/>The third line ends it</,
    );
    const rtf = await convert(input, save, { format: 'RTF' });
    assert.equal(rtf.job.status, 'done', rtf.job.error ?? '');
    assert.match(
      readFileSync(rtf.outputs[0], 'latin1'),
      / The first line of the scan\\line The second line of it\\line The third line ends it\\par/,
    );
  });

  test('when the converter keeps its text, its document is kept as it made it', async () => {
    // Laid out its own way: some words parted, one joined, one lost.
    gives = 'Scan ned page 1words';
    const { input, save } = setup(await searchable(await made.scan(1), [0]));
    for (const format of ['Word', 'PowerPoint'] as const) {
      const { job, outputs } = await convert(input, save, { format });
      assert.equal(job.status, 'done', job.error ?? '');
      assert.equal(job.note ?? '', format === 'Word' ? PAGE_BREAKS : '');
      assert.ok(
        readFileSync(outputs[0]).equals(officeFile(FORMATS[format], gives)),
      );
    }
  });

  test('typed and scanned, when the converter keeps only the typed text, is built of all its text', async () => {
    // As the real converter does: the drawn text is kept, the unseen text
    // over the scan isn't.
    gives = 'Page 1';
    const scan = await searchable(await mixed(['text', 'scan']), [1]);
    const { input, save } = setup(scan);
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, `${FROM_SCANS} ${PAGE_BREAKS}`);
    assert.equal(asked.length, 1);
    assert.deepEqual(listed(save), ['Lease.docx']);
    const files = unzip(readFileSync(outputs[0]));
    const document = files.get('word/document.xml')!.toString('utf8');
    // The typed page's text, then the scan's, with the scan's picture.
    assert.match(document, />Page 1<.*>Scanned page 2 words</);
    assert.equal(
      [...files.keys()].filter((name) => name.startsWith('word/media/')).length,
      1,
    );
    // A presentation of it is refused, offering what keeps its text.
    const slides = await convert(input, save, { format: 'PowerPoint' });
    assert.equal(slides.job.status, 'failed');
    assert.equal(slides.job.error, noSlideText('Lease.pdf'));
    assert.match(slides.job.error ?? '', /Word or Markdown/);
    assert.deepEqual(listed(save), ['Lease.docx']);
  });

  test('typed and scanned with the same words, when the converter keeps only the typed text, is built of all its text', async () => {
    // A signed scan of a typed page says what the page does: its words are
    // in the converter's document, but only as the typed page's.
    gives = 'Page 1';
    const scan = await searchable(
      await mixed(['text', 'scan']),
      [1],
      () => 'Page 1',
    );
    const { input, save } = setup(scan);
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, `${FROM_SCANS} ${PAGE_BREAKS}`);
    const files = unzip(readFileSync(outputs[0]));
    const document = files.get('word/document.xml')!.toString('utf8');
    assert.equal(document.match(/>Page 1</g)?.length, 2);
  });

  test('typed only, when the converter gives back no text, is built of its text and said so', async () => {
    gives = null;
    const { input, save } = setup(await made.text(2));
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, `${FROM_TEXT_LAYER} ${PAGE_BREAKS}`);
    const held = await documentContent(outputs[0], 'docx');
    assert.equal(held?.text, 'Page 1 Page 2 ');
    assert.equal(held?.pictures, false);
  });

  test('with pages of text and plain scans, all of it is kept, and each scan’s picture', async () => {
    gives = null;
    const scan = await searchable(await mixed(['text', 'scan', 'scan']), [1]);
    const { input, save } = setup(scan);
    const { job, outputs } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      job.note,
      `${FROM_SCANS} ${someScanned(1, false)} ${PAGE_BREAKS}`,
    );
    const files = unzip(readFileSync(outputs[0]));
    const document = files.get('word/document.xml')!.toString('utf8');
    assert.match(document, />Page 1</);
    assert.match(document, />Scanned page 2 words</);
    // The text page is text alone; both scans are pictures.
    assert.equal(
      [...files.keys()].filter((name) => name.startsWith('word/media/')).length,
      2,
    );
    assert.equal(document.match(/<w:pageBreakBefore\/>/g)?.length, 2);
  });

  test('when its pages can’t be drawn, its text is kept all the same, and that is said', async () => {
    gives = null;
    const scan = await searchable(await made.scan(2), [0, 1]);
    const jobs = pdfJobs();
    setPdfJobs({
      run: (job, options) =>
        job.kind === 'pictures'
          ? Promise.reject(new Error('Not drawn.'))
          : jobs.run(job, options),
    });
    try {
      const { input, save } = setup(scan);
      const { job, outputs } = await convert(input, save, { format: 'Word' });
      assert.equal(job.status, 'done', job.error ?? '');
      assert.equal(
        job.note,
        `${FROM_SCANS} ${PAGE_BREAKS} ${picturesLeftOut(2)}`,
      );
      const held = await documentContent(outputs[0], 'docx');
      assert.equal(held?.pictures, false);
      assert.match(held?.text ?? '', /Scanned page 1 words/);
      assert.deepEqual(listed(save), ['Lease.docx']);
    } finally {
      setPdfJobs(jobs);
    }
  });

  test('to a presentation or a spreadsheet with nothing in it, is refused, leaving nothing', async () => {
    gives = null;
    const { input, save } = setup(await searchable(await made.scan(1), [0]));
    for (const format of [
      'PowerPoint',
      'OpenDocument Presentation',
      'Excel',
      'OpenDocument Spreadsheet',
    ] as const) {
      const { job, outputs } = await convert(input, save, { format });
      assert.equal(job.status, 'failed', format);
      assert.equal(
        job.error,
        format === 'Excel' || format === 'OpenDocument Spreadsheet'
          ? noSheet('Lease.pdf')
          : noSlideText('Lease.pdf'),
      );
      assert.deepEqual(outputs, []);
      assert.deepEqual(listed(save), []);
    }
  });
});

describe('a PDF with nothing on it', () => {
  test('is said, and nothing is converted', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    pdf.insertPage(-1, pdf.addPage([0, 0, 595, 842], 0, {}, ''));
    const bytes = pdf.saveToBuffer('').asUint8Array().slice();
    pdf.destroy();
    const { input, save } = setup(bytes, 'Blank.pdf');
    const { job } = await convert(input, save, { format: 'Word' });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, noText('Blank.pdf'));
    assert.deepEqual(asked, []);
  });
});

describe('CSV', () => {
  test('with no table in it is said, and no empty file is left', async () => {
    for (const empty of [
      [{ name: 'Page 1', rows: [] }],
      [{ name: 'Page 1', rows: [[null, ''], [null]] }],
    ] as Sheet[][]) {
      sheets = empty;
      const { input, save } = setup(await made.text(1));
      const { job, outputs } = await convert(input, save, { format: 'CSV' });
      assert.equal(job.status, 'failed');
      assert.equal(job.error, noTable('Lease.pdf'));
      assert.deepEqual(outputs, []);
      assert.deepEqual(listed(save), []);
    }
  });

  test('a file for each sheet with something in it, in a folder named after the PDF', async () => {
    sheets = [
      ...table,
      { name: 'Page 2', rows: [] },
      { name: 'Page 3', rows: [['Total', 3]] },
    ];
    const { input, save } = setup(await made.text(3));
    const { job, outputs } = await convert(input, save, { format: 'CSV' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Lease']);
    assert.deepEqual(listed(path.join(save, 'Lease')), [
      'Page 1.csv',
      'Page 3.csv',
    ]);
    assert.equal(outputs.length, 2);
    assert.equal(job.note, TABLES_NEED_LINES);
  });

  test('of a table in one sheet of several, the empty ones aren’t kept', async () => {
    sheets = [{ name: 'Page 1', rows: [] }, ...table];
    const { input, save } = setup(await made.text(2));
    const { job } = await convert(input, save, { format: 'CSV' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Lease.csv']);
  });
});

describe('a locked PDF', () => {
  test('without its password, or with a wrong one, is said as the PDF tools say it', async () => {
    for (const format of ['Word', 'CSV', 'PDF/A', 'Markdown'] as const) {
      const { input, save } = setup(await made.locked('Zanzibar'));
      const none = await convert(input, save, { format });
      assert.equal(none.job.status, 'failed', format);
      assert.equal(none.job.error, PAGES_LOCKED);
      const wrong = await convert(input, save, {
        format,
        password: ticketFor('Mombasa'),
      });
      assert.equal(wrong.job.status, 'failed', format);
      assert.equal(wrong.job.error, PAGES_WRONG_PASSWORD);
      assert.deepEqual(asked, []);
      assert.deepEqual(listed(save), []);
    }
  });

  test('with its password, the converter is given a copy that opens without one, which goes', async () => {
    for (const format of ['Word', 'CSV', 'PDF/A'] as const) {
      asked.length = 0;
      const { input, save } = setup(await made.locked('Zanzibar'));
      const original = readFileSync(input);
      const { job, outputs } = await convert(input, save, {
        format,
        password: ticketFor('Zanzibar'),
      });
      assert.equal(job.status, 'done', `${format}: ${job.error ?? ''}`);
      assert.equal(asked.length, 1);
      const [{ bytes, input: given }] = asked;
      assert.notEqual(given, input);
      assert.ok(!bytes.includes('/Encrypt'), format);
      assert.ok(bytes.subarray(0, 1024).includes('%PDF-'));
      // Only the result is left, and the PDF itself is as it was.
      assert.deepEqual(listed(save), [nameOf(format)]);
      assert.equal(outputs.length, 1);
      assert.ok(readFileSync(input).equals(original));
      assert.ok(!JSON.stringify(job).includes('Zanzibar'));
    }
  });

  test('read for its text with its password, with nothing to download', async () => {
    const { input, save } = setup(await made.locked('Zanzibar'));
    const { job, outputs } = await convert(input, save, {
      format: 'Markdown',
      password: ticketFor('Zanzibar'),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Page 1\n\nPage 2\n');
    assert.deepEqual(asked, []);
  });

  test('one that asks not to have its text copied isn’t converted to text', async () => {
    const { input, save } = setup(await made.limited('owner'));
    const word = await convert(input, save, { format: 'Word' });
    assert.equal(word.job.status, 'failed');
    assert.equal(word.job.error, PAGES_COPY_LIMITED);
    assert.deepEqual(asked, []);
    // An archival copy is refused in the same words.
    const archival = await convert(input, save, { format: 'PDF/A' });
    assert.equal(archival.job.status, 'failed');
    assert.equal(archival.job.error, PAGES_COPY_LIMITED);
    assert.deepEqual(asked, []);
    assert.deepEqual(listed(save), []);
  });

  test('an archival copy of one is made with its owner password, and only with it', async () => {
    const { input, save } = setup(await made.limited('Zanzibar'));
    const wrong = await convert(input, save, {
      format: 'PDF/A',
      password: ticketFor('Mombasa'),
    });
    assert.equal(wrong.job.status, 'failed');
    assert.equal(wrong.job.error, PAGES_COPY_LIMITED);
    assert.deepEqual(asked, []);
    assert.deepEqual(listed(save), []);

    const { job, outputs } = await convert(input, save, {
      format: 'PDF/A',
      password: ticketFor('Zanzibar'),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    // The converter is given a copy without the limits, which goes.
    const given: readonly Asked[] = asked;
    assert.equal(given.length, 1);
    assert.notEqual(given[0].input, input);
    assert.ok(!given[0].bytes.includes('/Encrypt'));
    assert.deepEqual(listed(save), [`Lease${PDFA_SUFFIX}.pdf`]);
    assert.equal(outputs.length, 1);
    assert.ok(!JSON.stringify(job).includes('Zanzibar'));
    // The other formats stay refused, owner password or not.
    const word = await convert(input, save, {
      format: 'Word',
      password: ticketFor('Zanzibar'),
    });
    assert.equal(word.job.error, PAGES_COPY_LIMITED);
  });

  test('one locked as well is refused with only the password that opens it', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
    const resources = pdf.addObject({ Font: { F1: font } });
    pdf.insertPage(
      -1,
      pdf.addPage(
        [0, 0, 595, 842],
        0,
        resources,
        'BT /F1 24 Tf 72 700 Td (Page 1) Tj ET',
      ),
    );
    const bytes = pdf
      .saveToBuffer({
        encrypt: 'aes-256',
        'user-password': 'Zanzibar',
        'owner-password': 'Kilimanjaro',
        permissions: -4096 | 0b11000000 | 0b1000000000,
      })
      .asUint8Array()
      .slice();
    pdf.destroy();
    const { input, save } = setup(bytes);
    const opener = await convert(input, save, {
      format: 'PDF/A',
      password: ticketFor('Zanzibar'),
    });
    assert.equal(opener.job.status, 'failed');
    assert.equal(opener.job.error, PAGES_COPY_LIMITED);
    assert.deepEqual(asked, []);
    assert.deepEqual(listed(save), []);

    // Its owner password opens it too, and lifts its limits.
    const owner = await convert(input, save, {
      format: 'PDF/A',
      password: ticketFor('Kilimanjaro'),
    });
    assert.equal(owner.job.status, 'done', owner.job.error ?? '');
    const given: readonly Asked[] = asked;
    assert.equal(given.length, 1);
    assert.ok(!given[0].bytes.includes('/Encrypt'));
    assert.deepEqual(listed(save), [`Lease${PDFA_SUFFIX}.pdf`]);
  });
});

describe('cancelling', () => {
  for (const format of ['Word', 'CSV', 'PDF/A'] as const) {
    test(`${format}: while the converter works, leaves nothing`, async () => {
      const { input, save } = setup(await made.text(2));
      const { job, outputs } = await convert(
        input,
        save,
        { format },
        { cancel: true },
      );
      assert.equal(job.status, 'cancelled');
      assert.deepEqual(outputs, []);
      assert.deepEqual(listed(save), []);
    });
  }

  test('a locked PDF’s unlocked copy goes too', async () => {
    const { input, save } = setup(await made.locked('Zanzibar'));
    const { job } = await convert(
      input,
      save,
      { format: 'Word', password: ticketFor('Zanzibar') },
      { cancel: true },
    );
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(listed(save), []);
    assert.ok(!listed(save).some((name) => name.startsWith(workFolderPrefix)));
  });
});

describe('what goes wrong elsewhere', () => {
  test('without the toolkit, nothing starts, and it is offered', async () => {
    const { input, save } = setup(await made.text(1));
    const queue = new ToolQueue({
      handlers: new Map([['convert-pdf', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
      program: () => {
        throw new ToolkitMissingError('documents');
      },
    });
    assert.throws(
      () =>
        queue.run('convert-pdf', {
          files: [input],
          links: [],
          values: { format: 'Word' },
        }),
      (error: unknown) =>
        error instanceof ToolkitMissingError && error.toolkit === 'documents',
    );
    assert.deepEqual(queue.list(), []);
  });

  test('the converter’s refusal is said in its words, and leaves nothing', async () => {
    setDocumentConverter({
      ...converter,
      toOffice: () =>
        Promise.reject(new DocumentConvertError('unreadable', 'Not this one.')),
    });
    const { input, save } = setup(await made.text(1));
    for (const format of ['Word', 'CSV'] as const) {
      const { job } = await convert(input, save, { format });
      assert.equal(job.status, 'failed');
      assert.equal(job.error, 'Not this one.');
      assert.deepEqual(listed(save), []);
    }
  });

  test('a format it doesn’t make, or a file that isn’t a PDF, is refused', async () => {
    const { input } = setup(await made.text(1));
    const context = {
      input,
      inputs: [input],
      values: { format: 'XPS', password: '' },
      signal: new AbortController().signal,
      progress: () => {},
      note: () => {},
      outputPath: () => assert.fail('Nothing is to be saved'),
    } as unknown as Parameters<typeof handler.run>[0];
    await assert.rejects(handler.run(context), { message: UNKNOWN_FORMAT });
    const other = setup('# Notes', 'Notes.md');
    await assert.rejects(
      handler.run({
        ...context,
        input: other.input,
        inputs: [other.input],
        values: { format: 'Word', password: '' },
      }),
      { message: NOT_PDF },
    );
    assert.deepEqual(asked, []);
  });
});

describe('a page of HTML of the text', () => {
  test('shows what the PDF says as text, never as markup', () => {
    const page = htmlDocument(
      'A <script>alert(1)</script> & <b>bold</b>\u0000 claim',
      'Lease <1>',
    );
    assert.ok(!page.includes('<script>'));
    assert.ok(!page.includes('<b>'));
    assert.ok(!page.includes('\u0000'));
    assert.match(page, /&lt;script&gt;/);
    assert.match(page, /<title>Lease &lt;1&gt;<\/title>/);
    assert.match(page, /Content-Security-Policy/);
  });

  test('XML is given only characters it can hold', () => {
    assert.equal(escapeXml('a\u0001b\ud800c\u{1F600}&'), 'abc\u{1F600}&amp;');
  });

  test('a book’s page holds no character XML can’t, even one a PDF wrote as a reference', () => {
    // A PDF's text may say "&#12;", which Markdown reads as a form feed.
    const book = unzip(
      epubDocument('A form &#12; feed &#x0C; here\n', 'Lease', new Date()),
    );
    const text = book.get('OEBPS/text.xhtml')?.toString('utf8') ?? '';
    assert.match(text, /A form/);
    assert.ok(!text.includes('\f'));
    assert.ok(!htmlDocument('A &#12; B\n', 'Lease').includes('\f'));
  });
});
