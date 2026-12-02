import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  ASS_LOOK_KEPT,
  MAX_SUBTITLE_BYTES,
  NONE_SHOWN,
  TEXT_SIZES,
  checkSubtitles,
  filterValue,
  forceStyle,
  previewTime,
  subtitleKindOf,
  subtitleLook,
  subtitleText,
  subtitlesFilter,
} from '../../shared/media/subtitles';
import {
  SUBTITLE_FONT_BROKEN,
  writeSubtitleFonts,
} from '../../main/media/fontsDir';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import {
  defaultValues,
  defineOptions,
  file,
  notYet,
  offeredLater,
  parseValues,
  select,
  shownWhen,
} from '../../shared/tools';
import { options } from '../../tools/video/burn-in-subtitles/options';
import { ass, cueCases, cues, srt, vtt } from '../fixtures/texts';

const encode = (text: string) => new TextEncoder().encode(text);

describe('a subtitle file, checked before a run', () => {
  test('SRT, VTT and ASS files are read, every hard case kept', () => {
    for (const [name, text] of [
      ['words.srt', srt()],
      ['words.vtt', vtt()],
      ['words.ass', ass()],
    ] as const) {
      const checked = checkSubtitles(name, encode(text));
      assert.equal(checked.kind, subtitleKindOf(name), name);
      assert.equal(checked.cues.length, cues.length, name);
      assert.deepEqual(
        checked.cues.map((cue) => cue.start),
        cues.map((cue) => cue.start),
        name,
      );
      const words = checked.cues.map((cue) => cue.text).join('\n');
      for (const hard of [
        cueCases.accents,
        cueCases.rightToLeft,
        cueCases.cjk,
      ]) {
        assert.ok(words.includes(hard.text), `${name}: ${hard.text}`);
      }
    }
  });

  test('a byte order mark, UTF-16 and Windows Latin-1 are all text', () => {
    const plain = srt([{ start: 1, end: 2, text: 'Déjà vu' }]);
    const utf16 = new Uint8Array([
      0xff,
      0xfe,
      ...new Uint8Array(Buffer.from(plain, 'utf16le')),
    ]);
    const latin1 = new Uint8Array(Buffer.from(plain, 'latin1'));
    for (const bytes of [encode(`﻿${plain}`), utf16, latin1]) {
      const checked = checkSubtitles('a.srt', bytes);
      assert.equal(checked.cues[0].text, 'Déjà vu');
      // What FFmpeg is given starts with the subtitles themselves.
      assert.ok(checked.text.startsWith('1\n'));
    }
    // Windows' own quotes, which Latin-1 alone doesn't have.
    assert.equal(subtitleText(new Uint8Array([0x93, 0x41, 0x94])), '“A”');
  });

  test('anything else is refused in words', () => {
    const refused = (name: string, bytes: Uint8Array, words: RegExp) =>
      assert.throws(() => checkSubtitles(name, bytes), words);
    refused('words.txt', encode(srt()), /Choose an SRT, VTT or ASS/);
    refused('words.srt', new Uint8Array([1, 0, 2, 0]), /holds no text/);
    refused(
      'words.srt',
      new Uint8Array(MAX_SUBTITLE_BYTES + 1),
      /larger than 5 MB/,
    );
    refused('words.vtt', encode(srt()), /doesn’t start with “WEBVTT”/);
    refused('words.srt', encode('Just some words\n'), /No subtitles/);
    refused('words.srt', encode(''), /No subtitles/);
    // A damaged time, said with its line.
    refused(
      'words.srt',
      encode(
        '1\n00:00:01,000 --> 00:00:02,000\nOne\n\n2\n00:00:0x,000 --> 00:00:04,000\nTwo\n',
      ),
      /^Error: Line 6 of this SRT file has a time Offlane can’t read: “00:00:0x,000 --> 00:00:04,000”\.$/,
    );
    refused(
      'words.ass',
      encode(ass().replace('0:00:00.50', '0:00:xx.50')),
      /Line \d+ of this ASS file has a time/,
    );
    refused(
      'words.ass',
      encode(
        '[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi\n',
      ),
      /no Format line/,
    );
  });

  test('an arrow among a line’s words is only words', () => {
    const checked = checkSubtitles(
      'a.srt',
      encode('1\n00:00:01,000 --> 00:00:02,000\nLeft\nthen --> right\n'),
    );
    assert.equal(checked.cues[0].text, 'Left\nthen --> right');
  });

  test('an ASS line keeps the commas in its words, and loses its tags', () => {
    const checked = checkSubtitles(
      'a.ass',
      encode(
        ass([{ start: 1, end: 2, text: 'Yes, no, {\\i1}maybe{\\i0}\nnext' }]),
      ),
    );
    assert.deepEqual(checked.cues, [
      { start: 1, end: 2, text: 'Yes, no, maybe\nnext' },
    ]);
  });
});

describe('the preview’s moment', () => {
  test('a little into the first line the video shows', () => {
    assert.equal(previewTime(cues, 4), cueCases.accents.start + 0.25);
    assert.equal(previewTime([{ start: 1, end: 1.2, text: 'a' }], 4), 1.1);
    // Lines that start past the end aren't seen.
    assert.equal(previewTime([cueCases.pastEnd], 4), null);
    assert.equal(previewTime([cueCases.pastEnd], null), 4.75);
    // One running past the end is taken just before it.
    assert.equal(previewTime([{ start: 3.95, end: 6, text: 'a' }], 4), 3.9);
    assert.match(NONE_SHOWN, /before the video ends/);
  });
});

describe('the look of SRT and VTT lines', () => {
  const wide = { width: 1920, height: 1080 };
  const tall = { width: 1080, height: 1920 };

  test('letters a share of the frame’s height, 6% above its foot', () => {
    for (const [size, share] of Object.entries(TEXT_SIZES)) {
      const look = subtitleLook(
        size as keyof typeof TEXT_SIZES,
        'Outline',
        wide,
      );
      assert.equal(look.fontSize, Math.round(1080 * share));
      assert.equal(look.marginV, Math.round(1080 * 0.06));
    }
  });

  test('lines kept to about 42 letters, and inside the frame', () => {
    const look = subtitleLook('Medium', 'Outline', wide);
    const line = wide.width - look.marginH * 2;
    assert.ok(Math.abs(line / (look.fontSize * 0.5) - 42) < 1, String(line));
    // Upright, the frame is narrower than 42 letters: 5% each side.
    const upright = subtitleLook('Large', 'Box', tall);
    assert.equal(upright.marginH, 54);
    assert.ok(upright.fontSize < tall.width - upright.marginH * 2);
  });

  test('libass is told the frame’s own pixels, and the style', () => {
    const outline = forceStyle(subtitleLook('Small', 'Outline', wide), wide);
    assert.match(outline, /^PlayResX=1920,PlayResY=1080,WrapStyle=0,/);
    assert.match(outline, /FontName=Noto Sans,FontSize=43,/);
    assert.match(outline, /BorderStyle=1,Outline=3,/);
    assert.match(outline, /Alignment=2,MarginL=\d+,MarginR=\d+,MarginV=65$/);
    const box = forceStyle(subtitleLook('Small', 'Box', wide), wide);
    assert.match(box, /OutlineColour=&H40000000,BackColour=&H40000000/);
    assert.match(box, /BorderStyle=3,Outline=9,/);
    // A tiny frame still has letters to read.
    assert.equal(
      subtitleLook('Small', 'Outline', { width: 2, height: 2 }).fontSize,
      8,
    );
  });
});

describe('a value in FFmpeg’s filter graph', () => {
  test('every character the graph or the filter would read is escaped', () => {
    assert.equal(filterValue('/tmp/a b/c.srt'), '/tmp/a b/c.srt');
    assert.equal(filterValue("it's"), "it\\\\\\'s");
    assert.equal(filterValue('a:b'), 'a\\\\:b');
    assert.equal(filterValue('a,b;c[d]'), 'a\\,b\\;c\\[d\\]');
    assert.equal(filterValue('a\\b'), 'a\\\\\\\\b');
  });

  test('an ASS file keeps its own look; SRT and VTT are styled', () => {
    const plain = subtitlesFilter({
      file: '/w/subtitles.ass',
      fontsDir: '/w/fonts',
      style: null,
    });
    assert.equal(
      plain,
      'subtitles=filename=/w/subtitles.ass:fontsdir=/w/fonts',
    );
    const styled = subtitlesFilter({
      file: '/w/subtitles.srt',
      fontsDir: '/w/fonts',
      style: 'FontSize=20,Outline=1',
    });
    assert.equal(
      styled,
      'subtitles=filename=/w/subtitles.srt:fontsdir=/w/fonts:force_style=FontSize=20\\,Outline=1',
    );
    assert.match(ASS_LOOK_KEPT, /own look/);
  });
});

describe('Burn In Subtitles’ options', () => {
  test('From File first; Transcribe listed, dimmed, and never taken', () => {
    const defaults = defaultValues(options);
    assert.equal(defaults.subtitles, 'From File');
    assert.equal(defaults.textSize, 'Medium');
    assert.equal(defaults.style, 'Outline');
    assert.deepEqual(options.subtitles.options, ['From File', 'Transcribe']);
    assert.ok(offeredLater(options.subtitles, 'Transcribe'));
    assert.ok(!offeredLater(options.subtitles, 'From File'));
    assert.equal(options.subtitles.later?.Transcribe, 'Comes with Transcribe');
    const forged = parseValues(options, {
      subtitles: 'Transcribe',
      language: 'fr-FR',
      textSize: 'Huge',
      style: 'Box',
    });
    assert.equal(forged.subtitles, 'From File');
    assert.equal(forged.language, '');
    assert.equal(forged.textSize, 'Medium');
    assert.equal(forged.style, 'Box');
    // A name the menu was never given isn't a choice either.
    const later = notYet(select('Pick', ['A', 'B']), { B: 'Soon' });
    assert.equal(parseValues({ pick: later }, { pick: 'toString' }).pick, 'A');
    assert.equal(offeredLater(later, 'toString'), false);
  });
});

describe('the subtitle fonts', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'subtitle-fonts-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('Noto Sans as TrueType files libass can read', async () => {
    const made = await writeSubtitleFonts(path.join(dir, 'fonts'));
    const names = readdirSync(made).sort();
    assert.equal(names.length, 7);
    for (const name of names) {
      assert.match(name, /^noto-sans-[a-z-]+-wght-normal\.ttf$/);
      const bytes = readFileSync(path.join(made, name));
      // A TrueType file's own mark, and the family libass is told.
      assert.equal(bytes.readUInt32BE(0), 0x00010000);
      // Font names are kept as UTF-16, high byte first.
      assert.ok(
        bytes.includes(Buffer.from('\0N\0o\0t\0o\0 \0S\0a\0n\0s')),
        name,
      );
    }
  });

  test('a damaged app says to reinstall it, in words', async () => {
    await assert.rejects(
      writeSubtitleFonts(path.join(dir, 'none'), null),
      new Error(SUBTITLE_FONT_BROKEN),
    );
    const empty = path.join(dir, 'empty');
    mkdirSync(empty);
    await assert.rejects(
      writeSubtitleFonts(path.join(dir, 'broken'), empty),
      new Error(SUBTITLE_FONT_BROKEN),
    );
  });
});

describe('a preview with a chosen file', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'preview-files-')));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  const words = path.join(dir, 'words.srt');
  writeFileSync(video, 'video');
  writeFileSync(words, 'words');
  const previewOptions = defineOptions({
    source: select('Source', ['File', 'None']),
    words: shownWhen(file('Words', '.srt'), 'source', ['File']),
  });
  const seen: string[] = [];
  const ran: string[] = [];
  const handler: ToolHandler = {
    options: previewOptions,
    previews: true,
    run: async (context) => {
      ran.push(String(context.values.words));
      writeFileSync(context.outputPath('', 'mp4'), 'whole');
    },
    preview: async (context) => {
      seen.push(String(context.values.words));
      writeFileSync(context.outputPath('', 'jpg'), 'frame');
    },
  };
  const queue = new ToolQueue({
    handlers: new Map([['tool', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => path.join(dir, 'out'),
  });
  const into = path.join(dir, 'previews');
  const preview = (values: unknown, attachments?: Record<string, string>) =>
    queue.preview(
      'tool',
      { file: video, values, attachments },
      { dir: into, signal: new AbortController().signal },
    );

  test('gets its path, and makes its own lighter preview', async () => {
    const made = await preview({ source: 'File' }, { words });
    assert.match(made.output, /clip\.jpg$/);
    assert.equal(readFileSync(made.output, 'utf8'), 'frame');
    assert.deepEqual(seen, [words]);
    assert.deepEqual(ran, []);
  });

  test('none, hidden or missing: the option is empty or refused', async () => {
    seen.length = 0;
    await preview({ source: 'File' });
    await preview({ source: 'None' }, { words });
    assert.deepEqual(seen, ['', '']);
    await assert.rejects(
      preview({ source: 'File' }, { words: path.join(dir, 'gone.srt') }),
      /Can't read gone\.srt/,
    );
    await assert.rejects(
      preview({ source: 'File' }, { words: 'words.srt' }),
      /Can't read words\.srt/,
    );
    assert.deepEqual(seen, ['', '']);
  });
});
