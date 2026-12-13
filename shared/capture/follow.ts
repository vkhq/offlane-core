// SPDX-License-Identifier: GPL-3.0-or-later
// Making a screen recording easier to follow, from what was noted as it was
// made (./notes.ts): each click shown as a ring, each shortcut shown at the
// bottom, a larger pointer that moves steadily, and the picture zoomed in on
// clicks. These are choices of a tool run on the recording afterwards; the
// recording itself is never changed, and a new file is made.
//
// Everything here is decided without a disk or a screen: which zooms there
// are and when, the pointer's steadier path, when each ring and shortcut
// shows, and the FFmpeg filters that draw them. FFmpeg draws with filters
// every build has (overlay, sendcmd, zoompan, fps), on pictures the core
// draws itself, and the result is written with the encoders the other
// video tools use.
//
// Pure: no Electron, Node or React here.
import { type Modifier, type RecordingEvents, shortcutLabel } from './notes';

/** What the person chose to show, and the zooms they turned off, by their
 *  numbers from 1. */
export interface FollowChoices {
  clicks: boolean;
  shortcuts: boolean;
  pointer: boolean;
  zoom: boolean;
  zoomsOff: readonly number[];
}

/** Frames a second of what is made: steady, as macOS writes a frame only
 *  when the screen changes, and the zooms are timed by frame. */
export const FOLLOW_FPS = 30;

// ---- Zooms

/** A zoom in on clicks: from and to, in seconds, and the part of the
 *  picture that fills it at its closest, in its pixels. */
export interface Zoom {
  number: number;
  from: number;
  to: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How close a zoom comes at most, and at least: a zoom that would have to
 *  be wider to hold its clicks is split. */
export const ZOOM_MOST = 2;
export const ZOOM_LEAST = 1.4;
/** Seconds taken to zoom in, and out. */
export const ZOOM_RAMP = 0.5;
/** Seconds a zoom starts before its first click, and lasts after its
 *  last. */
const ZOOM_LEAD = 0.6;
const ZOOM_HOLD = 1.6;
/** Clicks closer in time than this share a zoom, where they fit in it. */
const ZOOM_JOIN = 2.5;
/** The share of the zoomed picture clicks are kept within. */
const ZOOM_ROOM = 0.8;
/** The most zooms one recording has. */
export const MAX_ZOOMS = 200;

/**
 * The zooms for a recording's clicks, in order. Clicks close in time and
 * place share one; each is centred on its clicks and kept inside the
 * picture, so a click by an edge zooms to that edge. Zooms never overlap:
 * one that would is ended where the next begins. Clicks off the picture
 * (on another display) have none.
 */
export function zoomsOf(
  events: Pick<RecordingEvents, 'clicks' | 'width' | 'height' | 'seconds'>,
): Zoom[] {
  const { width, height, seconds } = events;
  const clicks = events.clicks.filter(
    ([t, x, y]) =>
      t <= seconds && x >= 0 && y >= 0 && x <= width && y <= height,
  );
  type Group = {
    first: number;
    last: number;
    box: [number, number, number, number];
  };
  const groups: Group[] = [];
  const fits = ([left, top, right, bottom]: Group['box']) =>
    closest(right - left, bottom - top, width, height) >= ZOOM_LEAST;
  for (const [t, x, y] of clicks) {
    const group = groups.at(-1);
    if (group && t - group.last <= ZOOM_JOIN) {
      const box: Group['box'] = [
        Math.min(group.box[0], x),
        Math.min(group.box[1], y),
        Math.max(group.box[2], x),
        Math.max(group.box[3], y),
      ];
      if (fits(box)) {
        group.last = t;
        group.box = box;
        continue;
      }
    }
    if (groups.length >= MAX_ZOOMS) break;
    groups.push({ first: t, last: t, box: [x, y, x, y] });
  }
  const zooms: Zoom[] = [];
  for (const [index, group] of groups.entries()) {
    const [left, top, right, bottom] = group.box;
    const zoom = closest(right - left, bottom - top, width, height);
    const w = width / zoom;
    const h = height / zoom;
    const x = clamp((left + right) / 2 - w / 2, 0, width - w);
    const y = clamp((top + bottom) / 2 - h / 2, 0, height - h);
    let from = Math.max(0, group.first - ZOOM_LEAD);
    const next = groups[index + 1];
    let to = Math.min(seconds, group.last + ZOOM_HOLD);
    // Ended where the next begins, halfway between their clicks.
    if (next && to > next.first - ZOOM_LEAD) {
      to = Math.max(group.last, (group.last + next.first) / 2);
    }
    const previous = zooms.at(-1);
    const earliest = previous?.to ?? 0;
    from = Math.max(from, earliest);
    // Started sooner where it would be too short to zoom in and out, as by
    // the end of the recording; left out where even that can't be.
    if (to - from < 2 * ZOOM_RAMP)
      from = Math.max(earliest, to - 2 * ZOOM_RAMP);
    if (to - from < 2 * ZOOM_RAMP - 1e-9) continue;
    zooms.push({
      number: zooms.length + 1,
      from: round(from, 1000),
      to: round(to, 1000),
      x: round(x, 10),
      y: round(y, 10),
      width: round(w, 10),
      height: round(h, 10),
    });
  }
  return zooms;
}

/** How close a zoom can come and still hold a box of `w` by `h` within
 *  its room. */
function closest(w: number, h: number, width: number, height: number) {
  return Math.min(
    ZOOM_MOST,
    w > 0 ? (width * ZOOM_ROOM) / w : Infinity,
    h > 0 ? (height * ZOOM_ROOM) / h : Infinity,
  );
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), Math.max(low, high));

const round = (value: number, by: number) => Math.round(value * by) / by;

/** How far in a zoom is at `t`, from 0 to 1: eased in and out over its
 *  ramps. The same as the drawing's, for a face that shows it. */
export function zoomWeight(zoom: Pick<Zoom, 'from' | 'to'>, t: number): number {
  const ease = (u: number) => {
    const v = clamp(u, 0, 1);
    return v * v * (3 - 2 * v);
  };
  return ease((t - zoom.from) / ZOOM_RAMP) * ease((zoom.to - t) / ZOOM_RAMP);
}

// ---- The pointer

/** How far to each side of a moment the pointer is smoothed over, in
 *  seconds. Both sides, as the whole recording is known: smoothing only
 *  what came before would trail behind. */
const STEADY_SECONDS = 0.12;
/** The furthest the steadier pointer is drawn from the real one, in points:
 *  the recording shows the real one too, and the larger hides it only while
 *  they are together. */
const STEADY_STRAY = 3;
/** Longer than this between two places noted, in seconds, and the pointer
 *  was still: only moves are noted. */
const STILL_SECONDS = 0.1;
/** How far the drawn pointer may stray from its smoothed path between the
 *  points kept, in pixels of the recording at one pixel a point. */
const STEADY_ROOM = 1;
/** The most points the pointer's path keeps. */
export const MAX_PATH = 200_000;

/** The places noted, with the rests between them said outright: where it
 *  stopped, until it moved again. */
function withRests(
  pointer: RecordingEvents['pointer'],
): [number, number, number][] {
  const all: [number, number, number][] = [];
  for (const [index, [t, x, y]] of pointer.entries()) {
    all.push([t, x, y]);
    const next = pointer[index + 1]?.[0] ?? Infinity;
    if (next - t <= STILL_SECONDS) continue;
    const settled = t + STEADY_SECONDS;
    if (settled < next) all.push([settled, x, y]);
    const leaving = next - STEADY_SECONDS;
    if (Number.isFinite(leaving) && leaving > settled) {
      all.push([leaving, x, y]);
    }
  }
  return all;
}

/**
 * The pointer's steadier path: smoothed, so a shaking hand doesn't shake
 * it, but never far from the real one, at rest where it rests and exactly
 * at each of `clicks`; and thinned to the fewest points that keep it within
 * a pixel or so, as the drawing moves in straight lines between them.
 * `scale` is the recording's pixels to a point.
 */
export function steadyPath(
  pointer: RecordingEvents['pointer'],
  scale = 1,
  clicks: RecordingEvents['clicks'] = [],
): [number, number, number][] {
  if (pointer.length === 0) return [];
  const real = withRests(pointer);
  const stray = STEADY_STRAY * Math.max(1, scale);
  let from = 0;
  const smooth = real.map(([t, x, y]): [number, number, number] => {
    while (real[from][0] < t - STEADY_SECONDS) from += 1;
    let [sumX, sumY, weights] = [0, 0, 0];
    for (let at = from; at < real.length; at++) {
      const away = Math.abs(real[at][0] - t) / STEADY_SECONDS;
      if (real[at][0] > t && away >= 1) break;
      const weight = Math.max(0, 1 - away);
      sumX += real[at][1] * weight;
      sumY += real[at][2] * weight;
      weights += weight;
    }
    const [dx, dy] = [sumX / weights - x, sumY / weights - y];
    const share = Math.min(1, stray / Math.max(1e-9, Math.hypot(dx, dy)));
    return [t, x + dx * share, y + dy * share];
  });
  // A click's ring is drawn round where it was: the pointer is there too.
  for (const [t, x, y] of clicks) smooth.push([t, x, y]);
  smooth.sort((a, b) => a[0] - b[0]);
  const kept = thin(smooth, STEADY_ROOM * Math.max(1, scale));
  return kept
    .slice(0, MAX_PATH)
    .map(([t, px, py]) => [round(t, 1000), round(px, 10), round(py, 10)]);
}

/** The fewest of `path`'s points that keep each one within `room` of the
 *  straight line between those kept, timed as it is. */
function thin(
  path: readonly [number, number, number][],
  room: number,
): [number, number, number][] {
  if (path.length <= 2) return [...path];
  const keep = new Uint8Array(path.length);
  keep[0] = 1;
  keep[path.length - 1] = 1;
  const stack: [number, number][] = [[0, path.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop() as [number, number];
    const [ta, xa, ya] = path[a];
    const [tb, xb, yb] = path[b];
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [t, x, y] = path[i];
      const share = tb > ta ? (t - ta) / (tb - ta) : 0;
      const off = Math.hypot(
        xa + (xb - xa) * share - x,
        ya + (yb - ya) * share - y,
      );
      if (off > worst) {
        worst = off;
        at = i;
      }
    }
    if (worst > room) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return path.filter((_, index) => keep[index] === 1);
}

// ---- Rings and shortcuts

/** The frames of a click's ring, and how long each shows. */
export const RING_FRAMES = 8;
export const RING_STEP = 0.05;
/** How long a shortcut shows, unless another follows sooner. */
export const SHORTCUT_SECONDS = 1.5;

/** One picture of a sequence FFmpeg shows in turn: its number in the list
 *  of pictures drawn (null for nothing), and for how long. */
export interface Shown {
  picture: number | null;
  seconds: number;
}

/** The ring's frames in time: from each click until the next, or until its
 *  last frame, then nothing. */
export function ringsShown(
  clicks: readonly [number, ...unknown[]][],
  seconds: number,
): Shown[] {
  return shownFor(
    clicks.map(([t]) => t),
    seconds,
    (into) => {
      const frame = Math.floor(into / RING_STEP + 1e-9);
      return frame < RING_FRAMES
        ? { picture: frame, until: (frame + 1) * RING_STEP }
        : null;
    },
  );
}

/** The shortcuts' labels in time: each from when it was pressed until the
 *  next, or for a second and a half. `pictures` are the labels drawn, in
 *  the order of `labelsOf`. */
export function shortcutsShown(
  shortcuts: RecordingEvents['shortcuts'],
  seconds: number,
): Shown[] {
  const labels = labelsOf(shortcuts);
  const pictures = shortcuts.map(([, m, k]) =>
    labels.indexOf(shortcutLabel(m, k)),
  );
  return shownFor(
    shortcuts.map(([t]) => t),
    seconds,
    (into, which) =>
      into < SHORTCUT_SECONDS
        ? { picture: pictures[which], until: SHORTCUT_SECONDS }
        : null,
  );
}

/** Each label once, in the order first pressed. */
export function labelsOf(
  shortcuts: readonly [number, readonly Modifier[], string][],
): string[] {
  return [...new Set(shortcuts.map(([, m, k]) => shortcutLabel(m, k)))];
}

/**
 * A sequence of pictures in time from events at `times`: what `show` says
 * for the time since the last event (a picture until a time since it, or
 * nothing), cut short by the next event; nothing before the first, or
 * after the last is done, to `seconds`.
 */
function shownFor(
  times: readonly number[],
  seconds: number,
  show: (
    into: number,
    which: number,
  ) => { picture: number; until: number } | null,
): Shown[] {
  const shown: Shown[] = [];
  const add = (picture: number | null, length: number) => {
    if (length <= 0) return;
    const last = shown.at(-1);
    if (last && last.picture === picture) last.seconds += length;
    else shown.push({ picture, seconds: length });
  };
  let now = 0;
  for (const [which, t] of times.entries()) {
    if (t < now || t > seconds) continue;
    add(null, t - now);
    now = t;
    const end = Math.min(times[which + 1] ?? seconds, seconds);
    for (;;) {
      const next = show(now - t, which);
      if (!next) break;
      const until = Math.min(t + next.until, end);
      if (until <= now) break;
      add(next.picture, until - now);
      now = until;
    }
  }
  add(null, seconds - now);
  return shown.map(({ picture, seconds: length }) => ({
    picture,
    seconds: round(length, 1000),
  }));
}

// ---- What FFmpeg is given

/** A list FFmpeg's concat reader shows in turn, of pictures named by
 *  `name`: the last named twice, as it needs to give the last its time. */
export function concatList(
  shown: readonly Shown[],
  name: (picture: number | null) => string,
): string {
  const lines = ['ffconcat version 1.0'];
  for (const { picture, seconds } of shown) {
    lines.push(`file ${name(picture)}`, `duration ${seconds.toFixed(3)}`);
  }
  const last = shown.at(-1);
  if (last) lines.push(`file ${name(last.picture)}`);
  return `${lines.join('\n')}\n`;
}

/** A number as FFmpeg reads it in an expression: never with an exponent. */
const n = (value: number) => {
  const fixed = value.toFixed(3).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
};

/** Where something drawn off the picture waits until it is shown. */
const AWAY = -100_000;

/** A stretch of a track: from a time, where it is and how far it moves
 *  each second across and down. */
interface Stretch {
  from: number;
  at: [number, number];
  speed: [number, number];
}

/** How long each command for a track is for, in seconds. */
const COMMAND_SECONDS = 1;

/**
 * The commands that keep one drawing on its track, for FFmpeg's sendcmd.
 * FFmpeg carries a command out as the frame passes, and frames wait between
 * there and the drawing, so a command may come to it up to half a second
 * early: each says where the drawing is for the second before it too, and
 * is right for the frames still waiting.
 */
function trackCommands(name: string, track: readonly Stretch[]): string[] {
  const lines: string[] = [];
  const last = track.at(-1);
  if (!last) return lines;
  let first = 0;
  let written = '';
  for (
    let start = 0;
    start <= last.from + COMMAND_SECONDS;
    start += COMMAND_SECONDS
  ) {
    const until = start + COMMAND_SECONDS;
    // From the stretch under way as the second before begins.
    while (track[first + 1]?.from <= start - COMMAND_SECONDS) first += 1;
    let end = first;
    while (track[end + 1]?.from < until) end += 1;
    const used = track.slice(first, end + 1);
    const along = (axis: 0 | 1) =>
      used
        .map(({ from, at, speed }, index) => {
          const next = used[index + 1];
          const when = [
            ...(index > 0 ? [`gte(t,${n(from)})`] : []),
            ...(next ? [`lt(t,${n(next.from)})`] : []),
          ];
          const place = speed[axis]
            ? `(${n(at[axis])}+${n(speed[axis])}*(t-${n(from)}))`
            : `(${n(at[axis])})`;
          return [...when, place].join('*');
        })
        .join('+');
    const said = `overlay@${name} x '${along(0)}', overlay@${name} y '${along(1)}';`;
    if (said !== written) lines.push(`${n(start)} ${said}`);
    written = said;
  }
  return lines;
}

/**
 * The commands that move the pointer along its path and each ring to its
 * click: from each point, a straight line to the next. `tip` is where the
 * pointer's picture has its tip, and `ring` half the ring's picture's side.
 */
export function moveCommands({
  path,
  tip,
  clicks,
  ring,
}: {
  path: readonly [number, number, number][];
  tip: [number, number];
  clicks: readonly [number, number, number, ...unknown[]][];
  ring: number;
}): string {
  const away: Stretch = { from: 0, at: [AWAY, AWAY], speed: [0, 0] };
  const pointer = path.map(([t, x, y], index): Stretch => {
    const next = path[index + 1];
    const lasts = next ? next[0] - t : 0;
    return {
      from: t,
      at: [x - tip[0], y - tip[1]],
      speed:
        lasts > 0 ? [(next[1] - x) / lasts, (next[2] - y) / lasts] : [0, 0],
    };
  });
  const rings = clicks.map(
    ([t, x, y]): Stretch => ({
      from: t,
      at: [x - ring, y - ring],
      speed: [0, 0],
    }),
  );
  const lines = [
    ...(pointer.length > 0 ? trackCommands('pointer', [away, ...pointer]) : []),
    ...(rings.length > 0 ? trackCommands('ring', [away, ...rings]) : []),
  ];
  return `${lines.join('\n')}\n`;
}

/** The zooms' closeness and place as FFmpeg's zoompan reads them, frame by
 *  frame: each eased in and out over its ramps. Null where there are
 *  none. */
export function zoomExpressions(
  zooms: readonly Zoom[],
  width: number,
): { z: string; x: string; y: string } | null {
  if (zooms.length === 0) return null;
  const t = `(on/${FOLLOW_FPS})`;
  const ease = (u: string) => {
    const v = `clip(${u},0,1)`;
    return `${v}*${v}*(3-2*${v})`;
  };
  const weight = ({ from, to }: Zoom) =>
    `(${ease(`(${t}-${n(from)})/${ZOOM_RAMP}`)})*(${ease(`(${n(to)}-${t})/${ZOOM_RAMP}`)})`;
  // Only the zoom under way is worked out in a frame.
  const sum = (term: (zoom: Zoom) => string) =>
    zooms.map((zoom) => term(zoom)).join('+');
  const gated = (zoom: Zoom, then: string) =>
    `if(between(${t},${n(zoom.from)},${n(zoom.to)}),${then},0)`;
  const shrink = sum((zoom) =>
    gated(zoom, `${weight(zoom)}*${n(width - zoom.width)}`),
  );
  return {
    z: `${n(width)}/(${n(width)}-(${shrink}))`,
    x: sum((zoom) => gated(zoom, `${weight(zoom)}*${n(zoom.x)}`)),
    y: sum((zoom) => gated(zoom, `${weight(zoom)}*${n(zoom.y)}`)),
  };
}

/** What the drawing needs from the files the core makes: each one's input
 *  number in FFmpeg's command, where it is used, and the size of what is
 *  recorded. */
export interface GraphInputs {
  width: number;
  height: number;
  /** The commands' file, as written in the filter (quoted already). */
  commands: string | null;
  rings: number | null;
  pointer: number | null;
  shortcuts: number | null;
  /** The shortcut strip's room from the bottom, in pixels. */
  margin: number;
  zooms: { z: string; x: string; y: string } | null;
}

/**
 * The filters that draw the choices on input 0: rings and the pointer on
 * the recording, then the zooms (which carry them along), then shortcuts,
 * which stay the same size. Its output is `[follow]`.
 */
export function followGraph(inputs: GraphInputs): string {
  const { width, height } = inputs;
  const chains: string[] = [];
  const steps = [
    'setpts=PTS-STARTPTS',
    `fps=${FOLLOW_FPS}`,
    ...(inputs.commands ? [`sendcmd=f=${inputs.commands}`] : []),
  ];
  let at = 'v0';
  chains.push(`[0:v]${steps.join(',')}[${at}]`);
  const over = (input: number, name: string, place: string, pass = true) => {
    const next = `${name}d`;
    chains.push(`[${input}:v]setpts=PTS-STARTPTS[${name}]`);
    chains.push(
      `[${at}][${name}]overlay@${name}=${place}:eof_action=${pass ? 'pass' : 'repeat'}:shortest=${pass ? 0 : 1}[${next}]`,
    );
    at = next;
  };
  if (inputs.rings !== null) over(inputs.rings, 'ring', `x=${AWAY}:y=${AWAY}`);
  if (inputs.pointer !== null) {
    over(inputs.pointer, 'pointer', `x=${AWAY}:y=${AWAY}`, false);
  }
  if (inputs.zooms) {
    const { z, x, y } = inputs.zooms;
    chains.push(
      `[${at}]zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${width}x${height}:fps=${FOLLOW_FPS}[zoomed]`,
    );
    at = 'zoomed';
  }
  if (inputs.shortcuts !== null) {
    over(
      inputs.shortcuts,
      'keys',
      `x=(main_w-overlay_w)/2:y=main_h-overlay_h-${Math.round(inputs.margin)}`,
    );
  }
  chains.push(`[${at}]format=yuv420p[follow]`);
  return chains.join(';');
}

/** The choices that would change nothing for these events: none is chosen,
 *  or each chosen has nothing to show. */
export function nothingToShow(
  events: RecordingEvents,
  choices: FollowChoices,
  zooms: readonly Zoom[],
): boolean {
  const clicks = choices.clicks && events.clicks.length > 0;
  const shortcuts = choices.shortcuts && events.shortcuts.length > 0;
  const pointer = choices.pointer && events.pointer.length > 0;
  const zoom =
    choices.zoom &&
    zooms.some(({ number }) => !choices.zoomsOff.includes(number));
  return !clicks && !shortcuts && !pointer && !zoom;
}

/** What the person is told of making a recording easier to follow. Short,
 *  with no path or key. */
export const FOLLOW_WORDS = {
  notNoted:
    'Only a screen recording made in Offlane can have these, as it notes clicks while it records',
  nothing: 'There’s nothing to show: turn on something this recording has',
  keysOff: 'Shortcuts weren’t noted, as Show Shortcuts was off while recording',
  keysRefused:
    'Shortcuts weren’t noted, as Offlane wasn’t allowed in Accessibility while recording',
} as const;
