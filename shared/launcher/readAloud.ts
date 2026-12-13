// SPDX-License-Identifier: GPL-3.0-or-later
// Read Aloud: the selected text, what was copied, a copy in Clipboard
// History or any text result is read by one of the Mac's own voices, in
// the language the text is in. Pause, Resume, Stop and the speed are in the
// menu bar while it reads. Which voice reads which text, the speeds, where
// reading goes on from and what the menu says are decided here; the
// launcher's service (src/launcher/features/readAloud.ts) has the Mac
// helper speak. No Electron, Node or React.
import type { Voice, VoiceQuality } from '../helper/protocol';
import { detectLanguage } from '../text/detectLanguage';

export const READ_ALOUD_COMMAND = {
  id: 'command:read-aloud',
  title: 'Read Aloud',
  keywords: ['speak', 'say', 'voice', 'text to speech', 'tts', 'listen'],
} as const;

export const PAUSE_READING_COMMAND = {
  id: 'command:pause-reading',
  title: 'Pause or Resume Reading',
  keywords: ['read aloud', 'speak', 'voice', 'resume'],
} as const;

export const STOP_READING_COMMAND = {
  id: 'command:stop-reading',
  title: 'Stop Reading',
  keywords: ['read aloud', 'speak', 'voice', 'quiet', 'silence'],
} as const;

export const READ_FASTER_COMMAND = {
  id: 'command:read-faster',
  title: 'Read Faster',
  keywords: ['read aloud', 'speed', 'voice', 'quicker'],
} as const;

export const READ_SLOWER_COMMAND = {
  id: 'command:read-slower',
  title: 'Read Slower',
  keywords: ['read aloud', 'speed', 'voice'],
} as const;

export const READ_ALOUD_COMMANDS = [
  READ_ALOUD_COMMAND,
  PAUSE_READING_COMMAND,
  STOP_READING_COMMAND,
  READ_FASTER_COMMAND,
  READ_SLOWER_COMMAND,
] as const;

/** The speeds it reads at, as a share of a voice's usual pace. */
export const READING_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const USUAL_SPEED = 1;

/** The next speed up or down from `speed`, or the same at either end. */
export function nextSpeed(speed: number, way: 'faster' | 'slower'): number {
  const speeds: readonly number[] = READING_SPEEDS;
  if (way === 'faster') {
    return speeds.find((one) => one > speed) ?? speeds[speeds.length - 1];
  }
  return [...speeds].reverse().find((one) => one < speed) ?? speeds[0];
}

/** A speed as the menu says it: "1.25×". */
export const speedText = (speed: number) => `${String(speed)}×`;

/** The most text read at once; longer text is read up to a word near it. */
export const MAX_READ_CHARS = 200_000;

/** Text cut to what is read at once, at a space where there is one near
 *  the end; and whether it was cut. */
export function readableText(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_READ_CHARS) return { text, cut: false };
  const head = text.slice(0, MAX_READ_CHARS);
  const space = head.search(/\s\S*$/);
  return {
    text: space > MAX_READ_CHARS / 2 ? head.slice(0, space) : head,
    cut: true,
  };
}

/** A language's own part of a tag ("en" of "en-GB"), with Chinese told
 *  apart by its script, as the language detector tells it. */
export function languageOf(tag: string): string {
  const [language, ...rest] = tag.split('-');
  const lower = language.toLowerCase();
  if (lower !== 'zh') return lower;
  const parts = rest.map((part) => part.toLowerCase());
  if (parts.includes('hant')) return 'zh-Hant';
  if (parts.includes('hans')) return 'zh-Hans';
  return parts.some((part) => ['tw', 'hk', 'mo'].includes(part))
    ? 'zh-Hant'
    : 'zh-Hans';
}

/** The region of a tag ("GB" of "en-GB"), if it has one. */
const regionOf = (tag: string) =>
  tag
    .split('-')
    .slice(1)
    .find((part) => /^[A-Za-z]{2}$|^[0-9]{3}$/.test(part))
    ?.toUpperCase() ?? null;

const QUALITY_RANK: Record<VoiceQuality, number> = {
  premium: 0,
  enhanced: 1,
  default: 2,
};

/** Which voice reads a text: one of the Mac's; the Mac's own default,
 *  where the language can't be told and none the person reads has one;
 *  or none, where the text is in a language no voice here speaks. */
export type VoiceChoice =
  | { kind: 'voice'; voice: Voice }
  | { kind: 'default' }
  | { kind: 'missing'; language: string };

/** The languages the detector can tell. */
const KNOWN_LANGUAGES = [
  'af',
  'ar',
  'az',
  'be',
  'bg',
  'bn',
  'bs',
  'ca',
  'cs',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'eu',
  'fa',
  'fi',
  'fr',
  'gl',
  'gu',
  'he',
  'hi',
  'hr',
  'hu',
  'id',
  'is',
  'it',
  'ja',
  'kn',
  'ko',
  'lt',
  'lv',
  'ml',
  'mr',
  'ms',
  'nb',
  'nl',
  'pl',
  'pt',
  'ro',
  'ru',
  'sk',
  'sl',
  'sq',
  'sr',
  'sv',
  'ta',
  'te',
  'th',
  'tl',
  'tr',
  'ug',
  'uk',
  'ur',
  'vi',
  'zh-Hans',
  'zh-Hant',
];

/**
 * The voice for `text`: one in the language it is written in, and none
 * where no voice here speaks that, as reading it in another language's
 * voice is worse than saying so. Where the language can't be told (too
 * short, or mixed), one in the first language the person reads that has
 * a voice, else the Mac's own default. Among a language's voices, one of
 * the region the person reads it in comes first, then the best sounding,
 * then by name.
 */
export function pickVoice(
  text: string,
  voices: readonly Voice[],
  preferred: readonly string[],
): VoiceChoice {
  const languages = [
    ...new Set(voices.map(({ language }) => languageOf(language))),
  ];
  const told = detectLanguage(text, [
    ...new Set([...KNOWN_LANGUAGES, ...languages]),
  ]);
  if (told !== null && !languages.includes(told)) {
    return { kind: 'missing', language: told };
  }
  const wanted =
    told ??
    preferred.map(languageOf).find((one) => languages.includes(one)) ??
    null;
  if (wanted === null) return { kind: 'default' };
  const regions = preferred
    .filter((tag) => languageOf(tag) === wanted)
    .map(regionOf)
    .filter((region): region is string => region !== null);
  const rank = (voice: Voice) => {
    const region = regionOf(voice.language);
    const place = region === null ? -1 : regions.indexOf(region);
    return place === -1 ? regions.length : place;
  };
  const [best] = voices
    .filter((voice) => languageOf(voice.language) === wanted)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        QUALITY_RANK[a.quality] - QUALITY_RANK[b.quality] ||
        a.name.localeCompare(b.name, 'en'),
    );
  return best ? { kind: 'voice', voice: best } : { kind: 'default' };
}

/** A language's name in English: "Hindi". */
export function languageName(language: string): string {
  try {
    return (
      new Intl.DisplayNames(['en-GB'], { type: 'language' }).of(language) ??
      language
    );
  } catch {
    return language;
  }
}

/** What is said where no voice here speaks a text's language. */
export const missingVoice = (language: string) =>
  `There’s no ${languageName(language)} voice on this Mac. Add one in System Settings › Accessibility › Spoken Content.`;

/** The menu bar's line while something is read: its first words, whether
 *  it is paused, and its speed. */
export interface ReadingLine {
  title: string;
  paused: boolean;
  speed: number;
  /** "1.25×". */
  speedText: string;
}

/** The first words of what is read, for the menu. */
export function readingTitle(text: string, most = 40): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > most ? `${line.slice(0, most - 1)}…` : line;
}

/** Where reading goes on from once paused, or at a new speed: the start
 *  of the word being spoken, or the start where none has been yet. A word
 *  outside the text is ignored. */
export function resumeAt(
  text: string,
  word: { from: number; length: number } | null,
): number {
  if (!word || word.from < 0 || word.from > text.length) return 0;
  return word.from;
}
