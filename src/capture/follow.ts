// SPDX-License-Identifier: GPL-3.0-or-later
// The pictures and files FFmpeg needs to make a screen recording easier to
// follow (see shared/capture/follow.ts for what is decided): a click's ring
// in its frames, a larger pointer, and each shortcut's label in the app's
// own letters, drawn here as SVG by sharp; the lists that show them in turn,
// and the commands that move the pointer and rings. All of it goes in a
// folder the caller makes and deletes.
//
// A recording's events are found beside it in the capture folder, by its
// id: the recording itself, or the link it leaves the folder by.
//
// No Electron import, so tests run it under plain Node.
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

import {
  concatList,
  type FollowChoices,
  followGraph,
  labelsOf,
  moveCommands,
  ringsShown,
  shortcutsShown,
  steadyPath,
  type Zoom,
  zoomExpressions,
} from '../../shared/capture/follow';
import {
  checkEvents,
  eventsName,
  MAX_NOTES_BYTES,
  type RecordingEvents,
} from '../../shared/capture/notes';
import { isCaptureId } from '../../shared/capture/types';
import type { Letters } from '../../shared/images/markup';
import { filterValue } from '../../shared/media/subtitles';
import { CAPTURE_NAMED } from './store';

/**
 * The events kept beside a recording, where `input` is one in the capture
 * folder: its own file (`<id>.mov`), or its link under `named/<id>/`. Null
 * for any other file, or one with no events.
 */
export async function eventsBeside(
  input: string,
): Promise<RecordingEvents | null> {
  const name = path.basename(input);
  const parent = path.dirname(input);
  let folder: string;
  let id: string;
  const own = /^(.{36})\.mov$/.exec(name)?.[1];
  if (own && isCaptureId(own)) {
    folder = parent;
    id = own;
  } else if (
    isCaptureId(path.basename(parent)) &&
    path.basename(path.dirname(parent)) === CAPTURE_NAMED
  ) {
    id = path.basename(parent);
    folder = path.dirname(path.dirname(parent));
  } else {
    return null;
  }
  const file = path.join(folder, eventsName(id));
  // Only a file of its own, never followed out of the folder.
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.size > MAX_NOTES_BYTES) return null;
  try {
    return checkEvents(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

/** What FFmpeg is given to draw: its inputs after the recording, as
 *  arguments, and the filters, whose output is `[follow]`. */
export interface FollowWork {
  inputs: string[];
  graph: string;
}

/** Sizes on the screen, in points, made the recording's pixels. */
const RING_POINTS = 56;
const POINTER_POINTS = 1.8;
const LABEL_POINTS = 26;
const LABEL_MARGIN_POINTS = 28;

/**
 * Draws what the choices show into `folder` and says how FFmpeg draws them
 * on the recording: rings where clicks were, the steadier pointer, the
 * zooms not turned off, and shortcuts.
 */
export async function followWork(
  folder: string,
  events: RecordingEvents,
  choices: FollowChoices,
  zooms: readonly Zoom[],
  letters: () => Promise<Letters>,
): Promise<FollowWork> {
  const { width, height, scale, seconds } = events;
  const inputs: string[] = [];
  const input = (args: string[]) => {
    inputs.push(...args);
    return inputs.filter((one) => one === '-i').length;
  };
  const png = (name: string, svg: string) =>
    sharp(Buffer.from(svg)).png().toFile(path.join(folder, name));

  let rings: number | null = null;
  let ringHalf = 0;
  if (choices.clicks && events.clicks.length > 0) {
    const side = Math.max(16, Math.round(RING_POINTS * scale));
    ringHalf = side / 2;
    for (let frame = 0; frame < 8; frame++) {
      await png(`ring${frame}.png`, ringSvg(side, frame, scale));
    }
    await png('ring-none.png', emptySvg(side, side));
    const list = path.join(folder, 'rings.txt');
    await writeFile(
      list,
      concatList(ringsShown(events.clicks, seconds), (picture) =>
        picture === null ? 'ring-none.png' : `ring${picture}.png`,
      ),
    );
    rings = input(['-f', 'concat', '-i', list]);
  }

  let pointer: number | null = null;
  let steady: [number, number, number][] = [];
  let tip: [number, number] = [0, 0];
  if (choices.pointer && events.pointer.length > 0) {
    const drawn = pointerSvg(POINTER_POINTS * scale);
    tip = drawn.tip;
    await png('pointer.png', drawn.svg);
    steady = steadyPath(events.pointer, scale, events.clicks);
    pointer = input(['-loop', '1', '-i', path.join(folder, 'pointer.png')]);
  }

  let commands: string | null = null;
  if (rings !== null || pointer !== null) {
    const file = path.join(folder, 'moves.txt');
    await writeFile(
      file,
      moveCommands({
        path: pointer !== null ? steady : [],
        tip,
        clicks: rings !== null ? events.clicks : [],
        ring: ringHalf,
      }),
    );
    commands = filterValue(file);
  }

  let shortcuts: number | null = null;
  const margin = LABEL_MARGIN_POINTS * scale;
  if (choices.shortcuts && events.shortcuts.length > 0) {
    const labels = labelsOf(events.shortcuts);
    const strip = labelStrip(width, height, scale);
    const drawWith = await letters();
    for (const [index, label] of labels.entries()) {
      await png(`key${index}.png`, labelSvg(label, strip, drawWith));
    }
    await png('key-none.png', emptySvg(strip.width, strip.height));
    const list = path.join(folder, 'keys.txt');
    await writeFile(
      list,
      concatList(shortcutsShown(events.shortcuts, seconds), (picture) =>
        picture === null || picture < 0 ? 'key-none.png' : `key${picture}.png`,
      ),
    );
    shortcuts = input(['-f', 'concat', '-i', list]);
  }

  const shown = choices.zoom
    ? zooms.filter(({ number }) => !choices.zoomsOff.includes(number))
    : [];
  return {
    inputs,
    graph: followGraph({
      width,
      height,
      commands,
      rings,
      pointer,
      shortcuts,
      margin,
      zooms: zoomExpressions(shown, width),
    }),
  };
}

// ---- The pictures

const n = (value: number) => String(Math.round(value * 100) / 100);

const emptySvg = (width: number, height: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`;

/** A click's ring at frame `frame` of eight: growing and fading. */
export function ringSvg(side: number, frame: number, scale: number): string {
  const share = frame / 7;
  const stroke = Math.max(2, 3 * scale);
  const r = (side / 2 - stroke) * (0.35 + 0.65 * share);
  const fade = 1 - share * 0.85;
  const c = side / 2;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}">` +
    `<circle cx="${n(c)}" cy="${n(c)}" r="${n(r)}" fill="#ffd60a" fill-opacity="${n(0.3 * fade)}" stroke="#ffd60a" stroke-opacity="${n(fade)}" stroke-width="${n(stroke)}"/>` +
    `</svg>`
  );
}

/** The larger pointer: the Mac's arrow at `size` times a point, black with
 *  a white edge, and where its tip is in the picture. */
export function pointerSvg(size: number): {
  svg: string;
  tip: [number, number];
} {
  const edge = 1.2;
  const pad = edge + 1;
  const points: [number, number][] = [
    [0, 0],
    [0, 16.5],
    [4, 12.6],
    [6.8, 19],
    [9.6, 17.9],
    [6.9, 11.6],
    [12.2, 11.6],
  ];
  const width = Math.ceil((12.2 + 2 * pad) * size);
  const height = Math.ceil((19 + 2 * pad) * size);
  const d = points
    .map(([x, y], index) => `${index ? 'L' : 'M'}${n(x + pad)},${n(y + pad)}`)
    .join('');
  return {
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<g transform="scale(${n(size)})"><path d="${d}Z" fill="#000" stroke="#fff" stroke-width="${edge}" stroke-linejoin="round"/></g>` +
      `</svg>`,
    tip: [pad * size, pad * size],
  };
}

/** The strip each label is drawn in: as wide as the recording, and tall
 *  enough for its letters, never more than a sixth of it. */
export function labelStrip(width: number, height: number, scale: number) {
  const size = Math.max(10, Math.min(LABEL_POINTS * scale, height / 12));
  return { width, height: Math.ceil(size * 2), size };
}

/** The symbols the app's letters lack, as lines in a square a capital
 *  letter high: from its top left, one across and one down. */
const SYMBOL_PATHS: Record<string, string> = {
  '⌃': 'M0.15,0.6L0.5,0.2L0.85,0.6',
  '⌥': 'M0.05,0.25H0.35L0.65,0.8H0.95M0.6,0.25H0.95',
  '⇧': 'M0.5,0.05L0.95,0.5H0.72V0.95H0.28V0.5H0.05Z',
  '⌘':
    'M0.35,0.2V0.8M0.65,0.2V0.8M0.2,0.35H0.8M0.2,0.65H0.8' +
    'M0.35,0.2A0.15,0.15 0 1 0 0.2,0.35M0.65,0.2A0.15,0.15 0 1 1 0.8,0.35' +
    'M0.35,0.8A0.15,0.15 0 1 1 0.2,0.65M0.65,0.8A0.15,0.15 0 1 0 0.8,0.65',
  '↵': 'M0.85,0.1V0.6H0.15M0.38,0.37L0.15,0.6L0.38,0.83',
  '⇥': 'M0.05,0.5H0.8M0.55,0.25L0.8,0.5L0.55,0.75M0.92,0.2V0.8',
  '⌫': 'M0.32,0.15H0.95V0.85H0.32L0.05,0.5ZM0.52,0.35L0.77,0.65M0.77,0.35L0.52,0.65',
  '⌦': 'M0.68,0.15H0.05V0.85H0.68L0.95,0.5ZM0.23,0.35L0.48,0.65M0.48,0.35L0.23,0.65',
  '⎋': 'M0.62,0.12A0.4,0.4 0 1 1 0.12,0.55M0.12,0.12L0.45,0.45M0.12,0.12H0.38M0.12,0.12V0.38',
  '←': 'M0.9,0.5H0.1M0.4,0.2L0.1,0.5L0.4,0.8',
  '→': 'M0.1,0.5H0.9M0.6,0.2L0.9,0.5L0.6,0.8',
  '↑': 'M0.5,0.9V0.1M0.2,0.4L0.5,0.1L0.8,0.4',
  '↓': 'M0.5,0.1V0.9M0.2,0.6L0.5,0.9L0.8,0.6',
};

/** How wide a symbol is, in letter heights, with the room after it. */
const SYMBOL_ADVANCE = 1.25;

/**
 * A shortcut's label, centred in its strip on a dark rounded box: letters
 * in the app's Noto Sans, and the Mac's key symbols drawn as lines. A
 * letter the app has no shape for is left out.
 */
export function labelSvg(
  label: string,
  strip: { width: number; height: number; size: number },
  letters: Letters,
): string {
  let { size } = strip;
  const measure = (at: number) => {
    let width = 0;
    for (const letter of label) {
      width += SYMBOL_PATHS[letter]
        ? SYMBOL_ADVANCE * letters.capHeight * at
        : letters.advance(letter) * at;
    }
    return width;
  };
  const pad = size * 0.6;
  // Made smaller where it wouldn't fit across.
  const most = strip.width - 2 * pad - 8;
  const wide = measure(size);
  if (wide > most && wide > 0) size *= most / wide;
  const textWidth = measure(size);
  const boxWidth = textWidth + 2 * pad;
  const boxHeight = Math.min(strip.height, size * 1.8);
  const left = (strip.width - boxWidth) / 2;
  const top = (strip.height - boxHeight) / 2;
  const cap = letters.capHeight * size;
  const baseline = top + boxHeight / 2 + cap / 2;
  const shapes: string[] = [];
  let at = left + pad;
  for (const letter of label) {
    const symbol = SYMBOL_PATHS[letter];
    if (symbol) {
      shapes.push(
        `<path transform="translate(${n(at)} ${n(baseline - cap)}) scale(${n(cap)})" d="${symbol}" fill="none" stroke="#fff" stroke-width="${n(0.1)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      at += SYMBOL_ADVANCE * cap;
      continue;
    }
    const outline = letters.outline(letter);
    if (outline) {
      shapes.push(
        `<path transform="translate(${n(at)} ${n(baseline)}) scale(${n(size)})" d="${outline}" fill="#fff"/>`,
      );
    }
    at += letters.advance(letter) * size;
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${strip.width}" height="${strip.height}">` +
    `<rect x="${n(left)}" y="${n(top)}" width="${n(boxWidth)}" height="${n(boxHeight)}" rx="${n(boxHeight * 0.25)}" fill="#000" fill-opacity="0.72"/>` +
    shapes.join('') +
    `</svg>`
  );
}
