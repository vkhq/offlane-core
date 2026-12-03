// Remove PDF Metadata: what is read from a PDF and told to the person, how
// the card lays it out, and the job itself, run for real in the engine on
// made-up PDFs: what is ticked is gone from the new copy (from its earlier
// versions too), what isn't stays, its pages and links stay, and a copy
// that fails its check is never kept.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { CANCELLED, checkAnswer, checkAsk } from '../../../src/pdf/messages';
import { PdfReading } from '../../../src/pdf/reading';
import { runJob } from '../../../src/pdf/worker/dispatch';
import { openPdf } from '../../../src/pdf/worker/engine';
import {
  XMP_DETAILS,
  foundIn,
  runRemoveMetadata,
  verifyClean,
} from '../../../src/pdf/worker/metadata';
import { LOCKED } from '../../../src/pdf/worker/source';
import { localOwner, type OwnerKey } from '../../../shared/core/owner';
import { checkJob } from '../../../shared/pdf/jobs';
import {
  ALL_CHOSEN,
  CHECKED_GONE,
  type MetadataChoice,
  type MetadataFound,
  MAX_VALUE,
  NOTHING_FOUND,
  NOTHING_IN_THESE,
  NOTHING_THERE,
  NOTHING_TICKED,
  NOTHING_TO_REMOVE,
  NOT_ALL_GONE,
  checkChoice,
  checkMetadataFound,
  choiceSummary,
  dropsXmp,
  hasToRemove,
  metadataRows,
  notCleaned,
  pdfDate,
  removeView,
  toPdfDate,
  valueTold,
  valuesTold,
  xmpDate,
  xmpOther,
  xmpValues,
} from '../../../shared/pdf/metadata';
import * as made from './documents';

const places = made.metadataPlaces;

// Words and choices.

describe('dates as a PDF and XMP write them', () => {
  test('a PDF date, with or without its zone, in UTC', () => {
    assert.equal(pdfDate('D:20240303120000Z'), '2024-03-03T12:00:00.000Z');
    assert.equal(
      pdfDate("D:20240305093000+01'00'"),
      '2024-03-05T08:30:00.000Z',
    );
    assert.equal(pdfDate("D:20240305093000-05'30"), '2024-03-05T15:00:00.000Z');
    assert.equal(pdfDate('D:2024'), '2024-01-01T00:00:00.000Z');
    assert.equal(pdfDate('20240303'), '2024-03-03T00:00:00.000Z');
  });

  test('anything else is no date', () => {
    for (const text of [
      '',
      'yesterday',
      'D:20241303',
      'D:20240230',
      'D:20240303250000',
      "D:20240303120000+15'00'",
      'D:2024030312000099',
    ]) {
      assert.equal(pdfDate(text), null, text);
    }
  });

  test('an XMP date, and a date written back as a PDF writes one', () => {
    assert.equal(
      xmpDate('2024-03-03T12:00:00+01:00'),
      '2024-03-03T11:00:00.000Z',
    );
    assert.equal(xmpDate('2024-03'), '2024-03-01T00:00:00.000Z');
    assert.equal(xmpDate('3 March'), null);
    assert.equal(toPdfDate('2024-03-03T11:00:00.000Z'), 'D:20240303110000Z');
    assert.equal(toPdfDate('never'), null);
    assert.equal(
      pdfDate(toPdfDate('2001-02-03T04:05:06Z')!),
      '2001-02-03T04:05:06.000Z',
    );
  });
});

describe('reading an XMP packet', () => {
  test('values as elements, list items and attributes', () => {
    const xml = made.metadataXmp;
    assert.deepEqual(xmpValues(xml, 'dc:creator'), [places.xmpAuthor]);
    assert.deepEqual(xmpValues(xml, 'xmp:CreatorTool'), [places.xmpTool]);
    assert.deepEqual(xmpValues(xml, 'xmp:CreateDate'), [
      '2024-03-03T12:00:00Z',
    ]);
    assert.deepEqual(xmpValues(xml, 'dc:title'), []);
    assert.deepEqual(xmpOther(xml), ['Edit history']);
  });

  test('entities and CDATA are read, tags left out', () => {
    const xml =
      '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Fish &amp; Chips &#x2014; <![CDATA[a<b]]></rdf:li></rdf:Alt></dc:title>';
    assert.deepEqual(xmpValues(xml, 'dc:title'), ['Fish & Chips — a<b']);
  });

  test('a name with signs a pattern would read is taken as it is', () => {
    assert.deepEqual(xmpValues('<a.b>x</a.b><axb>y</axb>', 'a.b'), ['x']);
  });
});

describe('values told to the person', () => {
  test('hidden and turning characters go, spaces close up, long ones end short', () => {
    assert.equal(valueTold('  Ada‮\u0000 \n Example​ '), 'Ada Example');
    const long = valueTold('x'.repeat(1000));
    assert.equal(long.length, MAX_VALUE);
    assert.ok(long.endsWith('…'));
    assert.deepEqual(valuesTold(['A', ' A ', '', 'B']), ['A', 'B']);
    assert.equal(
      valuesTold(Array.from({ length: 50 }, (_, i) => `${i}`)).length,
      20,
    );
  });

  test('what a reader says is checked and built afresh', () => {
    const good: MetadataFound = {
      ...NOTHING_FOUND,
      author: ['Ada'],
      dates: ['2024-03-03T12:00:00.000Z'],
      attachments: 3,
      attachmentNames: ['a.csv'],
      comments: 2,
      versions: 1,
    };
    const raw = { ...good, extra: 'x' };
    const checked = checkMetadataFound(raw)!;
    assert.deepEqual(checked, good);
    assert.ok(!('extra' in checked));
    for (const bad of [
      null,
      [],
      { ...good, author: 'Ada' },
      { ...good, author: ['x'.repeat(MAX_VALUE + 1)] },
      { ...good, title: Array.from({ length: 21 }, () => 'x') },
      { ...good, dates: ['soon'] },
      { ...good, comments: -1 },
      { ...good, versions: 1.5 },
      { ...good, attachments: 0 },
      { ...good, other: [1] },
    ]) {
      assert.equal(checkMetadataFound(bad), null, JSON.stringify(bad));
    }
    const throwing = {
      ...good,
      get author() {
        throw new Error('boom');
      },
    };
    assert.equal(checkMetadataFound(throwing), null);
  });

  test('a choice must say yes or no for every kind', () => {
    assert.deepEqual(checkChoice({ ...ALL_CHOSEN, extra: 1 }), ALL_CHOSEN);
    assert.equal(checkChoice({ ...ALL_CHOSEN, author: 'yes' }), null);
    const { comments: _gone, ...short } = ALL_CHOSEN;
    assert.equal(checkChoice(short), null);
    assert.equal(checkChoice(null), null);
  });

  test('a job is checked with its choice', () => {
    const job = {
      kind: 'remove-metadata',
      input: '/a.pdf',
      choice: ALL_CHOSEN,
    };
    assert.deepEqual(checkJob(job), job);
    assert.equal(checkJob({ ...job, choice: {} }), null);
    assert.equal(checkJob({ ...job, input: 'a.pdf' }), null);
  });

  test('the XMP goes with any detail, and not with attachments or comments alone', () => {
    assert.equal(dropsXmp(ALL_CHOSEN), true);
    const none: MetadataChoice = {
      author: false,
      title: false,
      software: false,
      dates: false,
      other: false,
      attachments: true,
      comments: true,
    };
    assert.equal(dropsXmp(none), false);
    assert.equal(dropsXmp({ ...none, dates: true }), true);
  });
});

describe('the card and its button', () => {
  const lease: MetadataFound = {
    ...NOTHING_FOUND,
    author: ['Ada Example', 'Bea Reviewer', 'Cy Third'],
    software: ['Example Writer 9'],
    dates: ['2024-03-05T08:30:00.000Z', '2024-03-03T12:00:00.000Z'],
    attachments: 25,
    attachmentNames: ['a.csv', 'b.txt', 'c.png'],
    comments: 1,
    versions: 2,
  };

  test('one file: a line for each kind it holds, with its values', () => {
    const rows = metadataRows([lease], ALL_CHOSEN);
    assert.deepEqual(
      rows.map((row) => [row.kind, row.title, row.detail]),
      [
        ['author', 'Author', 'Ada Example, Bea Reviewer and 1 more'],
        ['software', 'Software', 'Example Writer 9'],
        ['dates', 'Dates', '3 Mar 2024 and 5 Mar 2024'],
        ['attachments', 'Attachments', 'a.csv, b.txt and 1 more and 22 more'],
        ['comments', 'Comments', '1 comment'],
        ['versions', 'Earlier Versions', '2 earlier versions kept in the file'],
      ],
    );
    assert.ok(rows.every((row) => row.ticked));
    assert.deepEqual(
      rows.filter((row) => row.fixed).map((row) => row.kind),
      ['versions'],
    );
  });

  test('several files: how many hold each', () => {
    const rows = metadataRows([lease, NOTHING_FOUND], {
      ...ALL_CHOSEN,
      author: false,
    });
    assert.equal(rows[0].detail, 'In 1 of 2 PDFs');
    assert.equal(rows[0].ticked, false);
  });

  test('the button counts the kinds ticked, and says why it can’t be pressed', () => {
    assert.deepEqual(removeView([lease], ALL_CHOSEN), {
      button: 'Remove 6 Details',
      reason: '',
      files: [0],
    });
    assert.equal(
      removeView([lease, null], ALL_CHOSEN).reason,
      'Still looking…',
    );
    assert.deepEqual(removeView([NOTHING_FOUND], ALL_CHOSEN), {
      button: 'Remove Metadata',
      reason: NOTHING_THERE,
      files: [],
    });
    assert.equal(
      removeView([NOTHING_FOUND, NOTHING_FOUND], ALL_CHOSEN).reason,
      NOTHING_IN_THESE,
    );
    const onlyAuthor = { ...NOTHING_FOUND, author: ['Ada'] };
    const nothing = Object.fromEntries(
      Object.keys(ALL_CHOSEN).map((kind) => [kind, false]),
    ) as MetadataChoice;
    assert.deepEqual(removeView([onlyAuthor], nothing), {
      button: 'Remove Metadata',
      reason: NOTHING_TICKED,
      files: [],
    });
    // Earlier versions always go, so a file with one has something to do.
    assert.deepEqual(removeView([{ ...NOTHING_FOUND, versions: 1 }], nothing), {
      button: 'Remove 1 Detail',
      reason: '',
      files: [0],
    });
    // Only files with something ticked are run on, and counted.
    assert.deepEqual(removeView([NOTHING_FOUND, lease], ALL_CHOSEN), {
      button: 'Remove from 1 PDF',
      reason: '',
      files: [1],
    });
    assert.equal(
      removeView([lease, lease, lease], ALL_CHOSEN).button,
      'Remove from 3 PDFs',
    );
    assert.equal(hasToRemove(onlyAuthor, nothing), false);
  });

  test('a run’s name in History, and files that weren’t cleaned', () => {
    assert.equal(choiceSummary(ALL_CHOSEN), 'All Metadata');
    assert.equal(
      choiceSummary({
        ...ALL_CHOSEN,
        title: false,
        attachments: false,
        comments: false,
        other: false,
        software: false,
      }),
      'Author, Dates',
    );
    assert.equal(
      notCleaned([
        { name: 'A.pdf', words: 'It was locked.' },
        { name: 'B.pdf', words: 'Other.' },
      ]),
      'A.pdf and B.pdf weren’t cleaned. It was locked.',
    );
    assert.equal(notCleaned([]), '');
  });
});

describe('asking the reader', () => {
  test('an ask names its PDF only, and its answer is checked', () => {
    const doc = 'doc_aaaaaaaaaaaaaaaa';
    assert.deepEqual(checkAsk({ do: 'metadata', doc, path: '/x' }), {
      do: 'metadata',
      doc,
    });
    assert.equal(checkAsk({ do: 'metadata', doc: '../x' }), null);
    const ask = { do: 'metadata', doc } as const;
    assert.deepEqual(checkAnswer(ask, NOTHING_FOUND), NOTHING_FOUND);
    assert.equal(checkAnswer(ask, { author: [] }), undefined);
  });

  test('main turns away an id that can’t be one before asking', async () => {
    const asked: unknown[] = [];
    const reading = new PdfReading({
      read: (_owner: OwnerKey, ask: unknown) => {
        asked.push(ask);
        return Promise.resolve(NOTHING_FOUND as never);
      },
    });
    await assert.rejects(reading.metadata(localOwner(1), '../x'));
    assert.deepEqual(
      await reading.metadata(localOwner(1), 'doc_aaaaaaaaaaaaaaaa'),
      NOTHING_FOUND,
    );
    assert.deepEqual(asked, [{ do: 'metadata', doc: 'doc_aaaaaaaaaaaaaaaa' }]);
  });
});

// The engine.

let root: string;
before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-metadata-')));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

let cases = 0;
/** `bytes` saved as a file, and an empty folder for the job. */
async function setup(bytes: Uint8Array) {
  const at = path.join(root, `case-${cases++}`);
  const dir = path.join(at, 'job');
  await mkdir(dir, { recursive: true });
  const input = path.join(at, 'in.pdf');
  await writeFile(input, bytes);
  return { input, dir };
}

/** Runs the job on `bytes`. */
async function clean(
  bytes: Uint8Array,
  choice: MetadataChoice = ALL_CHOSEN,
  { password = '', signal = new AbortController().signal } = {},
) {
  const { input, dir } = await setup(bytes);
  const result = await runRemoveMetadata(
    { kind: 'remove-metadata', input, choice },
    {
      dir,
      secrets: password ? { open: [password] } : {},
      signal,
      progress: () => {},
    },
  );
  return { result, dir, input };
}

/** What a saved file holds, read as the screen would be told it. */
async function read(file: string, password = '') {
  const document = await openPdf(await readFile(file));
  try {
    if (password) document.authenticatePassword(password);
    return await foundIn(document.asPDF()!);
  } finally {
    document.destroy();
  }
}

/** The whole of a saved file, every stream unpacked, as text. */
async function everything(file: string, password = '') {
  const document = await openPdf(await readFile(file));
  try {
    if (password) document.authenticatePassword(password);
    const buffer = document
      .asPDF()!
      .saveToBuffer({ decompress: true, encrypt: 'none' });
    return Buffer.from(buffer.asUint8Array()).toString('latin1');
  } finally {
    document.destroy();
  }
}

/** The words on each page of a saved file. */
async function pageWords(file: string, password = '') {
  const document = await openPdf(await readFile(file));
  try {
    if (password) document.authenticatePassword(password);
    const words: string[] = [];
    for (let i = 0; i < document.countPages(); i++) {
      const page = document.loadPage(i);
      try {
        words.push(page.toStructuredText('').asText().trim());
      } finally {
        page.destroy();
      }
    }
    return words;
  } finally {
    document.destroy();
  }
}

describe('reading what a PDF holds', () => {
  test('every place a PDF keeps metadata', async () => {
    const document = await openPdf(await made.withMetadata());
    try {
      const found = await foundIn(document.asPDF()!);
      assert.deepEqual(found, {
        author: [places.author, places.xmpAuthor, places.commentAuthor],
        title: [places.title, places.subject, places.keywords],
        software: [
          places.creator,
          places.producer,
          places.xmpTool,
          `Private data from ${places.piece}`,
        ],
        dates: ['2024-03-03T12:00:00.000Z', '2024-03-05T08:30:00.000Z'],
        other: ['Company', 'Edit history'],
        attachments: 1,
        attachmentNames: [places.attachment],
        comments: 1,
        versions: 1,
      });
      assert.deepEqual(checkMetadataFound(found), found);
    } finally {
      document.destroy();
    }
  });

  test('a PDF made plainly holds next to nothing', async () => {
    const document = await openPdf(await made.text(2));
    try {
      const found = await foundIn(document.asPDF()!);
      assert.equal(found.comments + found.attachments + found.versions, 0);
      assert.deepEqual(found.author, []);
    } finally {
      document.destroy();
    }
  });

  test('a packed XMP packet too big to unpack safely is told of, not read', async () => {
    const engine = (await import('../../../src/pdf/worker/engine')).loadEngine;
    const { PDFDocument } = await engine();
    const pdf = new PDFDocument(await made.text(1));
    const noise = Buffer.alloc(200 * 1024);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919) % 251;
    const stream = pdf.addStream(noise, { Type: pdf.newName('Metadata') });
    stream.put('Filter', pdf.newName('FlateDecode'));
    pdf.getTrailer().get('Root').put('Metadata', stream);
    const found = await foundIn(pdf);
    assert.deepEqual(found.other, [XMP_DETAILS]);
  });
});

describe('removing it', () => {
  test('all of it: none is left anywhere in the new file, earlier versions too', async () => {
    const { result, dir } = await clean(await made.withMetadata());
    assert.deepEqual(result, {
      files: [path.join(dir, 'clean.pdf')],
      note: CHECKED_GONE,
    });
    assert.deepEqual(await readdir(dir), ['clean.pdf']);
    const file = result.files[0];
    assert.deepEqual(await read(file), NOTHING_FOUND);
    const all = await everything(file);
    for (const [where, value] of Object.entries(places)) {
      if (where === 'text' || where === 'link') continue;
      assert.ok(!all.includes(value), `${where} is still there`);
    }
    // The page and its link are not metadata, and stay.
    assert.ok(all.includes(places.link));
    assert.deepEqual(await pageWords(file), [places.text]);
  });

  test('what isn’t ticked stays, even what was only in the XMP', async () => {
    const choice: MetadataChoice = {
      ...ALL_CHOSEN,
      software: false,
      comments: false,
    };
    const { result } = await clean(await made.withMetadata(), choice);
    const found = await read(result.files[0]);
    assert.deepEqual(found.author, []);
    assert.deepEqual(found.title, []);
    assert.deepEqual(found.dates, []);
    assert.deepEqual(found.other, []);
    assert.equal(found.attachments, 0);
    // The XMP went, and the tool it named moved into the plain details.
    assert.deepEqual(found.software, [
      places.creator,
      places.producer,
      `Private data from ${places.piece}`,
    ]);
    // The comment stays, without the name of who wrote it.
    assert.equal(found.comments, 1);
    const all = await everything(result.files[0]);
    assert.ok(all.includes(places.comment));
    assert.ok(!all.includes(places.commentAuthor));
    assert.equal(found.versions, 0);
  });

  test('an author only in the XMP is kept in the plain details when kept', async () => {
    const { PDFDocument } = await (
      await import('../../../src/pdf/worker/engine')
    ).loadEngine();
    const pdf = new PDFDocument(await made.text(1));
    const xmp = pdf.addStream(made.metadataXmp, {
      Type: pdf.newName('Metadata'),
      Subtype: pdf.newName('XML'),
    });
    pdf.getTrailer().get('Root').put('Metadata', xmp);
    const bytes = pdf.saveToBuffer({}).asUint8Array().slice();
    const { result } = await clean(bytes, {
      ...ALL_CHOSEN,
      author: false,
      dates: false,
    });
    const found = await read(result.files[0]);
    assert.deepEqual(found.author, [places.xmpAuthor]);
    assert.deepEqual(found.dates, ['2024-03-03T12:00:00.000Z']);
    assert.deepEqual(found.software, []);
    assert.deepEqual(found.other, []);
  });

  test('a locked PDF: its password opens the copy, which stays locked', async () => {
    const { PDFDocument } = await (
      await import('../../../src/pdf/worker/engine')
    ).loadEngine();
    const bytes = new PDFDocument(await made.withMetadata())
      .saveToBuffer({
        encrypt: 'aes-256',
        'user-password': 'cedar-moss',
        'owner-password': 'cedar-moss',
      })
      .asUint8Array()
      .slice();
    const { result } = await clean(bytes, ALL_CHOSEN, {
      password: 'cedar-moss',
    });
    assert.deepEqual(await read(result.files[0], 'cedar-moss'), NOTHING_FOUND);
    const document = await openPdf(await readFile(result.files[0]));
    try {
      assert.equal(document.needsPassword(), true);
      assert.ok(document.authenticatePassword('cedar-moss') > 0);
    } finally {
      document.destroy();
    }
    await assert.rejects(clean(bytes), new RegExp(LOCKED));
  });

  test('nothing ticked in the file: nothing is made', async () => {
    const nothing = Object.fromEntries(
      Object.keys(ALL_CHOSEN).map((kind) => [kind, false]),
    ) as MetadataChoice;
    const { input, dir } = await setup(await made.text(1));
    await assert.rejects(
      runRemoveMetadata(
        { kind: 'remove-metadata', input, choice: nothing },
        {
          dir,
          secrets: {},
          signal: new AbortController().signal,
          progress: () => {},
        },
      ),
      new RegExp(NOTHING_TO_REMOVE),
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('stopped: nothing is left behind', async () => {
    const stop = new AbortController();
    stop.abort();
    const { input, dir } = await setup(await made.withMetadata());
    await assert.rejects(
      runRemoveMetadata(
        { kind: 'remove-metadata', input, choice: ALL_CHOSEN },
        { dir, secrets: {}, signal: stop.signal, progress: () => {} },
      ),
      new RegExp(CANCELLED),
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('the original is never written to', async () => {
    const bytes = await made.withMetadata();
    const { input } = await clean(bytes);
    assert.deepEqual(new Uint8Array(await readFile(input)), bytes);
  });

  test('the check turns away a file that still holds what was chosen', async () => {
    const bytes = await made.withMetadata();
    const { input } = await setup(bytes);
    const document = await openPdf(bytes);
    let before;
    try {
      before = await foundIn(document.asPDF()!);
    } finally {
      document.destroy();
    }
    await assert.rejects(
      verifyClean(input, {
        sizes: [made.sizes.a4],
        password: '',
        choice: ALL_CHOSEN,
        before,
        kept: {},
      }),
      new RegExp(NOT_ALL_GONE),
    );
  });

  test('is what the worker runs for its job, once checked', async () => {
    const { input, dir } = await setup(await made.withMetadata());
    const job = checkJob({
      kind: 'remove-metadata',
      input,
      choice: ALL_CHOSEN,
    });
    assert.ok(job);
    const result = await runJob(job, {
      dir,
      secrets: {},
      signal: new AbortController().signal,
      progress: () => {},
    });
    assert.equal(result.files.length, 1);
  });
});
