// SPDX-License-Identifier: GPL-3.0-or-later
// The Settings probe's reading of an older macOS from Apple's installer,
// and its static mode over the files taken. Every layer of the installer
// (the xar package, the disk image, its HFS+ volume, the zip, the pbzx
// pieces and the Apple Archive in them) is built here, small, in the
// shapes Apple's have, and served by a fake of the network: no Apple file
// is used and nothing is fetched.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  deflateRawSync,
  deflateSync,
  gzipSync,
  inflateRawSync,
  inflateSync,
} from 'node:zlib';

import {
  appleUrl,
  catalogInstallers,
  checkMarkdown,
  compareVersions,
  extractArchive,
  fetchInstaller,
  findInstaller,
  hfsFiles,
  linkedCopies,
  parseDist,
  pbzxChunks,
  pickInstaller,
  probeStatic,
  rangeSource,
  safeArchivePath,
  staticCacheKey,
  STATIC_VERSION,
  summaryMarkdown,
  udifPartitions,
  wantedFile,
  wantedFolder,
  xarFile,
  yaaHeader,
  zipDirectory,
  zipEntries,
} from '../../../tools/settings-probe.mjs';

const CDN = 'https://swcdn.apple.com/content/downloads/09/46';
const DIST = 'https://swdist.apple.com/content/downloads/09/46';
const EXTENSIONS = 'System/Library/ExtensionKit/Extensions';

const xml = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${body}</plist>
`;

const u16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value);
  return b;
};
const u64be = (value: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(value));
  return b;
};

// ---------------------------------------------------------------------------
// Builders, innermost first.

interface ArchiveEntry {
  type: string;
  path: string;
  data?: Buffer;
  xattr?: Buffer;
}

/** An Apple Archive of `entries`, with a timestamp, a mode and extended
 *  attributes beside the fields that matter, as Apple's have. */
function appleArchive(entries: ArchiveEntry[]): Buffer {
  return Buffer.concat(
    entries.map(({ type, path: place, data, xattr }) => {
      const fields = [
        Buffer.from(`TYP1${type}`, 'latin1'),
        Buffer.concat([
          Buffer.from('PATP', 'latin1'),
          u16(Buffer.byteLength(place)),
          Buffer.from(place),
        ]),
        Buffer.concat([Buffer.from('MOD2', 'latin1'), u16(0o644)]),
        Buffer.concat([Buffer.from('MTMT', 'latin1'), Buffer.alloc(12)]),
        ...(xattr
          ? [Buffer.concat([Buffer.from('XATA', 'latin1'), u16(xattr.length)])]
          : []),
        ...(data
          ? [Buffer.concat([Buffer.from('DATA', 'latin1'), u16(data.length)])]
          : []),
      ];
      const body = Buffer.concat(fields);
      return Buffer.concat([
        Buffer.from('YAA1', 'latin1'),
        u16(6 + body.length),
        body,
        xattr ?? Buffer.alloc(0),
        data ?? Buffer.alloc(0),
      ]);
    }),
  );
}

/** A stand-in for xz: its magic, then the bytes deflated, as xz's are
 *  compressed. */
const XZ_MAGIC = Buffer.from('fd377a585a00', 'hex');
const fakeUnxz = async (bytes: Buffer, size: number) => {
  const out = inflateRawSync(bytes.subarray(XZ_MAGIC.length));
  assert.equal(out.length, size);
  return out;
};

/** A pbzx stream of `data` in chunks of `size`: each "xz" where that is
 *  shorter, else stored, as Apple's are. */
function pbzx(data: Buffer, size = 256): Buffer {
  const parts: Buffer[] = [Buffer.from('pbzx', 'latin1'), u64be(size)];
  for (let at = 0; at < data.length; at += size) {
    const chunk = data.subarray(at, at + size);
    const packed = Buffer.concat([XZ_MAGIC, deflateRawSync(chunk)]);
    const stored = packed.length >= chunk.length;
    parts.push(
      u64be(chunk.length),
      u64be(stored ? chunk.length : packed.length),
      stored ? chunk : packed,
    );
  }
  return Buffer.concat(parts);
}

interface ZipItem {
  name: string;
  data: Buffer;
  deflate?: boolean;
}

/** A zip of `items`, with a zip64 end so its offsets are read from there. */
function zip(items: ZipItem[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data, deflate } of items) {
    const packed = deflate ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.write('PK\x03\x04', 0, 'latin1');
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);
    // Each central record gives its offset in a zip64 field.
    const extra = Buffer.alloc(12);
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(offset), 4);
    const central = Buffer.alloc(46);
    central.write('PK\x01\x02', 0, 'latin1');
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(0xffffffff, 42);
    centrals.push(central, nameBytes, extra);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end64 = Buffer.alloc(56);
  end64.write('PK\x06\x06', 0, 'latin1');
  end64.writeBigUInt64LE(BigInt(directory.length), 40);
  end64.writeBigUInt64LE(BigInt(offset), 48);
  const locator = Buffer.alloc(20);
  locator.write('PK\x06\x07', 0, 'latin1');
  locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([...locals, directory, end64, locator, end]);
}

const BLOCK = 4096;
const NODE = 4096;

/** A catalog record's key: its parent folder and its name. */
function catalogKey(parent: number, name: string): Buffer {
  const nameBytes = Buffer.from(name, 'utf16le').swap16();
  const key = Buffer.alloc(8);
  key.writeUInt16BE(6 + nameBytes.length, 0);
  key.writeUInt32BE(parent, 2);
  key.writeUInt16BE(name.length, 6);
  return Buffer.concat([key, nameBytes]);
}

/** An HFS+ catalog of one leaf: `folders` by id, and files with their
 *  data fork's length and first extent. */
function catalog(
  folders: { id: number; parent: number; name: string }[],
  files: { parent: number; name: string; length: number; block: number }[],
): Buffer {
  const records: Buffer[] = [];
  for (const { id, parent, name } of folders) {
    const record = Buffer.alloc(88);
    record.writeUInt16BE(1, 0);
    record.writeUInt32BE(id, 8);
    records.push(Buffer.concat([catalogKey(parent, name), record]));
  }
  for (const { parent, name, length, block } of files) {
    const record = Buffer.alloc(248);
    record.writeUInt16BE(2, 0);
    record.writeBigUInt64BE(BigInt(length), 88);
    record.writeUInt32BE(block, 88 + 16);
    record.writeUInt32BE(Math.ceil(length / BLOCK), 88 + 20);
    records.push(Buffer.concat([catalogKey(parent, name), record]));
  }
  const header = Buffer.alloc(NODE);
  header.writeInt8(1, 8);
  header.writeUInt32BE(1, 14 + 10);
  header.writeUInt16BE(NODE, 14 + 18);
  const leaf = Buffer.alloc(NODE);
  leaf.writeInt8(-1, 8);
  leaf.writeUInt8(1, 9);
  leaf.writeUInt16BE(records.length, 10);
  let at = 14;
  records.forEach((record, index) => {
    record.copy(leaf, at);
    leaf.writeUInt16BE(at, NODE - 2 * (index + 1));
    at += record.length;
  });
  return Buffer.concat([header, leaf]);
}

/** An HFS+ volume holding `zipBytes` where an installer keeps its update
 *  archive, beside a smaller zip that isn't it. */
function volume(zipBytes: Buffer): Buffer {
  const zipBlock = 4;
  const name = `${'ab'.repeat(20)}.zip`;
  const cat = catalog(
    [
      { id: 2, parent: 1, name: 'Shared Support' },
      { id: 16, parent: 2, name: 'com_apple_MobileAsset_MacSoftwareUpdate' },
    ],
    [
      { parent: 16, name, length: zipBytes.length, block: zipBlock },
      { parent: 2, name: 'InstallInfo.plist', length: 10, block: 3 },
    ],
  );
  const disk = Buffer.alloc(
    (zipBlock + Math.ceil(zipBytes.length / BLOCK)) * BLOCK,
  );
  const header = Buffer.alloc(512);
  header.write('H+', 0, 'latin1');
  header.writeUInt32BE(BLOCK, 40);
  header.writeBigUInt64BE(BigInt(cat.length), 272);
  header.writeUInt32BE(1, 272 + 16);
  header.writeUInt32BE(cat.length / BLOCK, 272 + 20);
  header.copy(disk, 1024);
  cat.copy(disk, BLOCK);
  zipBytes.copy(disk, zipBlock * BLOCK);
  return disk;
}

/** A UDIF block list for a partition of `sectors` at `first`, its blocks
 *  of `kinds`, each `per` sectors, stored from `at` in the image. */
function mish(
  first: number,
  sectors: number,
  kinds: number[],
  per: number,
  at: number,
): Buffer {
  const data = Buffer.alloc(204 + (kinds.length + 1) * 40);
  data.write('mish', 0, 'latin1');
  data.writeBigUInt64BE(BigInt(first), 8);
  data.writeBigUInt64BE(BigInt(sectors), 16);
  data.writeUInt32BE(kinds.length + 1, 200);
  kinds.forEach((kind, index) => {
    const base = 204 + index * 40;
    data.writeUInt32BE(kind, base);
    data.writeBigUInt64BE(BigInt(index * per), base + 8);
    data.writeBigUInt64BE(
      BigInt(Math.min(per, sectors - index * per)),
      base + 16,
    );
    data.writeBigUInt64BE(BigInt(at + index * per * 512), base + 24);
  });
  data.writeUInt32BE(0xffffffff, 204 + kinds.length * 40);
  return data;
}

const blkxPlist = (parts: { name: string; data: Buffer }[]) =>
  xml(
    `<dict><key>resource-fork</key><dict><key>blkx</key><array>${parts
      .map(
        ({ name, data }) =>
          `<dict><key>Name</key><string>${name}</string><key>Data</key><data>\n${data.toString('base64')}\n</data></dict>`,
      )
      .join('')}</array></dict></dict>`,
  );

/** A UDIF image of a disk whose second partition is `disk`: a sector of
 *  zeros first, then the volume stored as it is in two blocks. */
function udif(disk: Buffer): Buffer {
  const sectors = disk.length / 512;
  const half = Math.ceil(sectors / 2);
  const plist = Buffer.from(
    blkxPlist([
      {
        name: 'Protective Master Boot Record (MBR : 0)',
        data: mish(0, 1, [0], 1, 0),
      },
      {
        name: 'disk image (Apple_HFS : 1)',
        data: mish(1, sectors, [1, 1], half, 0),
      },
    ]),
  );
  const koly = Buffer.alloc(512);
  koly.write('koly', 0, 'latin1');
  koly.writeBigUInt64BE(0n, 24);
  koly.writeBigUInt64BE(BigInt(disk.length), 32);
  koly.writeBigUInt64BE(BigInt(disk.length), 216);
  koly.writeBigUInt64BE(BigInt(plist.length), 224);
  return Buffer.concat([disk, plist, koly]);
}

/** A xar package holding `dmg` as SharedSupport.dmg, stored as it is,
 *  with an extended attribute that has an offset of its own. */
function xar(dmg: Buffer, encoding = 'application/octet-stream'): Buffer {
  const checksum = Buffer.alloc(20);
  const toc = `<?xml version="1.0" encoding="UTF-8"?><xar><toc><checksum style="sha1"><offset>0</offset><size>20</size></checksum><file id="2"><data><length>3</length><offset>20</offset><size>3</size><encoding style="application/octet-stream"></encoding></data><name>Payload</name></file><file id="5"><data><length>${dmg.length}</length><encoding style="${encoding}"></encoding><offset>23</offset><size>${dmg.length}</size></data><ea id="0"><length>32</length><offset>99</offset><size>32</size><name>com.apple.FinderInfo</name></ea><type>file</type><name>SharedSupport.dmg</name></file></toc></xar>`;
  const packed = deflateSync(Buffer.from(toc));
  const header = Buffer.alloc(28);
  header.write('xar!', 0, 'latin1');
  header.writeUInt16BE(28, 4);
  header.writeUInt16BE(1, 6);
  header.writeBigUInt64BE(BigInt(packed.length), 8);
  header.writeBigUInt64BE(BigInt(toc.length), 16);
  return Buffer.concat([header, packed, checksum, Buffer.from('abc'), dmg]);
}

/** A fake of fetch that serves `files` by URL, whole or by range. */
function fakeFetch(files: Map<string, Buffer | string>) {
  const asked: string[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(input);
    asked.push(href);
    const body = files.get(href);
    if (body === undefined) return new Response('no', { status: 404 });
    const bytes = Buffer.from(body);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '');
    if (!range) return new Response(bytes, { status: 200 });
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), bytes.length - 1);
    return new Response(bytes.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

// ---------------------------------------------------------------------------
// A macOS 13 shaped system, as the archive holds it.

const INFO = (id: string, name: string) =>
  Buffer.from(
    xml(
      `<dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleDisplayName</key><string>${name}</string>` +
        '<key>EXAppExtensionAttributes</key><dict><key>EXExtensionPointIdentifier</key><string>com.apple.Settings.extension.ui</string></dict>' +
        '<key>SettingsExtensionAttributes</key><dict><key>allowsXAppleSystemPreferencesURLScheme</key><true/></dict></dict>',
    ),
  );

const TERMS = (key: string, title: string) =>
  Buffer.from(
    xml(
      `<dict><key>${key}</key><dict><key>localizableStrings</key><array><dict><key>title</key><string>${title}</string></dict></array></dict></dict>`,
    ),
  );

const VERSION_13 = Buffer.from(
  xml(
    '<dict><key>ProductName</key><string>macOS</string><key>ProductVersion</key><string>13.7.8</string><key>ProductBuildVersion</key><string>22H730</string></dict>',
  ),
);

const NETWORK = 'com.apple.Network-Settings.extension';
const SAVER = 'com.apple.ScreenSaver-Settings.extension';

/** The system's entries, split over two pieces as Apple's are. */
const PIECES: ArchiveEntry[][] = [
  [
    { type: 'D', path: '' },
    { type: 'D', path: 'System' },
    {
      type: 'F',
      path: 'System/Library/CoreServices/SystemVersion.plist',
      data: VERSION_13,
    },
    { type: 'D', path: `${EXTENSIONS}/Network.appex/Contents` },
    {
      type: 'F',
      path: `${EXTENSIONS}/Network.appex/Contents/Info.plist`,
      data: INFO(NETWORK, 'Network'),
      xattr: Buffer.from('xattr bytes'),
    },
    {
      type: 'F',
      path: `${EXTENSIONS}/Network.appex/Contents/MacOS/Network`,
      data: Buffer.alloc(300, 7),
    },
    {
      type: 'D',
      path: `${EXTENSIONS}/Network.appex/Contents/Resources/de.lproj`,
    },
  ],
  [
    {
      type: 'F',
      path: `${EXTENSIONS}/Network.appex/Contents/Resources/en.lproj/Network.searchTerms`,
      data: TERMS('Proxies', 'Proxies'),
    },
    {
      type: 'F',
      path: `${EXTENSIONS}/Network.appex/Contents/Resources/de.lproj/Network.searchTerms`,
      data: TERMS('Proxies', 'Proxys'),
    },
    {
      type: 'F',
      path: `${EXTENSIONS}/Network.appex/Contents/Resources/de.lproj/Localizable.strings`,
      data: Buffer.from('"a" = "b";'),
    },
    {
      type: 'F',
      path: `${EXTENSIONS}/ScreenSaver.appex/Contents/Info.plist`,
      data: INFO(SAVER, 'Screen Saver'),
    },
    {
      type: 'F',
      path: `${EXTENSIONS}/ScreenSaver.appex/Contents/Resources/en.lproj/Localizable.strings`,
      data: Buffer.from('"HotCorners" = "Hot Corners…";\n'),
    },
    // A file the probe doesn't read, the same as two it does.
    {
      type: 'F',
      path: 'System/Library/Shared/Same.strings',
      data: Buffer.from('"Same" = "Same";'),
    },
    // A link where a file the probe reads would be: counted, not followed.
    {
      type: 'L',
      path: `${EXTENSIONS}/ScreenSaver.appex/Contents/Resources/en.lproj/Linked.strings`,
    },
    // Paths that try to leave the folder written into.
    {
      type: 'F',
      path: `../${EXTENSIONS}/Evil.appex/Contents/Info.plist`,
      data: Buffer.from('x'),
    },
    {
      type: 'F',
      path: `/${EXTENSIONS}/Evil.appex/Contents/Info.plist`,
      data: Buffer.from('x'),
    },
  ],
];

/** Apple's list of files left out as the same as others: two the probe
 *  reads are the same as one it doesn't, and one is the same as a file it
 *  reads; a path that leaves the folder and one it doesn't read are
 *  passed over. */
const LINKS = [
  '=System/Library/Shared/Same.strings',
  `+${EXTENSIONS}/Network.appex/Contents/Resources/SupportLinks.strings`,
  `+${EXTENSIONS}/ScreenSaver.appex/Contents/Resources/en.lproj/Same.strings`,
  `+../${EXTENSIONS}/Evil.appex/Contents/Resources/Evil.strings`,
  '+System/Library/Shared/Other.strings',
  `=${EXTENSIONS}/Network.appex/Contents/Resources/en.lproj/Network.searchTerms`,
  `+${EXTENSIONS}/Network.appex/Contents/Resources/en_GB.lproj/Network.searchTerms`,
  '',
].join('\n');

const PRODUCT_FOLDER = '093-22004-A_QNZEDC334I/abcdef';
const PKG = `${CDN}/${PRODUCT_FOLDER}/InstallAssistant.pkg`;

/** An installer of the system above, the catalog listing it beside one of
 *  14 and one of 12, and a non-Apple URL that must be passed over. */
function installerFiles(): Map<string, Buffer | string> {
  const archive = zip([
    {
      name: 'AssetData/payloadv2/payload.000',
      data: pbzx(appleArchive(PIECES[0])),
    },
    {
      name: 'AssetData/payloadv2/payload.001',
      data: pbzx(appleArchive(PIECES[1])),
      deflate: true,
    },
    { name: 'AssetData/payloadv2/payload.000.ecc', data: Buffer.from('ecc') },
    {
      name: 'AssetData/payloadv2/links.txt',
      data: Buffer.from(LINKS),
      deflate: true,
    },
  ]);
  const pkg = xar(udif(volume(archive)));
  const strings = (urls: string[]) =>
    urls.map((url) => `<string>${url}</string>`).join('\n');
  const catalogText = xml(
    `<dict><key>Products</key><dict>${strings([
      PKG,
      `${DIST}/${PRODUCT_FOLDER}/093-22004.English.dist`,
      `${CDN}/140-88558-A_X/f/InstallAssistant.pkg`,
      `${DIST}/140-88558-A_X/f/140-88558.English.dist`,
      `${CDN}/052-60131-A_Y/g/InstallAssistant.pkg`,
      `${DIST}/052-60131-A_Y/g/052-60131.English.dist`,
      'https://example.com/content/downloads/1/2/111-11111-A/h/InstallAssistant.pkg',
      'https://example.com/content/downloads/1/2/111-11111-A/h/111-11111.English.dist',
    ])}</dict></dict>`,
  );
  const dist = (version: string, build: string) =>
    `<dict><key>VERSION</key><string>${version}</string><key>BUILD</key><string>${build}</string></dict>`;
  return new Map<string, Buffer | string>([
    [
      'https://swscan.apple.com/content/catalogs/others/index-15-14-13-12-10.16-10.15-10.14-10.13-10.12-10.11-10.10-10.9-mountainlion-lion-snowleopard-leopard.merged-1.sucatalog.gz',
      // Gzipped, as Apple serves it.
      gzipSync(Buffer.from(catalogText)),
    ],
    [
      `${DIST}/${PRODUCT_FOLDER}/093-22004.English.dist`,
      dist('13.7.8', '22H730'),
    ],
    [
      `${DIST}/140-88558-A_X/f/140-88558.English.dist`,
      dist('14.8.9', '23J631'),
    ],
    [
      `${DIST}/052-60131-A_Y/g/052-60131.English.dist`,
      dist('12.7.4', '21H1123'),
    ],
    [PKG, pkg],
  ]);
}

// ---------------------------------------------------------------------------

describe('which installer is read', () => {
  test('only Apple’s https hosts are read from', () => {
    assert.ok(appleUrl(PKG));
    assert.equal(appleUrl('http://swcdn.apple.com/x'), null);
    assert.equal(appleUrl('https://swcdn.apple.com.example.com/x'), null);
    assert.equal(appleUrl('https://example.com/x'), null);
    assert.equal(appleUrl('not a url'), null);
  });

  test('the catalog’s installers are found with their descriptions', () => {
    const found = catalogInstallers(
      `<string>${PKG}</string><string>${DIST}/${PRODUCT_FOLDER}/093-22004.English.dist</string>` +
        // A package with no description beside it is passed over.
        `<string>${CDN}/222-22222-A_Z/q/InstallAssistant.pkg</string>`,
    );
    assert.deepEqual(found, [
      {
        product: '093-22004',
        url: PKG,
        dist: `${DIST}/${PRODUCT_FOLDER}/093-22004.English.dist`,
      },
    ]);
  });

  test('a description gives its version and build, or nothing', () => {
    assert.deepEqual(
      parseDist(
        '<key>VERSION</key>\n<string>13.7.8</string><key>BUILD</key><string>22H730</string>',
      ),
      { version: '13.7.8', build: '22H730' },
    );
    assert.equal(parseDist('<key>VERSION</key><string>13.7.8</string>'), null);
    assert.equal(
      parseDist(
        '<key>VERSION</key><string>13; rm -rf</string><key>BUILD</key><string>22H730</string>',
      ),
      null,
    );
  });

  test('the newest of a major version is chosen, for every Mac', () => {
    assert.ok(compareVersions('13.10', '13.7.8') > 0);
    assert.equal(compareVersions('13.7', '13.7.0'), 0);
    const each = (version: string, build: string) => ({ version, build });
    assert.deepEqual(
      pickInstaller(
        [
          each('13.7.6', '22H625'),
          each('13.7.8', '22H730'),
          each('14.8.9', '23J631'),
          each('13.7.8', '22H7300'),
        ],
        13,
      ),
      each('13.7.8', '22H730'),
    );
    assert.equal(pickInstaller([each('14.8.9', '23J631')], 13), null);
  });

  test('what is taken is cached by the major version and the build', () => {
    assert.equal(
      staticCacheKey({ major: 13, build: '22H730' }),
      `settings-static-13-22H730-v${STATIC_VERSION}`,
    );
    assert.notEqual(
      staticCacheKey({ major: 14, build: '23J631' }),
      staticCacheKey({ major: 14, build: '23J632' }),
    );
    assert.throws(() => staticCacheKey({ major: 13, build: '../x' }));
    assert.throws(() => staticCacheKey({ major: 13, build: '' }));
    assert.throws(() => staticCacheKey({ major: 1.5, build: '22H730' }));
  });

  test('the newest installer of 13 and 14 is found in the catalog', async () => {
    const { fetchImpl, asked } = fakeFetch(installerFiles());
    const found = await findInstaller(13, { fetchImpl });
    assert.deepEqual(found, {
      major: 13,
      product: '093-22004',
      url: PKG,
      dist: `${DIST}/${PRODUCT_FOLDER}/093-22004.English.dist`,
      version: '13.7.8',
      build: '22H730',
      key: `settings-static-13-22H730-v${STATIC_VERSION}`,
    });
    assert.ok(!asked.some((url) => url.includes('example.com')));
    assert.equal((await findInstaller(14, { fetchImpl }))?.build, '23J631');
    assert.equal(await findInstaller(11, { fetchImpl }), null);
  });
});

describe('ranges read from Apple', () => {
  test('are asked for again where the answer isn’t the range, then refused', async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      // The whole file, where a range was asked for.
      return new Response('whole file', { status: 200 });
    }) as typeof fetch;
    const read = rangeSource(PKG, { fetchImpl: flaky, pause: async () => {} });
    await assert.rejects(read(0, 4), /200/);
    assert.equal(calls, 4);
  });

  test('are read where the answer is right, and never off Apple’s hosts', async () => {
    const { fetchImpl } = fakeFetch(new Map([[PKG, 'abcdefgh']]));
    const read = rangeSource(PKG, { fetchImpl });
    assert.equal((await read(2, 3)).toString(), 'cde');
    await assert.rejects(read(6, 4), /cut short|range/);
    assert.throws(() => rangeSource('https://example.com/x.pkg'));
  });
});

describe('each layer of the installer', () => {
  test('the xar package gives its stored file, not its attribute’s offset', () => {
    const dmg = Buffer.from('disk image');
    const pkg = xar(dmg);
    const found = xarFile(pkg, 'SharedSupport.dmg', (b: Buffer) =>
      inflateSync(b),
    );
    const { offset = 0, length = 0 } = found;
    assert.equal(
      pkg.subarray(offset, offset + length).toString(),
      'disk image',
    );
    // A header alone asks for the rest of the table of contents.
    assert.ok(
      xarFile(pkg.subarray(0, 28), 'SharedSupport.dmg', () => Buffer.alloc(0))
        .need,
    );
    assert.throws(
      () =>
        xarFile(
          xar(dmg, 'application/x-gzip'),
          'SharedSupport.dmg',
          (b: Buffer) => inflateSync(b),
        ),
      /compressed/,
    );
    assert.throws(
      () =>
        xarFile(Buffer.alloc(64), 'SharedSupport.dmg', () => Buffer.alloc(0)),
      /not a xar/,
    );
  });

  test('a disk image with compressed blocks is refused', () => {
    // 0x80000005 is zlib.
    const plist = blkxPlist([
      {
        name: 'disk image (Apple_HFS : 1)',
        data: mish(0, 8, [0x80000005], 8, 0),
      },
    ]);
    assert.throws(() => udifPartitions(plist), /compressed/);
    const parts = udifPartitions(
      blkxPlist([
        {
          name: 'disk image (Apple_HFS : 1)',
          data: mish(4, 8, [1, 2], 4, 512),
        },
      ]),
    );
    assert.deepEqual(parts, [
      {
        name: 'disk image (Apple_HFS : 1)',
        start: 2048,
        runs: [
          { start: 2048, length: 2048, at: 512 },
          { start: 4096, length: 2048, at: null },
        ],
      },
    ]);
  });

  test('the volume’s catalog gives each file’s path, and refuses a loop', () => {
    const cat = catalog(
      [{ id: 2, parent: 1, name: 'Shared Support' }],
      [{ parent: 2, name: 'a.zip', length: 5000, block: 9 }],
    );
    assert.deepEqual(hfsFiles(cat), [
      {
        path: 'Shared Support/a.zip',
        data: { length: 5000, extents: [{ block: 9, count: 2 }] },
      },
    ]);
    const looping = Buffer.from(cat);
    looping.writeUInt32BE(1, NODE); // the leaf's next leaf is itself
    assert.throws(() => hfsFiles(looping), /loops/);
  });

  test('the zip’s entries are read through its zip64 end', () => {
    const bytes = zip([
      { name: 'a', data: Buffer.from('first') },
      { name: 'b', data: Buffer.from('second'), deflate: true },
    ]);
    const { offset, size } = zipDirectory(bytes, bytes.length);
    const entries = zipEntries(bytes.subarray(offset, offset + size));
    assert.deepEqual(
      entries.map(({ name, method, local }) => ({ name, method, local })),
      [
        { name: 'a', method: 0, local: 0 },
        { name: 'b', method: 8, local: 36 },
      ],
    );
    assert.throws(() => zipDirectory(Buffer.alloc(100), 100), /not a zip/);
  });

  test('a pbzx stream gives its chunks, stored or xz', async () => {
    const data = Buffer.concat([
      Buffer.from('0123456789'.repeat(60)),
      // Bytes that don't compress, so a chunk is stored.
      Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 151 + 7) % 256)),
    ]);
    const stream = pbzx(data);
    let unxzed = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of pbzxChunks(
      [stream],
      (bytes: Buffer, size: number) => {
        unxzed += 1;
        return fakeUnxz(bytes, size);
      },
    )) {
      chunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(chunks), data);
    assert.ok(unxzed > 0 && unxzed < chunks.length);
    const unknown = Buffer.concat([
      Buffer.from('pbzx', 'latin1'),
      u64be(64),
      u64be(8),
      u64be(4),
      Buffer.from('abcd'),
    ]);
    await assert.rejects(async () => {
      for await (const _ of pbzxChunks([unknown], fakeUnxz)) void _;
    }, /unknown kind/);
    await assert.rejects(async () => {
      for await (const _ of pbzxChunks([Buffer.from('nope')], fakeUnxz)) void _;
    }, /not a pbzx/);
  });

  test('an archive header gives its type, path and blobs in order', () => {
    const [entry] = [
      appleArchive([
        {
          type: 'F',
          path: 'a/b',
          data: Buffer.from('xyz'),
          xattr: Buffer.from('q'),
        },
      ]),
    ];
    const size = entry.readUInt16LE(4);
    assert.deepEqual(yaaHeader(entry.subarray(0, size)), {
      type: 'F',
      path: 'a/b',
      blobs: [
        { key: 'XAT', length: 1 },
        { key: 'DAT', length: 3 },
      ],
    });
    const odd = Buffer.concat([
      Buffer.from('YAA1', 'latin1'),
      u16(10),
      Buffer.from('ABCZ'),
    ]);
    assert.throws(() => yaaHeader(odd), /unknown type/);
  });
});

describe('what is taken from the system', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-static-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('only the files the probe reads, and only inside the folder', async () => {
    assert.ok(wantedFile(`${EXTENSIONS}/A.appex/Contents/Info.plist`));
    assert.ok(
      wantedFile(`${EXTENSIONS}/A.appex/Contents/Resources/InfoPlist.loctable`),
    );
    assert.ok(
      wantedFile(`${EXTENSIONS}/A.appex/Contents/Resources/en.lproj/X.strings`),
    );
    assert.ok(
      wantedFile(
        `${EXTENSIONS}/A.appex/Contents/Resources/fr.lproj/X.searchTerms`,
      ),
    );
    assert.ok(
      wantedFile(
        'System/Library/PreferencePanes/B.prefPane/Contents/Info.plist',
      ),
    );
    assert.ok(
      !wantedFile(
        `${EXTENSIONS}/A.appex/Contents/Resources/fr.lproj/X.strings`,
      ),
    );
    // System Settings' own folder of panes, where macOS 13 keeps Siri &
    // Spotlight's.
    const plugIns =
      'System/Library/PrivateFrameworks/Settings.framework/PlugIns';
    assert.ok(wantedFile(`${plugIns}/Siri.appex/Contents/Info.plist`));
    assert.ok(
      wantedFile(
        `${plugIns}/Siri.appex/Contents/Resources/en.lproj/Siri.searchTerms`,
      ),
    );
    assert.ok(wantedFolder(`${plugIns}/Siri.appex/Contents/Resources`));
    assert.ok(
      !wantedFile(
        'System/Library/PrivateFrameworks/Other.framework/PlugIns/A.appex/Contents/Info.plist',
      ),
    );
    assert.ok(!wantedFile(`${plugIns}/Siri.appex/Contents/MacOS/Siri`));
    assert.ok(!wantedFile(`${EXTENSIONS}/A.appex/Contents/MacOS/A`));
    assert.ok(!wantedFile('System/Library/Other/A.appex/Contents/Info.plist'));
    assert.ok(
      wantedFolder(`${EXTENSIONS}/A.appex/Contents/Resources/fr.lproj`),
    );
    assert.equal(safeArchivePath('./a/b'), 'a/b');
    for (const bad of ['', '/a', 'a/../b', '../a', 'a//b', 'a/./b', 'a\nb']) {
      assert.equal(safeArchivePath(bad), null, bad);
    }

    const counts = await extractArchive(
      [appleArchive([...PIECES[0], ...PIECES[1]])],
      path.join(root, 'out'),
    );
    assert.deepEqual(counts, { entries: 16, files: 6, folders: 2, links: 1 });
    const out = path.join(root, 'out');
    assert.ok(
      existsSync(
        path.join(out, `${EXTENSIONS}/Network.appex/Contents/Info.plist`),
      ),
    );
    assert.ok(
      !existsSync(path.join(out, `${EXTENSIONS}/Network.appex/Contents/MacOS`)),
    );
    assert.ok(
      !existsSync(
        path.join(
          out,
          `${EXTENSIONS}/Network.appex/Contents/Resources/de.lproj/Localizable.strings`,
        ),
      ),
    );
    // The German folder is made, so its language is counted.
    assert.ok(
      existsSync(
        path.join(
          out,
          `${EXTENSIONS}/Network.appex/Contents/Resources/de.lproj`,
        ),
      ),
    );
    // Nothing was written outside it, by `..` or otherwise.
    assert.ok(!existsSync(path.join(root, 'System')));
    assert.deepEqual(readdirSync(root), ['out']);
  });

  test('files left out as the same as others are copied from them', async () => {
    const copies = linkedCopies(LINKS);
    assert.deepEqual(
      [...copies.keys()],
      [
        'System/Library/Shared/Same.strings',
        `${EXTENSIONS}/Network.appex/Contents/Resources/en.lproj/Network.searchTerms`,
      ],
    );
    assert.equal(copies.get('System/Library/Shared/Same.strings')?.length, 2);
    const counts = await extractArchive(
      [appleArchive(PIECES[1])],
      path.join(root, 'out'),
      undefined,
      copies,
    );
    // Four the probe reads, and three copies.
    assert.equal(counts.files, 7);
    // The copies' cost counts against the budget too.
    await assert.rejects(
      extractArchive(
        [appleArchive(PIECES[1])],
        path.join(root, 'again'),
        { left: 300 },
        copies,
      ),
      /more to write/,
    );
  });

  test('more than the budget is refused', async () => {
    await assert.rejects(
      extractArchive([appleArchive(PIECES[0])], path.join(root, 'out'), {
        left: 10,
      }),
      /more to write/,
    );
  });

  test('a file is never written over, nor through a link', async () => {
    const twice = appleArchive([PIECES[0][2], PIECES[0][2]]);
    await assert.rejects(
      extractArchive([twice], path.join(root, 'out')),
      /EEXIST/,
    );
  });
});

describe('an installer read end to end, and probed', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-static-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('takes the files by range and probes them as a Mac’s', async () => {
    const files = installerFiles();
    const { fetchImpl } = fakeFetch(files);
    const found = await findInstaller(13, { fetchImpl });
    assert.ok(found);
    const to = path.join(root, 'static-13');
    const lines: string[] = [];
    const taken = await fetchInstaller(found, to, {
      fetchImpl,
      decompress: fakeUnxz,
      log: (line: string) => lines.push(line),
    });
    assert.equal(taken.build, '22H730');
    // Six from the archive, and three copies of the same.
    assert.equal(taken.files, 9);
    assert.equal(
      readFileSync(
        path.join(
          to,
          `${EXTENSIONS}/Network.appex/Contents/Resources/SupportLinks.strings`,
        ),
        'utf8',
      ),
      '"Same" = "Same";',
    );
    assert.ok(
      existsSync(
        path.join(
          to,
          `${EXTENSIONS}/Network.appex/Contents/Resources/en_GB.lproj/Network.searchTerms`,
        ),
      ),
    );
    assert.ok(!existsSync(path.join(to, 'System/Library/Shared')));
    assert.ok(!existsSync(path.join(root, 'System')));
    assert.equal(taken.links, 1);
    assert.ok(lines.some((line) => line.includes('2 pieces')));
    assert.equal(
      readFileSync(
        path.join(
          to,
          `${EXTENSIONS}/ScreenSaver.appex/Contents/Resources/en.lproj/Localizable.strings`,
        ),
        'utf8',
      ),
      '"HotCorners" = "Hot Corners…";\n',
    );

    const probed = await probeStatic(to);
    assert.equal(probed.system.version, '13.7.8');
    assert.equal(probed.system.build, '22H730');
    assert.equal(probed.static.product, '093-22004');
    assert.deepEqual(
      probed.panes
        .filter((pane) => pane.kind === 'extension')
        .map((pane) => pane.id)
        .sort(),
      [NETWORK, SAVER],
    );
    // Screen Saver is its own pane here, so its words go to it.
    const saver = probed.reader.queries.find(
      (each: { query: string }) => each.query === 'screen saver',
    );
    assert.equal(saver?.top[0]?.paneId, SAVER);
    const corners = probed.reader.queries.find(
      (each: { query: string }) => each.query === 'hot corners',
    );
    assert.ok((corners?.top.length ?? 0) > 0);
    // Two panes are far from enough: the check says so, as on a Mac.
    assert.equal(probed.check.ok, false);
    assert.ok(
      probed.check.failures.some((line: string) =>
        line.includes('options were read'),
      ),
    );
    assert.match(
      summaryMarkdown(probed),
      /Apple’s full installer \(product 093-22004\)/,
    );
    assert.match(summaryMarkdown(probed), /opening a pane can’t be/);
    assert.match(
      checkMarkdown(probed, probed.check, 'static-13'),
      /failed on `static-13`, read from Apple’s installer, macOS 13\.7\.8 \(22H730, installer\)/,
    );
  });

  test('won’t write into a folder that isn’t empty', async () => {
    const { fetchImpl } = fakeFetch(installerFiles());
    const found = await findInstaller(13, { fetchImpl });
    mkdirSync(path.join(root, 'full'));
    writeFileSync(path.join(root, 'full', 'x'), 'x');
    await assert.rejects(
      fetchInstaller(found, path.join(root, 'full'), {
        fetchImpl,
        decompress: fakeUnxz,
      }),
      /isn’t empty/,
    );
  });

  test('a tree with no panes is probed to a failure, not an error', async () => {
    const probed = await probeStatic(root);
    assert.equal(probed.panes.length, 0);
    assert.equal(probed.check.ok, false);
    assert.ok(probed.check.failures[0].includes('No Settings pane'));
  });
});
