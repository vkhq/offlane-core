import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { ffmpeg, noFfmpeg } from '../fixtures/media';
import {
  ass,
  byteOrderMarks,
  cueCases,
  cues,
  cuesMediaSeconds,
  docx,
  documentParts,
  html,
  longText,
  markdownParts,
  md,
  noTextutil,
  renameFolder,
  renameNames,
  rtf,
  srt,
  txt,
  unicodeText,
  vtt,
  westernText,
  wordCount,
  writeFixture,
} from '../fixtures/texts';

describe('subtitle fixtures', () => {
  test('the cases are all there: accents, right-to-left, CJK, overlap, past the end', () => {
    assert.match(cueCases.accents.text, /é/);
    assert.equal(cueCases.accents.text.normalize('NFC'), cueCases.accents.text);
    assert.match(cueCases.rightToLeft.text, /[؀-ۿ]/);
    assert.match(cueCases.rightToLeft.text, /[֐-׿]/);
    assert.match(cueCases.cjk.text, /[一-鿿]/);
    assert.match(cueCases.cjk.text, /[぀-ヿ]/);
    assert.match(cueCases.cjk.text, /[가-힯]/);
    assert.ok(cueCases.overlapSecond.start < cueCases.overlapFirst.end);
    assert.ok(cueCases.pastEnd.start > cuesMediaSeconds);
    for (let i = 1; i < cues.length; i++)
      assert.ok(
        cues[i]!.start >= cues[i - 1]!.start,
        'in the order they start',
      );
  });

  test('SubRip is numbered, with a comma before the milliseconds', () => {
    const text = srt([{ start: 3661.5, end: 3662.0004, text: 'One\nTwo' }]);
    assert.equal(text, '1\n01:01:01,500 --> 01:01:02,000\nOne\nTwo\n');
    assert.equal(srt().match(/-->/g)?.length, cues.length);
  });

  test('WebVTT has its header, a full stop before the milliseconds, and entities', () => {
    const text = vtt([{ start: 0.25, end: 59.9996, text: 'Fish & <chips>' }]);
    assert.equal(
      text,
      'WEBVTT\n\n00:00:00.250 --> 00:01:00.000\nFish &amp; &lt;chips&gt;\n',
    );
  });

  test('ASS has its sections, a style in Noto Sans, and hundredths', () => {
    const text = ass([{ start: 1.234, end: 2.5, text: 'One\nTwo, three' }]);
    assert.match(text, /^\[Script Info\]/);
    assert.match(text, /^Style: Default,Noto Sans,/m);
    assert.match(
      text,
      /^Dialogue: 0,0:00:01\.23,0:00:02\.50,Default,,0,0,0,,One\\NTwo, three$/m,
    );
    assert.equal(ass().match(/^Dialogue:/gm)?.length, cues.length);
  });

  describe('as FFmpeg reads them', { skip: noFfmpeg ?? false }, () => {
    /** The cues FFmpeg finds in a file, turned into SubRip by it. */
    function readBack(name: string, content: string): string[] {
      const file = writeFixture(name, content);
      const result = spawnSync(
        ffmpeg!,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-i',
          file,
          '-c:s',
          'text',
          '-f',
          'srt',
          '-',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      return result.stdout
        .trim()
        .split(/\n\n+/)
        .map((block) =>
          block.split('\n').slice(2).join('\n').replaceAll('\r', ''),
        );
    }

    for (const [name, make] of [
      ['subtitles.srt', srt],
      ['subtitles.vtt', vtt],
      ['subtitles.ass', ass],
    ] as const) {
      test(`${name} gives back every cue's words`, () => {
        // FFmpeg sorts by start and keeps the lines, as plain text with the
        // style left out; ASS's `\N` comes back as a line break.
        assert.deepEqual(
          readBack(name, make(cues)),
          cues.map((cue) => cue.text),
        );
      });
    }
  });
});

describe('text fixtures', () => {
  test('UTF-8 is the text, with or without its mark', () => {
    assert.equal(txt(unicodeText).toString('utf8'), unicodeText);
    const marked = txt(unicodeText, 'utf8-bom');
    assert.deepEqual([...marked.subarray(0, 3)], byteOrderMarks['utf8-bom']);
    assert.equal(new TextDecoder('utf-8').decode(marked), unicodeText);
  });

  test('UTF-16 starts with its byte order mark, both ways round', () => {
    for (const [encoding, label] of [
      ['utf16le-bom', 'utf-16le'],
      ['utf16be-bom', 'utf-16be'],
    ] as const) {
      const bytes = txt(unicodeText, encoding);
      assert.deepEqual([...bytes.subarray(0, 2)], byteOrderMarks[encoding]);
      // The decoder drops the mark it was told to expect.
      assert.equal(new TextDecoder(label).decode(bytes), unicodeText);
    }
  });

  test('Latin-1 is one byte a character and not valid UTF-8', () => {
    const bytes = txt(westernText, 'latin1');
    assert.equal(bytes.length, [...westernText].length);
    assert.equal(new TextDecoder('latin1').decode(bytes), westernText);
    assert.throws(() =>
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
    assert.throws(() => txt(unicodeText, 'latin1'), /can't hold/);
  });

  test('Markdown has headings, lists, code and a link', () => {
    const text = md();
    const p = markdownParts;
    assert.match(text, new RegExp(`^# ${p.title}$`, 'm'));
    assert.match(text, new RegExp(`^## ${p.heading}$`, 'm'));
    for (const item of p.items) assert.ok(text.includes(`\n- ${item}\n`));
    assert.match(text, /^1\. /m);
    assert.ok(text.includes(`\`\`\`js\n${p.code}\n\`\`\``));
    assert.ok(text.includes(`[${p.linkText}](${p.linkUrl})`));
    assert.ok(text.includes(`> ${p.quote}`));
  });

  test('long text has exactly n words, in sentences and paragraphs', () => {
    for (const n of [0, 1, 11, 12, 13, 1000, 25_001]) {
      const text = longText(n);
      assert.equal(wordCount(text), n);
      if (n) assert.match(text, /^[A-Z].*\.\n$/s);
    }
    assert.equal(longText(500), longText(500));
    assert.equal(longText(120).split('\n\n').length, 2);
    assert.throws(() => longText(-1), RangeError);
    assert.throws(() => longText(1.5), RangeError);
  });

  test('the HTML page holds the heading and paragraphs, escaped', () => {
    const page = html();
    assert.ok(page.includes(`<h1>${documentParts.heading}</h1>`));
    assert.ok(page.includes('&amp; the slides &lt;final&gt;'));
    assert.match(page, /<meta charset="utf-8">/);
  });
});

describe('documents made by textutil', { skip: noTextutil ?? false }, () => {
  /** What textutil reads back out of a document, as plain text. */
  function plain(name: string, bytes: Buffer): string {
    const file = writeFixture(name, bytes);
    const result = spawnSync(
      '/usr/bin/textutil',
      ['-convert', 'txt', '-stdout', file],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  test('RTF is RTF and holds the words', () => {
    const bytes = rtf()!;
    assert.match(bytes.subarray(0, 6).toString('latin1'), /^\{\\rtf/);
    const words = plain('notes.rtf', bytes);
    assert.ok(words.includes(documentParts.heading));
    for (const p of documentParts.paragraphs) assert.ok(words.includes(p));
  });

  test('a Word document is a zip and holds the words', () => {
    const bytes = docx()!;
    assert.equal(bytes.subarray(0, 2).toString('latin1'), 'PK');
    const words = plain('notes.docx', bytes);
    assert.ok(words.includes(documentParts.heading));
    for (const p of documentParts.paragraphs) assert.ok(words.includes(p));
  });
});

describe('file names for renaming', () => {
  test('each name is the hard case it says', () => {
    const n = renameNames;
    assert.match(n.spaces, / {2}/);
    assert.match(n.spaces, / \.jpg$/);
    assert.equal(n.accentsComposed, n.accentsComposed.normalize('NFC'));
    assert.notEqual(n.accentsComposed, n.accentsComposed.normalize('NFD'));
    assert.equal(n.accentsDecomposed, n.accentsDecomposed.normalize('NFD'));
    assert.notEqual(n.accentsDecomposed, n.accentsDecomposed.normalize('NFC'));
    assert.match(n.emoji, /\p{Extended_Pictographic}/u);
    assert.ok(n.emojiJoined.includes('‍'), 'joined by a zero-width joiner');
    assert.ok(n.colon.includes(':'));
    assert.ok(n.leadingDot.startsWith('.'));
    assert.equal(Buffer.byteLength(n.longAscii), 250);
    assert.equal(Buffer.byteLength(n.longAccented), 250);
    assert.ok([...n.longAccented].length < 250, 'fewer characters than bytes');
    assert.notEqual(n.twinLower, n.twinUpper);
    assert.equal(n.twinLower.toLowerCase(), n.twinUpper.toLowerCase());
    for (const name of Object.values(n)) assert.ok(!name.includes('/'));
  });

  test('the folder holds each file, holding its own name', () => {
    const { dir, files, caseSensitive } = renameFolder();
    const expected = Object.values(renameNames).filter(
      (name) => caseSensitive || name !== renameNames.twinUpper,
    );
    assert.deepEqual(files, expected);
    // Read each by the name it was given: a disk may hand back another
    // normal form when listing, but opens a name in either.
    for (const name of files)
      assert.equal(readFileSync(path.join(dir, name), 'utf8'), name);
    assert.equal(readdirSync(dir).length, files.length);
  });

  test('each folder is new', () => {
    assert.notEqual(renameFolder().dir, renameFolder().dir);
  });
});
