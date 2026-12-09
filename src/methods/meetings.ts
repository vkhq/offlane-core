// SPDX-License-Identifier: GPL-3.0-or-later
// Record Meeting as methods (see meetings/recorder.ts). A meeting is the
// person's own voice and everyone else's, so every method needs
// `files.tokens`, which no grant holds: an AI app can never start a silent
// recorder, nor read what was said. Only the caller that began a meeting
// adds to it, ends it or throws it away.
//
// In the app's own process a piece is its bytes. Over the socket, where a
// client sends only JSON, it is the same bytes written as base64, at most
// RECORDING_PIECE_BYTES of them to a call, as Record Audio's are.
//
// No Electron import: what needs the app is passed in.
import {
  isMeetingRate,
  isMeetingSource,
  MEETING_SOURCES,
  type MeetingSource,
  samplesOf,
} from '../../shared/meetings/mix';
import type { MeetingLinePage, MeetingState } from '../../shared/meetings/api';
import { MEETING_LINES_PAGE } from '../../shared/meetings/transcript';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { MeetingRecorder, MeetingSaved } from '../meetings/recorder';
import { checkJobId } from './jobs';
import { pieceBytes } from './recordings';

export type MeetingMethodsDeps = {
  meetings: Pick<
    MeetingRecorder,
    'state' | 'lines' | 'begin' | 'append' | 'finish' | 'discard'
  >;
};

/** A params object's fields; anything else, or a field not among `names`,
 *  is refused, so a caller can't hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const byId = (raw: unknown) => ({ id: checkJobId(fields(raw, ['id']).id) });

/** The streams a meeting is recorded from: each once, both unless said. */
function checkSources(value: unknown): MeetingSource[] {
  if (value === undefined) return [...MEETING_SOURCES];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MEETING_SOURCES.length ||
    !value.every(isMeetingSource) ||
    new Set(value).size !== value.length
  ) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A count from a caller: a whole number from 0 up to `most`; `fallback`
 *  where none is given, if there is one. */
function checkCount(value: unknown, most: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > most
  ) {
    throw new Error('Invalid request');
  }
  return value;
}

export function meetingMethods(
  deps: MeetingMethodsDeps,
): Method<unknown, unknown>[] {
  const { meetings } = deps;
  const methods = [
    defineMethod({
      name: 'meetings.state',
      scope: 'files.tokens',
      params: (raw) => {
        fields(raw, []);
        return {};
      },
      run: (): MeetingState => meetings.state(),
    }),
    // The transcript so far, a page at a time: a window opened late, or one
    // told it lagged, reads it again from here.
    defineMethod({
      name: 'meetings.lines',
      scope: 'files.tokens',
      params: (raw) => {
        const { after, limit } = fields(raw, ['after', 'limit']);
        return {
          after: checkCount(after, Number.MAX_SAFE_INTEGER, 0),
          limit: checkCount(limit, Number.MAX_SAFE_INTEGER, MEETING_LINES_PAGE),
        };
      },
      run: (_ctx, { after, limit }): MeetingLinePage =>
        meetings.lines(after, limit),
    }),
    defineMethod({
      name: 'meetings.begin',
      scope: 'files.tokens',
      params: (raw) => {
        const { rate, sources } = fields(raw, ['rate', 'sources']);
        if (!isMeetingRate(rate)) throw new Error('Invalid request');
        return { rate, sources: checkSources(sources) };
      },
      run: (ctx, { rate, sources }): MeetingState =>
        meetings.begin(ctx.owner, rate, sources),
    }),
    // A piece of one stream: 16-bit mono samples at the meeting's rate,
    // little-endian, and where in that stream it starts, in samples from
    // the moment the meeting began.
    defineMethod({
      name: 'meetings.append',
      scope: 'files.tokens',
      params: (raw) => {
        const { id, source, at, data } = fields(raw, [
          'id',
          'source',
          'at',
          'data',
        ]);
        if (!isMeetingSource(source)) throw new Error('Invalid request');
        return {
          id: checkJobId(id),
          source,
          at: checkCount(at, Number.MAX_SAFE_INTEGER),
          samples: samplesOf(pieceBytes(data)),
        };
      },
      run: (ctx, { id, source, at, samples }) => {
        meetings.append(ctx.owner, id, source, at, samples);
      },
    }),
    // Ends it: the last words are written, and the recording and its
    // transcript are kept. The work goes on if the call is cancelled.
    defineMethod({
      name: 'meetings.finish',
      scope: 'files.tokens',
      params: byId,
      run: (ctx, { id }): Promise<MeetingSaved> =>
        meetings.finish(ctx.owner, id),
    }),
    defineMethod({
      name: 'meetings.discard',
      scope: 'files.tokens',
      params: byId,
      run: (ctx, { id }): Promise<void> => meetings.discard(ctx.owner, id),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds Record Meeting's methods to `registry`. */
export function addMeetingMethods(
  registry: Registry,
  deps: MeetingMethodsDeps,
): void {
  for (const method of meetingMethods(deps)) registry.add(method);
}
