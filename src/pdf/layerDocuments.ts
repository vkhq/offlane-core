// SPDX-License-Identifier: GPL-3.0-or-later
// A PDF's own text, with pictures of the pages that are pictures, as a Word,
// OpenDocument or RTF document. Convert PDF makes one of these itself when
// the Office document converter gives back a document with no text in it
// from a PDF that has text: a searchable scan's text is drawn unseen over a
// picture of the page, and the converter leaves both out.
//
// Each page of the PDF starts a new page of the document, with its text as
// paragraphs (headings by the size of their text, as layout finds them)
// and then, for a page that is mostly a picture, that picture, drawn as the
// page is seen and fitted to the paper. The paper is the size of the PDF's
// first page.
//
// Nothing in the PDF is taken as markup: its text is escaped for XML or
// RTF, and characters XML can't hold are dropped.
//
// No Electron import.
import { zip } from '../diagnostics/zip';
import { escapeXml, xmlSafe } from './textDocuments';

/** A paragraph of a page, as layout found it. A line break in its text
 *  is kept as one in the document. */
export type LayerParagraph = { text: string; heading: 0 | 1 | 2 };

/** A picture of a page, drawn as it is seen: a JPEG's bytes, and its size
 *  in pixels. */
export type LayerPicture = {
  data: Buffer;
  pixels: readonly [width: number, height: number];
};

/** One page of the PDF: its size in points, its text, and its picture if
 *  it is mostly a picture. */
export type LayerPage = {
  size: readonly [width: number, height: number];
  paragraphs: readonly LayerParagraph[];
  picture: LayerPicture | null;
};

/** The formats made here. */
export const LAYER_FORMATS = ['docx', 'odt', 'rtf'] as const;
export type LayerFormat = (typeof LAYER_FORMATS)[number];

export const isLayerFormat = (value: unknown): value is LayerFormat =>
  LAYER_FORMATS.includes(value as LayerFormat);

/** The paper's margins, in points: an inch. */
const MARGIN = 72;
/** The smallest and largest paper, in points: 2 and 22 inches a side,
 *  inside what Word allows. */
const SMALLEST = 144;
const LARGEST = 1584;

/** A size in points as a whole number in `unit`s of a point. */
const whole = (points: number, unit: number) => Math.round(points * unit);

type Paper = { width: number; height: number };

/** The paper: the first page's size, kept to what a document can be. */
function paperOf(size: readonly [number, number] | undefined): Paper {
  const side = (points: number | undefined) =>
    points !== undefined && Number.isFinite(points) && points > 0
      ? Math.min(LARGEST, Math.max(SMALLEST, points))
      : 0;
  const [width, height] = size ?? [0, 0];
  // A page that says no size of its own gets A4.
  return {
    width: side(width) || 595,
    height: side(height) || 842,
  };
}

/** The share of the paper's height inside its margins a picture may take:
 *  the rest is room for a few lines of text above it, so a page with
 *  little text keeps its picture on the same page. */
const PICTURE_HEIGHT = 0.85;

/** The size a picture of `points` is shown at on `paper`, in points: as
 *  large as the room inside the margins lets it be, keeping its shape. */
export function fitted(
  points: readonly [number, number],
  paper: Paper,
): [number, number] {
  const room = [
    paper.width - 2 * MARGIN,
    (paper.height - 2 * MARGIN) * PICTURE_HEIGHT,
  ];
  const [width, height] = points;
  if (!(width > 0 && height > 0)) return [room[0], room[1]];
  const scale = Math.min(room[0] / width, room[1] / height);
  return [width * scale, height * scale];
}

/** The paper made for `pages`: the size of the first. */
const paperFor = (pages: readonly LayerPage[]) => paperOf(pages[0]?.size);

// --- Word --------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const WP =
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

/** English Metric Units, in which Word sizes its pictures, per point. */
const EMU = 12_700;
/** Twentieths of a point, in which Word sizes its paper. */
const TWIPS = 20;

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** A Word paragraph, starting a page when `pageStart`. */
function wordParagraph(paragraph: LayerParagraph, pageStart: boolean): string {
  const style = paragraph.heading
    ? `<w:pStyle w:val="Heading${paragraph.heading}"/>`
    : '';
  const props =
    style || pageStart
      ? `<w:pPr>${style}${pageStart ? '<w:pageBreakBefore/>' : ''}</w:pPr>`
      : '';
  // Each line its own text, with a break between them: Word reads a line
  // break inside text as a space.
  const text = paragraph.text
    .split('\n')
    .map((line) => `<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
    .join('<w:br/>');
  return `<w:p>${props}<w:r>${text}</w:r></w:p>`;
}

/** A Word paragraph holding the picture `id`, `size` points. */
function wordPicture(
  id: number,
  size: readonly [number, number],
  pageStart: boolean,
): string {
  const [cx, cy] = [whole(size[0], EMU), whole(size[1], EMU)];
  const props = pageStart ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '';
  return (
    `<w:p>${props}<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${id}" name="Picture ${id}"/>` +
    `<a:graphic><a:graphicData uri="${PIC}"><pic:pic>` +
    `<pic:nvPicPr><pic:cNvPr id="${id}" name="page-${id}.jpg"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rIdPage${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline>` +
    `</w:drawing></w:r></w:p>`
  );
}

/** Word's styles: plain paragraphs, and the two levels of heading. */
const WORD_STYLES = [
  XML_HEAD,
  `<w:styles xmlns:w="${W}">`,
  '<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault>',
  '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>',
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>',
  '</w:styles>',
].join('');

/** A Word document of `pages`, titled `title` and dated `at`. */
function wordDocument(
  pages: readonly LayerPage[],
  title: string,
  at: Date,
): Buffer {
  const paper = paperFor(pages);
  const body: string[] = [];
  const media: { name: string; data: Buffer }[] = [];
  const links: string[] = [];
  for (const page of pages) {
    let pageStart = body.length > 0;
    for (const paragraph of page.paragraphs) {
      body.push(wordParagraph(paragraph, pageStart));
      pageStart = false;
    }
    if (page.picture) {
      const id = media.length + 1;
      const name = `page-${id}.jpg`;
      media.push({ name: `word/media/${name}`, data: page.picture.data });
      links.push(
        `<Relationship Id="rIdPage${id}" Type="${R}/image" Target="media/${name}"/>`,
      );
      body.push(wordPicture(id, fitted(page.size, paper), pageStart));
    }
  }
  const margin = whole(MARGIN, TWIPS);
  const document = [
    XML_HEAD,
    `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}">`,
    '<w:body>',
    ...body,
    `<w:sectPr><w:pgSz w:w="${whole(paper.width, TWIPS)}" w:h="${whole(paper.height, TWIPS)}"/>`,
    `<w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`,
    '</w:body>',
    '</w:document>',
  ].join('');
  const types = [
    XML_HEAD,
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Default Extension="jpg" ContentType="image/jpeg"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '</Types>',
  ].join('');
  const rootLinks = [
    XML_HEAD,
    `<Relationships xmlns="${PACKAGE}">`,
    `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>`,
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    '</Relationships>',
  ].join('');
  const documentLinks = [
    XML_HEAD,
    `<Relationships xmlns="${PACKAGE}">`,
    `<Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/>`,
    ...links,
    '</Relationships>',
  ].join('');
  const stamp = at.toISOString().replace(/\.\d+Z$/, 'Z');
  const core = [
    XML_HEAD,
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `<dc:title>${escapeXml(title)}</dc:title>`,
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>`,
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>`,
    '</cp:coreProperties>',
  ].join('');
  return zip(
    [
      { name: '[Content_Types].xml', data: Buffer.from(types) },
      { name: '_rels/.rels', data: Buffer.from(rootLinks) },
      { name: 'docProps/core.xml', data: Buffer.from(core) },
      { name: 'word/document.xml', data: Buffer.from(document) },
      { name: 'word/styles.xml', data: Buffer.from(WORD_STYLES) },
      {
        name: 'word/_rels/document.xml.rels',
        data: Buffer.from(documentLinks),
      },
      // A JPEG is as small as it gets: deflating it only takes time.
      ...media.map((one) => ({ ...one, stored: true })),
    ],
    at,
  );
}

// --- OpenDocument --------------------------------------------------------

const ODF_NAMES = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'office:version="1.3"',
].join(' ');

/** A length in points as OpenDocument writes one. */
const pt = (points: number) => `${Math.round(points * 100) / 100}pt`;

/** The paragraph styles: plain, and the two levels of heading, each also
 *  as the start of a page. */
function odfStyles(): string {
  const kinds = [
    ['Body', ''],
    [
      'Heading1',
      '<style:text-properties fo:font-size="16pt" fo:font-weight="bold"/>',
    ],
    [
      'Heading2',
      '<style:text-properties fo:font-size="13pt" fo:font-weight="bold"/>',
    ],
  ] as const;
  return kinds
    .flatMap(([name, text]) =>
      [false, true].map(
        (pageStart) =>
          `<style:style style:name="${pageStart ? 'Start' : ''}${name}" style:family="paragraph">` +
          `<style:paragraph-properties fo:margin-bottom="8pt"${pageStart ? ' fo:break-before="page"' : ''}${name === 'Body' ? '' : ' fo:keep-with-next="always"'}/>` +
          `${text}</style:style>`,
      ),
    )
    .join('');
}

/** An OpenDocument text of `pages`, titled `title` and dated `at`. */
function odfDocument(
  pages: readonly LayerPage[],
  title: string,
  at: Date,
): Buffer {
  const paper = paperFor(pages);
  const body: string[] = [];
  const media: { name: string; data: Buffer }[] = [];
  for (const page of pages) {
    let pageStart = body.length > 0;
    const style = (name: string) => `${pageStart ? 'Start' : ''}${name}`;
    for (const paragraph of page.paragraphs) {
      // A line break inside text is a space to OpenDocument, as to Word.
      const text = paragraph.text
        .split('\n')
        .map(escapeXml)
        .join('<text:line-break/>');
      body.push(
        paragraph.heading
          ? `<text:h text:style-name="${style(`Heading${paragraph.heading}`)}" text:outline-level="${paragraph.heading}">${text}</text:h>`
          : `<text:p text:style-name="${style('Body')}">${text}</text:p>`,
      );
      pageStart = false;
    }
    if (page.picture) {
      const id = media.length + 1;
      const name = `Pictures/page-${id}.jpg`;
      media.push({ name, data: page.picture.data });
      const [width, height] = fitted(page.size, paper);
      body.push(
        `<text:p text:style-name="${style('Body')}">` +
          `<draw:frame draw:name="Picture ${id}" text:anchor-type="as-char" svg:width="${pt(width)}" svg:height="${pt(height)}">` +
          `<draw:image xlink:href="${name}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>` +
          '</draw:frame></text:p>',
      );
    }
  }
  const content = [
    XML_HEAD,
    `<office:document-content ${ODF_NAMES}>`,
    `<office:automatic-styles>${odfStyles()}</office:automatic-styles>`,
    '<office:body><office:text>',
    ...body,
    '</office:text></office:body>',
    '</office:document-content>',
  ].join('');
  const margin = pt(MARGIN);
  const styles = [
    XML_HEAD,
    `<office:document-styles ${ODF_NAMES}>`,
    '<office:automatic-styles><style:page-layout style:name="Paper">',
    `<style:page-layout-properties fo:page-width="${pt(paper.width)}" fo:page-height="${pt(paper.height)}" fo:margin-top="${margin}" fo:margin-bottom="${margin}" fo:margin-left="${margin}" fo:margin-right="${margin}"/>`,
    '</style:page-layout></office:automatic-styles>',
    '<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Paper"/></office:master-styles>',
    '</office:document-styles>',
  ].join('');
  const stamp = at.toISOString().replace(/\.\d+Z$/, 'Z');
  const meta = [
    XML_HEAD,
    `<office:document-meta ${ODF_NAMES}><office:meta>`,
    `<dc:title>${escapeXml(title)}</dc:title>`,
    `<meta:creation-date>${stamp}</meta:creation-date>`,
    `<dc:date>${stamp}</dc:date>`,
    '</office:meta></office:document-meta>',
  ].join('');
  const manifest = [
    XML_HEAD,
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">',
    '<manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.text"/>',
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>',
    '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>',
    '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>',
    ...media.map(
      ({ name }) =>
        `<manifest:file-entry manifest:full-path="${name}" manifest:media-type="image/jpeg"/>`,
    ),
    '</manifest:manifest>',
  ].join('');
  return zip(
    [
      // First, and stored as it is, so a reader knows the kind at once.
      {
        name: 'mimetype',
        data: Buffer.from('application/vnd.oasis.opendocument.text'),
        stored: true,
      },
      { name: 'META-INF/manifest.xml', data: Buffer.from(manifest) },
      { name: 'content.xml', data: Buffer.from(content) },
      { name: 'styles.xml', data: Buffer.from(styles) },
      { name: 'meta.xml', data: Buffer.from(meta) },
      ...media.map((one) => ({ ...one, stored: true })),
    ],
    at,
  );
}

// --- RTF -----------------------------------------------------------------

/** `text` as RTF writes it: its own markup escaped, and every character
 *  past ASCII given by its number, with "?" for readers that know none. */
export function escapeRtf(text: string): string {
  let out = '';
  for (const c of xmlSafe(text)) {
    const code = c.codePointAt(0) ?? 0;
    if (c === '\\' || c === '{' || c === '}') out += `\\${c}`;
    else if (c === '\t') out += '\\tab ';
    else if (c === '\n' || c === '\r') out += '\\line ';
    else if (code < 0x80) out += c;
    else {
      // RTF numbers each UTF-16 unit, as a signed 16-bit number.
      for (let i = 0; i < c.length; i++) {
        const unit = c.charCodeAt(i);
        out += `\\u${unit > 0x7fff ? unit - 0x10000 : unit}?`;
      }
    }
  }
  return out;
}

const NEWLINE = Buffer.from('\n');

/** An RTF document of `pages`, titled `title`. */
function rtfDocument(pages: readonly LayerPage[], title: string): Buffer {
  const paper = paperFor(pages);
  const margin = whole(MARGIN, TWIPS);
  const out: string[] = [
    '{\\rtf1\\ansi\\ansicpg1252\\deff0\\uc1',
    '{\\fonttbl{\\f0\\fswiss Helvetica;}}',
    `{\\info{\\title ${escapeRtf(title)}}}`,
    `\\paperw${whole(paper.width, TWIPS)}\\paperh${whole(paper.height, TWIPS)}`,
    `\\margl${margin}\\margr${margin}\\margt${margin}\\margb${margin}`,
    '\\f0\\fs22',
  ];
  let started = false;
  for (const page of pages) {
    let pageStart = started;
    const start = () => {
      const mark = pageStart ? '\\pagebb' : '';
      pageStart = false;
      started = true;
      return mark;
    };
    for (const paragraph of page.paragraphs) {
      const look =
        paragraph.heading === 1
          ? '\\outlinelevel0\\keepn\\b\\fs32 '
          : paragraph.heading === 2
            ? '\\outlinelevel1\\keepn\\b\\fs26 '
            : ' ';
      out.push(
        `\\pard\\plain${start()}\\sa160\\f0\\fs22${look}${escapeRtf(paragraph.text)}\\par`,
      );
    }
    if (page.picture) {
      const [width, height] = fitted(page.size, paper);
      const [pixelWidth, pixelHeight] = page.picture.pixels;
      out.push(
        `\\pard\\plain${start()}{\\pict\\jpegblip\\picw${pixelWidth}\\pich${pixelHeight}` +
          `\\picwgoal${whole(width, TWIPS)}\\pichgoal${whole(height, TWIPS)}\n` +
          // In lines of hex, as RTF writers keep them.
          `${page.picture.data.toString('hex').replace(/.{1,128}/g, '$&\n')}}\\par`,
      );
    }
  }
  out.push('}');
  // Each piece is made bytes on its own: all of them in one string may be
  // longer than a string can be, when the pictures are many.
  return Buffer.concat(
    out.flatMap((piece, at) => [
      ...(at > 0 ? [NEWLINE] : []),
      Buffer.from(piece, 'latin1'),
    ]),
  );
}

/**
 * A document in `format` of `pages`, each a page of the PDF, titled
 * `title` and dated `at`.
 */
export function layerDocument(
  format: LayerFormat,
  pages: readonly LayerPage[],
  title: string,
  at: Date,
): Buffer {
  const name = xmlSafe(title).trim() || 'Document';
  switch (format) {
    case 'docx':
      return wordDocument(pages, name, at);
    case 'odt':
      return odfDocument(pages, name, at);
    case 'rtf':
      return rtfDocument(pages, name);
  }
}
