// SPDX-License-Identifier: GPL-3.0-or-later
// Small real books of each kind the PDF engine opens, made here so the
// tests need no files of their own: EPUB, MOBI, FictionBook, comic book
// zips and tars, and XPS, with ways to make each protected or damaged.
import { crc32, deflateRawSync } from 'node:zlib';

import sharp from 'sharp';

/** A file in a zip: its name and bytes, whether it is compressed, and
 *  whether it says it is encrypted. */
export type ZipFile = {
  name: string;
  data: Buffer | string;
  deflate?: boolean;
  encrypted?: boolean;
};

/** A zip of `files`, in order, as any zip program writes one. */
export function zipOf(files: readonly ZipFile[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.data);
    const packed = file.deflate ? deflateRawSync(data) : data;
    // An encrypted entry starts with the twelve bytes of its scheme's
    // header, as every zip program writes it.
    const stored = file.encrypted
      ? Buffer.concat([Buffer.alloc(12, 0x5a), packed])
      : packed;
    const flags = (file.encrypted ? 1 : 0) | 0x0800;
    const method = file.deflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A tar of `files`, as `tar` writes one. */
export function tarOf(files: readonly { name: string; data: Buffer }[]) {
  const parts: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512);
    header.write(file.name, 0, 100, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${file.data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(header, file.data);
    const pad = (512 - (file.data.length % 512)) % 512;
    parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** A PNG `width` by `height` of one colour. */
export function png(
  width = 40,
  height = 30,
  colour = { r: 200, g: 40, b: 40 },
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: colour },
  })
    .png()
    .toBuffer();
}

/** Words enough for a few pages, so a book's laying out is seen. */
export const LONG_TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(
  600,
);

export type EpubOptions = {
  /** The chapter's body, as XHTML. */
  body?: string;
  /** More files in the book, beside the chapter. */
  extra?: ZipFile[];
  /** A style sheet for the chapter. */
  css?: string;
};

/** An EPUB of one chapter. */
export function epubOf({
  body = `<h1>Chapter One</h1><p>${LONG_TEXT}</p>`,
  extra = [],
  css,
}: EpubOptions = {}): Buffer {
  const style = css ? '<link rel="stylesheet" href="s.css"/>' : '';
  return zipOf([
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      deflate: true,
    },
    {
      name: 'OEBPS/book.opf',
      data: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>A Book</dc:title><dc:identifier id="id">x</dc:identifier></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>${css ? '<item id="s" href="s.css" media-type="text/css"/>' : ''}</manifest><spine><itemref idref="c1"/></spine></package>`,
      deflate: true,
    },
    {
      name: 'OEBPS/c1.xhtml',
      data: `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title>${style}</head><body>${body}</body></html>`,
      deflate: true,
    },
    ...(css ? [{ name: 'OEBPS/s.css', data: css }] : []),
    ...extra,
  ]);
}

/** An encryption.xml that encrypts `file` with `algorithm`. */
export const encryptionXml = (algorithm: string, file = 'OEBPS/c1.xhtml') =>
  `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${file}"/></enc:CipherData></enc:EncryptedData></encryption>`;

export type MobiOptions = {
  /** The book's compression: 1 none, 2 its own, 17480 Huffman coding. */
  compression?: number;
  /** Anything but 0 is encrypted. */
  encryption?: number;
};

/**
 * `bytes` in the MOBI book's own compression, every byte written as it is:
 * those that stand for themselves alone, the rest each behind a 1, which
 * says one byte follows as it is.
 */
function palmCompressed(bytes: Buffer): Buffer {
  const out: number[] = [];
  for (const byte of bytes) {
    if (byte === 0 || (byte >= 0x09 && byte <= 0x7f)) out.push(byte);
    else out.push(1, byte);
  }
  return Buffer.from(out);
}

/** A MOBI book of `html` as a Palm database, its text uncompressed, or in
 *  the book's own compression when that is asked for. */
export function mobiOf(
  html: string,
  { compression = 1, encryption = 0 }: MobiOptions = {},
): Buffer {
  const text = Buffer.from(html, 'utf8');
  const records: Buffer[] = [];
  for (let at = 0; at < text.length; at += 4096) {
    const record = text.subarray(at, at + 4096);
    records.push(compression === 2 ? palmCompressed(record) : record);
  }
  // Record 0: the book's own header, then the MOBI one.
  const first = Buffer.alloc(16 + 232);
  first.writeUInt16BE(compression, 0);
  first.writeUInt32BE(text.length, 4);
  first.writeUInt16BE(records.length, 8);
  first.writeUInt16BE(4096, 10);
  first.writeUInt16BE(encryption, 12);
  first.write('MOBI', 16);
  first.writeUInt32BE(232, 20);
  first.writeUInt32BE(2, 24);
  first.writeUInt32BE(65001, 28);
  first.writeUInt32BE(0xffffffff, 16 + 0x5c);
  const all = [first, ...records];
  const head = Buffer.alloc(78 + 8 * all.length + 2);
  head.write('A Book', 0);
  head.write('BOOKMOBI', 60);
  head.writeUInt16BE(all.length, 76);
  let offset = head.length;
  all.forEach((record, index) => {
    head.writeUInt32BE(offset, 78 + 8 * index);
    head.writeUInt32BE(index * 2, 78 + 8 * index + 4);
    offset += record.length;
  });
  return Buffer.concat([head, ...all]);
}

/** A FictionBook of one section, with `picture` in it if given. */
export function fb2Of(picture?: Buffer): Buffer {
  const image = picture ? '<image l:href="#pic"/>' : '';
  const binary = picture
    ? `<binary id="pic" content-type="image/png">${picture.toString('base64')}</binary>`
    : '';
  return Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><book-title>A Book</book-title></title-info></description><body><section><title><p>One</p></title><p>${LONG_TEXT}</p>${image}</section></body>${binary}</FictionBook>`,
  );
}

/** An XPS document of one page, in the first form or the open one. */
export function xpsOf(open = false): Buffer {
  const ns = open
    ? 'http://schemas.openxps.org/oxps/v1.0'
    : 'http://schemas.microsoft.com/xps/2005/06';
  const rel = open
    ? 'http://schemas.openxps.org/oxps/v1.0/fixedrepresentation'
    : 'http://schemas.microsoft.com/xps/2005/06/fixedrepresentation';
  return zipOf([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/><Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="R1" Type="${rel}" Target="/Seq.fdseq"/></Relationships>`,
    },
    {
      name: 'Seq.fdseq',
      data: `<FixedDocumentSequence xmlns="${ns}"><DocumentReference Source="/Doc.fdoc"/></FixedDocumentSequence>`,
    },
    {
      name: 'Doc.fdoc',
      data: `<FixedDocument xmlns="${ns}"><PageContent Source="/1.fpage"/></FixedDocument>`,
    },
    {
      name: '1.fpage',
      data: `<FixedPage xmlns="${ns}" Width="816" Height="1056" xml:lang="en"><Path Data="M 100,100 L 300,100 L 300,300 Z" Fill="#FF0000"/></FixedPage>`,
    },
  ]);
}

/** The start of a compound file, which rights management wraps an XPS
 *  in, and some of what follows. */
export const compoundFile = () =>
  Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.alloc(504),
  ]);
