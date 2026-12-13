// SPDX-License-Identifier: GPL-3.0-or-later
// Joining the stretches of a recording that are kept, as FFmpeg's filter
// graph: what Cut Silences, and cutting by words, hand FFmpeg.
//
// The file is split once, in order, at every place a kept stretch starts or
// ends (`segment` and `asegment`), so it is read only once whatever the
// number of cuts, and each kept piece is joined after the last by
// `concat`. Concat starts the picture and the sound of every piece
// together, so they stay together however many cuts there are, rather than
// drifting by a little at each. Each join fades the sound out and in over a
// few milliseconds, so it never clicks.
//
// No Electron, Node or React imports.
import type { TimeRange } from '../text/words';

/** How long the sound fades out before a join and in after it, in
 *  seconds. Cuts already land at the quietest moment near them; this
 *  takes away what is left of a click. */
export const JOIN_FADE = 0.005;

/** A time as the graph gives it: to the microsecond. */
const at = (seconds: number) => seconds.toFixed(6);

/** One piece the file is split into, and whether it is kept. */
interface Piece {
  start: number;
  end: number;
  kept: boolean;
}

/** The pieces a file `length` seconds long is split into for `kept`: every
 *  kept stretch, and what lies between, in order. */
export function piecesOf(kept: readonly TimeRange[], length: number): Piece[] {
  const marks = new Set<string>();
  for (const range of kept) {
    for (const edge of [range.start, range.end]) {
      if (edge > 0 && edge < length) marks.add(at(edge));
    }
  }
  const points = [0, ...[...marks].map(Number).sort((a, b) => a - b), length];
  const pieces: Piece[] = [];
  for (let index = 0; index + 1 < points.length; index++) {
    const start = points[index];
    const end = points[index + 1];
    if (!(end > start)) continue;
    const middle = (start + end) / 2;
    pieces.push({
      start,
      end,
      kept: kept.some((range) => range.start <= middle && middle < range.end),
    });
  }
  return pieces;
}

/**
 * The filter graph that keeps the stretches `kept` of input 0, a file
 * `length` seconds long: its first video stream with `video`, and its
 * first audio stream, each cut alike and joined in order. It ends in the
 * outputs `[v]` (with `video`) and `[a]`, to be mapped. Null where nothing
 * is kept, which is no file at all.
 */
export function joinGraph(
  kept: readonly TimeRange[],
  length: number,
  { video }: { video: boolean },
): string | null {
  const pieces = piecesOf(kept, length);
  const keptPieces = pieces.filter((piece) => piece.kept);
  if (keptPieces.length === 0) return null;
  if (pieces.length === 1) {
    return video ? '[0:v:0]null[v];[0:a:0]anull[a]' : '[0:a:0]anull[a]';
  }
  const marks = pieces
    .slice(1)
    .map((piece) => at(piece.start))
    .join('|');
  const parts: string[] = [];
  const outs = (prefix: string) =>
    pieces.map((_, index) => `[${prefix}${index}]`).join('');
  if (video) parts.push(`[0:v:0]segment=timestamps=${marks}${outs('v')}`);
  parts.push(`[0:a:0]asegment=timestamps=${marks}${outs('a')}`);
  const joined: string[] = [];
  pieces.forEach((piece, index) => {
    if (!piece.kept) {
      if (video) parts.push(`[v${index}]nullsink`);
      parts.push(`[a${index}]anullsink`);
      return;
    }
    const span = piece.end - piece.start;
    const fade = Math.min(JOIN_FADE, span / 2);
    const sound = ['asetpts=PTS-STARTPTS'];
    // No fade at the very start or end of the file: nothing is joined there.
    if (piece.start > 0) sound.push(`afade=t=in:d=${at(fade)}`);
    if (piece.end < length) {
      sound.push(`afade=t=out:st=${at(span - fade)}:d=${at(fade)}`);
    }
    if (video) parts.push(`[v${index}]setpts=PTS-STARTPTS[V${index}]`);
    parts.push(`[a${index}]${sound.join(',')}[A${index}]`);
    joined.push(video ? `[V${index}][A${index}]` : `[A${index}]`);
  });
  parts.push(
    `${joined.join('')}concat=n=${joined.length}:v=${video ? 1 : 0}:a=1${video ? '[v]' : ''}[a]`,
  );
  return parts.join(';\n');
}

/** The seconds `kept` holds. */
export const keptSeconds = (kept: readonly TimeRange[]) =>
  kept.reduce((sum, range) => sum + Math.max(0, range.end - range.start), 0);

/**
 * `kept` with each end moved to the nearest frame of a video at `fps`
 * frames a second, so every piece holds whole frames. Otherwise concat
 * pads a piece's sound with silence to the end of its last frame, which
 * over many cuts adds seconds; the move is at most half a frame, which the
 * joins' fades cover. Stretches that come to touch or hold no frame are
 * joined or dropped. As given where the rate isn't known.
 */
export function onFrames(
  kept: readonly TimeRange[],
  fps: number | null,
  length: number,
): TimeRange[] {
  if (!fps || !Number.isFinite(fps) || fps <= 0 || fps > 1000) {
    return kept.map((range) => ({ ...range }));
  }
  const frame = (seconds: number) =>
    seconds >= length ? length : Math.round(seconds * fps) / fps;
  const moved: TimeRange[] = [];
  for (const range of kept) {
    const start = frame(range.start);
    const end = frame(range.end);
    if (!(end > start)) continue;
    const last = moved.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else moved.push({ start, end });
  }
  return moved;
}
