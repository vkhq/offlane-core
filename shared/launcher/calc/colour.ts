// SPDX-License-Identifier: GPL-3.0-or-later
// Colours in the calculator: "#e5432a in hsl", "#e5432a at 50%", "mix red and
// blue", "lighten teal by 20%", "#fff on #e5432a" for how well one reads on
// the other. Text in, text out, without the maths engine. No Electron, Node
// or React imports.
import { MAX_INPUT } from './nl';
import type { CalcOutcome } from './types';

/** A colour in sRGB: each part from 0 to 1. */
export interface Colour {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

/** The ways a colour is written out. */
export type ColourFormat = 'hex' | 'rgb' | 'hsl' | 'oklch' | 'swiftui';

export const COLOUR_FORMATS: readonly ColourFormat[] = [
  'hex',
  'rgb',
  'hsl',
  'oklch',
  'swiftui',
];

/** One way to copy an answer. */
export interface ColourCopy {
  format: ColourFormat;
  /** The action's name: "Copy as Hex". */
  title: string;
  /** What is copied. */
  value: string;
}

/** How well text reads on its ground, by WCAG's levels. `aa-large` passes AA
 *  for large text only. */
export type ContrastLevel = 'aaa' | 'aa' | 'aa-large' | 'fail';

/** A colour worked out, or how two compare. */
export interface ColourAnswer extends CalcOutcome {
  /** What to show beside the answer, each as hex: the colour, or for a
   *  contrast the text's colour and then its ground's. */
  swatch: string[];
  /** The answer in every format; none for a contrast, which is a number. */
  copies: ColourCopy[];
  /** For a contrast: its ratio, not rounded, and the level it reaches. */
  contrast?: { ratio: number; level: ContrastLevel };
}

/** A colour as it was read. */
export interface ReadColour {
  colour: Colour;
  /** How it was written. */
  format: ColourFormat | 'name';
  /** Whether it was outside sRGB, and its parts were cut off to fit. */
  clipped: boolean;
}

// CSS's named colours, a name and then its hex. The "grey" spellings are
// read as their "gray" twins, so each is here once.
const NAMES = new Map<string, string>();
{
  const table =
    'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 ' +
    'azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 ' +
    'blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a ' +
    'burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e ' +
    'coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c ' +
    'cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b ' +
    'darkgray a9a9a9 darkgreen 006400 darkkhaki bdb76b darkmagenta 8b008b ' +
    'darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc ' +
    'darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f ' +
    'darkslateblue 483d8b darkslategray 2f4f4f darkturquoise 00ced1 ' +
    'darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 ' +
    'dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 ' +
    'forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff ' +
    'gold ffd700 goldenrod daa520 gray 808080 green 008000 ' +
    'greenyellow adff2f honeydew f0fff0 hotpink ff69b4 indianred cd5c5c ' +
    'indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa ' +
    'lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd ' +
    'lightblue add8e6 lightcoral f08080 lightcyan e0ffff ' +
    'lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 ' +
    'lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa ' +
    'lightskyblue 87cefa lightslategray 778899 lightsteelblue b0c4de ' +
    'lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 ' +
    'magenta ff00ff maroon 800000 mediumaquamarine 66cdaa ' +
    'mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db ' +
    'mediumseagreen 3cb371 mediumslateblue 7b68ee ' +
    'mediumspringgreen 00fa9a mediumturquoise 48d1cc ' +
    'mediumvioletred c71585 midnightblue 191970 mintcream f5fffa ' +
    'mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 ' +
    'oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 ' +
    'orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 ' +
    'paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 ' +
    'peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd ' +
    'powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 ' +
    'rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 ' +
    'sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d ' +
    'silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 ' +
    'snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c ' +
    'teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 ' +
    'violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 ' +
    'yellow ffff00 yellowgreen 9acd32 transparent 00000000';
  const words = table.split(' ');
  for (let index = 0; index < words.length; index += 2) {
    NAMES.set(words[index], words[index + 1]);
  }
}

/** The names a colour can be typed by, in CSS's own spelling. */
export const colourNames: ReadonlySet<string> = new Set(NAMES.keys());

const clamp = (value: number, low = 0, high = 1) =>
  Math.min(high, Math.max(low, value));

// ---- Reading

const NUMBER = String.raw`(?:\d+\.?\d*|\.\d+)`;

/** One value inside brackets: a number, and what it is counted in. */
const VALUE = new RegExp(`^([-+]?${NUMBER})(%|deg|°|rad|grad|turn)?$`);

interface Value {
  number: number;
  unit: string | undefined;
}

/** The values between a function's brackets, however they are parted: by
 *  commas, by spaces, or with a stroke before the alpha. */
function valuesOf(inside: string): Value[] | null {
  const words = inside
    .replace(/[,/]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  if (words.length !== 3 && words.length !== 4) return null;
  const values: Value[] = [];
  for (const word of words) {
    const match = VALUE.exec(word);
    if (!match) return null;
    values.push({ number: Number(match[1]), unit: match[2] });
  }
  return values;
}

/** Part of a whole: a percentage, or a number out of `whole`. Null for an
 *  angle. */
function partOf({ number, unit }: Value, whole: number): number | null {
  if (unit === '%') return number / 100;
  return unit === undefined ? number / whole : null;
}

const TURNS: Record<string, number> = {
  deg: 360,
  '°': 360,
  rad: 2 * Math.PI,
  grad: 400,
  turn: 1,
};

/** A hue in degrees, from 0 up to 360. Null for a percentage. */
function hueOf({ number, unit }: Value): number | null {
  if (unit === '%') return null;
  const degrees = (number / TURNS[unit ?? 'deg']) * 360;
  return ((degrees % 360) + 360) % 360;
}

function alphaOf(value: Value | undefined): number | null {
  if (!value) return 1;
  const alpha = partOf(value, 1);
  return alpha === null ? null : clamp(alpha);
}

function fromHex(digits: string): Colour | null {
  if (![3, 4, 6, 8].includes(digits.length)) return null;
  if (!/^[0-9a-f]+$/i.test(digits)) return null;
  const full =
    digits.length < 6 ? digits.replace(/./g, (digit) => digit + digit) : digits;
  const part = (at: number) => parseInt(full.slice(at, at + 2), 16) / 255;
  return {
    red: part(0),
    green: part(2),
    blue: part(4),
    alpha: full.length === 8 ? part(6) : 1,
  };
}

/** Red, green and blue of a hue in degrees, with how strong and how light. */
function fromHsl(
  hue: number,
  saturation: number,
  lightness: number,
): [number, number, number] {
  const reach = saturation * Math.min(lightness, 1 - lightness);
  const part = (offset: number) => {
    const place = (offset + hue / 30) % 12;
    return lightness - reach * Math.max(-1, Math.min(place - 3, 9 - place, 1));
  };
  return [part(0), part(8), part(4)];
}

/** A colour's hue in degrees, and how strong and how light it is. */
export function toHsl({ red, green, blue }: Colour): [number, number, number] {
  const most = Math.max(red, green, blue);
  const least = Math.min(red, green, blue);
  const lightness = (most + least) / 2;
  const spread = most - least;
  if (spread === 0) return [0, 0, lightness];
  const saturation = spread / (1 - Math.abs(2 * lightness - 1));
  const hue =
    most === red
      ? ((green - blue) / spread + 6) % 6
      : most === green
        ? (blue - red) / spread + 2
        : (red - green) / spread + 4;
  return [hue * 60, saturation, lightness];
}

/** A part of sRGB as light adds up, and back. */
const toLinear = (part: number) =>
  part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
const fromLinear = (light: number) =>
  light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055;

/** A colour's lightness, chroma and hue in OKLCH. */
export function toOklch({
  red,
  green,
  blue,
}: Colour): [number, number, number] {
  const [r, g, b] = [toLinear(red), toLinear(green), toLinear(blue)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const b2 = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const hue = (Math.atan2(b2, a) * 180) / Math.PI;
  return [lightness, Math.hypot(a, b2), (hue + 360) % 360];
}

/** Red, green and blue of an OKLCH colour: outside 0 to 1 where sRGB has no
 *  such colour. */
function fromOklch(
  lightness: number,
  chroma: number,
  hue: number,
): [number, number, number] {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Further outside sRGB than rounding leaves a colour written in OKLCH by
 *  `writeColour`: one step of a part's 255. */
const OUTSIDE = 1 / 255;

const FUNCTION = /^(rgba?|hsla?|oklch)\((.*)\)$/;
const SWIFTUI = new RegExp(
  `^color\\(red: ?(${NUMBER}), ?green: ?(${NUMBER}), ?blue: ?(${NUMBER})(?:, ?opacity: ?(${NUMBER}))?\\)$`,
);

/**
 * Reads one colour: hex with 3, 4, 6 or 8 digits, `rgb()`, `hsl()`,
 * `oklch()`, a CSS name, or SwiftUI's `Color(red:green:blue:)`. Null if it
 * isn't one.
 */
export function parseColour(input: string): ReadColour | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, ' ');
  if (text.startsWith('#')) {
    const colour = fromHex(text.slice(1));
    return colour && { colour, format: 'hex', clipped: false };
  }
  // "dark red" is darkred, and "grey" is CSS's gray.
  const name = text.replace(/ /g, '').replace(/grey/, 'gray');
  const named = NAMES.get(name);
  if (named !== undefined) {
    const colour = fromHex(named);
    return colour && { colour, format: 'name', clipped: false };
  }
  const swift = SWIFTUI.exec(text);
  if (swift) {
    const [red, green, blue] = swift.slice(1, 4).map((part) => clamp(+part));
    const alpha = swift[4] === undefined ? 1 : clamp(Number(swift[4]));
    return {
      colour: { red, green, blue, alpha },
      format: 'swiftui',
      clipped: false,
    };
  }
  const match = FUNCTION.exec(text);
  const values = match && valuesOf(match[2]);
  if (!match || !values) return null;
  const alpha = alphaOf(values[3]);
  if (alpha === null) return null;
  const kind = match[1].slice(0, 3);
  let parts: (number | null)[];
  if (kind === 'rgb') {
    parts = values.slice(0, 3).map((value) => partOf(value, 255));
  } else if (kind === 'hsl') {
    const hue = hueOf(values[0]);
    const saturation = partOf(values[1], 100);
    const lightness = partOf(values[2], 100);
    if (hue === null || saturation === null || lightness === null) return null;
    parts = fromHsl(hue, clamp(saturation), clamp(lightness));
  } else {
    const lightness = partOf(values[0], 1);
    // A chroma of 100% is 0.4, as CSS has it.
    const chroma =
      values[1].unit === '%' ? values[1].number * 0.004 : partOf(values[1], 1);
    const hue = hueOf(values[2]);
    if (lightness === null || chroma === null || hue === null) return null;
    parts = fromOklch(clamp(lightness), Math.max(0, chroma), hue);
  }
  const [red, green, blue] = parts;
  if (red === null || green === null || blue === null) return null;
  return {
    colour: { red: clamp(red), green: clamp(green), blue: clamp(blue), alpha },
    format: kind === 'rgb' ? 'rgb' : kind === 'hsl' ? 'hsl' : 'oklch',
    clipped:
      kind === 'okl' &&
      [red, green, blue].some((part) => part < -OUTSIDE || part > 1 + OUTSIDE),
  };
}

// ---- Writing

/** A number to so many places, with no noughts left on its end. */
const written = (value: number, places: number) => {
  const rounded = Number(value.toFixed(places));
  return String(rounded === 0 ? 0 : rounded);
};

const byteOf = (part: number) => Math.round(clamp(part) * 255);

const isSolid = ({ alpha }: Colour) => written(alpha, 3) === '1';

/** A colour written out. Each format keeps enough places to be read back as
 *  the same colour, to within one step of a part's 255. */
export function writeColour(colour: Colour, format: ColourFormat): string {
  const { red, green, blue, alpha } = colour;
  const solid = isSolid(colour);
  const opacity = written(alpha, 3);
  switch (format) {
    case 'hex': {
      const parts = solid ? [red, green, blue] : [red, green, blue, alpha];
      const digits = parts.map((part) =>
        byteOf(part).toString(16).padStart(2, '0'),
      );
      return `#${digits.join('')}`;
    }
    case 'rgb': {
      const parts = [red, green, blue].map(byteOf).join(', ');
      return solid ? `rgb(${parts})` : `rgba(${parts}, ${opacity})`;
    }
    case 'hsl': {
      const [hue, saturation, lightness] = toHsl(colour);
      const parts = `${written(hue, 1)}, ${written(saturation * 100, 1)}%, ${written(lightness * 100, 1)}%`;
      return solid ? `hsl(${parts})` : `hsla(${parts}, ${opacity})`;
    }
    case 'oklch': {
      const [lightness, chroma, hue] = toOklch(colour);
      const strength = written(chroma, 4);
      // A grey has no hue to speak of.
      const angle = strength === '0' ? '0' : written(hue, 2);
      const parts = `${written(lightness, 4)} ${strength} ${angle}`;
      return solid ? `oklch(${parts})` : `oklch(${parts} / ${opacity})`;
    }
    case 'swiftui': {
      const parts = `red: ${written(red, 3)}, green: ${written(green, 3)}, blue: ${written(blue, 3)}`;
      return solid ? `Color(${parts})` : `Color(${parts}, opacity: ${opacity})`;
    }
  }
}

const FORMAT_LABELS: Record<ColourFormat, string> = {
  hex: 'Hex',
  rgb: 'RGB',
  hsl: 'HSL',
  oklch: 'OKLCH',
  swiftui: 'SwiftUI',
};

/** A colour in every format, each with the name of the action that copies
 *  it. */
export function colourCopies(colour: Colour): ColourCopy[] {
  return COLOUR_FORMATS.map((format) => ({
    format,
    title: `Copy as ${FORMAT_LABELS[format]}`,
    value: writeColour(colour, format),
  }));
}

// ---- Working out

/** Two colours mixed in sRGB, `share` of it the first: from 0 to 1. What
 *  shows through one counts for less. */
export function mixColours(first: Colour, second: Colour, share = 0.5): Colour {
  const [a, b] = [first.alpha * share, second.alpha * (1 - share)];
  const alpha = a + b;
  const part = (one: number, other: number) =>
    alpha === 0 ? 0 : (one * a + other * b) / alpha;
  return {
    red: part(first.red, second.red),
    green: part(first.green, second.green),
    blue: part(first.blue, second.blue),
    alpha,
  };
}

/** A colour made lighter by so much of HSL's lightness, from -1 to 1: less
 *  than nothing darkens it. */
export function lightenColour(colour: Colour, by: number): Colour {
  const [hue, saturation, lightness] = toHsl(colour);
  const [red, green, blue] = fromHsl(hue, saturation, clamp(lightness + by));
  return { red, green, blue, alpha: colour.alpha };
}

/** One colour seen over another that is solid. */
function over(top: Colour, under: Colour): Colour {
  const part = (above: number, below: number) =>
    above * top.alpha + below * (1 - top.alpha);
  return {
    red: part(top.red, under.red),
    green: part(top.green, under.green),
    blue: part(top.blue, under.blue),
    alpha: 1,
  };
}

/** How bright a solid colour is, as WCAG works it out, its own threshold
 *  kept. */
function luminanceOf({ red, green, blue }: Colour): number {
  const light = (part: number) =>
    part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  return 0.2126 * light(red) + 0.7152 * light(green) + 0.0722 * light(blue);
}

const WHITE: Colour = { red: 1, green: 1, blue: 1, alpha: 1 };

/** WCAG's contrast ratio of text on a ground, from 1 to 21. A ground that
 *  shows through is taken to lie on white. */
export function contrastRatio(text: Colour, ground: Colour): number {
  const under = over(ground, WHITE);
  const [a, b] = [luminanceOf(over(text, under)), luminanceOf(under)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The level a ratio reaches for text of ordinary size. */
export function contrastLevel(ratio: number): ContrastLevel {
  if (ratio >= 7) return 'aaa';
  if (ratio >= 4.5) return 'aa';
  return ratio >= 3 ? 'aa-large' : 'fail';
}

const LEVEL_LABELS: Record<ContrastLevel, string> = {
  aaa: 'AAA',
  aa: 'AA',
  'aa-large': 'AA for large text only',
  fail: 'Fails AA',
};

// ---- Questions

const FORMAT_WORDS: Record<string, ColourFormat> = {
  hex: 'hex',
  rgb: 'rgb',
  rgba: 'rgb',
  hsl: 'hsl',
  hsla: 'hsl',
  oklch: 'oklch',
  swiftui: 'swiftui',
  'swift ui': 'swiftui',
  swift: 'swiftui',
};

const PERCENT = String.raw`(\d+(?:\.\d+)?) ?%`;
const TARGET = new RegExp(
  `^(.+) (?:in|to|as|into) (${Object.keys(FORMAT_WORDS).join('|')})$`,
);
const ALPHA = new RegExp(
  `^(.+?) (?:at|@|with) (?:${PERCENT}(?: (?:alpha|opacity))?|(${NUMBER}) (?:alpha|opacity))$`,
);
const MIX = /^(?:mix|blend) (.+?) (?:and|with|\+) (.+)$/;
const SHARE = new RegExp(`^(?:${PERCENT} (?:of )?)?(.+?)(?: ${PERCENT})?$`);
const LIGHTEN = new RegExp(`^(lighten|darken) (.+?)(?: (?:by )?${PERCENT})?$`);
const LIGHTER = new RegExp(`^(.+?) (?:${PERCENT} )?(lighter|darker)$`);
const ON = /^(.+?) (?:on|vs\.?|versus|against|over) (.+)$/;
const CONTRAST = /^contrast (?:of |between |for )?(.+?) (?:and|with) (.+)$/;

/** A colour in a question, and how to say it back. */
interface Operand extends ReadColour {
  said: string;
  /** Whether an alpha was given after it. */
  faded: boolean;
}

/** A colour, perhaps with an alpha after it: "#e5432a at 50%". */
function operandOf(text: string): Operand | null {
  const sayAs = (read: ReadColour, typed: string) =>
    read.format === 'swiftui'
      ? writeColour(read.colour, 'swiftui')
      : read.format === 'name'
        ? typed.replace(/ /g, '')
        : typed;
  const whole = parseColour(text);
  if (whole) return { ...whole, said: sayAs(whole, text), faded: false };
  const match = ALPHA.exec(text);
  const read = match && parseColour(match[1]);
  if (!match || !read) return null;
  const alpha =
    match[2] === undefined ? Number(match[3]) : Number(match[2]) / 100;
  if (alpha > 1) return null;
  return {
    ...read,
    colour: { ...read.colour, alpha },
    said: `${sayAs(read, match[1])} at ${written(alpha * 100, 1)}%`,
    faded: true,
  };
}

/** The answer that is a colour, written as `format`. */
function answerOf(
  colour: Colour,
  format: ColourFormat,
  expression: string,
  clipped: boolean,
): ColourAnswer {
  const result = writeColour(colour, format);
  return {
    result,
    copy: result,
    expression: clipped ? `${expression}, clipped to sRGB` : expression,
    swatch: [writeColour(colour, 'hex')],
    copies: colourCopies(colour),
  };
}

/** The format an answer made from a colour is given in: the colour's own,
 *  and hex for a name. */
const formatOf = ({ format }: ReadColour): ColourFormat =>
  format === 'name' ? 'hex' : format;

/** Two colours and how much of the first, from "red 30% and blue". Shares
 *  given for both are taken as parts of their sum. */
function readMix(left: string, right: string) {
  const sides = [left, right].map((side) => {
    // "red at 50%" is an alpha, not a share.
    const whole = operandOf(side);
    if (whole) return { operand: whole, share: null };
    const match = SHARE.exec(side);
    const operand = match && operandOf(match[2]);
    if (!match || !operand) return null;
    const share = match[1] ?? match[3];
    return { operand, share: share === undefined ? null : Number(share) };
  });
  const [first, second] = sides;
  if (!first || !second) return null;
  if ([first.share, second.share].some((share) => (share ?? 0) > 100)) {
    return null;
  }
  const total =
    first.share !== null && second.share !== null
      ? first.share + second.share
      : 100;
  if (total === 0) return null;
  const share = (first.share ?? 100 - (second.share ?? 50)) / total;
  return { first: first.operand, second: second.operand, share };
}

/**
 * Reads a question about colours and answers it: a colour in another format,
 * with another alpha, mixed with a second, lighter or darker, or how well it
 * reads on a second. Null if it isn't one. A name alone is a word like any
 * other ("tan", "gold"), so it is answered only when asked outright, with
 * "=" or "colour" before it or a format after.
 */
export function readColour(input: string): ColourAnswer | null {
  if (input.length > MAX_INPUT) return null;
  let text = input.trim().toLowerCase().replace(/\s+/g, ' ');
  const plain = text.replace(/^=+ ?/, '').replace(/^(?:colou?r|convert) /, '');
  const asked = plain !== text;
  text = plain.replace(/ ?(?:\?|=)$/, '');
  const tail = TARGET.exec(text);
  const target = tail ? FORMAT_WORDS[tail[2]] : undefined;
  if (tail) text = tail[1];
  const into = target ? ` → ${FORMAT_LABELS[target]}` : '';

  const mix = MIX.exec(text);
  if (mix) {
    const read = readMix(mix[1], mix[2]);
    if (!read) return null;
    const { first, second, share } = read;
    const percent = (part: number) => `${written(part * 100, 1)}%`;
    return answerOf(
      mixColours(first.colour, second.colour, share),
      target ?? formatOf(first),
      `${percent(share)} ${first.said} + ${percent(1 - share)} ${second.said}${into}`,
      first.clipped || second.clipped,
    );
  }

  const lighten = LIGHTEN.exec(text);
  const lighter = lighten ? null : LIGHTER.exec(text);
  if (lighten || lighter) {
    const [verb, typed, amount] = lighten
      ? [lighten[1], lighten[2], lighten[3]]
      : [lighter?.[3] ?? '', lighter?.[1] ?? '', lighter?.[2]];
    const operand = operandOf(typed);
    const by = amount === undefined ? 10 : Number(amount);
    if (!operand || by > 100) return null;
    const darkens = verb.startsWith('dark');
    return answerOf(
      lightenColour(operand.colour, (darkens ? -by : by) / 100),
      target ?? formatOf(operand),
      `${operand.said} ${darkens ? 'darkened' : 'lightened'} by ${written(by, 1)}%${into}`,
      operand.clipped,
    );
  }

  const pair = CONTRAST.exec(text) ?? ON.exec(text.replace(/^contrast /, ''));
  if (pair) {
    const [above, ground] = [operandOf(pair[1]), operandOf(pair[2])];
    // A ratio has no format to be given in.
    if (!above || !ground || target) return null;
    const ratio = contrastRatio(above.colour, ground.colour);
    const level = contrastLevel(ratio);
    // Cut short, never rounded up: 4.499 doesn't pass as 4.5.
    const shown = `${written(Math.floor(ratio * 100 + 1e-9) / 100, 2)}:1`;
    return {
      result: `${shown} · ${LEVEL_LABELS[level]}`,
      copy: shown,
      expression: `${above.said} on ${ground.said}`,
      swatch: [
        writeColour(above.colour, 'hex'),
        writeColour(ground.colour, 'hex'),
      ],
      copies: [],
      contrast: { ratio, level },
    };
  }

  const operand = operandOf(text);
  if (!operand) return null;
  const { faded } = operand;
  if (!asked && !target && !faded && operand.format === 'name') return null;
  // With nothing asked of it, hex is shown as RGB and anything else as hex;
  // a new alpha is shown the way the colour was written.
  const format =
    target ??
    (faded ? formatOf(operand) : operand.format === 'hex' ? 'rgb' : 'hex');
  const expression =
    faded && !target
      ? operand.said
      : `${operand.said} → ${FORMAT_LABELS[format]}`;
  return answerOf(operand.colour, format, expression, operand.clipped);
}
