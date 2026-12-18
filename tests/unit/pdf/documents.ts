// Test documents for the PDF tools, made in memory by the engine itself, so
// nothing binary is kept in the repository and every test that needs a hard
// case gets the same one. Each function gives the bytes of a whole file.
//
// What is in a document is fixed: the same call gives the same pages and the
// same text every time. Where a test needs to know what was put in, it is
// exported beside the function that puts it there.

import sharp from 'sharp';

import { type Engine, loadEngine } from '../../../src/pdf/worker/engine';

type PDFDocument = InstanceType<Engine['PDFDocument']>;
type PDFObject = ReturnType<PDFDocument['newDictionary']>;
type Size = readonly [width: number, height: number];

/** Page sizes in points. `poster` is a picture of 1240 by 1754 pixels put
 *  into a PDF at 72 dots an inch, one point to each pixel. */
export const sizes = {
  a4: [595, 842],
  letter: [612, 792],
  a5Landscape: [595, 420],
  a3: [842, 1191],
  receipt: [226, 600],
  poster: [1240, 1754],
} as const satisfies Record<string, Size>;

/** What `text(n)` writes on page `k`, counting from 1. */
export const pageWords = (k: number) => `Page ${k}`;

/** Writes text for a content stream, with the characters that end it escaped. */
function literal(text: string): string {
  return `(${text.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

/** A content stream that writes one line of text near the top of a page. */
function line(text: string, height: number, size = 24): string {
  return `BT /F1 ${size} Tf 72 ${height - 96} Td ${literal(text)} Tj ET`;
}

/** A new, empty document, and the resources its pages share. */
async function start() {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
  const resources = pdf.addObject({ Font: { F1: font } });
  return { engine, pdf, resources };
}

/** Adds a page at the end, saying `words`, and gives its object. */
function addPage(
  pdf: PDFDocument,
  resources: PDFObject,
  words: string,
  size: Size = sizes.a4,
  turn: 0 | 90 | 180 | 270 = 0,
): PDFObject {
  const [width, height] = size;
  const page = pdf.addPage(
    [0, 0, width, height],
    turn,
    resources,
    words ? line(words, height) : '',
  );
  pdf.insertPage(-1, page);
  return page;
}

/** The whole file, uncompressed unless asked, as bytes of its own. */
function save(pdf: PDFDocument, options: Record<string, unknown> = {}) {
  return pdf.saveToBuffer(options).asUint8Array().slice();
}

/** `n` A4 pages, each saying its number ("Page 1", "Page 2", …). */
export async function text(n: number): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= n; k++) addPage(pdf, resources, pageWords(k));
  return save(pdf);
}

/** The sizes of `mixedSizes`' pages, in order. */
export const mixedSizesPages: readonly Size[] = [
  sizes.a4,
  sizes.letter,
  sizes.a5Landscape,
  sizes.a3,
  sizes.receipt,
];

/** Pages of different sizes and shapes, one of each in `mixedSizesPages`. */
export async function mixedSizes(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  mixedSizesPages.forEach((size, i) =>
    addPage(pdf, resources, pageWords(i + 1), size),
  );
  return save(pdf);
}

/** The `/Rotate` of `turned`'s pages, in order. */
export const turns = [0, 90, 180, 270] as const;

/** Four A4 pages, each turned a different way by its `/Rotate`. */
export async function turned(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (const turn of turns)
    addPage(pdf, resources, `Turned ${turn}`, sizes.a4, turn);
  return save(pdf);
}

/** The labels `labelled`'s pages show, in order. */
export const labels = ['i', 'ii', '1', '2'];

/** Four pages labelled as a book's are: two in roman numbers, then from 1. */
export async function labelled(): Promise<Uint8Array> {
  const { engine, pdf, resources } = await start();
  for (let k = 1; k <= labels.length; k++)
    addPage(pdf, resources, pageWords(k));
  pdf.setPageLabels(0, engine.PDFDocument.PAGE_LABEL_ROMAN_LC);
  pdf.setPageLabels(2, engine.PDFDocument.PAGE_LABEL_DECIMAL);
  return save(pdf);
}

/** A bookmark, the page it points to (from 0) and those under it. */
export interface Mark {
  title: string;
  page: number;
  down?: Mark[];
}

/** The bookmarks of `withOutline`: two parts, each with chapters under it. */
export const outline: Mark[] = [
  {
    title: 'Part One',
    page: 0,
    down: [
      { title: 'Chapter 1', page: 0 },
      { title: 'Chapter 2', page: 1 },
    ],
  },
  { title: 'Part Two', page: 2, down: [{ title: 'Chapter 3', page: 3 }] },
];

/** Writes bookmarks where an outline iterator stands, and those under them. */
function writeMarks(
  iterator: ReturnType<PDFDocument['outlineIterator']>,
  marks: Mark[],
) {
  for (const mark of marks) {
    iterator.insert({
      title: mark.title,
      uri: `#page=${mark.page + 1}`,
      open: true,
    });
    if (!mark.down) continue;
    // Inserting leaves the iterator after the new bookmark; it steps back
    // onto it to write its children, then comes up to carry on after it.
    iterator.prev();
    iterator.down();
    writeMarks(iterator, mark.down);
    iterator.up();
    iterator.next();
  }
}

/** Four pages with bookmarks two levels deep, as in `outline`. */
export async function withOutline(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= 4; k++) addPage(pdf, resources, pageWords(k));
  writeMarks(pdf.outlineIterator(), outline);
  return save(pdf);
}

/** The links on `withLinks`' first page, in order. */
export const links = {
  inside: '#page=3',
  web: 'https://example.com/',
  mail: 'mailto:someone@example.com',
  // A link that must never be followed, for checking that it isn't.
  script: 'javascript:void(0)',
} as const;

/** Three pages; the first has a link to the third, a web page, an email
 *  address and a script. */
export async function withLinks(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= 3; k++) addPage(pdf, resources, pageWords(k));
  const page = pdf.loadPage(0);
  Object.values(links).forEach((uri, i) => {
    const top = 700 - i * 40;
    page.createLink([72, top - 20, 300, top], uri);
  });
  return save(pdf);
}

/** The names of `withForm(name)`'s fields, by kind. */
export const formFields = (name: string) => ({
  text: `${name}-text`,
  tick: `${name}-tick`,
  choice: `${name}-choice`,
  signature: `${name}-signature`,
});

/** The choices in `withForm`'s choice field, and the one chosen. */
export const formChoices = ['Red', 'Green', 'Blue'];
export const formChosen = 'Green';

/** A form's dictionary in the catalog, made if there is none, with its
 *  fields' array. */
function acroForm(pdf: PDFDocument): PDFObject {
  const root = pdf.getTrailer().get('Root');
  let form = root.get('AcroForm');
  if (!form.isDictionary()) {
    form = root.put(
      'AcroForm',
      pdf.addObject({
        Fields: [],
        DA: pdf.newString('/Helv 0 Tf 0 g'),
        DR: { Font: { Helv: helvetica(pdf) } },
      }),
    );
  }
  return form;
}

/** A plain Helvetica font dictionary, as forms name it. */
function helvetica(pdf: PDFDocument): PDFObject {
  return pdf.addObject({
    Type: 'Font',
    Subtype: 'Type1',
    BaseFont: 'Helvetica',
    Encoding: 'WinAnsiEncoding',
  });
}

/** Adds a field to a page and to the form, and gives it. */
function addField(
  pdf: PDFDocument,
  page: PDFObject,
  rect: [number, number, number, number],
  fields: Record<string, unknown>,
): PDFObject {
  const field = pdf.addObject({
    Type: 'Annot',
    Subtype: 'Widget',
    Rect: rect,
    P: page,
    F: 4,
    ...fields,
  });
  let annots = page.get('Annots');
  if (!annots.isArray()) annots = page.put('Annots', pdf.newArray());
  annots.push(field);
  acroForm(pdf).get('Fields').push(field);
  return field;
}

/** One page with a form: a text field, a tick box (ticked), a choice and a
 *  signature field with nothing signed in it, named as `formFields(name)`. */
export async function withForm(name = 'Form'): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  const page = addPage(pdf, resources, 'A form');
  const names = formFields(name);
  const style = pdf.newString('/Helv 12 Tf 0 g');

  addField(pdf, page, [72, 640, 300, 664], {
    FT: 'Tx',
    T: pdf.newString(names.text),
    V: pdf.newString('Typed before'),
    DA: style,
  });

  // A tick box carries its own drawings for on and off.
  const tickOn = pdf.addStream('0 0 1 rg 2 2 16 16 re f', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 20, 20],
  });
  const tickOff = pdf.addStream('0 g 1 1 18 18 re S', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 20, 20],
  });
  addField(pdf, page, [72, 600, 92, 620], {
    FT: 'Btn',
    T: pdf.newString(names.tick),
    V: 'Yes',
    AS: 'Yes',
    AP: { N: { Yes: tickOn, Off: tickOff } },
  });

  addField(pdf, page, [72, 560, 300, 584], {
    FT: 'Ch',
    Ff: 1 << 17, // a drop-down list
    T: pdf.newString(names.choice),
    Opt: formChoices.map((choice) => pdf.newString(choice)),
    V: pdf.newString(formChosen),
    DA: style,
  });

  addField(pdf, page, [72, 480, 300, 540], {
    FT: 'Sig',
    T: pdf.newString(names.signature),
  });

  return save(pdf);
}

/** One page with a signature field that holds a signature: one that looks
 *  real to a reader, though it would never check out. */
export async function signedLooking(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  const page = addPage(pdf, resources, 'Signed');
  const signature = pdf.addObject({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    Name: pdf.newString('A Signer'),
    M: pdf.newString('D:20260101120000Z'),
    ByteRange: [0, 100, 200, 100],
    Contents: pdf.newByteString(new Uint8Array(64)),
  });
  addField(pdf, page, [72, 480, 300, 540], {
    FT: 'Sig',
    T: pdf.newString('Signature'),
    V: signature,
  });
  // Signatures exist, and the file is to be added to only.
  acroForm(pdf).put('SigFlags', 3);
  return save(pdf);
}

/** A repeatable picture of `width` × `height` with `channels` channels: soft
 *  shapes with grain, much like a scanned page, the same every time. */
function grain(width: number, height: number, channels: number, seed = 1) {
  const pixels = Buffer.alloc(width * height * channels);
  // A small linear congruential generator: random enough to look like
  // grain, and the same on every run.
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * channels;
      // Paper, with darker bands where lines of writing would be.
      const writing = y % 40 < 12 && x > width * 0.1 && x < width * 0.9;
      const base = writing ? 70 : 235;
      for (let c = 0; c < channels; c++) {
        const shade = base + (next() - 0.5) * 40 - c * 6;
        pixels[at + c] = Math.max(0, Math.min(255, Math.round(shade)));
      }
    }
  }
  return pixels;
}

/** Adds a page that shows one picture over the whole of it. */
function addPicturePage(
  pdf: PDFDocument,
  picture: PDFObject,
  size: Size = sizes.a4,
): PDFObject {
  const [width, height] = size;
  const page = pdf.addPage(
    [0, 0, width, height],
    0,
    { XObject: { Im0: picture } },
    `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`,
  );
  pdf.insertPage(-1, page);
  return page;
}

/** `n` pages, letter-sized unless `size` says, each a JPEG picture as a
 *  scanner makes them, at 100 dots an inch unless `dpi` says. */
export async function scan(
  n: number,
  size: Size = sizes.letter,
  dpi = 100,
): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = size.map((points) => Math.round((points * dpi) / 72));
  for (let k = 1; k <= n; k++) {
    const jpeg = await sharp(grain(width, height, 3, k), {
      raw: { width, height, channels: 3 },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    addPicturePage(pdf, pdf.addImage(new engine.Image(jpeg)), size);
  }
  return save(pdf);
}

/** `n` scanned pages that all show one picture, kept once in the file: a
 *  scan thousands of pages long that stays small. */
export async function longScan(n: number): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = [425, 550];
  const jpeg = await sharp(grain(width, height, 3, 1), {
    raw: { width, height, channels: 3 },
  })
    .jpeg({ quality: 60 })
    .toBuffer();
  const image = pdf.addImage(new engine.Image(jpeg));
  for (let k = 1; k <= n; k++) addPicturePage(pdf, image, sizes.letter);
  return save(pdf);
}

/** The kinds of picture `pictures` has, one to a page, in order. */
export const pictureKinds = [
  'rgb',
  'grey',
  'bitonal',
  'cmyk',
  'masked',
  'indexed',
] as const;

/** Six pages, each one picture of a kind in `pictureKinds`: a JPEG in
 *  colour, a grey one, black and white at one bit, a CMYK JPEG, one with a
 *  soft mask, and one with a palette of colours, as an indexed PNG has. */
export async function pictures(): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = [120, 90];
  const raw = (channels: 1 | 3 | 4) =>
    sharp(grain(width, height, channels), {
      raw: { width, height, channels },
    });
  const image = (bytes: Uint8Array) => pdf.addImage(new engine.Image(bytes));

  const made: Record<(typeof pictureKinds)[number], PDFObject> = {
    rgb: image(await raw(3).jpeg().toBuffer()),
    grey: pdf.addStream(grain(width, height, 1), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: width,
      Height: height,
      ColorSpace: 'DeviceGray',
      BitsPerComponent: 8,
    }),
    // Black and white: eight pixels to a byte, a row padded to whole bytes.
    bitonal: pdf.addStream(
      Buffer.from(
        Array.from({ length: Math.ceil(width / 8) * height }, (_, i) =>
          i % 3 ? 0xaa : 0x0f,
        ),
      ),
      {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 1,
      },
    ),
    cmyk: image(
      await raw(3).toColourspace('cmyk').jpeg({ quality: 80 }).toBuffer(),
    ),
    masked: image(await raw(4).png().toBuffer()),
    // The engine turns a PNG's palette into plain colour as it reads it, so
    // the indexed picture is written as a PDF holds one: a palette of four
    // colours and one byte to a pixel choosing from it.
    indexed: pdf.addStream(
      Buffer.from(
        Array.from(
          { length: width * height },
          (_, i) => (Math.floor(i / width / 8) + ((i % width) >> 3)) % 4,
        ),
      ),
      {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: [
          'Indexed',
          'DeviceRGB',
          3,
          pdf.newByteString([
            0xe5, 0x43, 0x2a, 0xff, 0xff, 0xff, 0x20, 0x60, 0xa0, 0x30, 0x30,
            0x30,
          ]),
        ],
        BitsPerComponent: 8,
      },
    ),
  };
  for (const kind of pictureKinds)
    addPicturePage(pdf, made[kind], [width * 4, height * 4]);
  return save(pdf);
}

/** The pages of `blankPages` (from 0) that are blank to look at. */
export const blankAt = [1, 3, 4];

/** Five pages, three of them blank, each in a different way: nothing drawn
 *  at all, white filled over white, and a line of spaces. */
export async function blankPages(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  const [width, height] = sizes.a4;
  const box = [0, 0, width, height] as [number, number, number, number];
  const contents = [
    line(pageWords(1), height),
    '',
    line(pageWords(3), height),
    `1 g 0 0 ${width} ${height} re f`,
    line('     ', height),
  ];
  for (const stream of contents)
    pdf.insertPage(-1, pdf.addPage(box, 0, resources, stream));
  return save(pdf);
}

/** Two pages that open only with `password`, encrypted with AES-256. */
export async function locked(password: string): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= 2; k++) addPage(pdf, resources, pageWords(k));
  // Options go as an object, so a comma in a password can't split them.
  return save(pdf, {
    encrypt: 'aes-256',
    'user-password': password,
    'owner-password': password,
  });
}

/** Two pages that anyone can open, but which forbid printing, copying and
 *  changing without the `owner` password. */
export async function limited(owner: string): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= 2; k++) addPage(pdf, resources, pageWords(k));
  // Of the permission bits only the reserved ones and accessibility are
  // set: no printing (bits 3 and 12), changing (4, 6, 9, 11) or copying (5).
  const permissions = -4096 | 0b11000000 | 0b1000000000;
  return save(pdf, {
    encrypt: 'aes-256',
    'user-password': '',
    'owner-password': owner,
    permissions,
  });
}

/** How many pages `truncated` had before it was cut short. */
export const truncatedPages = 5;

/** Five pages, cut off before the table that says where its parts are, as
 *  a download that stopped would be. The engine has to rebuild the table. */
export async function truncated(): Promise<Uint8Array> {
  const whole = await text(truncatedPages);
  const written = new TextDecoder('latin1').decode(whole);
  return whole.slice(0, written.lastIndexOf('\nxref'));
}

/** A file that says nothing of being a PDF: a line of plain text. */
export function notPdf(): Uint8Array {
  return new TextEncoder().encode('This is a note, not a PDF.\n');
}

/** `n` small pages, each saying its number, sharing all they can, for
 *  checking what happens with very many pages. */
export async function huge(n: number): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  for (let k = 1; k <= n; k++)
    addPage(pdf, resources, pageWords(k), sizes.receipt);
  return save(pdf, { compress: true });
}

/** The crop boxes of `cropped`'s A4 pages, and how each is turned. */
export const crops = [
  { box: [36, 36, 559, 806], turn: 0 },
  { box: [100, 200, 400, 600], turn: 0 },
  { box: [100, 200, 400, 600], turn: 90 },
] as const;

/** Three A4 pages showing less than the whole sheet: a margin cropped off,
 *  a box away from the corner, and that box turned. */
export async function cropped(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  crops.forEach(({ box, turn }, i) => {
    const page = addPage(pdf, resources, pageWords(i + 1), sizes.a4, turn);
    page.put('CropBox', [...box]);
  });
  return save(pdf);
}

/** The files attached to `attachments`, by name. */
export const attached: Record<string, string> = {
  'notes.txt': 'Notes kept with the file.\n',
  'figures.csv': 'month,total\nJanuary,12\nFebruary,30\n',
};

/** One page with the files in `attached` attached to the document. */
export async function attachments(): Promise<Uint8Array> {
  const { pdf, resources } = await start();
  addPage(pdf, resources, 'With attachments');
  attach(pdf, attached);
  return save(pdf);
}

/** Attaches files to the document, by name. */
function attach(pdf: PDFDocument, files: Record<string, string>) {
  const when = new Date(Date.UTC(2026, 0, 1));
  for (const [name, contents] of Object.entries(files)) {
    const type = name.endsWith('.csv') ? 'text/csv' : 'text/plain';
    const spec = pdf.addEmbeddedFile(name, type, contents, when, when);
    pdf.insertEmbeddedFile(name, spec);
  }
}

/** The word `secretEverywhere` hides, and where. */
export const secret = 'Zanzibar';
export const secretPlaces = {
  text: `Meet in ${secret} at noon.`,
  title: `Plans for ${secret}`,
  subject: `${secret} trip`,
  bookmark: `Getting to ${secret}`,
  link: `https://example.com/${secret}`,
  attachment: `${secret}.txt`,
  note: `Remember ${secret}.`,
} as const;

/** Two pages with one word in every place a document can hold one: the
 *  text, the title and subject, a bookmark, a link, an attachment's name and
 *  a note on the page. For checking that removing it removes all of it. */
export async function secretEverywhere(): Promise<Uint8Array> {
  const { engine, pdf, resources } = await start();
  addPage(pdf, resources, secretPlaces.text);
  addPage(pdf, resources, pageWords(2));
  pdf.setMetaData(engine.Document.META_INFO_TITLE, secretPlaces.title);
  pdf.setMetaData(engine.Document.META_INFO_SUBJECT, secretPlaces.subject);
  pdf
    .outlineIterator()
    .insert({ title: secretPlaces.bookmark, uri: '#page=1', open: true });
  const page = pdf.loadPage(0);
  page.createLink([72, 600, 300, 620], secretPlaces.link);
  const note = page.createAnnotation('Text');
  note.setRect([400, 700, 420, 720]);
  note.setContents(secretPlaces.note);
  note.update();
  attach(pdf, { [secretPlaces.attachment]: 'Directions.\n' });
  return save(pdf);
}

/** What `withMetadata` keeps in each place a PDF keeps metadata. */
export const metadataPlaces = {
  text: 'Plan for the year',
  author: 'Ada Example',
  title: 'Quarterly Plan',
  /** The title in the earlier version the file keeps. */
  earlierTitle: 'First Draft Title',
  subject: 'Budget draft',
  keywords: 'plans, money',
  creator: 'Example Writer 9',
  producer: 'Example Maker 2.1',
  created: 'D:20240303120000Z',
  changed: "D:20240305093000+01'00'",
  /** A detail of the maker's own, under the key `Company`. */
  company: 'Example Company Ltd',
  xmpAuthor: 'Ada X. Example',
  xmpTool: 'Example Layout 4',
  xmpHistory: 'Example History Step',
  attachment: 'budget.csv',
  attachmentText: 'item,cost\nchairs,40\n',
  comment: 'Check these numbers.',
  commentAuthor: 'Bea Reviewer',
  piece: 'ExampleApp',
  pieceData: 'Private app state',
  link: 'https://example.com/plan',
} as const;

/** The XMP packet `withMetadata` keeps. */
export const metadataXmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmp:CreatorTool="${metadataPlaces.xmpTool}" xmp:CreateDate="2024-03-03T12:00:00Z">
<dc:creator><rdf:Seq><rdf:li>${metadataPlaces.xmpAuthor}</rdf:li></rdf:Seq></dc:creator>
<xmpMM:History><rdf:Seq><rdf:li>${metadataPlaces.xmpHistory}</rdf:li></rdf:Seq></xmpMM:History>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * One page with metadata in every place a PDF keeps it: every one of the
 * document's details and one of the maker's own, an XMP packet, an
 * attached file, a comment by someone else, an app's private data on the
 * page, and an earlier version (with another title) kept under the latest.
 * The page also has a link, which isn't metadata. For checking that
 * removing metadata removes all of it, and leaves the rest.
 */
export async function withMetadata(): Promise<Uint8Array> {
  const { engine, pdf, resources } = await start();
  const page = addPage(pdf, resources, metadataPlaces.text);
  const { Document } = engine;
  pdf.setMetaData(Document.META_INFO_TITLE, metadataPlaces.earlierTitle);
  pdf.setMetaData(Document.META_INFO_AUTHOR, metadataPlaces.author);
  pdf.setMetaData(Document.META_INFO_SUBJECT, metadataPlaces.subject);
  pdf.setMetaData(Document.META_INFO_KEYWORDS, metadataPlaces.keywords);
  pdf.setMetaData(Document.META_INFO_CREATOR, metadataPlaces.creator);
  pdf.setMetaData(Document.META_INFO_PRODUCER, metadataPlaces.producer);
  pdf.setMetaData(Document.META_INFO_CREATIONDATE, metadataPlaces.created);
  pdf.setMetaData(Document.META_INFO_MODIFICATIONDATE, metadataPlaces.changed);
  pdf
    .getTrailer()
    .get('Info')
    .put('Company', pdf.newString(metadataPlaces.company));
  const xmp = pdf.addStream(metadataXmp, {
    Type: pdf.newName('Metadata'),
    Subtype: pdf.newName('XML'),
  });
  pdf.getTrailer().get('Root').put('Metadata', xmp);
  const piece = pdf.newDictionary();
  const data = pdf.newDictionary();
  data.put('Private', pdf.newString(metadataPlaces.pieceData));
  piece.put(metadataPlaces.piece, data);
  page.put('PieceInfo', piece);
  const loaded = pdf.loadPage(0);
  loaded.createLink([72, 600, 300, 620], metadataPlaces.link);
  const note = loaded.createAnnotation('Text');
  note.setRect([400, 700, 420, 720]);
  note.setContents(metadataPlaces.comment);
  note.setAuthor(metadataPlaces.commentAuthor);
  note.update();
  attach(pdf, { [metadataPlaces.attachment]: metadataPlaces.attachmentText });
  // The latest version changes the title, so the first is kept under it.
  const first = new engine.PDFDocument(save(pdf));
  first.setMetaData(Document.META_INFO_TITLE, metadataPlaces.title);
  return save(first, { incremental: true });
}
