// SPDX-License-Identifier: GPL-3.0-or-later
// Convert Document as the core runs it: through the queue, on the document
// converter with a fake worker in place of its program. Every kind it reads
// and every kind it makes, pictures kept beside HTML and Markdown, what is
// said of what can't come with a document, files that are really something
// else, and cancelling, with nothing left behind. The launcher offers it for
// the documents it reads, a row a format.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { toolExposure } from '../../shared/core/exposure';
import {
  DOCUMENT_CONVERT_FROM,
  DOCUMENT_CONVERT_TO,
} from '../../shared/documentFormats';
import {
  type EngineOffer,
  type EngineSources,
  engineOffers,
} from '../../shared/engines';
import { fileKindOf } from '../../shared/fileKinds';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import { type HeldFacts, checkLaunch } from '../../shared/launcher/launch';
import { recipeUses } from '../../shared/recipes/tools';
import type { ToolJob } from '../../shared/tools';
import { catalog } from '../../shared/tools/catalog';
import { Turns } from '../../src/engines/documents';
import {
  DOCUMENT_CONVERTER_PART,
  PandocConverter,
  type PandocWorkerHandle,
  setPandocConverter,
} from '../../src/engines/pandoc';
import type { ConvertRequest } from '../../src/engines/pandocWorker';
import { downloadPart } from '../../src/toolkits/parts';
import { publishedParts } from '../../src/toolkits/publishedParts';
import { QuickRuns } from '../../src/launcher/features/quickrun';
import { UNDER_WAY_FILE, ToolQueue } from '../../src/tools/queue';
import { bundledTools } from '../../src/tools/registry';
import handler, {
  CANT_READ,
  LATEX_AS_TEXT,
  PAGE_DESIGN,
  PICTURES_FAILED,
  PICTURES_NOT_LOOKED,
  PICTURES_ON_WEB,
  PICTURES_TOO_MUCH,
  TEXT_ONLY,
  UNKNOWN_FORMAT,
  alreadyIn,
  disguisedAs,
  picturesBeside,
  picturesLeftOut,
  lockedByPassword,
  reallyOldOffice,
  reallyPdf,
  reallyPicture,
} from '../../tools/documents/convert-document/handler';
import { compoundStreamNames } from '../../tools/documents/convert-document/compound';
import launch from '../../tools/documents/convert-document/launch';
import {
  FORMATS,
  FORMAT_NAMES,
  options,
} from '../../tools/documents/convert-document/options';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'convert-doc-')));
after(() => rmSync(root, { recursive: true, force: true }));

const ZIP = 'PK\x03\x04 a document';

/** What the fake program makes of each kind: a zip's start for the
 *  formats that are zips, RTF's own for RTF, text for the rest. */
const MADE: Record<string, string> = {
  docx: ZIP,
  odt: ZIP,
  epub: ZIP,
  rtf: '{\\rtf1 made}',
  html: '<p>made</p>',
  md: 'made',
  txt: 'made',
};

/** A document of each kind read, as a person's file would start. */
const SOURCES: Record<string, string> = {
  docx: ZIP,
  odt: ZIP,
  epub: ZIP,
  rtf: '{\\rtf1 a letter}',
  html: '<p>A page</p>',
  htm: '<p>An older page</p>',
  md: '# Notes\n',
  markdown: '# Longer notes\n',
  txt: 'Plain words.\n',
  ipynb: '{"cells": [], "nbformat": 4}',
  rst: 'Notes\n=====\n',
  org: '* Notes\n',
  tex: '\\section{Notes}\n',
};

/**
 * A compound file with 512-byte sectors, as Office writes one: its header,
 * one sector of its allocation table, then its directory, a root and an
 * entry for each of `entries` (a stream, or a storage), four to a sector,
 * chained through the table. Stream contents aren't needed to find names.
 */
function compoundFile(entries: [string, 'stream' | 'storage'][]): Buffer {
  const all: [string, number][] = [
    ['Root Entry', 5],
    ...entries.map(([name, kind]): [string, number] => [
      name,
      kind === 'stream' ? 2 : 1,
    ]),
  ];
  const directorySectors = Math.ceil(all.length / 4);
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header);
  header.writeUInt16LE(0x3e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c);
  // The directory starts after the table, in sector 1.
  header.writeUInt32LE(1, 0x30);
  header.writeUInt32LE(0xfffffffe, 0x3c);
  header.writeUInt32LE(0xfffffffe, 0x44);
  header.fill(0xff, 0x4c);
  // The table is sector 0.
  header.writeUInt32LE(0, 0x4c);
  const table = Buffer.alloc(512, 0xff);
  table.writeUInt32LE(0xfffffffd, 0);
  for (let at = 1; at <= directorySectors; at += 1) {
    table.writeUInt32LE(at === directorySectors ? 0xfffffffe : at + 1, at * 4);
  }
  const directory = Buffer.alloc(directorySectors * 512);
  all.forEach(([name, kind], at) => {
    const entry = directory.subarray(at * 128, at * 128 + 128);
    const bytes = Buffer.from(`${name}\0`, 'utf16le');
    bytes.copy(entry);
    entry.writeUInt16LE(bytes.length, 0x40);
    entry[0x42] = kind;
  });
  return Buffer.concat([header, table, directory]);
}

/** A newer Word document locked with a password, as Office saves one: its
 *  encrypted package last, in the directory's second sector. */
const LOCKED = compoundFile([
  ['\x06DataSpaces', 'storage'],
  ['Version', 'stream'],
  ['DataSpaceMap', 'stream'],
  ['EncryptionInfo', 'stream'],
  ['EncryptedPackage', 'stream'],
]);

/** A Word 97–2004 document. */
const OLD_WORD = compoundFile([
  ['WordDocument', 'stream'],
  ['1Table', 'stream'],
  ['\x01CompObj', 'stream'],
  ['\x05SummaryInformation', 'stream'],
]);

/** What a fake worker does with a request. */
type Behaviour =
  | {
      /** Files to write in the conversion's folder: name → contents. */
      files?: Record<string, string>;
      failed?: string;
      /** The pictures a look for them finds. */
      targets?: string[];
    }
  | 'hang';

/** Workers that do what `behave` says, each request in turn. */
function fakeWorkers(behave: (request: ConvertRequest) => Behaviour) {
  const sent: ConvertRequest[] = [];
  const started: { killed: boolean }[] = [];
  const start = (): PandocWorkerHandle => {
    const record = { killed: false };
    started.push(record);
    const listeners = {
      message: [] as ((raw: unknown) => void)[],
      exit: [] as ((code: number) => void)[],
    };
    return {
      postMessage(raw) {
        const request = raw as ConvertRequest;
        sent.push(request);
        const behaviour = behave(request);
        setTimeout(() => {
          if (record.killed || behaviour === 'hang') return;
          for (const [name, data] of Object.entries(behaviour.files ?? {})) {
            const at = path.join(request.folder, name);
            mkdirSync(path.dirname(at), { recursive: true });
            writeFileSync(at, data);
          }
          const answer = behaviour.failed
            ? { type: 'failed', id: request.id, code: behaviour.failed }
            : request.links === 'find'
              ? { type: 'links', id: request.id, targets: behaviour.targets }
              : { type: 'done', id: request.id };
          for (const one of listeners.message) one(answer);
        }, 5);
      },
      kill() {
        record.killed = true;
        setTimeout(() => {
          for (const one of listeners.exit) one(0);
        }, 0);
        return true;
      },
      on(event: 'message' | 'exit', listener: (value: never) => void) {
        listeners[event].push(listener as never);
        return this;
      },
    } as PandocWorkerHandle;
  };
  return { start, started, sent };
}

/** Makes what was asked for, with what `more` adds. */
const makes =
  (more: (request: ConvertRequest) => Record<string, string> = () => ({})) =>
  (request: ConvertRequest): Behaviour => ({
    files: { [`output.${request.to}`]: MADE[request.to], ...more(request) },
  });

/** The document converter on a fake worker, set for tools to use. */
function converterWith(behave: (request: ConvertRequest) => Behaviour) {
  const workers = fakeWorkers(behave);
  const engines = mkdtempSync(path.join(root, 'engines-'));
  writeFileSync(path.join(engines, 'pandoc.wasm'), 'program');
  const engine = new PandocConverter({
    installed: (id) =>
      id === DOCUMENT_CONVERTER_PART
        ? {
            dir: engines,
            files: {
              'pandoc.wasm': createHash('sha256')
                .update('program')
                .digest('hex'),
            },
          }
        : null,
    start: workers.start,
    timeoutMs: () => 10_000,
    turns: new Turns(),
  });
  setPandocConverter(engine);
  return { engine, workers };
}

afterEach(() => setPandocConverter(null));

/** The converter's offer, downloaded or not. */
function offers(downloaded = true): EngineOffer[] {
  const row = downloadPart(
    publishedParts.find((one) => one.id === DOCUMENT_CONVERTER_PART)!,
  );
  const sources: EngineSources = {
    mac: { status: 'checking' } as EngineSources['mac'],
    part: (id) => (id === DOCUMENT_CONVERTER_PART ? row : null),
    installed: (id) =>
      downloaded && id === DOCUMENT_CONVERTER_PART ? 17_000_000 : null,
    toolkit: () => null,
  };
  return engineOffers('document', 'Convert Document', sources);
}

let places = 0;
/** A folder holding `name` with `data`, and an empty save folder. */
function setup(name: string, data: string | Uint8Array) {
  const at = path.join(root, `case-${places++}`);
  const files = path.join(at, 'files');
  const save = path.join(at, 'save');
  mkdirSync(files, { recursive: true });
  mkdirSync(save);
  const input = path.join(files, name);
  writeFileSync(input, data);
  return { files, save, input };
}

const listed = (dir: string) => readdirSync(dir).sort();

/** The job's end, however it ends. */
function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (job.id !== id) return;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
  });
}

function queueFor(save: string, downloaded = true, file?: string) {
  return new ToolQueue({
    handlers: new Map([['convert-document', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
    engineOffers: () => offers(downloaded),
    ...(file && { file }),
  });
}

/** Runs the tool on `input` into `format`, and says how it ended. */
async function runOn(input: string, save: string, format: string) {
  const queue = queueFor(save);
  const [job] = queue.run('convert-document', {
    files: [input],
    links: [],
    values: { format },
  });
  return { queue, job: await ended(queue, job.id) };
}

describe('a run', () => {
  for (const extension of Object.keys(SOURCES)) {
    test(`reads ${extension}`, async () => {
      const { workers } = converterWith(makes());
      const name = `Notes.${extension}`;
      const { files, save, input } = setup(name, SOURCES[extension]);
      // Word, unless it is Word already.
      const format = extension === 'docx' ? 'OpenDocument' : 'Word';
      const { job } = await runOn(input, save, format);
      assert.equal(job.status, 'done', job.error ?? '');
      const to = FORMATS[format];
      assert.deepEqual(listed(save), [`Notes.${to}`]);
      assert.deepEqual(listed(files), [name]);
      const [sent] = workers.sent;
      const kind = { htm: 'html', markdown: 'md' }[extension] ?? extension;
      assert.equal(sent.from, kind);
      assert.equal(sent.to, to);
    });
  }

  for (const format of FORMAT_NAMES) {
    test(`makes ${format}`, async () => {
      const { workers } = converterWith(makes());
      const { save, input } = setup('Notes.rst', SOURCES.rst);
      const { job } = await runOn(input, save, format);
      assert.equal(job.status, 'done', job.error ?? '');
      const to = FORMATS[format];
      assert.deepEqual(job.outputs, [`Notes.${to}`]);
      assert.equal(
        readFileSync(path.join(save, `Notes.${to}`), 'utf8'),
        MADE[to],
      );
      assert.equal(workers.sent[0].to, to);
    });
  }

  test('every kind the converter reads and makes is offered', () => {
    const extensions = catalog.find(
      ({ manifest }) => manifest.id === 'convert-document',
    )?.manifest.extensions;
    for (const kind of DOCUMENT_CONVERT_FROM) {
      assert.ok(extensions?.includes(kind), kind);
    }
    assert.deepEqual(
      Object.values(FORMATS).sort(),
      [...DOCUMENT_CONVERT_TO].sort(),
    );
  });

  test('HTML keeps its pictures beside it, and says where', async () => {
    converterWith(
      makes((request) => ({
        [`output.${request.to}`]: `<img src="${request.pictures}/media/a.png">`,
        [`${request.pictures}/media/a.png`]: 'png',
      })),
    );
    const { save, input } = setup('Report.docx', ZIP);
    const { job } = await runOn(input, save, 'HTML');
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Report.html', 'Report_files']);
    assert.equal(
      readFileSync(path.join(save, 'Report_files', 'media', 'a.png'), 'utf8'),
      'png',
    );
    assert.equal(job.note, `${PAGE_DESIGN} ${picturesBeside('Report_files')}`);
  });

  test('Markdown with no pictures has no folder, and nothing said of one', async () => {
    converterWith(makes());
    const { save, input } = setup('Notes.html', SOURCES.html);
    const { job } = await runOn(input, save, 'Markdown');
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Notes.md']);
    assert.equal(job.note, PAGE_DESIGN);
  });

  test('a Word document keeps its pictures inside it', async () => {
    const { workers } = converterWith(makes());
    const { save, input } = setup('Photos.odt', ZIP);
    const { job } = await runOn(input, save, 'Word');
    assert.equal(job.status, 'done', job.error ?? '');
    // Nothing is put beside a format that holds its own pictures.
    assert.equal(workers.sent[0].pictures, null);
    assert.deepEqual(listed(save), ['Photos.docx']);
  });

  test('a Markdown file’s pictures go into Word, and those left out are named', async () => {
    const { workers } = converterWith((request) =>
      request.links === 'find'
        ? {
            files: { 'document.json': '{}' },
            targets: [
              'pic.png',
              'gone.png',
              '../far.png',
              'raw.png',
              'https://example.com/a.png',
            ],
          }
        : makes()(request),
    );
    const { files, save, input } = setup(
      'Notes.md',
      '![a](pic.png) ![b](gone.png) ![c](../far.png)\n\n<img src="raw.png">\n\n![d](https://example.com/a.png)\n',
    );
    const picture = Buffer.from('\x89PNG\r\n\x1a\n and the rest', 'latin1');
    writeFileSync(path.join(files, 'pic.png'), picture);
    writeFileSync(path.join(files, 'raw.png'), picture);
    // Readable, but outside the document's folder.
    writeFileSync(path.join(files, '..', 'far.png'), picture);
    const { job } = await runOn(input, save, 'Word');
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(workers.sent[1].links, [
      { target: 'pic.png', name: 'picture-1', type: 'image/png' },
      { target: 'raw.png', name: 'picture-2', type: 'image/png' },
    ]);
    assert.equal(
      job.note,
      [
        picturesLeftOut('missing', ['gone.png']),
        picturesLeftOut('outside', ['far.png']),
        PICTURES_ON_WEB,
      ].join(' '),
    );
    assert.deepEqual(listed(save), ['Notes.docx']);
    assert.deepEqual(listed(files), ['Notes.md', 'pic.png', 'raw.png']);
  });

  test('pictures that couldn’t be brought in: made without them, and said', async () => {
    converterWith((request) =>
      request.links === 'find' ? { failed: 'too-big' } : makes()(request),
    );
    const { save, input } = setup('Notes.md', '![a](pic.png)\n');
    const { job } = await runOn(input, save, 'Word');
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, PICTURES_FAILED);
    assert.deepEqual(listed(save), ['Notes.docx']);
  });

  test('pictures left out are said plainly, why, and a few by name', () => {
    assert.equal(
      picturesLeftOut('outside', ['pic.png']),
      '“pic.png” is outside the document’s folder, so it was left out.',
    );
    assert.equal(
      picturesLeftOut('unreadable', ['a.png', 'b.png']),
      '“a.png” and “b.png” couldn’t be read, so they were left out.',
    );
    // One that isn't there at all is said so, not that it couldn't be read.
    assert.equal(
      picturesLeftOut('missing', ['missing.png']),
      '“missing.png” isn’t there, so it was left out.',
    );
    assert.equal(
      picturesLeftOut('missing', ['a.png', 'b.png']),
      '“a.png” and “b.png” aren’t there, so they were left out.',
    );
    assert.equal(
      picturesLeftOut('not-picture', ['a.txt']),
      '“a.txt” isn’t a picture, so it was left out.',
    );
    assert.equal(
      picturesLeftOut('hidden', [
        '1.png',
        '2.png',
        '3.png',
        '4.png',
        '5.png',
        '6.png',
      ]),
      '“1.png”, “2.png”, “3.png”, “4.png”, “5.png” and 1 more are in hidden or Library folders, so they were left out.',
    );
    assert.equal(
      PICTURES_TOO_MUCH,
      'Some pictures were left out to keep the file small.',
    );
    assert.ok(!PICTURES_NOT_LOOKED.includes('\n'));
  });

  test('what can’t come with it is said in a line', async () => {
    const cases: [string, string, string, string | undefined][] = [
      ['Paper.tex', SOURCES.tex, 'Word', LATEX_AS_TEXT],
      ['Letter.rtf', SOURCES.rtf, 'Markdown', PAGE_DESIGN],
      ['Book.epub', ZIP, 'Plain Text', TEXT_ONLY],
      ['Paper.tex', SOURCES.tex, 'Plain Text', `${TEXT_ONLY} ${LATEX_AS_TEXT}`],
      // Markdown had no page design to lose.
      ['Notes.md', SOURCES.md, 'Word', undefined],
    ];
    for (const [name, data, format, note] of cases) {
      converterWith(makes());
      const { save, input } = setup(name, data);
      const { job } = await runOn(input, save, format);
      assert.equal(job.status, 'done', job.error ?? '');
      assert.equal(job.note, note, `${name} to ${format}`);
      assert.ok(!job.note?.includes('\n'));
    }
  });
});

describe('what is refused, in plain words', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==',
    'base64',
  );
  const disguises: [string, string | Uint8Array, string][] = [
    ['Report.docx', '%PDF-1.7\n%stuff', reallyPdf('Report.docx', 'docx')],
    ['Report.docx', PNG, reallyPicture('Report.docx', 'docx')],
    [
      'Scan.docx',
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
      reallyPicture('Scan.docx', 'docx'),
    ],
    [
      'Photo.odt',
      Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'),
      reallyPicture('Photo.odt', 'odt'),
    ],
    ['Notes.md', 'GIF89a....', reallyPicture('Notes.md', 'md')],
    [
      'Old.docx',
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]),
      reallyOldOffice('Old.docx'),
    ],
    ['Older.docx', OLD_WORD, reallyOldOffice('Older.docx')],
    ['Locked.docx', LOCKED, lockedByPassword('Locked.docx')],
  ];
  for (const [name, data, words] of disguises) {
    test(`${name}: ${words.split(',')[0]}`, async () => {
      const { workers } = converterWith(makes());
      const { files, save, input } = setup(name, data);
      // A format none of them is already.
      const { job } = await runOn(input, save, 'EPUB');
      assert.equal(job.status, 'failed');
      assert.equal(job.error, words);
      assert.ok(!job.error?.includes(files));
      // Told before the converter is started at all.
      assert.equal(workers.started.length, 0);
      assert.deepEqual(listed(save), []);
    });
  }

  test('says to rename it first, as the tool it points to goes by names', () => {
    // Convert PDF and Extract Text are offered files only by their names,
    // so a PDF or picture named as a document must be renamed to reach them.
    assert.match(reallyPdf('Report.docx', 'docx'), /Rename it to end in \.pdf/);
    assert.match(
      reallyPicture('Scan.docx', 'docx'),
      /Rename it as the picture/,
    );
  });

  test('a locked document is told by its streams, not its first bytes', async () => {
    const reader =
      (bytes: Buffer) => async (position: number, length: number) =>
        bytes.subarray(position, position + length);
    assert.deepEqual(
      [...((await compoundStreamNames(reader(LOCKED))) ?? [])].sort(),
      ['DataSpaceMap', 'EncryptedPackage', 'EncryptionInfo', 'Version'],
    );
    assert.equal(
      (await compoundStreamNames(reader(OLD_WORD)))?.has('EncryptedPackage'),
      false,
    );
    assert.equal(
      lockedByPassword('Locked.docx'),
      'Locked.docx is protected by a password. Open it in Word, remove the password, and try again.',
    );
    // Cut short, or a chain that loops: no names, so an older document.
    assert.equal(
      await compoundStreamNames(reader(LOCKED.subarray(0, 700))),
      null,
    );
    const looped = Buffer.from(LOCKED);
    looped.writeUInt32LE(1, 512 + 8);
    assert.equal(await compoundStreamNames(reader(looped)), null);
    assert.equal(await compoundStreamNames(reader(Buffer.from(ZIP))), null);
  });

  test('what a document holds isn’t taken for a disguise', () => {
    for (const start of [ZIP, '{\\rtf1', '<html>', '# PDF-like', 'BM text']) {
      assert.equal(disguisedAs(Buffer.from(start, 'latin1')), null, start);
    }
    assert.equal(disguisedAs(new Uint8Array()), null);
  });

  test('an empty Word document', async () => {
    const { workers } = converterWith(makes());
    const { save, input } = setup('Empty.docx', '');
    const { job } = await runOn(input, save, 'Markdown');
    assert.equal(job.status, 'failed');
    assert.equal(
      job.error,
      'Empty.docx is empty, so there’s nothing to convert.',
    );
    assert.equal(workers.started.length, 0);
    assert.deepEqual(listed(save), []);
  });

  test('a damaged one', async () => {
    converterWith(() => ({ failed: 'unreadable' }));
    const { files, save, input } = setup('Broken.docx', 'PK\x03\x04 cut');
    const { job } = await runOn(input, save, 'Markdown');
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /couldn’t be read/);
    assert.deepEqual(listed(save), []);
    assert.deepEqual(listed(files), ['Broken.docx']);
  });

  test('a document already in the format chosen', async () => {
    for (const [name, format] of [
      ['Report.docx', 'Word'],
      ['Old.HTM', 'HTML'],
      ['Notes.markdown', 'Markdown'],
    ]) {
      const { workers } = converterWith(makes());
      const { save, input } = setup(name, SOURCES.md);
      const { job } = await runOn(input, save, format);
      assert.equal(job.status, 'failed');
      const kind = name.endsWith('docx')
        ? 'docx'
        : name.endsWith('HTM')
          ? 'html'
          : 'md';
      assert.equal(job.error, alreadyIn(name, kind));
      assert.equal(workers.started.length, 0);
    }
  });

  test('a file it doesn’t read', async () => {
    converterWith(makes());
    const { save, input } = setup('Slides.pptx', ZIP);
    const { job } = await runOn(input, save, 'Word');
    assert.equal(job.status, 'failed');
    assert.equal(job.error, CANT_READ);
  });

  test('a format it doesn’t make, given to the handler itself', async () => {
    // The queue makes a Format not offered its first; the handler, called
    // any other way, refuses one.
    const { save, input } = setup('Notes.md', SOURCES.md);
    await assert.rejects(
      handler.run({
        input,
        inputs: [input],
        values: { engine: 'pandoc', format: 'PDF' as 'Word' },
        signal: new AbortController().signal,
        progress: () => {},
        note: () => {},
        outputPath: () => assert.fail('nothing is made'),
        ffmpeg: () => assert.fail('no FFmpeg'),
        run: () => assert.fail('no program'),
      } as unknown as Parameters<typeof handler.run>[0]),
      { message: UNKNOWN_FORMAT },
    );
    assert.deepEqual(listed(save), []);
  });

  test('with the converter not downloaded, before anything runs', () => {
    converterWith(makes());
    const { save, input } = setup('Notes.md', SOURCES.md);
    const queue = queueFor(save, false);
    assert.throws(
      () =>
        queue.run('convert-document', {
          files: [input],
          links: [],
          values: { format: 'Word' },
        }),
      /Document Converter isn’t downloaded yet/,
    );
  });
});

describe('cancelling', () => {
  test('stops the converter and leaves nothing behind', async () => {
    const { workers } = converterWith(() => 'hang');
    const { files, save, input } = setup('Long.docx', ZIP);
    const queue = queueFor(save);
    const [started] = queue.run('convert-document', {
      files: [input],
      links: [],
      values: { format: 'HTML' },
    });
    const end = ended(queue, started.id);
    while (workers.sent.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Under way: its work folder and the folder for its pictures are there.
    assert.ok(listed(save).length > 0);
    queue.cancel(started.id);
    const job = await end;
    assert.equal(job.status, 'cancelled');
    assert.equal(workers.started[0].killed, true);
    // Its work folder, the pictures' folder and the document are gone.
    assert.deepEqual(listed(save), []);
    assert.deepEqual(listed(files), ['Long.docx']);
  });

  test('just as the converter ends, takes its document and pictures', async () => {
    const { save, input } = setup('Late.docx', ZIP);
    const queue = queueFor(save);
    let id = '';
    // A converter that finishes as the run is cancelled: its document and
    // pictures are in place, claimed as the real one claims them, and the
    // run hasn't had its turn again.
    setPandocConverter({
      available: () => true,
      convert: async (
        _from: string,
        out: string,
        { claimFolder }: { claimFolder: (folder: string) => void },
      ) => {
        const pictures = path.join(save, 'Late_files');
        mkdirSync(pictures);
        claimFolder(pictures);
        writeFileSync(path.join(pictures, 'a.png'), 'png');
        writeFileSync(out, 'made');
        queue.cancel(id);
        return { pictures };
      },
    } as unknown as PandocConverter);
    const [started] = queue.run('convert-document', {
      files: [input],
      links: [],
      values: { format: 'Markdown' },
    });
    id = started.id;
    const job = await ended(queue, id);
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(listed(save), []);
  });
});

describe('the folders a run makes are the queue’s', () => {
  /** A converter whose pages each have a picture. */
  const withPicture = () =>
    converterWith(
      makes((request) => ({
        [`${request.pictures}/media/a.png`]: 'png',
      })),
    );

  test('its pictures’ folder is listed with the result; its work folder is gone', async () => {
    withPicture();
    const { save, input } = setup('Report.docx', ZIP);
    const { queue, job } = await runOn(input, save, 'HTML');
    assert.equal(job.status, 'done', job.error ?? '');
    const pictures = path.join(save, 'Report_files');
    assert.deepEqual(queue.ownedFoldersOf(job.id), [pictures]);
    assert.deepEqual(queue.foldersOf(job.id), [pictures]);
    assert.deepEqual(listed(save), ['Report.html', 'Report_files']);
  });

  test('a folder can be claimed only beside the run’s own results', async () => {
    const elsewhere = mkdtempSync(path.join(root, 'elsewhere-'));
    const claims: string[] = [];
    setPandocConverter({
      available: () => true,
      convert: async (
        _from: string,
        out: string,
        { claimFolder }: { claimFolder: (folder: string) => void },
      ) => {
        for (const folder of [
          elsewhere,
          out,
          path.join(path.dirname(out), 'not made'),
          `${path.dirname(out)}/../x`,
        ]) {
          try {
            claimFolder(folder);
          } catch {
            claims.push(folder);
          }
        }
        writeFileSync(out, 'made');
        return { pictures: null };
      },
    } as unknown as PandocConverter);
    const { save, input } = setup('Notes.md', SOURCES.md);
    const { job } = await runOn(input, save, 'Word');
    assert.equal(job.status, 'done', job.error ?? '');
    // Every one was refused, and the folder elsewhere left as it was.
    assert.equal(claims.length, 4);
    assert.ok(listed(root).includes(path.basename(elsewhere)));
  });

  test('Undo moves the pictures’ folder to the Bin with the page', async () => {
    withPicture();
    const { save, input } = setup('Report.docx', ZIP);
    const bin = mkdtempSync(path.join(root, 'bin-'));
    const queue = queueFor(save);
    const quick = new QuickRuns({
      queue,
      ready: () => true,
      launchOf: (id) => (id === 'convert-document' ? launch : undefined),
      visible: () => true,
      changed: () => {},
      notify: () => {},
      look: async (file) => {
        const info = await lstat(file).catch(() => null);
        return info
          ? {
              size: info.size,
              mtimeMs: info.mtimeMs,
              ino: info.ino,
              file: info.isFile(),
            }
          : null;
      },
      trash: async (file) =>
        renameSync(file, path.join(bin, path.basename(file))),
      emptyFolder: async (dir) => (await readdir(dir)).length === 0,
      realFolder: async (dir) =>
        (await lstat(dir).catch(() => null))?.isDirectory() ?? false,
    });
    const done = new Promise<ToolJob>((resolve) =>
      queue.on('job-updated', (job) => {
        if (job.status === 'done' || job.status === 'failed') resolve(job);
      }),
    );
    quick.start({ toolId: 'convert-document', paths: [input], choice: 'html' });
    const job = await done;
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Report.html', 'Report_files']);
    // The launcher hears of the end after the queue's own listeners.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await quick.undoLatest(), 'Moved 1 file to the Trash');
    assert.deepEqual(listed(save), []);
    assert.deepEqual(listed(bin), ['Report.html', 'Report_files']);
  });

  test('a run killed part way: the next start takes its work and pictures folders', async () => {
    const { engine, workers } = converterWith(() => 'hang');
    const { files, save, input } = setup('Long.docx', ZIP);
    const state = mkdtempSync(path.join(root, 'state-'));
    const runsFile = path.join(state, 'runs.json');
    const queue = queueFor(save, true, runsFile);
    queue.run('convert-document', {
      files: [input],
      links: [],
      values: { format: 'HTML' },
    });
    while (workers.sent.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Under way: its work folder, holding the document, and its pictures'
    // folder are there, each written down as the run's whole.
    const [request] = workers.sent;
    assert.deepEqual(listed(save).sort(), [
      path.basename(request.folder),
      'Long_files',
    ]);
    const claims = readFileSync(path.join(state, UNDER_WAY_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { path: string; whole?: true });
    for (const folder of [request.folder, path.join(save, 'Long_files')]) {
      assert.ok(
        claims.some((claim) => claim.path === folder && claim.whole),
        folder,
      );
    }
    // The core is killed: the next one, as it starts, clears what it left.
    const next = queueFor(save, true, runsFile);
    next.clearLeftovers();
    assert.deepEqual(listed(save), []);
    assert.deepEqual(listed(files), ['Long.docx']);
    engine.stop();
  });

  test('a folder put in a claimed one’s place since is left', async () => {
    // The person's own folder, made well before the run claims its own.
    const theirs = mkdtempSync(path.join(root, 'theirs-'));
    writeFileSync(path.join(theirs, 'mine.txt'), 'mine');
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const { engine, workers } = converterWith(() => 'hang');
    const { save, input } = setup('Kept.docx', ZIP);
    const state = mkdtempSync(path.join(root, 'state-'));
    const runsFile = path.join(state, 'runs.json');
    queueFor(save, true, runsFile).run('convert-document', {
      files: [input],
      links: [],
      values: { format: 'HTML' },
    });
    while (workers.sent.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Moved into the claimed folder's place, it keeps the time it was made.
    const pictures = path.join(save, 'Kept_files');
    rmSync(pictures, { recursive: true });
    renameSync(theirs, pictures);
    queueFor(save, true, runsFile).clearLeftovers();
    assert.deepEqual(listed(pictures), ['mine.txt']);
    engine.stop();
  });
});

describe('the launcher', () => {
  const tools = [...bundledTools().accepts.values()];
  const offered = (name: string) =>
    toolsForKinds([fileKindOf(name)], tools, [], {}, 0, [name]).some(
      ({ id }) => id === 'convert-document',
    );

  test('offers it for the documents it reads, and for nothing else', () => {
    for (const extension of Object.keys(SOURCES)) {
      assert.ok(offered(`a.${extension}`), extension);
      assert.ok(offered(`a.${extension.toUpperCase()}`), extension);
    }
    for (const name of ['a.doc', 'a.pptx', 'a.xlsx', 'a.pdf', 'a.png', 'a']) {
      assert.ok(!offered(name), name);
    }
  });

  test('has a row for each format, found by each common pair', () => {
    assert.deepEqual(checkLaunch(options, launch), []);
    const titles = launch.choices!.map(({ title }) => title);
    assert.deepEqual(titles, [
      'Convert to Word',
      'Convert to Markdown',
      'Convert to HTML',
      'Convert to EPUB',
      'Convert to Plain Text',
      'Convert to OpenDocument',
      'Convert to RTF',
    ]);
    const foundBy = (words: string) =>
      launch
        .choices!.filter((choice) => choice.words?.includes(words))
        .map(({ title }) => title);
    const pairs: [string, string][] = [
      ['word to markdown', 'Convert to Markdown'],
      ['markdown to word', 'Convert to Word'],
      ['word to epub', 'Convert to EPUB'],
      ['html to word', 'Convert to Word'],
      ['markdown to html', 'Convert to HTML'],
      ['html to markdown', 'Convert to Markdown'],
      ['word to html', 'Convert to HTML'],
      ['markdown to epub', 'Convert to EPUB'],
      ['word to text', 'Convert to Plain Text'],
      ['docx to odt', 'Convert to OpenDocument'],
      ['odt to word', 'Convert to Word'],
      ['rtf to word', 'Convert to Word'],
      ['word to rtf', 'Convert to RTF'],
      ['notebook to word', 'Convert to Word'],
      ['latex to word', 'Convert to Word'],
    ];
    for (const [words, title] of pairs) {
      assert.deepEqual(foundBy(words), [title], words);
    }
  });

  test('doesn’t offer to convert a file to its own format', () => {
    const pointless = (id: string, ext: string) =>
      launch.choices!.find((choice) => choice.id === id)!.pointless!({
        ext,
      } as HeldFacts);
    assert.equal(pointless('word', 'docx'), 'Already Word');
    assert.equal(pointless('html', 'htm'), 'Already HTML');
    assert.equal(pointless('markdown', 'markdown'), 'Already Markdown');
    assert.equal(pointless('plain-text', 'txt'), 'Already Plain Text');
    assert.equal(pointless('word', 'md'), null);
    assert.equal(pointless('markdown', 'tex'), null);
  });

  test('the search words find the tool itself, in Documents', () => {
    const entry = catalog.find(
      ({ manifest }) => manifest.id === 'convert-document',
    );
    assert.equal(entry?.group, 'documents');
    for (const words of [
      'word to markdown',
      'markdown to word',
      'word to epub',
      'html to word',
    ]) {
      assert.ok(entry?.manifest.keywords?.includes(words), words);
    }
  });
});

describe('who may run it', () => {
  test('AI apps, as it reads files and makes new ones; not recipes', () => {
    assert.equal(toolExposure['convert-document']?.exposure, 'on');
    assert.ok('refused' in recipeUses['convert-document']);
  });

  test('its Engine option offers the document converter alone', () => {
    const offered = offers(false);
    assert.deepEqual(
      offered.map(({ id, ready }) => [id, ready]),
      [['pandoc', false]],
    );
    assert.equal(options.engine.kind, 'engine');
    assert.equal(options.engine.area, 'document');
  });
});
