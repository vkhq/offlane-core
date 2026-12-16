// SPDX-License-Identifier: GPL-3.0-or-later
// What a converted document holds, as Convert PDF asks before it calls one
// done, and the documents it makes of a PDF's text when the converter's has
// none: each format looked in as it keeps text and pictures, and the PDF's
// text never taken as markup.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { zip } from '../../src/diagnostics/zip';
import {
  documentContent,
  partHasText,
  rtfContent,
} from '../../src/engines/documentContent';
import {
  type LayerPage,
  escapeRtf,
  fitted,
  isLayerFormat,
  layerDocument,
} from '../../src/pdf/layerDocuments';
import { unzip } from './diagnostics/unzip';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'doc-content-')));
after(() => rmSync(root, { recursive: true, force: true }));

let files = 0;
/** `bytes` saved in the test's folder, as a file named `.ext`. */
function saved(bytes: Buffer | string, ext: string): string {
  const file = path.join(root, `case-${files++}.${ext}`);
  writeFileSync(file, bytes);
  return file;
}

const at = new Date(2026, 0, 1);
/** A zip of `parts`, by name. */
const zipOf = (parts: Record<string, string>) =>
  zip(
    Object.entries(parts).map(([name, data]) => ({
      name,
      data: Buffer.from(data),
    })),
    at,
  );

describe('what a document holds', () => {
  test('Word: text in runs, in the body or its headers; pictures in its media', async () => {
    const empty = saved(
      zipOf({
        'word/document.xml':
          '<w:document><w:body><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p/><w:sectPr><w:pgSz w:w="12240"/></w:sectPr></w:body></w:document>',
      }),
      'docx',
    );
    assert.deepEqual(await documentContent(empty, 'docx'), {
      text: false,
      pictures: false,
    });
    const header = saved(
      zipOf({
        'word/document.xml': '<w:document><w:body/></w:document>',
        'word/header1.xml':
          '<w:hdr><w:r><w:t xml:space="preserve"> Lease </w:t></w:r></w:hdr>',
        'word/media/image1.png': 'png',
      }),
      'docx',
    );
    assert.deepEqual(await documentContent(header, 'docx'), {
      text: true,
      pictures: true,
    });
    // Text elsewhere (a style's name, a setting) isn't the document's.
    const named = saved(
      zipOf({
        'word/document.xml': '<w:document><w:body/></w:document>',
        'word/styles.xml': '<w:t>Heading</w:t>',
      }),
      'docx',
    );
    assert.equal((await documentContent(named, 'docx'))?.text, false);
  });

  test('PowerPoint and Excel: text on slides, and in cells', async () => {
    const slide = saved(
      zipOf({ 'ppt/slides/slide2.xml': '<p:sld><a:t>Plan</a:t></p:sld>' }),
      'pptx',
    );
    assert.equal((await documentContent(slide, 'pptx'))?.text, true);
    const bare = saved(
      zipOf({ 'ppt/slides/slide1.xml': '<p:sld><a:t> </a:t></p:sld>' }),
      'pptx',
    );
    assert.equal((await documentContent(bare, 'pptx'))?.text, false);
    const cell = saved(
      zipOf({
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row><c><v>3</v></c></row></sheetData></worksheet>',
      }),
      'xlsx',
    );
    assert.equal((await documentContent(cell, 'xlsx'))?.text, true);
    const none = saved(
      zipOf({
        'xl/worksheets/sheet1.xml': '<worksheet><sheetData/></worksheet>',
        'xl/sharedStrings.xml': '<sst count="0"/>',
      }),
      'xlsx',
    );
    assert.equal((await documentContent(none, 'xlsx'))?.text, false);
  });

  test('OpenDocument: what is in its body', async () => {
    const body = (inside: string) =>
      `<office:document-content><office:automatic-styles><style:style style:name="P1">Not text</style:style></office:automatic-styles><office:body><office:text>${inside}</office:text></office:body></office:document-content>`;
    for (const format of ['odt', 'odp', 'ods'] as const) {
      const empty = saved(
        zipOf({ 'content.xml': body('<text:p/>\n<text:p> </text:p>') }),
        format,
      );
      assert.deepEqual(await documentContent(empty, format), {
        text: false,
        pictures: false,
      });
      const full = saved(
        zipOf({
          'content.xml': body('<text:p>Lease &amp; terms</text:p>'),
          'Pictures/1.jpg': 'jpg',
        }),
        format,
      );
      assert.deepEqual(await documentContent(full, format), {
        text: true,
        pictures: true,
      });
    }
  });

  test('a reference to a space is a space, to anything else is text', () => {
    const words = /<w:t>([^<]*)<\/w:t>/g;
    assert.equal(partHasText('<w:t>&#32;&#x20;&#9;</w:t>', words), false);
    assert.equal(partHasText('<w:t>&amp;</w:t>', words), true);
    assert.equal(partHasText('<w:t>&#233;</w:t>', words), true);
  });

  test('RTF: its text, not its tables, markup or pictures', () => {
    assert.deepEqual(rtfContent('{\\rtf1 converted}'), {
      text: true,
      pictures: false,
    });
    assert.deepEqual(
      rtfContent(
        '{\\rtf1\\ansi{\\fonttbl{\\f0\\fswiss Helvetica;}}{\\colortbl;\\red0\\green0\\blue0;}{\\*\\generator Writer;}{\\info{\\title Lease}}\\pard\\par\\page\\pard\\par}',
      ),
      { text: false, pictures: false },
    );
    assert.deepEqual(
      rtfContent(
        '{\\rtf1\\pard{\\pict\\jpegblip\\picw2\\pich2 ffd8ffe0}\\par}',
      ),
      { text: false, pictures: true },
    );
    // Characters given by number or code, and markup meant as text.
    assert.equal(rtfContent('{\\rtf1\\uc1\\u8364?}').text, true);
    assert.equal(rtfContent("{\\rtf1\\'e9}").text, true);
    assert.equal(rtfContent('{\\rtf1\\{}').text, true);
    assert.equal(rtfContent('{\\rtf1\\uc1\\par\\tab\\~}').text, false);
  });

  test('an RTF file is read as it is', async () => {
    const file = saved('{\\rtf1\\pard Lease\\par}', 'rtf');
    assert.deepEqual(await documentContent(file, 'rtf'), {
      text: true,
      pictures: false,
    });
  });

  test('a file that can’t be looked in isn’t judged', async () => {
    assert.equal(
      await documentContent(saved('PK\x03\x04 docx', 'docx'), 'docx'),
      null,
    );
    assert.equal(
      await documentContent(path.join(root, 'gone.docx'), 'docx'),
      null,
    );
    // A link isn't followed.
    const real = saved(zipOf({ 'word/document.xml': '<w:t>A</w:t>' }), 'docx');
    const link = path.join(root, 'link.docx');
    symlinkSync(real, link);
    assert.equal(await documentContent(link, 'docx'), null);
    assert.equal(await documentContent(root, 'docx'), null);
  });

  test('a part that is damaged isn’t text', async () => {
    const bytes = zipOf({ 'word/document.xml': '<w:t>Lease</w:t>'.repeat(50) });
    // The deflated data after the part's local header, spoilt.
    const start = 30 + 'word/document.xml'.length;
    bytes.fill(0xff, start, start + 8);
    const file = saved(bytes, 'docx');
    assert.deepEqual(await documentContent(file, 'docx'), {
      text: false,
      pictures: false,
    });
  });
});

/** A JPEG's first bytes, as a stand-in for a page's picture. */
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);

const pages: LayerPage[] = [
  {
    size: [612, 792],
    paragraphs: [
      { text: 'Terms <b>&</b> "conditions"', heading: 1 },
      { text: 'Rent {is} \\due\u0001 — café 😀', heading: 0 },
    ],
    picture: { data: jpeg, pixels: [1275, 1650] },
  },
  {
    size: [612, 792],
    paragraphs: [{ text: 'Second page', heading: 2 }],
    picture: null,
  },
];

describe('a document made of a PDF’s text', () => {
  test('the formats it makes', () => {
    assert.ok(isLayerFormat('docx'));
    assert.ok(isLayerFormat('odt'));
    assert.ok(isLayerFormat('rtf'));
    assert.ok(!isLayerFormat('pptx'));
    assert.ok(!isLayerFormat('xlsx'));
  });

  test('Word: the text as text, never as markup, with the pictures linked', async () => {
    const bytes = layerDocument('docx', pages, 'Lease <1>', at);
    const parts = unzip(bytes);
    const document = parts.get('word/document.xml')!.toString('utf8');
    assert.ok(!document.includes('<b>'));
    assert.ok(!document.includes('\u0001'));
    assert.match(
      document,
      /Terms &lt;b&gt;&amp;&lt;\/b&gt; &quot;conditions&quot;/,
    );
    assert.match(document, /café 😀/);
    assert.match(document, /<w:pStyle w:val="Heading1"\/>/);
    assert.match(
      document,
      /<w:pStyle w:val="Heading2"\/><w:pageBreakBefore\/>/,
    );
    assert.match(document, /<w:pgSz w:w="12240" w:h="15840"\/>/);
    assert.ok(parts.get('word/media/page-1.jpg')!.equals(jpeg));
    assert.match(
      parts.get('docProps/core.xml')!.toString('utf8'),
      /<dc:title>Lease &lt;1&gt;<\/dc:title>/,
    );
    assert.deepEqual(await documentContent(saved(bytes, 'docx'), 'docx'), {
      text: true,
      pictures: true,
    });
  });

  test('OpenDocument: the same, its kind stored first', async () => {
    const bytes = layerDocument('odt', pages, 'Lease', at);
    const parts = unzip(bytes);
    assert.equal([...parts.keys()][0], 'mimetype');
    assert.equal(bytes.readUInt16LE(8), 0);
    const content = parts.get('content.xml')!.toString('utf8');
    assert.ok(!content.includes('<b>'));
    assert.match(
      content,
      /<text:h text:style-name="Heading1" text:outline-level="1">/,
    );
    assert.match(
      content,
      /<text:h text:style-name="StartHeading2" text:outline-level="2">Second page/,
    );
    assert.match(content, /xlink:href="Pictures\/page-1.jpg"/);
    assert.match(
      parts.get('META-INF/manifest.xml')!.toString('utf8'),
      /full-path="Pictures\/page-1.jpg" manifest:media-type="image\/jpeg"/,
    );
    assert.deepEqual(await documentContent(saved(bytes, 'odt'), 'odt'), {
      text: true,
      pictures: true,
    });
  });

  test('RTF: its markup escaped, every character past ASCII by number', async () => {
    const bytes = layerDocument('rtf', pages, 'Lease {1}', at);
    const rtf = bytes.toString('latin1');
    assert.ok(/^[\x00-\x7f]*$/.test(rtf));
    assert.match(rtf, /Rent \\\{is\\\} \\\\due \\u8212\? caf\\u233\?/);
    // A character past the first plane, as its two halves.
    assert.match(rtf, /\\u-10179\?\\u-8704\?/);
    assert.match(rtf, /\{\\title Lease \\\{1\\\}\}/);
    assert.match(rtf, /\\pict\\jpegblip\\picw1275\\pich1650/);
    assert.match(rtf, /ffd8ffe000104a46/);
    assert.deepEqual(await documentContent(saved(bytes, 'rtf'), 'rtf'), {
      text: true,
      pictures: true,
    });
  });

  test('escapes RTF’s own characters', () => {
    assert.equal(escapeRtf('a\\b{c}\td\ne'), 'a\\\\b\\{c\\}\\tab d\\line e');
  });

  test('a picture keeps its shape, inside the margins, with room for text above', () => {
    const paper = { width: 612, height: 792 };
    const [width, height] = fitted([612, 792], paper);
    assert.ok(width <= 612 - 144 && height <= (792 - 144) * 0.85 + 0.001);
    assert.ok(Math.abs(width / height - 612 / 792) < 0.001);
    const [wide, low] = fitted([2000, 100], paper);
    assert.equal(Math.round(wide), 468);
    assert.ok(Math.abs(wide / low - 20) < 0.001);
  });

  test('paper is the first page’s size, kept to what a document can be', () => {
    const tiny = layerDocument(
      'docx',
      [
        {
          size: [10, 100_000],
          paragraphs: [{ text: 'A', heading: 0 }],
          picture: null,
        },
      ],
      'A',
      at,
    );
    assert.match(
      unzip(tiny).get('word/document.xml')!.toString('utf8'),
      /<w:pgSz w:w="2880" w:h="31680"\/>/,
    );
    const none = layerDocument('docx', [], '', at);
    assert.match(
      unzip(none).get('word/document.xml')!.toString('utf8'),
      /<w:pgSz w:w="11900" w:h="16840"\/>/,
    );
    assert.match(
      unzip(none).get('docProps/core.xml')!.toString('utf8'),
      /<dc:title>Document<\/dc:title>/,
    );
  });
});
