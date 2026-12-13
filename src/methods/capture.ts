// SPDX-License-Identifier: GPL-3.0-or-later
// Captures as methods: taking one, cancelling it, listing and deleting
// them, and the person's choices for them. Every one needs `launcher`,
// which only Offlane's own app holds and no grant ever may: a capture is
// a picture of the person's screen. A capture is answered by its id, never
// its file. Every argument is untrusted and checked here for its shape.
// No Electron import.
import {
  CAPTURE_DELAYS,
  type CaptureOptions,
  isCaptureDelay,
  isCaptureId,
  isCaptureTarget,
} from '../../shared/capture/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Captures } from '../capture/captures';

export type CaptureMethodsDeps = {
  captures: Pick<
    Captures,
    'take' | 'cancel' | 'list' | 'remove' | 'options' | 'setOptions'
  >;
};

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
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

export function captureMethods(
  deps: CaptureMethodsDeps,
): Method<unknown, unknown>[] {
  const { captures } = deps;
  const methods = [
    // Takes a capture: the person picks an area or a window first, where
    // that is what was asked. Answers with null where they pressed Esc or
    // it was cancelled. Closing the connection cancels it.
    defineMethod({
      name: 'capture.take',
      scope: 'launcher',
      params: (raw) => {
        const { target, delay, shadow } = fields(raw, [
          'target',
          'delay',
          'shadow',
        ]);
        if (!isCaptureTarget(target)) throw new Error('Invalid request');
        if (delay !== undefined && !isCaptureDelay(delay)) {
          throw new Error('Invalid request');
        }
        if (shadow !== undefined && typeof shadow !== 'boolean') {
          throw new Error('Invalid request');
        }
        return { target, delay, shadow };
      },
      run: async (ctx, { target, delay, shadow }) => ({
        capture: await captures.take(target, {
          signal: ctx.signal,
          ...(delay !== undefined && { delay }),
          ...(shadow !== undefined && { shadow }),
        }),
      }),
    }),
    // Ends the capture under way, from whichever caller started it.
    defineMethod({
      name: 'capture.cancel',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ cancelled: captures.cancel() }),
    }),
    // Every capture kept, newest first, without their files.
    defineMethod({
      name: 'capture.list',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({ captures: await captures.list() }),
    }),
    defineMethod({
      name: 'capture.remove',
      scope: 'launcher',
      params: (raw) => {
        const { id } = fields(raw, ['id']);
        if (!isCaptureId(id)) throw new Error('Invalid request');
        return { id };
      },
      run: async (_ctx, { id }) => {
        await captures.remove(id);
        return {};
      },
    }),
    // The person's choices for captures taken from the launcher and by
    // hotkey, and the delays there are to choose from.
    defineMethod({
      name: 'capture.options',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({
        options: await captures.options(),
        delays: [...CAPTURE_DELAYS],
      }),
    }),
    defineMethod({
      name: 'capture.setOptions',
      scope: 'launcher',
      params: (raw) => {
        const { delay, shadow } = fields(raw, ['delay', 'shadow']);
        const change: Partial<CaptureOptions> = {};
        if (delay !== undefined) {
          if (!isCaptureDelay(delay)) throw new Error('Invalid request');
          change.delay = delay;
        }
        if (shadow !== undefined) {
          if (typeof shadow !== 'boolean') throw new Error('Invalid request');
          change.shadow = shadow;
        }
        return change;
      },
      run: async (_ctx, change) => ({
        options: await captures.setOptions(change),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addCaptureMethods(
  registry: Registry,
  deps: CaptureMethodsDeps,
): void {
  for (const method of captureMethods(deps)) registry.add(method);
}
