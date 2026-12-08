// SPDX-License-Identifier: GPL-3.0-or-later
// A colour scheme of the launcher: one set of its colour tokens for light
// and one for dark, as plain data that a file or a link can carry and that
// both launchers draw by. What a scheme holds, whether one is well formed,
// whether its text can be read, and how it is written out, are all decided
// here. No Electron, Node or React imports, so the core, every face's pages
// and the unit tests load it.

/** The launcher's colour tokens a scheme sets, each `--color-launcher-<name>`
 *  in the launcher's CSS, where what each is for is written. */
export const SCHEME_TOKENS = [
  'tint',
  'ink',
  'soft',
  'faint',
  'active',
  'bar',
  'line',
  'menu',
  'field',
  'focus',
  'focus-edge',
  'focus-strong',
  'error',
  'error-soft',
  'danger',
  'done',
  'insert',
  'insert-hover',
  'calc-unit',
  'calc-operator',
  'icon-tile',
] as const;

export type SchemeToken = (typeof SCHEME_TOKENS)[number];

/** One colour for each token: `#rrggbb`, or `#rrggbbaa` with its alpha, in
 *  lower case. */
export type SchemeColours = Record<SchemeToken, string>;

/** The two sets a scheme has. */
export const SCHEME_MODES = ['light', 'dark'] as const;
export type SchemeMode = (typeof SCHEME_MODES)[number];

/** What a scheme is, apart from where it is kept. */
export interface SchemeBody {
  name: string;
  light: SchemeColours;
  dark: SchemeColours;
}

/** A scheme the launcher can be drawn by. */
export interface Scheme extends SchemeBody {
  /** A built-in's own word, or the id a saved one was given. */
  id: string;
}

/** Which of a scheme's two sets is used: always one of them, or whichever
 *  macOS is in. */
export const APPEARANCES = ['dark', 'light', 'system'] as const;
export type Appearance = (typeof APPEARANCES)[number];

export const isAppearance = (raw: unknown): raw is Appearance =>
  APPEARANCES.includes(raw as Appearance);

/** The longest name a scheme has. */
export const MAX_SCHEME_NAME = 40;

/** A scheme's id: a built-in's word, or `custom-` and what the core made. */
const SCHEME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const isSchemeId = (raw: unknown): raw is string =>
  typeof raw === 'string' && SCHEME_ID.test(raw);

const HEX = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/;

/** A colour's parts: red, green and blue from 0 to 255, alpha from 0 to 1. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** The parts of a colour written as a scheme writes one. */
export function rgbaOf(hex: string): Rgba {
  const part = (at: number) => parseInt(hex.slice(at, at + 2), 16);
  return {
    r: part(1),
    g: part(3),
    b: part(5),
    a: hex.length === 9 ? part(7) / 255 : 1,
  };
}

const two = (value: number) =>
  Math.round(Math.min(255, Math.max(0, value)))
    .toString(16)
    .padStart(2, '0');

/** A colour as a scheme writes one; the alpha is left off when it is full. */
export function hexOf({ r, g, b, a }: Rgba): string {
  const alpha = two(a * 255);
  return `#${two(r)}${two(g)}${two(b)}${alpha === 'ff' ? '' : alpha}`;
}

/** `hex` with this alpha in place of its own. */
export const withAlpha = (hex: string, a: number): string =>
  hexOf({ ...rgbaOf(hex), a });

/** `top` laid over `bottom`, which is taken as opaque. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (above: number, below: number) =>
    above * top.a + below * (1 - top.a);
  return {
    r: mix(top.r, bottom.r),
    g: mix(top.g, bottom.g),
    b: mix(top.b, bottom.b),
    a: 1,
  };
}

/** How light an opaque colour is, from 0 to 1, as WCAG 2 measures it. */
export function luminance({ r, g, b }: Rgba): number {
  const linear = (value: number) => {
    const share = value / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The contrast of `text` drawn on `ground`, from 1 to 21, as WCAG 2
 *  measures it. Text that is see-through is first laid over its ground. */
export function contrast(text: Rgba, ground: Rgba): number {
  const drawn = luminance(over(text, ground));
  const under = luminance(ground);
  return (Math.max(drawn, under) + 0.05) / (Math.min(drawn, under) + 0.05);
}

/** The least contrast text may have, and what only marks a place may have
 *  (a placeholder, the search icon), as WCAG 2 has them. */
export const TEXT_CONTRAST = 4.5;
export const MARK_CONTRAST = 3;

/**
 * What stands for the panel's material under the tint, which is the blur of
 * whatever lies behind the panel and so has no colour of its own: macOS's
 * own HUD material over a middling desktop, in each appearance. A tint that
 * lets a good deal of it through is judged with it mixed in.
 */
export const MATERIAL: Record<SchemeMode, string> = {
  dark: '#282828',
  light: '#e6e6e6',
};

/** Where text is drawn: on the panel itself, or on what lies over it. */
type Ground = 'panel' | 'active' | 'bar' | 'menu';

const GROUND_WORDS: Record<Ground, string> = {
  panel: 'on the panel',
  active: 'on the selected row',
  bar: 'on the footer’s bar',
  menu: 'in the actions menu',
};

/** Each place a token is read as text, and how much contrast it needs
 *  there. */
const READ: readonly {
  token: SchemeToken;
  what: string;
  on: readonly Ground[];
  least: number;
}[] = [
  {
    token: 'ink',
    what: 'Names',
    on: ['panel', 'active', 'bar', 'menu'],
    least: TEXT_CONTRAST,
  },
  {
    token: 'soft',
    what: 'Subtitles',
    on: ['panel', 'active', 'bar', 'menu'],
    least: TEXT_CONTRAST,
  },
  { token: 'faint', what: 'Placeholders', on: ['panel'], least: MARK_CONTRAST },
  { token: 'error', what: 'Errors', on: ['panel'], least: TEXT_CONTRAST },
  {
    token: 'error-soft',
    what: 'A failed run’s reason',
    on: ['panel'],
    least: TEXT_CONTRAST,
  },
  {
    token: 'danger',
    what: 'Actions that can’t be undone',
    on: ['panel', 'menu'],
    least: TEXT_CONTRAST,
  },
  { token: 'done', what: 'Finished runs', on: ['panel'], least: TEXT_CONTRAST },
  {
    token: 'insert',
    what: 'Placeholders to insert',
    on: ['panel'],
    least: TEXT_CONTRAST,
  },
  {
    token: 'insert-hover',
    what: 'Placeholders to insert, under the pointer,',
    on: ['panel'],
    least: TEXT_CONTRAST,
  },
  {
    token: 'calc-unit',
    what: 'A calculation’s units',
    on: ['panel', 'active'],
    least: TEXT_CONTRAST,
  },
  {
    token: 'calc-operator',
    what: 'A calculation’s operators',
    on: ['panel', 'active'],
    least: TEXT_CONTRAST,
  },
];

/** Text that can't be read well enough in one of a scheme's sets. */
export interface ContrastProblem {
  mode: SchemeMode;
  token: SchemeToken;
  /** What it has, and the least it may have. */
  ratio: number;
  least: number;
  /** A sentence for the person. */
  message: string;
}

const MODE_WORDS: Record<SchemeMode, string> = { light: 'Light', dark: 'Dark' };

/** A contrast as it is said: one decimal place, never rounded up past what
 *  it is, so 4.48 isn't said to be the 4.5 it falls short of. */
const said = (ratio: number) => (Math.floor(ratio * 10) / 10).toFixed(1);

/** Every text of one set that can't be read well enough where it is drawn. */
export function contrastProblems(
  colours: SchemeColours,
  mode: SchemeMode,
): ContrastProblem[] {
  const panel = over(rgbaOf(colours.tint), rgbaOf(MATERIAL[mode]));
  const grounds: Record<Ground, Rgba> = {
    panel,
    active: over(rgbaOf(colours.active), panel),
    bar: over(rgbaOf(colours.bar), panel),
    menu: over(rgbaOf(colours.menu), panel),
  };
  const problems: ContrastProblem[] = [];
  for (const { token, what, on, least } of READ) {
    for (const ground of on) {
      const ratio = contrast(rgbaOf(colours[token]), grounds[ground]);
      if (ratio >= least) continue;
      problems.push({
        mode,
        token,
        ratio,
        least,
        message:
          `${MODE_WORDS[mode]}: ${what} ${GROUND_WORDS[ground]} have a ` +
          `contrast of ${said(ratio)}:1. They need at least ${least}:1.`,
      });
    }
  }
  return problems;
}

/** Every text of a scheme that can't be read well enough, light then dark. */
export const schemeProblems = (scheme: SchemeBody): ContrastProblem[] =>
  SCHEME_MODES.flatMap((mode) => contrastProblems(scheme[mode], mode));

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** Whether `text` has a control character or a line break, which a name
 *  has no use for. */
const hasControl = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    );
  });

/** A scheme's name as given: trimmed, and neither empty nor too long. */
export function schemeNameOf(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('A scheme needs a name.');
  const name = raw.trim();
  if (name === '') throw new Error('A scheme needs a name.');
  if (name.length > MAX_SCHEME_NAME || hasControl(name)) {
    throw new Error(
      `A scheme’s name is at most ${MAX_SCHEME_NAME} characters, on one line.`,
    );
  }
  return name;
}

/** One set as given: a colour for every token, and nothing else. */
export function schemeColoursOf(raw: unknown, mode: SchemeMode): SchemeColours {
  const where = MODE_WORDS[mode];
  if (!isRecord(raw)) throw new Error(`The scheme has no ${mode} colours.`);
  const extra = Object.keys(raw).find(
    (key) => !SCHEME_TOKENS.includes(key as SchemeToken),
  );
  if (extra !== undefined) {
    throw new Error(
      `${where}: the scheme names a colour Offlane doesn’t have.`,
    );
  }
  const colours = {} as SchemeColours;
  for (const token of SCHEME_TOKENS) {
    const value = Object.hasOwn(raw, token) ? raw[token] : undefined;
    if (typeof value !== 'string' || value.length > 9) {
      throw new Error(`${where}: the scheme is missing “${token}”.`);
    }
    const colour = value.toLowerCase();
    if (!HEX.test(colour)) {
      throw new Error(
        `${where}: “${token}” isn’t a colour such as #1d1d1f or #ffffff99.`,
      );
    }
    colours[token] = colour;
  }
  return colours;
}

/**
 * A scheme as given by a page, a file or a link: its name and both sets,
 * each well formed. Throws, saying what is wrong, for anything else.
 * Whether it can be read is a second question (see readableScheme).
 */
export function schemeBodyOf(raw: unknown): SchemeBody {
  if (!isRecord(raw)) throw new Error('This isn’t a colour scheme.');
  return {
    name: schemeNameOf(raw.name),
    light: schemeColoursOf(raw.light, 'light'),
    dark: schemeColoursOf(raw.dark, 'dark'),
  };
}

/** A scheme as given, refused if it is badly formed or any of its text
 *  can't be read well enough: the first such text is what the error says. */
export function readableScheme(raw: unknown): SchemeBody {
  const body = schemeBodyOf(raw);
  const [problem] = schemeProblems(body);
  if (problem) throw new Error(problem.message);
  return body;
}

/** The alpha each see-through token has at least under macOS's Increase
 *  Contrast, as the launcher's CSS has for its own colours. */
const MORE_CONTRAST: Partial<Record<SchemeToken, number>> = {
  tint: 0.85,
  soft: 0.85,
  faint: 0.7,
  active: 0.22,
  bar: 0.25,
  line: 0.5,
  field: 0.1,
  focus: 0.9,
  'focus-edge': 1,
  'focus-strong': 1,
};

/** A set as it is drawn under Increase Contrast: the soft colours stronger
 *  and the lines plainer. One already stronger is left as it is. */
export function moreContrast(colours: SchemeColours): SchemeColours {
  const stronger = { ...colours };
  for (const token of SCHEME_TOKENS) {
    const least = MORE_CONTRAST[token];
    if (least === undefined) continue;
    const colour = rgbaOf(colours[token]);
    if (colour.a < least) stronger[token] = hexOf({ ...colour, a: least });
  }
  return stronger;
}

const declarations = (colours: SchemeColours) =>
  SCHEME_TOKENS.map(
    (token) => `--color-launcher-${token}:${colours[token]};`,
  ).join('');

/**
 * The CSS that draws the launcher's page by a set: each token's variable,
 * and those of Increase Contrast. The selector outweighs the stylesheet's
 * own `:root`, so these win wherever the rule is put. The colours are
 * checked again here, as the text becomes a stylesheet.
 */
export function schemeCss(colours: SchemeColours, mode: SchemeMode): string {
  const checked = schemeColoursOf(colours, mode);
  return (
    `html:root{${declarations(checked)}}` +
    `@media (prefers-contrast: more){html:root{${declarations(
      moreContrast(checked),
    )}}}`
  );
}

/** What a scheme's file says it is, and the one version there is. */
const FILE_KIND = 'offlane-colour-scheme';
const FILE_VERSION = 1;

/** The longest a scheme's file or link is read: several times what one
 *  takes. */
export const MAX_SCHEME_TEXT = 16 * 1024;

/** The name a scheme's file is offered under: its own, as far as a file's
 *  name can hold it. */
export function schemeFileName(name: string): string {
  const safe = name
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .trim()
    .slice(0, MAX_SCHEME_NAME);
  return `${safe || 'Colour Scheme'}.json`;
}

/** A scheme as its file holds it: JSON a person can read and change. */
export function schemeFileText(scheme: SchemeBody): string {
  const { name, light, dark } = schemeBodyOf(scheme);
  return `${JSON.stringify(
    { kind: FILE_KIND, version: FILE_VERSION, name, light, dark },
    null,
    2,
  )}\n`;
}

/**
 * The scheme a file's text holds. Throws, saying why, for text that is too
 * long, isn't JSON, isn't a scheme's file, is from a later Offlane, or holds
 * a scheme that is badly formed or can't be read.
 */
export function schemeFromFileText(text: unknown): SchemeBody {
  if (typeof text !== 'string' || text.length > MAX_SCHEME_TEXT) {
    throw new Error('This file is too large to be a colour scheme.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This file isn’t a colour scheme.');
  }
  if (!isRecord(raw) || raw.kind !== FILE_KIND) {
    throw new Error('This file isn’t a colour scheme.');
  }
  if (raw.version !== FILE_VERSION) {
    throw new Error('This colour scheme needs a newer Offlane.');
  }
  return readableScheme(raw);
}

/** What a scheme's link starts with; the rest is its file's text, packed. */
export const SCHEME_LINK = 'offlane://scheme/';

/** What a link's packed part is made of: URL-safe base64. */
const PACKED = /^[A-Za-z0-9_-]+$/;

/** A scheme as a link that adds it when opened. */
export function schemeLink(scheme: SchemeBody): string {
  const { name, light, dark } = schemeBodyOf(scheme);
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      kind: FILE_KIND,
      version: FILE_VERSION,
      name,
      light,
      dark,
    }),
  );
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const packed = btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  return `${SCHEME_LINK}${packed}`;
}

/** The packed part of a scheme's link, or null for any other text. Only
 *  what it is made of is looked at; what it holds is read afterwards. */
export function schemeLinkPayload(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_SCHEME_TEXT * 2) return null;
  if (!raw.toLowerCase().startsWith(SCHEME_LINK)) return null;
  const packed = raw.slice(SCHEME_LINK.length);
  return PACKED.test(packed) ? packed : null;
}

/** The scheme a link holds. Throws, saying why, as a file's text does. */
export function schemeFromLink(raw: unknown): SchemeBody {
  const packed = schemeLinkPayload(raw);
  if (packed === null) throw new Error('This link isn’t a colour scheme.');
  let text: string;
  try {
    const binary = atob(packed.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('This link isn’t a colour scheme.');
  }
  try {
    return schemeFromFileText(text);
  } catch (error) {
    // A link is no file, whatever was wrong with what it held.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace('This file', 'This link'));
  }
}
