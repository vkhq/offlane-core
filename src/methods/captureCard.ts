// SPDX-License-Identifier: GPL-3.0-or-later
// The capture cards as methods, for the face that draws them: the stack,
// the pointer or the keyboard on a card, the keyboard moving between them,
// and what a card does. Each needs `launcher`, which only Offlane's own app
// holds and no grant ever may, as a card is a picture of the person's
// screen; what a card does comes back as effects holding paths, which only
// the app's own process carries out. `capture.file` gives that process the
// picture's path, to draw a card or a pinned picture from: it needs
// `files.tokens`, as other paths do. Every argument is untrusted and
// checked here for its shape.
//
// No Electron import.
import { isCardAction } from '../../shared/capture/card';
import { isCaptureId } from '../../shared/capture/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { CaptureCards } from '../capture/card';
import type { Captures } from '../capture/captures';

export type CaptureCardMethodsDeps = {
  cards: Pick<CaptureCards, 'state' | 'hold' | 'moveKeys' | 'act'>;
  captures: Pick<Captures, 'namedPathOf'>;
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

/** The fields, with a capture's id among them. */
function withId(
  raw: unknown,
  names: readonly string[],
): Record<string, unknown> & { id: string } {
  const given = fields(raw, names);
  if (!isCaptureId(given.id)) throw new Error('Invalid request');
  return { ...given, id: given.id };
}

export function captureCardMethods(
  deps: CaptureCardMethodsDeps,
): Method<unknown, unknown>[] {
  const { cards, captures } = deps;
  const methods = [
    // The cards, the pictures pinned and the card the keyboard reaches.
    // A face that asks draws them; until one has, a capture is told of by
    // a note by the pointer instead.
    defineMethod({
      name: 'capture.cards',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => cards.state(),
    }),
    // The pointer or the keyboard came onto a card (`on`), or left it.
    defineMethod({
      name: 'capture.card.hold',
      scope: 'launcher',
      params: (raw) => {
        const { id, on } = withId(raw, ['id', 'on']);
        if (typeof on !== 'boolean') throw new Error('Invalid request');
        return { id, on };
      },
      run: (_ctx, { id, on }) => cards.hold(id, on),
    }),
    // Tab, or ⇧Tab (`back`), on the card the keyboard reaches.
    defineMethod({
      name: 'capture.card.moveKeys',
      scope: 'launcher',
      params: (raw) => {
        const { back } = fields(raw, ['back']);
        if (back !== undefined && typeof back !== 'boolean') {
          throw new Error('Invalid request');
        }
        return { back: back === true };
      },
      run: (_ctx, { back }) => cards.moveKeys(back),
    }),
    // Does something with a card or a pinned picture: a note for the
    // person, and the effects the app then carries out in order.
    defineMethod({
      name: 'capture.card.act',
      scope: 'launcher',
      params: (raw) => {
        const { id, action, recipe } = withId(raw, ['id', 'action', 'recipe']);
        if (!isCardAction(action)) throw new Error('Invalid request');
        if (recipe !== undefined && typeof recipe !== 'string') {
          throw new Error('Invalid request');
        }
        return { id, action, recipe };
      },
      run: (ctx, { id, action, recipe }) =>
        cards.act(id, action, recipe, ctx.signal),
    }),
    // Where a capture's picture is, for the app's own process to draw it;
    // null for one that isn't kept.
    defineMethod({
      name: 'capture.file',
      scope: 'files.tokens',
      params: (raw) => {
        const { id } = withId(raw, ['id']);
        return { id };
      },
      run: async (_ctx, { id }) => ({
        path: await captures.namedPathOf(id),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addCaptureCardMethods(
  registry: Registry,
  deps: CaptureCardMethodsDeps,
): void {
  for (const method of captureCardMethods(deps)) registry.add(method);
}
