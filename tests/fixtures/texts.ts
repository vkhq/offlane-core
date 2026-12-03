// Test texts, subtitles, documents and file names, made in the test that
// needs them, so nothing binary is kept in the repository and every test that
// needs a hard case gets the same one.
//
// What a fixture holds is fixed: the same call gives the same bytes every
// time. Where a test needs to know what was put in, it is exported beside the
// function that puts it there.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Where fixtures are written

let scratch: string | null = null;
let made = 0;

/** A folder of this test process's own, removed when the process ends. It is
 *  reached through its real path, since the temporary folder is a link on
 *  macOS and code under test compares paths. */
export function fixtureDir(): string {
  if (scratch) return scratch;
  const dir = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'offlane-fixtures-')),
  );
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  scratch = dir;
  return dir;
}

/** A new, empty folder inside `fixtureDir()`, so that tests never see each
 *  other's files. */
export function freshDir(label = 'files'): string {
  const dir = path.join(fixtureDir(), `${made++}-${label}`);
  mkdirSync(dir);
  return dir;
}

/** Writes `data` as `name` in a folder of its own and gives its path. */
export function writeFixture(name: string, data: string | Uint8Array): string {
  const at = path.join(freshDir('file'), name);
  writeFileSync(at, data);
  return at;
}

// ---------------------------------------------------------------------------
// Subtitles

/** One subtitle: from `start` to `end`, in seconds. Lines are split by `\n`. */
export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** How long the media that `cues` are made for lasts, in seconds: `pastEnd`
 *  starts after it. */
export const cuesMediaSeconds = 4;

/** The hard cases, by name, so a test can find the one it is about. */
export const cueCases = {
  /** Two lines, with accents written as single characters. */
  accents: {
    start: 0.5,
    end: 1.5,
    text: 'Café crème, déjà vu\nÜber façade, señor',
  },
  /** Arabic and Hebrew, with a number and a Latin word among them. */
  rightToLeft: {
    start: 1.5,
    end: 2.25,
    text: 'مرحبا بالعالم 2024\nשלום Offlane',
  },
  /** Chinese, Japanese and Korean. */
  cjk: { start: 2.25, end: 3, text: '你好，世界。\nこんにちは。안녕하세요' },
  /** These two show at once for half a second. */
  overlapFirst: { start: 2.5, end: 3.5, text: 'First speaker' },
  overlapSecond: { start: 3, end: 3.75, text: 'Second speaker' },
  /** Starts after the media has ended. */
  pastEnd: { start: 4.5, end: 6, text: 'After the end' },
} as const satisfies Record<string, Cue>;

/** Every case in `cueCases`, in the order they start. */
export const cues: readonly Cue[] = Object.values(cueCases);

/** `seconds` as h:mm:ss with `digits` decimals after `mark`, hours padded to
 *  `hourWidth`. Rounds to the nearest unit shown, carrying into seconds. */
function clock(
  seconds: number,
  mark: string,
  digits: 2 | 3,
  hourWidth: 1 | 2,
): string {
  const unit = 10 ** digits;
  const total = Math.round(Math.max(0, seconds) * unit);
  const part = total % unit;
  const whole = Math.floor(total / unit);
  const h = Math.floor(whole / 3600);
  const m = Math.floor(whole / 60) % 60;
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${String(h).padStart(hourWidth, '0')}:${two(m)}:${two(s)}${mark}${String(part).padStart(digits, '0')}`;
}

/** A SubRip file: numbered cues, comma before the milliseconds. */
export function srt(list: readonly Cue[] = cues): string {
  return list
    .map(
      (cue, i) =>
        `${i + 1}\n${clock(cue.start, ',', 3, 2)} --> ${clock(cue.end, ',', 3, 2)}\n${cue.text}\n`,
    )
    .join('\n');
}

/** A WebVTT file. `&`, `<` and `>` are written as entities, since they would
 *  otherwise start markup. */
export function vtt(list: readonly Cue[] = cues): string {
  const escape = (text: string) =>
    text.replace(
      /[&<>]/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!,
    );
  return `WEBVTT\n\n${list
    .map(
      (cue) =>
        `${clock(cue.start, '.', 3, 2)} --> ${clock(cue.end, '.', 3, 2)}\n${escape(cue.text)}\n`,
    )
    .join('\n')}`;
}

/** An Advanced SubStation Alpha file with one style in Noto Sans. Its times
 *  are in hundredths of a second; lines are joined by `\N`. */
export function ass(list: readonly Cue[] = cues): string {
  const events = list.map(
    (cue) =>
      `Dialogue: 0,${clock(cue.start, '.', 2, 1)},${clock(cue.end, '.', 2, 1)},Default,,0,0,0,,${cue.text.replaceAll('\n', '\\N')}`,
  );
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 384',
    'PlayResY: 288',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Noto Sans,20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Plain text in its encodings

/** Text that only Unicode encodings can hold: accents, right-to-left, CJK
 *  and an emoji. */
export const unicodeText =
  'Café crème\nمرحبا بالعالم\nשלום עולם\n你好，世界\nこんにちは\n안녕하세요\nParty 🎉\n';

/** Text that Latin-1 can hold, for the one encoding that can't hold more. */
export const westernText =
  'Crème brûlée à la façon de Zoë.\nÜber, señor, ½ price: £5 or 6 ¥.\n';

export type TextEncoding =
  | 'utf8'
  | 'utf8-bom'
  | 'utf16le-bom'
  | 'utf16be-bom'
  | 'latin1';

/** The bytes a byte order mark puts at the start, per encoding. */
export const byteOrderMarks = {
  'utf8-bom': [0xef, 0xbb, 0xbf],
  'utf16le-bom': [0xff, 0xfe],
  'utf16be-bom': [0xfe, 0xff],
} as const;

/** `text` as a .txt file's bytes in `encoding`. Latin-1 refuses a character
 *  it can't hold, rather than writing a question mark in its place. */
export function txt(text: string, encoding: TextEncoding = 'utf8'): Buffer {
  switch (encoding) {
    case 'utf8':
      return Buffer.from(text, 'utf8');
    case 'utf8-bom':
      return Buffer.concat([
        Buffer.from(byteOrderMarks['utf8-bom']),
        Buffer.from(text, 'utf8'),
      ]);
    case 'utf16le-bom':
      return Buffer.concat([
        Buffer.from(byteOrderMarks['utf16le-bom']),
        Buffer.from(text, 'utf16le'),
      ]);
    case 'utf16be-bom': {
      // Node has no big-endian encoder: swap each pair of the little-endian
      // bytes.
      const body = Buffer.from(text, 'utf16le').swap16();
      return Buffer.concat([Buffer.from(byteOrderMarks['utf16be-bom']), body]);
    }
    case 'latin1': {
      for (const char of text) {
        if (char.codePointAt(0)! > 0xff)
          throw new Error(`Latin-1 can't hold ${JSON.stringify(char)}`);
      }
      return Buffer.from(text, 'latin1');
    }
  }
}

// ---------------------------------------------------------------------------
// Markdown

/** What `md()` puts in, so a test can look for each part. */
export const markdownParts = {
  title: 'Trip notes',
  heading: 'Packing',
  items: ['Passport', 'Charger', 'Crème solaire'],
  steps: ['Book the train', 'Pack the bag'],
  code: 'const total = 1 + 2;',
  linkText: 'the timetable',
  linkUrl: 'https://example.com/timetable',
  quote: 'Travel light.',
} as const;

/** A Markdown file with headings, a bulleted and a numbered list, fenced
 *  code, inline code, a link, emphasis and a quote. */
export function md(): string {
  const p = markdownParts;
  return [
    `# ${p.title}`,
    '',
    `Read **this** first, then *that*, and see [${p.linkText}](${p.linkUrl}).`,
    '',
    `## ${p.heading}`,
    '',
    ...p.items.map((item) => `- ${item}`),
    '',
    ...p.steps.map((step, i) => `${i + 1}. ${step}`),
    '',
    '```js',
    p.code,
    '```',
    '',
    `Use \`npm ci\` before anything else.`,
    '',
    `> ${p.quote}`,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Long text

const vocabulary = [
  'the',
  'river',
  'ran',
  'past',
  'an',
  'old',
  'mill',
  'where',
  'children',
  'played',
  'until',
  'evening',
  'light',
  'faded',
  'over',
  'quiet',
  'fields',
  'and',
  'distant',
  'hills',
];

/** `n` words, in sentences of twelve, each starting with a capital and ending
 *  with a full stop; paragraphs of five sentences. The same `n` gives the same
 *  text. */
export function longText(n: number): string {
  if (!Number.isInteger(n) || n < 0)
    throw new RangeError('n must be a whole number');
  const sentences: string[] = [];
  for (let at = 0; at < n; at += 12) {
    const count = Math.min(12, n - at);
    const words = Array.from(
      { length: count },
      (_, i) => vocabulary[(at + i) % vocabulary.length]!,
    );
    words[0] = words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1);
    sentences.push(`${words.join(' ')}.`);
  }
  const paragraphs: string[] = [];
  for (let i = 0; i < sentences.length; i += 5)
    paragraphs.push(sentences.slice(i, i + 5).join(' '));
  return paragraphs.length ? `${paragraphs.join('\n\n')}\n` : '';
}

/** How many words a text has, counted the way `longText` writes them. */
export const wordCount = (text: string) =>
  text.split(/\s+/).filter(Boolean).length;

// ---------------------------------------------------------------------------
// Rich documents

/** What `html()`, `rtf()` and `docx()` hold: a heading and two paragraphs. */
export const documentParts = {
  heading: 'Meeting notes',
  paragraphs: [
    'Café opens at nine; déjà vu at ten.',
    'Bring the report & the slides <final>.',
  ],
} as const;

/** An HTML page with `documentParts`, written by hand so it exists on every
 *  machine. */
export function html(): string {
  const escape = (text: string) =>
    text.replace(
      /[&<>]/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!,
    );
  const { heading, paragraphs } = documentParts;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Notes</title></head>',
    '<body>',
    `<h1>${escape(heading)}</h1>`,
    ...paragraphs.map((p) => `<p>${escape(p)}</p>`),
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** macOS's converter between document formats, which is on every Mac. */
const textutilPath = '/usr/bin/textutil';

/** Why the documents textutil makes can't be made here, or null if they can. */
export const noTextutil: string | null = existsSync(textutilPath)
  ? null
  : 'textutil is not here (it comes with macOS)';

/** `html()` turned into `format` by textutil, or null where there is none. */
function convert(format: 'rtf' | 'docx'): Buffer | null {
  if (noTextutil) return null;
  const dir = freshDir(format);
  const source = path.join(dir, 'notes.html');
  writeFileSync(source, html());
  const out = path.join(dir, `notes.${format}`);
  const result = spawnSync(textutilPath, [
    '-convert',
    format,
    '-inputencoding',
    'UTF-8',
    '-output',
    out,
    source,
  ]);
  if (result.status !== 0)
    throw new Error(`textutil failed: ${String(result.stderr).trim()}`);
  return readFileSync(out);
}

/** An RTF document with `documentParts`, or null where textutil isn't. */
export const rtf = () => convert('rtf');
/** A Word document with `documentParts`, or null where textutil isn't. */
export const docx = () => convert('docx');

// ---------------------------------------------------------------------------
// File names for renaming

/** 250 bytes of UTF-8 in all: 123 two-byte "é" and ".txt". */
const longAccented = `${'é'.repeat(123)}.txt`;
/** 250 bytes of ASCII in all. */
const longAscii = `${'a'.repeat(246)}.txt`;

/** Names that renaming must handle, by what makes each hard. Each is a valid
 *  file name on macOS and Linux. */
export const renameNames = {
  spaces: 'Holiday photo  from the beach .jpg',
  accentsComposed: 'Café menu.txt'.normalize('NFC'),
  accentsDecomposed: 'Crème brûlée.txt'.normalize('NFD'),
  emoji: '🎉 Party plan.txt',
  emojiJoined: '👩‍💻 Work log.txt',
  colon: 'Meeting 10:30.txt',
  leadingDot: '.hidden notes.txt',
  longAscii,
  longAccented,
  twinLower: 'readme.txt',
  twinUpper: 'README.txt',
} as const;

/** Whether a folder tells names apart by case alone, found by trying. */
export function caseSensitive(dir: string): boolean {
  const probe = path.join(dir, '.case-probe');
  writeFileSync(probe, '');
  try {
    return !existsSync(path.join(dir, '.CASE-PROBE'));
  } finally {
    rmSync(probe, { force: true });
  }
}

/** A new folder holding a file for each of `renameNames`, each file holding
 *  its own name, so a test can tell them apart after renaming. The upper-case
 *  twin is only made where the folder tells it from the lower-case one (not on
 *  macOS's usual disks); `files` lists the names made. */
export function renameFolder(): {
  dir: string;
  files: string[];
  caseSensitive: boolean;
} {
  const dir = freshDir('rename');
  const sensitive = caseSensitive(dir);
  const files: string[] = [];
  for (const [key, name] of Object.entries(renameNames)) {
    if (key === 'twinUpper' && !sensitive) continue;
    writeFileSync(path.join(dir, name), name);
    files.push(name);
  }
  return { dir, files, caseSensitive: sensitive };
}
