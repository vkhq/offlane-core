// SPDX-License-Identifier: GPL-3.0-or-later
// Screen Colour Sampler: the person picks a colour anywhere on screen with
// macOS's own magnifier (which needs no permission), and it is copied as
// hex, with the last ten kept in Recent Colours, where each can be copied
// in every format the calculator writes colours in. What a colour picked
// is, how the ones kept are read and ordered, the rows they are listed as
// and the note shown once one is copied are decided here. No Electron,
// Node or React.
import { type Colour, type ColourFormat, writeColour } from './calc/colour';
import type { CalcAnswer } from './calc/types';
import type { OverlayView } from './overlay';

export const PICK_COLOUR_COMMAND = {
  id: 'command:pick-colour',
  title: 'Pick Colour from Screen',
  keywords: [
    'colour',
    'color',
    'picker',
    'eyedropper',
    'sampler',
    'sample',
    'screen',
    'hex',
  ],
} as const;

export const RECENT_COLOURS_COMMAND = {
  id: 'command:recent-colours',
  title: 'Recent Colours',
  keywords: ['colour', 'color', 'picked', 'sampler', 'palette', 'hex'],
} as const;

/** The most colours kept. */
export const MAX_RECENT_COLOURS = 10;

/** The formats a colour picked is offered in first; the row of one kept
 *  offers every format a calculator's colour has. */
export const PICKED_FORMATS: readonly ColourFormat[] = [
  'hex',
  'rgb',
  'hsl',
  'swiftui',
];

/** One colour kept: as hex, and when it was picked (ms), its id too. */
export interface KeptColour {
  hex: string;
  at: number;
}

/** Hex as a colour picked is kept: six digits, lower case. */
const HEX = /^#[0-9a-f]{6}$/;

/** Each part of a colour picked, from 0 to 1. A little past either end is
 *  taken as the end: a display's colour turned into sRGB can stray. */
function partOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < -0.01 || value > 1.01) return null;
  return Math.min(Math.max(value, 0), 1);
}

/**
 * The colour macOS says was picked, in sRGB, as the native part gives it;
 * null if it isn't one. Picked off a screen, it is always solid.
 */
export function pickedColour(value: unknown): Colour | null {
  if (typeof value !== 'object' || value === null) return null;
  const { red, green, blue } = value as Record<string, unknown>;
  const parts = [partOf(red), partOf(green), partOf(blue)];
  if (parts.some((part) => part === null)) return null;
  const [r, g, b] = parts as number[];
  return { red: r, green: g, blue: b, alpha: 1 };
}

/** A colour in each format it is offered in once picked. */
export function pickedCopies(colour: Colour): Record<ColourFormat, string> {
  const copies = {} as Record<ColourFormat, string>;
  for (const format of PICKED_FORMATS) {
    copies[format] = writeColour(colour, format);
  }
  return copies;
}

/**
 * The colours kept once `hex` is picked at `now`: it first, the same one
 * picked before taken out of its old place, and ten at most. Its time is
 * its id, so it is always later than the newest before it.
 */
export function keepColour(
  kept: readonly KeptColour[],
  hex: string,
  now: number,
): KeptColour[] {
  if (!HEX.test(hex)) return [...kept];
  const at = Math.max(now, (kept[0]?.at ?? 0) + 1);
  const others = kept.filter((one) => one.hex !== hex);
  return [{ hex, at }, ...others].slice(0, MAX_RECENT_COLOURS);
}

/** The colours kept, as launcher.json holds them, which isn't trusted:
 *  each sound one, the newest first, no colour or time twice, ten at most. */
export function readKeptColours(value: unknown): KeptColour[] {
  if (!Array.isArray(value)) return [];
  const read: KeptColour[] = [];
  const hexes = new Set<string>();
  const times = new Set<number>();
  for (const one of value as unknown[]) {
    if (typeof one !== 'object' || one === null) continue;
    const { hex, at } = one as Record<string, unknown>;
    if (typeof hex !== 'string' || !HEX.test(hex) || hexes.has(hex)) continue;
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) {
      continue;
    }
    if (times.has(at)) continue;
    hexes.add(hex);
    times.add(at);
    read.push({ hex, at });
  }
  return read.sort((a, b) => b.at - a.at).slice(0, MAX_RECENT_COLOURS);
}

/** The prefix of a kept colour's item id. It is a calculator's row in
 *  every other way, so it is drawn with its swatch and copied as one. */
const COLOUR_ID = 'calc:colour-';

/** A kept colour's item id. */
export const colourItemId = (kept: KeptColour) => `${COLOUR_ID}${kept.at}`;

/** A kept colour as a calculator's answer: its hex, and how much red,
 *  green and blue it has. Every format is copied from it. */
export function colourAnswer(kept: KeptColour): CalcAnswer {
  const red = Number.parseInt(kept.hex.slice(1, 3), 16) / 255;
  const green = Number.parseInt(kept.hex.slice(3, 5), 16) / 255;
  const blue = Number.parseInt(kept.hex.slice(5, 7), 16) / 255;
  return {
    result: kept.hex,
    copy: kept.hex,
    expression: writeColour({ red, green, blue, alpha: 1 }, 'rgb'),
  };
}

/** The overlay that says a colour picked was copied. */
export const PICKED_OVERLAY_ID = 'colour-picked';
/** How long it shows. */
export const PICKED_OVERLAY_MS = 1600;

/** The note, near the pointer, that a colour picked was copied. Clicks go
 *  through it: it is only to be read. */
export function pickedOverlay(hex: string): OverlayView {
  return {
    type: 'overlay',
    id: PICKED_OVERLAY_ID,
    place: { at: 'pointer' },
    content: {
      kind: 'hud',
      title: `Copied ${hex}`,
      detail: 'Recent Colours has it in other formats',
      tone: 'done',
    },
    clickThrough: true,
    ms: PICKED_OVERLAY_MS,
  };
}
