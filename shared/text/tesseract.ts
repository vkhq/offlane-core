// SPDX-License-Identifier: GPL-3.0-or-later
// Text recognition on Tesseract, the engine a person can download in place
// of macOS's: which of its languages a tool's Language option offers, and
// under which names; which language files a run loads; the arguments it is
// run with; and what it prints, turned into the same lines with boxes that
// macOS's engine gives, so layout and the searchable PDF work the same on
// both.
//
// No Electron, Node or React imports, so every side loads it.
import type { HelperErrorCode, RecognizedLine } from '../helper/protocol';

/**
 * Tesseract's languages a person can choose, by the code its language
 * files are named with, as the language codes the app uses everywhere else
 * (those macOS's engine gives too, as "zh-Hans"), so names come from the
 * same place. Files for vertical text, for whole scripts, for old
 * spellings, for equations and for finding a page's turn are left out:
 * they aren't languages a person would look for.
 */
export const TESSERACT_LANGUAGES: Readonly<Record<string, string>> = {
  afr: 'af',
  amh: 'am',
  ara: 'ar',
  asm: 'as',
  aze: 'az',
  aze_cyrl: 'az-Cyrl',
  bel: 'be',
  ben: 'bn',
  bod: 'bo',
  bos: 'bs',
  bre: 'br',
  bul: 'bg',
  cat: 'ca',
  ceb: 'ceb',
  ces: 'cs',
  chi_sim: 'zh-Hans',
  chi_tra: 'zh-Hant',
  chr: 'chr',
  cos: 'co',
  cym: 'cy',
  dan: 'da',
  deu: 'de',
  deu_latf: 'de-Latf',
  div: 'dv',
  dzo: 'dz',
  ell: 'el',
  eng: 'en',
  enm: 'enm',
  epo: 'eo',
  est: 'et',
  eus: 'eu',
  fao: 'fo',
  fas: 'fa',
  fil: 'fil',
  fin: 'fi',
  fra: 'fr',
  frm: 'frm',
  fry: 'fy',
  gla: 'gd',
  gle: 'ga',
  glg: 'gl',
  grc: 'grc',
  guj: 'gu',
  hat: 'ht',
  heb: 'he',
  hin: 'hi',
  hrv: 'hr',
  hun: 'hu',
  hye: 'hy',
  iku: 'iu',
  ind: 'id',
  isl: 'is',
  ita: 'it',
  jav: 'jv',
  jpn: 'ja',
  kan: 'kn',
  kat: 'ka',
  kaz: 'kk',
  khm: 'km',
  kir: 'ky',
  kmr: 'kmr',
  kor: 'ko',
  lao: 'lo',
  lat: 'la',
  lav: 'lv',
  lit: 'lt',
  ltz: 'lb',
  mal: 'ml',
  mar: 'mr',
  mkd: 'mk',
  mlt: 'mt',
  mon: 'mn',
  mri: 'mi',
  msa: 'ms',
  mya: 'my',
  nep: 'ne',
  nld: 'nl',
  nor: 'no',
  oci: 'oc',
  ori: 'or',
  pan: 'pa',
  pol: 'pl',
  por: 'pt',
  pus: 'ps',
  que: 'qu',
  ron: 'ro',
  rus: 'ru',
  san: 'sa',
  sin: 'si',
  slk: 'sk',
  slv: 'sl',
  snd: 'sd',
  spa: 'es',
  sqi: 'sq',
  srp: 'sr',
  srp_latn: 'sr-Latn',
  sun: 'su',
  swa: 'sw',
  swe: 'sv',
  syr: 'syr',
  tam: 'ta',
  tat: 'tt',
  tel: 'te',
  tgk: 'tg',
  tha: 'th',
  tir: 'ti',
  ton: 'to',
  tur: 'tr',
  uig: 'ug',
  ukr: 'uk',
  urd: 'ur',
  uzb: 'uz',
  uzb_cyrl: 'uz-Cyrl',
  vie: 'vi',
  yid: 'yi',
  yor: 'yo',
};

/** The language read when a run leaves it to the engine, with every other
 *  language downloaded. */
export const TESSERACT_ENGLISH = 'eng';

/** Tesseract's code for the app's language code `tag`, if it offers it. */
export function tesseractCode(tag: string): string | null {
  for (const [code, known] of Object.entries(TESSERACT_LANGUAGES)) {
    if (known === tag) return code;
  }
  return null;
}

/** The app's language code for Tesseract's `code`, if it is one offered. */
export const tesseractTag = (code: string): string | null =>
  Object.hasOwn(TESSERACT_LANGUAGES, code) ? TESSERACT_LANGUAGES[code] : null;

/** The two kinds of language file: "fast", and "best", offered as "Better,
 *  slower". */
export type TessdataKind = 'fast' | 'best';

/** What a language part's id says: its kind and its language's code; null
 *  for an id that isn't a language file of a language offered. */
export function tessdataPart(
  id: string,
): { kind: TessdataKind; code: string } | null {
  const found = /^tessdata-(fast|best)-([a-z_]+)$/.exec(id);
  if (!found || !tesseractTag(found[2])) return null;
  return { kind: found[1] as TessdataKind, code: found[2] };
}

/**
 * Which installed part each language is read with, from the ids of the
 * language parts installed: the better file where both are there, as a
 * person who downloaded it chose it for a reason. By language code.
 */
export function languageParts(
  installed: readonly string[],
): Map<string, string> {
  const chosen = new Map<string, string>();
  for (const id of installed) {
    const part = tessdataPart(id);
    if (!part) continue;
    const before = chosen.get(part.code);
    if (
      !before ||
      (part.kind === 'best' && tessdataPart(before)?.kind !== 'best')
    ) {
      chosen.set(part.code, id);
    }
  }
  return chosen;
}

/** The language codes a Language option offers with Tesseract: one for each
 *  language downloaded. */
export const tesseractChoices = (codes: Iterable<string>): string[] =>
  [...codes].flatMap((code) => {
    const tag = tesseractTag(code);
    return tag ? [tag] : [];
  });

/**
 * The language files a run asks Tesseract to read with, by code, from what
 * it was asked for and the codes downloaded (`have`): for Automatic,
 * English first and then every other language downloaded, in the order of
 * their codes; otherwise each language asked for. Null when a language
 * asked for isn't downloaded, or none is.
 */
export function runLanguages(
  asked: readonly string[] | 'auto',
  have: ReadonlySet<string>,
): string[] | null {
  if (asked === 'auto') {
    const codes = [...have]
      .filter((code) => tesseractTag(code) !== null)
      .sort((a, b) =>
        a === TESSERACT_ENGLISH
          ? -1
          : b === TESSERACT_ENGLISH
            ? 1
            : a < b
              ? -1
              : 1,
      );
    return codes.length > 0 ? codes : null;
  }
  const codes: string[] = [];
  for (const tag of asked) {
    const code = tesseractCode(tag);
    if (!code || !have.has(code)) return null;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes.length > 0 ? codes : null;
}

/**
 * What Tesseract is run with to read the PNG `image`: its words as TSV on
 * stdout, read with the language files of `codes` from `tessdata`. Both
 * paths are absolute, so neither can be read as an option. TSV is asked
 * for as a setting, not by the `tsv` config's name: that file lives in a
 * tessdata folder's configs, and the run's own folder holds only the
 * language files, so Tesseract would print plain text instead.
 */
export function tesseractArgs(
  image: string,
  tessdata: string,
  codes: readonly string[],
): string[] {
  for (const file of [image, tessdata]) {
    if (!file.startsWith('/')) throw new Error('A path must be absolute.');
  }
  return [
    image,
    'stdout',
    '--tessdata-dir',
    tessdata,
    '-l',
    codes.join('+'),
    '-c',
    'tessedit_create_tsv=1',
  ];
}

/** One word of Tesseract's TSV, kept with the line it is on. */
type Word = { text: string; confidence: number };

/** A line of Tesseract's TSV as it is gathered: its box in pixels and its
 *  words in order. */
type Gathered = {
  box: [number, number, number, number] | null;
  words: Word[];
};

const within = (value: number) => Math.min(1, Math.max(0, value));

/**
 * The lines in Tesseract's TSV output for one picture, as macOS's engine
 * gives them: each line's words joined by spaces, its box as shares of the
 * picture's width and height from its top left, and its confidence from 0
 * to 1, the mean of its words'. Lines with no words are left out, as is
 * anything that isn't a row of the table; a table with no page row (which
 * says the picture's size) has no lines.
 */
export function linesFromTsv(tsv: string): RecognizedLine[] {
  let width = 0;
  let height = 0;
  const lines = new Map<string, Gathered>();
  for (const row of tsv.split('\n')) {
    const cells = row.replace(/\r$/, '').split('\t');
    if (cells.length < 11) continue;
    const numbers = cells.slice(0, 11).map(Number);
    if (numbers.some((value) => !Number.isFinite(value))) continue;
    const [level, page, block, paragraph, line, , left, top, w, h, conf] =
      numbers;
    // One picture is one page; a second would be another picture's.
    if (page !== 1) continue;
    if (level === 1) {
      width = w;
      height = h;
      continue;
    }
    if (level !== 4 && level !== 5) continue;
    const key = `${block}.${paragraph}.${line}`;
    const gathered = lines.get(key) ?? { box: null, words: [] };
    lines.set(key, gathered);
    if (level === 4) {
      gathered.box = [left, top, w, h];
      continue;
    }
    // Text is the last column, and holds no tab.
    const text = cells.slice(11).join(' ').trim();
    if (text) gathered.words.push({ text, confidence: conf });
  }
  if (!(width > 0 && height > 0)) return [];
  const found: RecognizedLine[] = [];
  for (const { box, words } of lines.values()) {
    if (!box || words.length === 0) continue;
    // Kept inside the picture, whatever the table says: its edges are
    // each held within it, and the size is what is left between them.
    const [left, top, w, h] = box;
    const x = within(left / width);
    const y = within(top / height);
    const right = within((left + w) / width);
    const bottom = within((top + h) / height);
    // Tesseract gives -1 for a word it has no confidence for.
    const known = words.filter((word) => word.confidence >= 0);
    const confidence =
      known.length === 0
        ? 0
        : within(
            known.reduce((sum, word) => sum + word.confidence, 0) /
              known.length /
              100,
          );
    found.push({
      text: words.map((word) => word.text).join(' '),
      box: [x, y, Math.max(0, right - x), Math.max(0, bottom - y)],
      confidence,
    });
  }
  return found;
}

/**
 * Why Tesseract ended without reading a picture, from the last lines it
 * wrote to stderr, as the helper's codes say it so a tool's words are the
 * same on either engine: a language file it couldn't load is missing; a
 * picture it couldn't open is unreadable; anything else failed.
 */
export function tesseractFailure(stderr: readonly string[]): HelperErrorCode {
  const said = stderr.join('\n');
  if (/Failed loading language|Could not initialize tesseract/i.test(said)) {
    return 'language-missing';
  }
  if (
    /cannot read input|Error in pixRead|Unsupported image type|image file not found|Image too large/i.test(
      said,
    )
  ) {
    return 'unreadable';
  }
  return 'failed';
}
