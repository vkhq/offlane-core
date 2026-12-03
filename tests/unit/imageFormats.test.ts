import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';

import {
  bmpSize,
  holdsAlpha,
  holdsAnimation,
  holdsExif,
  sameFormatOut,
  sniffImage,
} from '../../src/images/formats';
import {
  sipsDecodeArgs,
  sipsEncodeArgs,
  sipsImage,
} from '../../src/images/os-image';

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part,
    ),
  );

/** An ISO media file's start, with these brands. */
const ftyp = (major: string, ...compatible: string[]) => {
  const size = 16 + compatible.length * 4;
  return bytes([0, 0, 0, size], 'ftyp', major, [0, 0, 0, 0], ...compatible);
};

describe('telling an image by its bytes', () => {
  test('each format Offlane reads', () => {
    assert.equal(sniffImage(bytes([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(sniffImage(bytes('\x89PNG\r\n\x1a\n')), 'png');
    assert.equal(sniffImage(bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 ')), 'webp');
    assert.equal(sniffImage(bytes('GIF89a')), 'gif');
    assert.equal(sniffImage(bytes('GIF87a')), 'gif');
    assert.equal(sniffImage(bytes('II*\0')), 'tiff');
    assert.equal(sniffImage(bytes('MM\0*')), 'tiff');
    assert.equal(sniffImage(ftyp('heic', 'mif1', 'heic')), 'heic');
    assert.equal(sniffImage(ftyp('mif1', 'mif1', 'heic')), 'heic');
    assert.equal(sniffImage(ftyp('avif', 'mif1', 'avif')), 'avif');
    // An AVIF that names mif1 first is still an AVIF.
    assert.equal(sniffImage(ftyp('mif1', 'avif', 'miaf')), 'avif');
    const bmp = new Uint8Array(54);
    bmp.set(bytes('BM'));
    assert.equal(sniffImage(bmp), 'bmp');
  });

  test('what is not one of them', () => {
    // A video's ftyp is not an image's.
    assert.equal(sniffImage(ftyp('isom', 'isom', 'mp42')), null);
    assert.equal(sniffImage(bytes('%PDF-1.7')), null);
    assert.equal(sniffImage(bytes('hello')), null);
    assert.equal(sniffImage(new Uint8Array()), null);
    // RIFF but a WAV.
    assert.equal(sniffImage(bytes('RIFF', [1, 2, 3, 4], 'WAVE')), null);
  });

  test('an SVG, however it starts, so it can be refused', () => {
    for (const text of [
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
      '  \n<SVG>',
      '<?xml version="1.0"?>\n<svg>',
      '<!-- made by hand -->\n<svg>',
      '\xEF\xBB\xBF<svg>',
    ]) {
      assert.equal(sniffImage(bytes(text)), 'svg', text);
    }
    assert.equal(sniffImage(bytes('<?xml version="1.0"?><html>')), null);
  });

  test("a BMP's size, either way up", () => {
    const header = (width: number, height: number) => {
      const bmp = new Uint8Array(54);
      bmp.set(bytes('BM'));
      const view = new DataView(bmp.buffer);
      view.setInt32(18, width, true);
      view.setInt32(22, height, true);
      return bmp;
    };
    assert.deepEqual(bmpSize(header(640, 480)), { width: 640, height: 480 });
    assert.deepEqual(bmpSize(header(640, -480)), { width: 640, height: 480 });
    assert.equal(bmpSize(header(0, 10)), null);
    assert.equal(bmpSize(bytes('BM')), null);
  });

  test('what each format holds', () => {
    assert.ok(!holdsAlpha('jpeg'));
    assert.ok(holdsAlpha('png') && holdsAlpha('webp') && holdsAlpha('heic'));
    assert.ok(holdsAnimation('gif') && holdsAnimation('webp'));
    assert.ok(!holdsAnimation('png') && !holdsAnimation('avif'));
    // libvips writes no EXIF into a TIFF.
    assert.ok(!holdsExif('tiff') && !holdsExif('gif'));
    assert.ok(holdsExif('jpeg') && holdsExif('png') && holdsExif('avif'));
    // Offlane can't write BMP, so what keeps the format writes PNG.
    assert.equal(sameFormatOut('bmp'), 'png');
    assert.equal(sameFormatOut('heic'), 'heic');
  });
});

describe('the operating system’s HEIC codec', () => {
  test('arguments are a list, paths last before --out', () => {
    assert.deepEqual(sipsDecodeArgs('/t/in.heic', '/t/out.png', 'png'), [
      '-s',
      'format',
      'png',
      '/t/in.heic',
      '--out',
      '/t/out.png',
    ]);
    assert.deepEqual(sipsEncodeArgs('/t/in.png', '/t/out.heic', 85.4), [
      '-s',
      'format',
      'heic',
      '-s',
      'formatOptions',
      '85',
      '/t/in.png',
      '--out',
      '/t/out.heic',
    ]);
    assert.equal(sipsEncodeArgs('/a', '/b', 140)[5], '100');
  });

  test('sips is run by its full path, and a failure is one sentence', async () => {
    const calls: { program: string; args: string[] }[] = [];
    const os = sipsImage(async (program, args) => {
      calls.push({ program, args });
      return {
        code: 1,
        killed: false,
        timedOut: false,
        stderrTail: ['/t/in.heic: bad'],
      };
    });
    await assert.rejects(
      os.decode('/t/in.heic', '/t/out.png', 'png'),
      /^Error: macOS couldn’t read or write this image\.$/,
    );
    assert.equal(calls[0].program, '/usr/bin/sips');
    // A relative path, which could read as an option, never reaches it.
    await assert.rejects(
      os.decode('-in.heic', '/t/out.png', 'png'),
      /absolute/,
    );
    assert.equal(calls.length, 1);
    // Only on a Mac that has it.
    assert.equal(
      os.available(),
      process.platform === 'darwin' && existsSync('/usr/bin/sips'),
    );
  });
});
