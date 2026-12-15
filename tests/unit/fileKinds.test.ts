// SPDX-License-Identifier: GPL-3.0-or-later
// A file's kind by its name, every extension of every kind in any case, and
// the words and places each kind has wherever kinds are listed or named: a
// document is a kind of its own, apart from a PDF and from any other file.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { FILE_KINDS, type FileKind, fileKindOf } from '../../shared/fileKinds';
import { RAW_EXTENSIONS } from '../../shared/images/raw';
import { parseFileFilters } from '../../shared/launcher/fileFilters';
import { rowsForFiles } from '../../shared/launcher/fileRows';
import {
  readsDocuments,
  type ToolInfo,
  toolsForKinds,
} from '../../shared/launcher/fileTools';
import { folderRows } from '../../shared/launcher/folderRows';
import {
  countOf,
  heldFilesOf,
  heldInsideOf,
  heldKindOf,
  heldNote,
  heldToolOf,
  kindOf,
  parseHeldRowId,
  selectionLabel,
} from '../../shared/launcher/held';
import {
  KIND_ORDER,
  namedFacts,
  theFiles,
} from '../../shared/launcher/heldRows';
import { checkKinds } from '../../shared/launcher/toolFirst';
import {
  checkRecipe,
  readRecipe,
  recipeTakes,
} from '../../shared/recipes/check';
import { KIND_WORDS } from '../../shared/recipes/tools';
import { readRule } from '../../shared/rules/check';
import { catalog } from '../../shared/tools/catalog';
import { realTools } from './recipes/tools';

/** Every extension each kind is known by. */
const KNOWN: Record<Exclude<FileKind, 'file'>, readonly string[]> = {
  video: [
    'mp4',
    'mov',
    'm4v',
    'mkv',
    'webm',
    'avi',
    'flv',
    'wmv',
    'mpg',
    'mpeg',
    'ts',
    '3gp',
  ],
  audio: [
    'mp3',
    'm4a',
    'aac',
    'wav',
    'flac',
    'ogg',
    'opus',
    'wma',
    'aiff',
    'aif',
  ],
  image: [
    'jpg',
    'jpeg',
    'png',
    'webp',
    'gif',
    'heic',
    'heif',
    'tif',
    'tiff',
    'bmp',
    'avif',
    ...RAW_EXTENSIONS,
  ],
  pdf: ['pdf'],
  document: [
    'docx',
    'dotx',
    'doc',
    'odt',
    'rtf',
    'txt',
    'md',
    'markdown',
    'html',
    'htm',
    'epub',
    'mobi',
    'fb2',
    'xps',
    'oxps',
    'cbz',
    'cbt',
    'pptx',
    'ppt',
    'odp',
    'xlsx',
    'xlsm',
    'xls',
    'ods',
    'csv',
    'tsv',
    'ipynb',
    'rst',
    'org',
    'tex',
  ],
};

/** "Ab" for "ab": a name in mixed case. */
const mixed = (ext: string) =>
  [...ext].map((c, at) => (at % 2 ? c.toUpperCase() : c)).join('');

describe('a file’s kind by its name', () => {
  for (const [kind, extensions] of Object.entries(KNOWN)) {
    test(`${kind}: each of its extensions, in any case`, () => {
      for (const ext of extensions) {
        for (const written of [ext, ext.toUpperCase(), mixed(ext)]) {
          assert.equal(fileKindOf(`Some file.${written}`), kind, written);
        }
      }
    });
  }

  test('no extension is known as two kinds', () => {
    const all = Object.values(KNOWN).flat();
    assert.equal(new Set(all).size, all.length);
  });

  test('a PDF stays a PDF, and anything else is a file', () => {
    assert.equal(fileKindOf('Invoice.PDF'), 'pdf');
    for (const name of ['a.zip', 'a.dmg', 'a.srt', 'a.vtt', 'a.json', 'a.']) {
      assert.equal(fileKindOf(name), 'file', name);
    }
  });

  test('every kind is listed once, any other file last', () => {
    assert.deepEqual(
      [...FILE_KINDS].sort(),
      [...Object.keys(KNOWN), 'file'].sort(),
    );
    assert.equal(new Set(FILE_KINDS).size, FILE_KINDS.length);
    assert.equal(FILE_KINDS.at(-1), 'file');
    assert.ok(FILE_KINDS.indexOf('document') > FILE_KINDS.indexOf('pdf'));
  });
});

describe('a document’s words and places', () => {
  test('counted and named as documents', () => {
    assert.equal(countOf(1, 'document'), '1 document');
    assert.equal(countOf(3, 'document'), '3 documents');
    assert.equal(theFiles(1, 'document'), 'the document');
    assert.equal(theFiles(2, 'document'), 'the 2 documents');
    assert.equal(
      selectionLabel(
        ['a.docx', 'b.md', 'c.TXT'],
        ['document', 'document', 'document'],
      ),
      '3 documents',
    );
    assert.equal(
      selectionLabel(['a.docx', 'b.mp4'], ['document', 'video']),
      '1 document, 1 video',
    );
    assert.equal(KIND_WORDS.document, 'documents');
    assert.equal(heldNote(['document']), 'Document tools aren’t ready yet.');
  });

  test('every kind has its words', () => {
    for (const kind of FILE_KINDS) {
      assert.match(countOf(2, kind), /^2 [a-zA-Z ]+$/, kind);
      assert.ok(KIND_WORDS[kind], kind);
      assert.ok(Array.isArray(KIND_ORDER[kind]), kind);
    }
  });

  test('a folder of documents offers them, after PDFs, before other files', () => {
    const rows = folderRows(
      'h1',
      {
        kinds: ['file', 'document', 'pdf', 'document'],
        more: false,
        subfolders: 0,
      },
      null,
    );
    assert.deepEqual(
      rows.map(({ title }) => title),
      [
        'Use the PDF inside',
        'Use the 2 documents inside',
        'Use the file inside',
      ],
    );
  });

  test('the row for the documents in a folder can be chosen', () => {
    const rows = folderRows(
      'h1',
      { kinds: [...FILE_KINDS], more: false, subfolders: 0 },
      null,
    );
    assert.deepEqual(
      rows.map(({ id }) => heldInsideOf(id)),
      [...FILE_KINDS],
    );
    assert.equal(
      parseHeldRowId('held:h1:inside-document')?.key,
      'inside-document',
    );
  });

  test('a tool’s row for the documents among other files can be chosen', () => {
    const id = 'held:h1:translate@document';
    assert.equal(heldKindOf(id), 'document');
    assert.equal(heldToolOf(id), 'translate');
    assert.deepEqual(
      heldFilesOf(id, ['video', 'document', 'document']),
      [1, 2],
    );
  });

  test('a tool picked first may ask for documents', () => {
    assert.deepEqual(checkKinds(['document', 'pdf']), ['document', 'pdf']);
    assert.throws(() => checkKinds(['documents']), /Not kinds of file/);
  });

  test('a search can be narrowed to documents', () => {
    for (const word of ['document', 'documents']) {
      assert.equal(
        parseFileFilters(`tax kind:${word}`, '/Users/me').filters.kind,
        'document',
      );
    }
  });

  test('a rule may look for documents', () => {
    const read = readRule({
      v: 1,
      id: 'b'.repeat(32),
      on: true,
      folder: '/Users/me/Downloads',
      match: { kinds: ['document'] },
      recipeId: 'a'.repeat(32),
      original: 'keep',
    });
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.rule.match.kinds, ['document']);
  });

  test('a launcher hold of a document is one, by its name', () => {
    assert.equal(kindOf('Plan.DOCX'), 'document');
    assert.equal(kindOf('notes.md'), 'document');
  });
});

describe('the tools that read documents still take them', () => {
  const tools: ToolInfo[] = catalog.map(({ manifest }) => ({
    id: manifest.id,
    name: manifest.name,
    accepts: manifest.accepts ?? [],
    ...(manifest.readsText && { readsText: true }),
  }));
  const offered = (kinds: FileKind[], names?: readonly string[]) =>
    toolsForKinds(kinds, tools, [], {}, 0, names).map(({ id }) => id);
  /** What is offered for files held by these names. */
  const offeredFor = (...names: string[]) =>
    offered(names.map(fileKindOf), names);
  const READ = ['summarize', 'translate'];

  test('each tool that reads text takes documents and PDFs', () => {
    const reading = catalog.filter(({ manifest }) => manifest.readsText);
    assert.ok(reading.length > 0);
    for (const { manifest } of reading) {
      assert.ok(manifest.accepts?.includes('document'), manifest.id);
      assert.ok(manifest.accepts?.includes('pdf'), manifest.id);
    }
  });

  test('documents they can read are offered them, and what takes any file', () => {
    for (const names of [
      ['notes.txt'],
      ['Report.DOCX'],
      ['a.md', 'b.markdown', 'c.rtf', 'd.doc', 'e.odt', 'f.html', 'g.HTM'],
    ]) {
      const forDocs = offeredFor(...names);
      for (const id of [...READ, 'batch-rename']) {
        assert.ok(forDocs.includes(id), `${id} for ${names.join(', ')}`);
      }
      // Reading text out of pictures and scans isn't for a document.
      assert.ok(!forDocs.includes('extract-text'));
    }
    assert.ok(offered(['pdf']).includes('extract-text'));
    // A PDF among them is still read.
    assert.ok(offeredFor('notes.txt', 'Scan.pdf').includes('summarize'));
  });

  test('documents they can’t read aren’t offered them', () => {
    for (const name of [
      'Budget.xlsx',
      'Deck.pptx',
      'Book.epub',
      'data.csv',
      'Comic.cbz',
      'analysis.ipynb',
      'old.xls',
      'paper.tex',
    ]) {
      const forDoc = offeredFor(name);
      for (const id of READ) assert.ok(!forDoc.includes(id), `${id}: ${name}`);
      // What takes any file is still offered.
      assert.ok(forDoc.includes('batch-rename'), name);
    }
    // One that can't be read among those that can: not for them all.
    const mixed = offeredFor('notes.txt', 'Budget.xlsx');
    for (const id of READ) assert.ok(!mixed.includes(id), id);
  });

  test('a document whose name isn’t known can’t be told to be readable', () => {
    assert.equal(readsDocuments(['document'], []), false);
    assert.equal(readsDocuments(['document'], ['']), false);
    assert.equal(readsDocuments(['pdf', 'file'], []), true);
    assert.equal(readsDocuments(['document'], ['a.txt']), true);
  });

  test('the launcher’s rows for held documents go by their names', () => {
    const asked: [FileKind[], readonly string[]][] = [];
    const rows = (...names: string[]) =>
      rowsForFiles(
        'h1',
        names.map(fileKindOf),
        names.map((name) => namedFacts(name, fileKindOf(name))),
        {
          toolsFor: (kinds, given) => {
            asked.push([kinds, given]);
            return toolsForKinds(kinds, tools, [], {}, 0, given);
          },
        },
      ).map(({ toolId }) => toolId);
    assert.ok(rows('notes.md').includes('summarize'));
    assert.ok(!rows('Budget.xlsx').includes('summarize'));
    // Of several kinds, those of each kind alone are asked for by their
    // own names.
    asked.length = 0;
    rows('notes.md', 'clip.mp4', 'Deck.pptx');
    assert.deepEqual(asked, [
      [
        ['document', 'document'],
        ['notes.md', 'Deck.pptx'],
      ],
      [['video'], ['clip.mp4']],
      [
        ['document', 'video', 'document'],
        ['notes.md', 'clip.mp4', 'Deck.pptx'],
      ],
    ]);
  });

  test('a recipe that starts by reading text takes documents', () => {
    const read = readRecipe({
      v: 1,
      id: 'c'.repeat(32),
      name: 'Gist',
      accepts: [],
      steps: [{ toolId: 'summarize', values: {} }],
      end: { save: 'settings' },
    });
    assert.ok(read.ok);
    const checked = checkRecipe(read.recipe, realTools);
    assert.ok(checked.ok, JSON.stringify(checked));
    for (const kind of ['pdf', 'document', 'file'] as const) {
      assert.ok(recipeTakes(checked.recipe, kind), kind);
    }
    assert.ok(!recipeTakes(checked.recipe, 'video'));
  });

  test('text a recipe makes goes on to a tool that reads it', () => {
    const read = readRecipe({
      v: 1,
      id: 'd'.repeat(32),
      name: 'Notes in French',
      accepts: [],
      steps: [
        { toolId: 'extract-text', values: {} },
        { toolId: 'translate', values: {} },
      ],
      end: { save: 'settings' },
    });
    assert.ok(read.ok);
    const checked = checkRecipe(read.recipe, realTools);
    assert.ok(checked.ok, JSON.stringify(checked));
  });

  test('an archive recipe takes documents too', () => {
    const read = readRecipe({
      v: 1,
      id: 'e'.repeat(32),
      name: 'Pack',
      accepts: [],
      steps: [{ toolId: 'create-archive', values: {} }],
      end: { save: 'settings' },
    });
    assert.ok(read.ok);
    const checked = checkRecipe(read.recipe, realTools);
    assert.ok(checked.ok, JSON.stringify(checked));
    assert.deepEqual(checked.recipe.accepts, [...FILE_KINDS]);
  });
});
