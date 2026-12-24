import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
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
import { after, describe, test } from 'node:test';
import { crc32 } from 'node:zlib';

import sharp from 'sharp';

import {
  reencodePng,
  type SignatureSealer,
  SignatureStore,
} from '../../../src/pdf/signatures';
import {
  checkLabel,
  checkNewSignature,
  MAX_SENT_BYTES,
  MAX_SENT_TEXT,
  MAX_SIGNATURES,
  parseIndex,
  pictureOnly,
  pngFacts,
} from '../../../shared/pdf/signatures';
import { FRAME_LIMITS, FrameKind } from '../../../shared/core/wire';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'signatures-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

/** A Keychain that works, by reversing the bytes: enough to tell a wrapped
 *  key from a bare one. */
const keychain = (
  overrides: Partial<SignatureSealer> = {},
): SignatureSealer => ({
  available: async () => true,
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
  ...overrides,
});

const storeIn = (
  dir: string,
  sealer: SignatureSealer = keychain(),
  now = () => 1_700_000_000_000,
) => new SignatureStore({ dir, sealer, reencode: reencodePng, now });

/** A picture of a signature: a dark stroke on a transparent sheet. */
const signaturePng = (width = 300, height = 100) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: {
          create: {
            width: Math.max(1, Math.floor(width / 2)),
            height: Math.max(1, Math.floor(height / 10)),
            channels: 4,
            background: { r: 10, g: 20, b: 120, alpha: 1 },
          },
        },
        top: Math.floor(height / 2),
        left: Math.floor(width / 4),
      },
    ])
    .png()
    .toBuffer();

/** A PNG chunk of `type` holding `data`. */
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

/** `png` with a text chunk put in after its header. */
function withText(png: Buffer, text: string): Buffer {
  // The signature is 8 bytes and IHDR 25.
  return Buffer.concat([
    png.subarray(0, 33),
    chunk('tEXt', Buffer.from(text)),
    png.subarray(33),
  ]);
}

/** Every byte of every file in `dir`. */
const onDisk = (dir: string) =>
  existsSync(dir)
    ? Buffer.concat(
        readdirSync(dir).map((name) => readFileSync(path.join(dir, name))),
      )
    : Buffer.alloc(0);

const fromDataUrl = (url: string) => {
  assert.ok(url.startsWith('data:image/png;base64,'));
  return Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
};

const sigFiles = (dir: string) =>
  readdirSync(dir).filter((name) => name.endsWith('.sig'));

/** A rejection with exactly this message. */
const plain = (message: string) => ({ message });

describe('signature checks', () => {
  test('labels lose control characters and turnarounds, and are cut short', () => {
    assert.equal(checkLabel('  Jo\u0000 \nBloggs‮ ', 'drawn'), 'Jo Bloggs');
    assert.equal(checkLabel('x'.repeat(100), 'drawn'), 'x'.repeat(40));
    assert.equal(checkLabel('', 'drawn'), 'Signature');
    assert.equal(checkLabel(' \t', 'typed'), 'Typed Signature');
    assert.equal(checkLabel(7, 'drawn'), null);
    assert.equal(checkLabel('x'.repeat(5000), 'drawn'), null);
    // Letters past the limit are cut whole, never halved.
    assert.equal(checkLabel('é'.repeat(50), 'drawn'), 'é'.repeat(40));
    assert.equal(checkLabel('😀'.repeat(50), 'drawn'), '😀'.repeat(40));
  });

  test('only a PNG of a signature’s size is taken, read from its header', async () => {
    const png = await signaturePng(320, 90);
    assert.deepEqual(pngFacts(png), { width: 320, height: 90 });
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
    );
    assert.equal(pngFacts(svg), null);
    const jpeg = await sharp(png).flatten().jpeg().toBuffer();
    assert.equal(pngFacts(jpeg), null);
    assert.equal(pngFacts(png.subarray(0, 20)), null);
    // A header claiming a huge picture is refused before it is decoded.
    const huge = Buffer.from(png);
    huge.writeUInt32BE(100_000, 16);
    assert.equal(pngFacts(huge), null);
    const empty = Buffer.from(png);
    empty.writeUInt32BE(0, 20);
    assert.equal(pngFacts(empty), null);
  });

  test('only the chunks that make the picture are passed on to be decoded', async () => {
    const png = await signaturePng();
    const extras = Buffer.concat([
      chunk('zTXt', Buffer.from('Comment\0\0ZIPPED')),
      chunk('iCCP', Buffer.from('profile\0\0PROFILE')),
      chunk('acTL', Buffer.alloc(8)),
      chunk('eXIf', Buffer.from('EXIFDATA')),
    ]);
    const sent = Buffer.concat([png.subarray(0, 33), extras, png.subarray(33)]);
    const kept = Buffer.from(pictureOnly(sent) ?? []);
    assert.ok(kept.equals(pictureOnly(png) ?? new Uint8Array()));
    for (const word of ['zTXt', 'iCCP', 'acTL', 'eXIf', 'ZIPPED']) {
      assert.ok(!kept.includes(word), word);
    }
    assert.ok(kept.includes('IDAT') && kept.includes('IEND'));
    // Chunks that run past the end, or no end at all, aren't a picture.
    assert.equal(pictureOnly(png.subarray(0, png.length - 12)), null);
    const long = Buffer.from(png);
    long.writeUInt32BE(0xffffff00, 33);
    assert.equal(pictureOnly(long), null);
  });

  test('what a page sends is checked for its shape', async () => {
    const png = await signaturePng();
    const good = { label: 'Me', kind: 'drawn', png, keep: true };
    assert.equal(checkNewSignature(good).ok, true);
    for (const bad of [
      null,
      [],
      'png',
      { ...good, kind: 'svg' },
      { ...good, keep: 'yes' },
      { ...good, label: 3 },
      { ...good, png: Array.from(png) },
      // What JSON makes of bytes.
      { ...good, png: JSON.parse(JSON.stringify(png)) },
      { ...good, png: JSON.parse(JSON.stringify(new Uint8Array(png))) },
    ]) {
      assert.equal(
        checkNewSignature(bad).ok,
        false,
        JSON.stringify(bad)?.slice(0, 40),
      );
    }
    const big = checkNewSignature({
      ...good,
      png: new Uint8Array(5 * 1024 * 1024),
    });
    assert.deepEqual(big, {
      ok: false,
      message: 'This picture is too large to keep.',
    });
  });

  test('a picture sent as base64 is taken as its bytes are, and no less strictly', async () => {
    // Of each length past a whole group, so with every padding.
    for (const more of ['', 'x', 'xx']) {
      const png = withText(await signaturePng(), `Comment\0${more}`);
      const sent = { label: 'Me', kind: 'drawn', keep: true };
      const asText = checkNewSignature({
        ...sent,
        png: png.toString('base64'),
      });
      const asBytes = checkNewSignature({ ...sent, png });
      assert.equal(asText.ok, true);
      assert.deepEqual(asText, asBytes);
    }
    const said = (png: unknown) => {
      const checked = checkNewSignature({
        label: 'Me',
        kind: 'drawn',
        keep: true,
        png,
      });
      return checked.ok ? null : checked.message;
    };
    const text = withText(await signaturePng(), 'Comment\0').toString('base64');
    for (const broken of [
      `${text}\n`,
      ` ${text}`,
      `${text}A`,
      `${text}====`,
      text.slice(0, -1),
      `!${text.slice(1)}`,
      `-_${text.slice(2)}`,
      `data:image/png;base64,${text}`,
      'QQ',
      'Q===',
      '====',
      'QQ==QQ==',
      // Bits left over that no bytes would have written.
      'QR==',
      'QUJ=',
    ]) {
      assert.equal(
        said(broken),
        'This signature can’t be kept.',
        broken.slice(-30),
      );
    }
    for (const other of ['', 'QQ==', Buffer.from('<svg/>').toString('base64')])
      assert.match(said(other) ?? '', /must be a PNG picture/);
    const tooLarge = 'This picture is too large to keep.';
    assert.match(
      said(Buffer.alloc(MAX_SENT_BYTES).toString('base64')) ?? '',
      /must be a PNG picture/,
    );
    assert.equal(
      said(Buffer.alloc(MAX_SENT_BYTES + 1).toString('base64')),
      tooLarge,
    );
    // Told by its length alone, before it is read at all.
    assert.equal(said('!'.repeat(MAX_SENT_TEXT + 1)), tooLarge);
  });

  test('the largest picture fits in one message, whatever its label', () => {
    // The longest label taken, of characters JSON writes longest.
    const label = '\u0000'.repeat(1000);
    assert.notEqual(checkLabel(label, 'picture'), null);
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: 'signatures.add',
      params: {
        signature: {
          label,
          kind: 'picture',
          png: 'A'.repeat(MAX_SENT_TEXT),
          keep: false,
        },
      },
    });
    assert.ok(Buffer.byteLength(message) < FRAME_LIMITS[FrameKind.json]);
  });

  test('an index read from disk keeps only what is sound', () => {
    const entry = (id: string, made = 1) => ({
      id: id.repeat(32),
      label: 'Me',
      kind: 'drawn',
      made,
      width: 10,
      height: 10,
    });
    assert.equal(parseIndex(null), null);
    assert.equal(parseIndex({ v: 2, items: [] }), null);
    assert.equal(parseIndex({ v: 1, items: {} }), null);
    assert.deepEqual(
      parseIndex({
        v: 1,
        items: [
          entry('a'),
          entry('a'),
          { ...entry('b'), id: '../key' },
          { ...entry('c'), width: 0 },
          { ...entry('d'), label: 'Me\n' },
          { ...entry('e'), made: -1 },
          entry('f'),
        ],
      })?.map(({ id }) => id[0]),
      ['a', 'f'],
    );
    const many = Array.from({ length: 20 }, (_, i) =>
      entry(i.toString(16)[0] ?? 'a', i),
    );
    assert.ok(
      (parseIndex({ v: 1, items: many })?.length ?? 0) <= MAX_SIGNATURES,
    );
  });
});

describe('keeping signatures', () => {
  test('a kept signature is sealed on disk and read back by a new store', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const sent = withText(await signaturePng(), 'Comment\0WATERMARK-IN-PNG');
    const added = await store.add({
      label: 'Jo Bloggs',
      kind: 'drawn',
      png: sent,
      keep: true,
    });
    assert.equal(added.kept, true);
    assert.equal(added.width, 300);
    assert.equal(added.height, 100);
    assert.match(added.id, /^[0-9a-f]{32}$/);

    // Nothing on disk says what it is: no label, no PNG, no bare key.
    const bytes = onDisk(dir);
    assert.ok(!bytes.includes('Jo Bloggs'));
    assert.ok(!bytes.includes('IHDR'));
    assert.ok(!bytes.includes('WATERMARK'));
    assert.deepEqual(readdirSync(dir).sort(), [
      `${added.id}.sig`,
      'index',
      'key',
    ]);

    // What comes back is a PNG made again, with nothing else in it.
    const again = storeIn(dir);
    const list = await again.list();
    assert.deepEqual(list, {
      items: [{ ...added }],
      keeps: true,
      note: null,
    });
    const png = fromDataUrl(await again.picture(added.id));
    assert.ok(!png.includes('WATERMARK'));
    assert.ok(!png.equals(sent));
    const meta = await sharp(png).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 300);
    assert.equal(meta.hasAlpha, true);
  });

  test('“Don’t keep” lasts only as long as the store', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const added = await store.add({
      label: '',
      kind: 'typed',
      png: await signaturePng(),
      keep: false,
    });
    assert.equal(added.kept, false);
    assert.equal(added.label, 'Typed Signature');
    assert.equal((await store.list()).items.length, 1);
    assert.ok(fromDataUrl(await store.picture(added.id)).length > 0);
    // Nothing was written, not even a key.
    assert.equal(existsSync(dir), false);
    assert.deepEqual((await storeIn(dir).list()).items, []);
  });

  test('without the Keychain, signatures last until quitting, and it is said', async () => {
    const dir = newDir();
    const store = storeIn(dir, keychain({ available: async () => false }));
    const added = await store.add({
      label: 'Me',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    assert.equal(added.kept, false);
    const list = await store.list();
    assert.equal(list.keeps, false);
    assert.match(
      list.note ?? '',
      /Keychain can’t be used.*until Offlane quits/,
    );
    assert.equal(existsSync(dir), false);
  });

  test('a Keychain that refuses to keep the key keeps nothing, and says so', async () => {
    const dir = newDir();
    const store = storeIn(
      dir,
      keychain({ encrypt: async () => Promise.reject(new Error(`no ${dir}`)) }),
    );
    await assert.rejects(
      store.add({
        label: 'Me',
        kind: 'drawn',
        png: await signaturePng(),
        keep: true,
      }),
      /Keychain refused/,
    );
    assert.deepEqual((await store.list()).items, []);
    assert.equal(existsSync(dir) && readdirSync(dir).length > 0, false);
  });

  test('at most twelve, even when added all at once', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng(60, 20);
    const results = await Promise.allSettled(
      Array.from({ length: MAX_SIGNATURES + 3 }, (_, i) =>
        store.add({ label: `S${i}`, kind: 'drawn', png, keep: i % 2 === 0 }),
      ),
    );
    const kept = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    assert.equal(kept.length, MAX_SIGNATURES);
    assert.equal(refused.length, 3);
    for (const r of refused) {
      assert.match(
        String((r as PromiseRejectedResult).reason),
        /At most 12 signatures/,
      );
    }
    const list = await store.list();
    assert.equal(list.items.length, MAX_SIGNATURES);
    // In the order asked for.
    assert.deepEqual(
      list.items.map(({ label }) => label),
      Array.from({ length: MAX_SIGNATURES }, (_, i) => `S${i}`),
    );
    assert.equal(sigFiles(dir).length, MAX_SIGNATURES / 2);
  });

  test('a page sending an SVG, a huge or a broken picture keeps nothing', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    await assert.rejects(
      store.add({ label: 'x', kind: 'picture', png: svg, keep: true }),
      /must be a PNG picture/,
    );
    // Its header says 5000 pixels across.
    const wide = await sharp({
      create: { width: 5000, height: 10, channels: 4, background: '#000' },
    })
      .png()
      .toBuffer();
    await assert.rejects(
      store.add({ label: 'x', kind: 'picture', png: wide, keep: true }),
      /must be a PNG picture/,
    );
    // Its chunks don't add up.
    const good = await signaturePng();
    const cut = Buffer.concat([good.subarray(0, 33), Buffer.alloc(200, 7)]);
    await assert.rejects(
      store.add({ label: 'x', kind: 'picture', png: cut, keep: true }),
      /must be a PNG picture/,
    );
    // Its chunks are sound, and its pixels rubbish.
    const broken = Buffer.concat([
      good.subarray(0, 33),
      chunk('IDAT', Buffer.alloc(200, 7)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    await assert.rejects(
      store.add({ label: 'x', kind: 'picture', png: broken, keep: true }),
      /couldn’t be read/,
    );
    // Too much to send at all.
    await assert.rejects(
      store.add({
        label: 'x',
        kind: 'picture',
        png: new Uint8Array(MAX_SENT_BYTES + 1),
        keep: true,
      }),
      /too large to keep/,
    );
    // Sound, but more than a signature may take once re-encoded: noise of
    // two colours is sent as a bit a pixel, and made again as whole bytes.
    const noise = randomBytes(2400 * 2400).map((byte) => (byte & 1 ? 255 : 0));
    const noisy = await sharp(noise, {
      raw: { width: 2400, height: 2400, channels: 1 },
    })
      .png({ palette: true, colours: 2, dither: 0, compressionLevel: 9 })
      .toBuffer();
    assert.ok(noisy.length < MAX_SENT_BYTES);
    await assert.rejects(
      store.add({ label: 'x', kind: 'picture', png: noisy, keep: true }),
      /too detailed to keep/,
    );
    // A shape that isn't one at all.
    await assert.rejects(store.add('nope'), /can’t be kept/);
    assert.deepEqual((await store.list()).items, []);
    assert.equal(existsSync(dir), false);
  });

  test('deleting overwrites the index and removes the file', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng();
    const one = await store.add({
      label: 'First Name',
      kind: 'drawn',
      png,
      keep: true,
    });
    const two = await store.add({
      label: 'Second',
      kind: 'drawn',
      png,
      keep: true,
    });
    const list = await store.remove(one.id);
    assert.deepEqual(
      list.items.map(({ id }) => id),
      [two.id],
    );
    assert.deepEqual(sigFiles(dir), [`${two.id}.sig`]);
    assert.deepEqual(
      (await storeIn(dir).list()).items.map(({ id }) => id),
      [two.id],
    );
    await assert.rejects(store.picture(one.id), /gone/);
    // Deleting again, or something never there, changes nothing.
    assert.deepEqual((await store.remove(one.id)).items.length, 1);
    assert.deepEqual((await store.remove('f'.repeat(32))).items.length, 1);
  });

  test('a page naming something that isn’t a signature gets nothing', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    await store.add({
      label: 'Me',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    for (const id of [
      'key',
      'index',
      '../key',
      `${'a'.repeat(32)}/../key`,
      7,
      null,
      {},
    ]) {
      await assert.rejects(store.picture(id), plain('This signature is gone.'));
      await assert.rejects(store.remove(id), plain('This signature is gone.'));
    }
    assert.equal((await store.list()).items.length, 1);
    assert.ok(existsSync(path.join(dir, 'key')));
  });

  test('a broken file loses only itself', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng();
    const ids = [];
    for (const label of ['A', 'B', 'C']) {
      ids.push((await store.add({ label, kind: 'drawn', png, keep: true })).id);
    }
    const broken = path.join(dir, `${ids[1]}.sig`);
    const bytes = readFileSync(broken);
    bytes[bytes.length - 5] ^= 0xff;
    writeFileSync(broken, bytes);
    const again = storeIn(dir);
    assert.deepEqual(
      (await again.list()).items.map(({ label }) => label),
      ['A', 'C'],
    );
    assert.equal(existsSync(broken), false);
    // A file swapped for another's under its name is broken too.
    writeFileSync(
      path.join(dir, `${ids[0]}.sig`),
      readFileSync(path.join(dir, `${ids[2]}.sig`)),
    );
    assert.deepEqual(
      (await storeIn(dir).list()).items.map(({ label }) => label),
      ['C'],
    );
  });

  test('a file whose tag is cut short loses only itself', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng();
    const ids = [];
    for (const label of ['A', 'B']) {
      ids.push((await store.add({ label, kind: 'drawn', png, keep: true })).id);
    }
    // The format byte and a 12-byte IV come first, then the 16-byte tag:
    // keep only the start of the tag.
    const cut = path.join(dir, `${ids[0]}.sig`);
    const bytes = readFileSync(cut);
    writeFileSync(
      cut,
      Buffer.concat([bytes.subarray(0, 13 + 12), bytes.subarray(13 + 16)]),
    );
    assert.deepEqual(
      (await storeIn(dir).list()).items.map(({ label }) => label),
      ['B'],
    );
    assert.equal(existsSync(cut), false);
  });

  test('a broken index is made again from the files', async () => {
    const dir = newDir();
    let clock = 1000;
    const store = storeIn(dir, keychain(), () => (clock += 1000));
    const png = await signaturePng();
    for (const label of ['First', 'Second', 'Third']) {
      await store.add({ label, kind: 'typed', png, keep: true });
    }
    writeFileSync(path.join(dir, 'index'), 'not sealed');
    const list = await storeIn(dir).list();
    assert.deepEqual(
      list.items.map(({ label }) => label),
      ['First', 'Second', 'Third'],
    );
    assert.equal(list.items[0]?.kind, 'typed');
    // And it was written again, sealed.
    assert.ok(!readFileSync(path.join(dir, 'index')).includes('not sealed'));
  });

  test('a file the index doesn’t list, and half-written files, are let go of', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng();
    const kept = await store.add({
      label: 'Kept',
      kind: 'drawn',
      png,
      keep: true,
    });
    const gone = await store.add({
      label: 'Gone',
      kind: 'drawn',
      png,
      keep: true,
    });
    const goneFile = readFileSync(path.join(dir, `${gone.id}.sig`));
    await store.remove(gone.id);
    // As if the crash came between writing the index and removing the file.
    writeFileSync(path.join(dir, `${gone.id}.sig`), goneFile);
    writeFileSync(path.join(dir, 'index.tmp'), 'half');
    const list = await storeIn(dir).list();
    assert.deepEqual(
      list.items.map(({ id }) => id),
      [kept.id],
    );
    assert.deepEqual(readdirSync(dir).sort(), [
      `${kept.id}.sig`,
      'index',
      'key',
    ]);
  });

  test('a key the Keychain can’t unwrap leaves the files alone, and says so', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    await store.add({
      label: 'Me',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    const before = onDisk(dir);
    const locked = storeIn(
      dir,
      keychain({ decrypt: async () => Promise.reject(new Error('denied')) }),
    );
    const list = await locked.list();
    assert.equal(list.keeps, false);
    assert.deepEqual(list.items, []);
    assert.match(list.note ?? '', /can’t be read.*Settings › Storage/);
    // Adding one keeps it for now, and writes nothing over the old ones.
    const added = await locked.add({
      label: 'New',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    assert.equal(added.kept, false);
    assert.ok(onDisk(dir).equals(before));
    // Nor is a new key made over signatures whose key is missing.
    rmSync(path.join(dir, 'key'));
    const keyless = await storeIn(dir).list();
    assert.equal(keyless.keeps, false);
    assert.equal(existsSync(path.join(dir, 'key')), false);
  });

  test('erasing deletes every one, the key and those not kept', async () => {
    const dir = newDir();
    const store = storeIn(dir);
    const png = await signaturePng();
    await store.add({ label: 'Kept', kind: 'drawn', png, keep: true });
    await store.add({ label: 'Not', kind: 'drawn', png, keep: false });
    await store.erase();
    assert.equal(existsSync(dir), false);
    assert.deepEqual((await store.list()).items, []);
    // And keeping one afterwards makes a new key.
    const again = await store.add({
      label: 'Again',
      kind: 'drawn',
      png,
      keep: true,
    });
    assert.equal(again.kept, true);
    assert.deepEqual(
      (await storeIn(dir).list()).items.map(({ label }) => label),
      ['Again'],
    );
  });

  test('a file the disk can’t read now is kept for when it can', async () => {
    const dir = newDir();
    const made = await storeIn(dir).add({
      label: 'Me',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    const file = path.join(dir, `${made.id}.sig`);
    chmodSync(file, 0o000);
    const store = storeIn(dir);
    try {
      await assert.rejects(store.list(), /couldn’t be read/);
      assert.equal(existsSync(file), true);
    } finally {
      chmodSync(file, 0o600);
    }
    assert.deepEqual(
      (await store.list()).items.map(({ label }) => label),
      ['Me'],
    );
  });

  test('a disk error is said plainly, never with a path', async () => {
    const parent = newDir();
    mkdirSync(parent);
    // The folder's place is taken by a file, so nothing can be written.
    const dir = path.join(parent, 'signatures');
    writeFileSync(dir, '');
    const store = storeIn(dir);
    const error = await store
      .add({
        label: 'Me',
        kind: 'drawn',
        png: await signaturePng(),
        keep: true,
      })
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    assert.equal(error?.message, 'Signatures couldn’t be saved on this Mac.');
    // The store still works once the disk does.
    rmSync(dir);
    assert.equal(
      (
        await store.add({
          label: 'Me',
          kind: 'drawn',
          png: await signaturePng(),
          keep: true,
        })
      ).kept,
      true,
    );
  });
});
