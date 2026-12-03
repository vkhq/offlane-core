// SPDX-License-Identifier: GPL-3.0-or-later
// What a crafted file or a hostile page can send the tools that read
// subtitles, pictures, speech and documents, and that each is turned away
// in words, made harmless, or worked through in good time: subtitles too
// long, too many at once or sized far past their frame; names with line
// breaks; pictures too large to load; sound too long to hear in one go; a
// document of one enormous line; and output indexes and languages a page
// made up.
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import sharp from 'sharp';

import { checkHelperOutput, helperPaths } from '../../main/helper/paths';
import { readDocument } from '../../main/text/read';
import { checkOutputIndex } from '../../main/tools/outputs';
import {
  MAX_PICTURE_PIXELS,
  pictureSize,
  pictureTooLarge,
} from '../../shared/images/size';
import {
  ASS_TAMED,
  MAX_CUE_CHARS,
  MAX_SHOWN_AT_ONCE,
  checkSubtitles,
  mostAtOnce,
  tameAss,
} from '../../shared/media/subtitles';
import { paragraphsOf, partsOf } from '../../shared/text/chunks';
import { MAX_DOCUMENT_CHARS } from '../../shared/text/detect';
import { translateDocument } from '../../shared/text/translateJoin';
import { parseCues } from '../../shared/textResult';
import { macChoiceProblem } from '../../shared/tools';
import {
  MAX_SPEECH_SECONDS,
  speechTooLong,
} from '../../tools/text/transcribe/problems';
import { options as burnInOptions } from '../../tools/video/burn-in-subtitles/options';
import { options as extractOptions } from '../../tools/text/extract-text/options';
import { options as transcribeOptions } from '../../tools/text/transcribe/options';
import { options as translateOptions } from '../../tools/text/translate/options';
import { ass, freshDir, srt, vtt } from '../fixtures/texts';

const encode = (text: string) => new TextEncoder().encode(text);

/** The best of `tries` runs of `work`, in ms: the whole suite runs at
 *  once, so one slow try says little. */
async function bestOf(work: () => unknown, tries = 3): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < tries; i++) {
    const start = performance.now();
    await work();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** One cue from 1 s to 2 s holding `text`, as an SRT file. */
const oneCue = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;

/** An ASS file of the fixture's look whose one line is `text`. */
const assWith = (text: string) =>
  ass([{ start: 1, end: 2, text: 'x' }]).replace(/,x$/m, `,${text}`);

describe('a crafted subtitle file', () => {
  test('a subtitle longer than any screen shows is refused, by its number', () => {
    const long = 'word '.repeat(MAX_CUE_CHARS.srt / 4);
    for (const [name, text] of [
      [
        'huge.srt',
        srt([{ start: 1, end: 2, text: 'Hello' }]) +
          '\n' +
          oneCue(long).replace(/^1/, '2'),
      ],
      ['huge.vtt', `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${long}\n`],
    ] as const) {
      assert.throws(() => checkSubtitles(name, encode(text)), {
        message: new RegExp(
          `^Subtitle \\d of this ${name.slice(-3).toUpperCase()} file is [\\d,]+ characters long, far more than a screen shows\\. Check it’s the right file\\.$`,
        ),
      });
    }
    assert.throws(
      () => checkSubtitles('a.srt', encode(oneCue(long))),
      /Subtitle 1 of this SRT file is 2,499 characters long/,
    );
    // Just short enough is taken.
    assert.ok(
      checkSubtitles('a.srt', encode(oneCue('a'.repeat(MAX_CUE_CHARS.srt)))),
    );
    // An ASS line may hold a drawing, which is longer.
    const drawing = `{\\p1}m 0 0 ${'l 10 10 '.repeat(2000)}{\\p0}`;
    assert.ok(checkSubtitles('a.ass', encode(assWith(drawing))));
  });

  test('more subtitles at once than a screen holds are refused, with when', () => {
    const crowd = (count: number, at = 61) =>
      Array.from({ length: count }, (_, i) => ({
        start: at,
        end: at + 2,
        text: `Line ${i}`,
      }));
    assert.throws(() => checkSubtitles('a.srt', encode(srt(crowd(21)))), {
      message:
        'This SRT file shows 21 subtitles at once at 1:01, more than a screen can hold. Check it’s the right file.',
    });
    assert.throws(
      () => checkSubtitles('a.vtt', encode(vtt(crowd(5000)))),
      /shows 5,000 subtitles at once at 1:01/,
    );
    assert.ok(
      checkSubtitles('a.srt', encode(srt(crowd(MAX_SHOWN_AT_ONCE.srt)))),
    );
    // A sign in an ASS file may be many pieces laid over each other.
    assert.ok(checkSubtitles('a.ass', encode(ass(crowd(200)))));
    assert.throws(
      () =>
        checkSubtitles('a.ass', encode(ass(crowd(MAX_SHOWN_AT_ONCE.ass + 1)))),
      /This ASS file shows 1,001 subtitles at once/,
    );
  });

  test('cues one after another are never counted together', () => {
    assert.deepEqual(
      mostAtOnce([
        { start: 0, end: 1, text: 'a' },
        { start: 1, end: 2, text: 'b' },
        { start: 2, end: 3, text: 'c' },
      ]),
      { count: 1, at: 0 },
    );
    assert.deepEqual(
      mostAtOnce([
        { start: 0, end: 5, text: 'a' },
        { start: 3, end: 3, text: 'never shown' },
        { start: 2, end: 4, text: 'b' },
      ]),
      { count: 2, at: 2 },
    );
    assert.deepEqual(mostAtOnce([]), { count: 0, at: 0 });
  });

  test('control characters are taken out; the words stay', () => {
    const checked = checkSubtitles(
      'a.srt',
      encode(oneCue('Hel\u001b[31mlo\u0007 \u0008there\u007f\u000b')),
    );
    assert.equal(checked.cues[0].text, 'Hel[31mlo there');
    // None is left among the file's characters but tab and line breaks.
    assert.ok(
      [...checked.text].every((char) =>
        char >= ' ' ? char !== '\u007f' : '\t\n\r'.includes(char),
      ),
    );
  });

  test('an ASS file’s sizes far past its frame are made smaller, and said', () => {
    const checked = checkSubtitles(
      'a.ass',
      encode(
        assWith(
          '{\\fs20000\\fscx100000\\fscy-99999\\bord5000\\blur900\\t(\\fs99999)}Huge',
        ),
      ),
    );
    assert.equal(checked.tamed, true);
    const line = checked.text.split('\n').find((one) => one.includes('Huge'))!;
    // The frame is 288 tall: a font that tall, scaled four times at most,
    // an edge an eighth of it, blur 100.
    assert.match(
      line,
      /\{\\fs288\\fscx400\\fscy-400\\bord36\\blur100\\t\(\\fs288\)\}Huge$/,
    );
    assert.match(ASS_TAMED, /drawn smaller/);
  });

  test('a style asking the same is made smaller too; the rest is kept', () => {
    const file = ass([{ start: 1, end: 2, text: 'Hi' }]).replace(
      'Style: Default,Noto Sans,20,',
      'Style: Default,Noto Sans,90000,',
    );
    const tamed = tameAss(
      file.replace(',100,100,0,0,1,1,0,2,', ',100000,100,0,0,1,1,0,2,'),
    );
    assert.equal(tamed.tamed, true);
    assert.match(
      tamed.text,
      /^Style: Default,Noto Sans,288,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,400,100,0,0,1,1,0,2,10,10,10,1$/m,
    );
    // Everything but those numbers is as it was.
    assert.equal(tamed.text.split('\n').length, file.split('\n').length);
  });

  test('an ordinary ASS file is left exactly as it is', () => {
    const file = ass();
    assert.deepEqual(tameAss(file), { text: file, tamed: false });
    const checked = checkSubtitles('a.ass', encode(file));
    assert.equal(checked.tamed, false);
    assert.equal(checked.text, file);
    // Sizes within reach are kept, even large ones.
    const big = assWith('{\\fs200\\fscx250\\bord8\\blur20}Big');
    assert.equal(tameAss(big).tamed, false);
  });

  test('a frame of its own size sets how far sizes reach', () => {
    const tall = assWith('{\\fs1000}Tall').replace(
      'PlayResY: 288',
      'PlayResY: 1080',
    );
    assert.equal(tameAss(tall).tamed, false);
    const widthOnly = assWith('{\\fs1000}Tall').replace('PlayResY: 288\n', '');
    // 384 wide makes it 288 tall.
    assert.match(tameAss(widthOnly).text, /\{\\fs288\}Tall/);
  });

  test('a font that isn’t on this Mac is left for libass to stand in for', () => {
    const checked = checkSubtitles(
      'a.ass',
      encode(assWith('{\\fnNo Such Font Anywhere}Hello')),
    );
    assert.equal(checked.tamed, false);
    assert.equal(checked.cues[0].text, 'Hello');
  });

  test('millions of marks never closed are read in good time', async () => {
    const files: [string, string][] = [
      ['open.srt', oneCue('<'.repeat(2_000_000))],
      ['braces.srt', oneCue('{\\'.repeat(1_000_000))],
      ['open.ass', assWith('{'.repeat(2_000_000))],
      ['tags.ass', assWith(`{${'\\fs99999'.repeat(300_000)}}x`)],
      ['arrows.srt', '-->'.repeat(1_500_000)],
    ];
    for (const [name, text] of files) {
      const bytes = encode(text);
      const ms = await bestOf(() => {
        try {
          checkSubtitles(name, bytes);
        } catch {
          // Refused in words is as good as read.
        }
      });
      assert.ok(ms < 3000, `${name}: ${Math.round(ms)} ms`);
    }
    const ms = await bestOf(() => parseCues(oneCue('<'.repeat(2_000_000))));
    assert.ok(ms < 3000, `cues: ${Math.round(ms)} ms`);
  });
});

describe('a name with a line break, given to macOS’s engine', () => {
  test('a plain path is given as it is, with nothing made', async () => {
    const dir = freshDir('plain');
    const file = path.join(dir, 'Holiday clip.mov');
    writeFileSync(file, 'video');
    const given = await helperPaths([file]);
    assert.deepEqual(given.paths, [file]);
    await given.done();
    assert.equal(readFileSync(file, 'utf8'), 'video');
  });

  test('one with a line break is linked under a plain name, then let go', async () => {
    const dir = freshDir('odd');
    const plain = path.join(dir, 'music.m4a');
    const odd = path.join(dir, 'Holiday\nclip.mov');
    const tab = path.join(dir, 'tab\there');
    writeFileSync(plain, 'sound');
    writeFileSync(odd, 'video');
    writeFileSync(tab, 'other');
    const given = await helperPaths([odd, plain, tab]);
    assert.equal(given.paths[1], plain);
    assert.equal(path.basename(given.paths[0]), 'file-0.mov');
    assert.equal(path.basename(given.paths[2]), 'file-2');
    assert.ok(lstatSync(given.paths[0]).isSymbolicLink());
    assert.equal(readFileSync(given.paths[0], 'utf8'), 'video');
    for (const one of given.paths) assert.doesNotMatch(one, /[\n\t]/);
    await given.done();
    await given.done();
    assert.throws(() => lstatSync(given.paths[0]));
    // The person's files are where they were, as they were.
    assert.deepEqual(readdirSync(dir).sort(), [
      'Holiday\nclip.mov',
      'music.m4a',
      'tab\there',
    ]);
  });

  test('a save folder whose name has a line break is said in words', () => {
    assert.throws(() => checkHelperOutput('/Users/me/My\nFolder/made.mp4'), {
      message:
        'macOS’s engine can’t save into a folder whose name holds a line break. Choose another save folder, or another engine.',
    });
    assert.doesNotThrow(() => checkHelperOutput('/Users/me/Movies/made.mp4'));
  });
});

describe('a picture too large to load', () => {
  test('each kind’s size is read from its header alone', async () => {
    const [width, height] = [37, 23];
    const base = sharp({
      create: { width, height, channels: 3, background: '#808080' },
    });
    for (const format of [
      'png',
      'jpeg',
      'webp',
      'gif',
      'tiff',
      'avif',
    ] as const) {
      const bytes = await base.clone().toFormat(format).toBuffer();
      assert.deepEqual(pictureSize(bytes), { width, height }, format);
    }
    // WebP without loss, and with transparency, write their size
    // differently.
    for (const more of [{ lossless: true }, { alphaQuality: 50 }]) {
      const bytes = await sharp({
        create: { width, height, channels: 4, background: '#80808080' },
      })
        .webp(more)
        .toBuffer();
      assert.deepEqual(pictureSize(bytes), { width, height });
    }
  });

  /** The start of a PNG saying it is `width` by `height`. */
  const pngHeader = (width: number, height: number) => {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    bytes.writeUInt32BE(13, 8);
    bytes.write('IHDR', 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };

  /** The start of a JPEG saying it is `width` by `height`, after camera
   *  data `before` bytes long. */
  const jpegHeader = (width: number, height: number, before: number) => {
    const app = Buffer.alloc(4 + before);
    app.writeUInt16BE(0xffe1, 0);
    app.writeUInt16BE(before + 2, 2);
    const frame = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03]);
    frame.writeUInt16BE(height, 5);
    frame.writeUInt16BE(width, 7);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app, frame]);
  };

  test('a picture 50,000 pixels a side is refused, in words, before work', () => {
    for (const bytes of [
      pngHeader(50_000, 50_000),
      jpegHeader(50_000, 50_000, 60_000),
    ]) {
      assert.equal(
        pictureTooLarge('Scan.png', pictureSize(bytes)),
        'Scan.png is too large to read: 50,000 × 50,000 pixels, past the 268 million Offlane takes. Make it smaller with Resize Images, then try again.',
      );
    }
    // 50,000 wide but short enough is taken.
    assert.equal(
      pictureTooLarge('a.png', pictureSize(pngHeader(50_000, 500))),
      null,
    );
    assert.equal(
      pictureTooLarge('a.png', { width: 16_383, height: 16_383 }),
      null,
    );
    assert.ok(16_384 * 16_384 > MAX_PICTURE_PIXELS);
  });

  test('what it can’t be sure of is left to the decoder', () => {
    for (const bytes of [
      new Uint8Array(),
      encode('not a picture at all'),
      pngHeader(0, 100),
      pngHeader(50_000, 50_000).subarray(0, 20),
      jpegHeader(800, 600, 10).subarray(0, 12),
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0]),
    ]) {
      assert.equal(pictureSize(bytes), null);
      assert.equal(pictureTooLarge('a', pictureSize(bytes)), null);
    }
  });
});

describe('sound too long to hear in one go', () => {
  test('is said with its length and the most, before any work', () => {
    assert.equal(speechTooLong(null), null);
    assert.equal(speechTooLong(MAX_SPEECH_SECONDS), null);
    assert.equal(
      speechTooLong(10 * 3600 + 5 * 60 + 30),
      'This file’s sound is 10 hours 5 minutes long. Up to 8 hours is transcribed at a time: trim it into parts first.',
    );
    assert.match(
      speechTooLong(MAX_SPEECH_SECONDS + 61) ?? '',
      /8 hours 1 minute long/,
    );
    assert.equal(speechTooLong(Number.NaN), null);
    assert.ok(speechTooLong(Number.POSITIVE_INFINITY));
  });
});

describe('a document of one 10 MB line', () => {
  test('is read in part, said so, and translated and summarized in good time', async () => {
    const dir = freshDir('one-line');
    const file = path.join(dir, 'line.txt');
    writeFileSync(file, 'word '.repeat(2_000_000));
    const read = await readDocument(
      file,
      {},
      {
        textutil: null,
        reader: () => {
          throw new Error('no PDF here');
        },
      },
    );
    assert.equal(read.text.length <= MAX_DOCUMENT_CHARS, true);
    assert.match(read.note ?? '', /left out/);

    const translated = await bestOf(
      () => translateDocument(read.text, 'plain', async (texts) => texts),
      2,
    );
    assert.ok(translated < 5000, `translate: ${Math.round(translated)} ms`);
    let parts: string[] = [];
    const summarized = await bestOf(() => {
      parts = partsOf(paragraphsOf(read.text, 'plain'), 2500, 0.25);
    }, 2);
    assert.ok(summarized < 5000, `summarize: ${Math.round(summarized)} ms`);
    assert.ok(parts.length > 100);
    assert.ok(parts.every((part) => part.length <= 10_000));

    // A line with no space at all, in Markdown, full of what looks like
    // markup, is cut into pieces too.
    const marks = '[`*_<&\\](!'.repeat(200_000);
    const ms = await bestOf(
      () => translateDocument(marks, 'markdown', async (texts) => texts),
      2,
    );
    assert.ok(ms < 5000, `markup: ${Math.round(ms)} ms`);
  });
});

describe('what a page forges', () => {
  test('an output index is a whole number from 0, or none', () => {
    assert.equal(checkOutputIndex(undefined), 0);
    assert.equal(checkOutputIndex(0), 0);
    assert.equal(checkOutputIndex(-0), 0);
    assert.ok(Object.is(checkOutputIndex(-0), 0));
    assert.equal(checkOutputIndex(3), 3);
    for (const bad of [
      -1,
      1.5,
      '1',
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      1e9,
      [0],
      { valueOf: () => 0 },
    ]) {
      assert.throws(
        () => checkOutputIndex(bad),
        /Invalid request/,
        String(bad),
      );
    }
  });

  test('each tool’s languages from the Mac take only the Mac’s own', () => {
    const choices = {
      'text-languages': ['en-US', 'fr-FR'],
      'speech-languages': ['en-US'],
      'translation-languages': ['en', 'fr'],
    };
    const forged = [
      'ja',
      'en-US; rm -rf ~',
      '__proto__',
      'constructor',
      'toString',
      'x'.repeat(10_000),
      '../../etc',
      'en-US\n',
      ['en-US'],
      { toString: () => 'en-US' },
      7,
      true,
    ];
    const cases = [
      [transcribeOptions, 'language', { format: 'SRT' }],
      [burnInOptions, 'language', { subtitles: 'Transcribe' }],
      [extractOptions, 'language', {}],
      [translateOptions, 'to', { from: '' }],
      [translateOptions, 'from', { to: 'fr' }],
    ] as const;
    for (const [options, key, rest] of cases) {
      for (const value of forged) {
        assert.ok(
          macChoiceProblem(options, { ...rest, [key]: value }, choices),
          `${key}: ${JSON.stringify(value)}`,
        );
      }
    }
    // And one the Mac has is taken.
    assert.equal(
      macChoiceProblem(transcribeOptions, { language: 'en-US' }, choices),
      null,
    );
    assert.equal(
      macChoiceProblem(translateOptions, { from: '', to: 'fr' }, choices),
      null,
    );
  });
});
