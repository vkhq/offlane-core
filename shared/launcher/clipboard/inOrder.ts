// SPDX-License-Identifier: GPL-3.0-or-later
// Paste in Order: copies picked in Clipboard History, or collected as they
// are copied, pasted back one at a time, each by a press of one hotkey, or
// all at once with something between them. What it pastes and when it ends
// are decided here; the clipboard, the keys and the screen are the
// feature's (src/launcher/features/clipboard/inOrder.ts). No Electron, Node
// or React imports, so main, the launcher page and the unit tests load it.
import type { OverlayView } from '../overlay';
import { SAVE_FOLDER_COMMAND } from '../../folder/launcherCommands';

/** How long it lasts after it was last used: started, added to or pasted
 *  from. */
export const IN_ORDER_MS = 10 * 60_000;
/** The most copies it pastes in one go. */
export const MAX_IN_ORDER = 50;

/** The command that pastes the next one, which is given a hotkey. */
export const PASTE_NEXT_ID = 'command:paste-next-in-order';
/** The command that starts collecting what is copied from now on. */
export const COLLECT_ID = 'command:collect-copies';
/** The command that ends it, for a Mac where Esc can't be heard. */
export const STOP_IN_ORDER_ID = 'command:stop-paste-in-order';

/** Those no link may run: any app or page can open a link, and one that
 *  pastes copies kept in clipboard history into the app in front would
 *  hand them to it; nor may one make Offlane write to its folder whenever
 *  it likes. A hotkey is pressed by the person alone. */
export const NOT_LINKED: readonly string[] = [
  PASTE_NEXT_ID,
  COLLECT_ID,
  SAVE_FOLDER_COMMAND.id,
];

export const IN_ORDER_COMMANDS = [
  {
    id: PASTE_NEXT_ID,
    title: 'Paste Next in Order',
    keywords: [
      'paste in order',
      'sequence',
      'queue',
      'one by one',
      'clipboard',
    ],
  },
  {
    id: COLLECT_ID,
    title: 'Start Collecting',
    keywords: ['collect copies', 'paste in order', 'queue', 'clipboard'],
  },
  {
    id: STOP_IN_ORDER_ID,
    title: 'Stop Paste in Order',
    keywords: ['end', 'cancel', 'collecting', 'queue', 'clipboard'],
  },
] as const;

/** What goes between copies pasted all together. */
export type JoinWith = 'line' | 'comma' | 'space';

export const JOIN_WITH: Record<JoinWith, { between: string; title: string }> = {
  line: { between: '\n', title: 'Paste All Together, One per Line' },
  comma: { between: ', ', title: 'Paste All Together, with Commas' },
  space: { between: ' ', title: 'Paste All Together, with Spaces' },
};

export const isJoinWith = (value: unknown): value is JoinWith =>
  typeof value === 'string' && Object.hasOwn(JOIN_WITH, value);

/** Texts pasted all together: each as it was copied, with `how` between. */
export const joinTexts = (texts: readonly string[], how: JoinWith) =>
  texts.join(JOIN_WITH[how].between);

/**
 * One under way. Copies are named by their number in clipboard history,
 * never by what they hold, so one deleted meanwhile is simply skipped.
 */
export interface InOrder {
  /** Collecting what is copied, or pasting what was picked or collected. */
  mode: 'collect' | 'paste';
  ids: number[];
  /** How many have been pasted, or skipped as gone: the next is `ids[done]`. */
  done: number;
  /** How many were pasted. */
  pasted: number;
  /** When it ends by itself, if not used again before. */
  until: number;
}

/** Picked copies, in the order picked, ready to paste; null for none. The
 *  same copy picked twice is pasted once, where it was first picked. */
export function startPasting(
  ids: readonly number[],
  now: number,
): InOrder | null {
  const once = [...new Set(ids)].slice(0, MAX_IN_ORDER);
  if (once.length === 0) return null;
  return {
    mode: 'paste',
    ids: once,
    done: 0,
    pasted: 0,
    until: now + IN_ORDER_MS,
  };
}

/** Collecting from now on: nothing yet. */
export const startCollecting = (now: number): InOrder => ({
  mode: 'collect',
  ids: [],
  done: 0,
  pasted: 0,
  until: now + IN_ORDER_MS,
});

/** Whether it has ended by itself, unused for too long. */
export const expired = (state: InOrder, now: number) => now >= state.until;

/**
 * A copy was made. It is added only while collecting: once pasting has
 * begun, nothing copied joins, so what is pasted is what was asked for.
 * Copying the same thing again adds it again, as it may be wanted twice.
 * Null where nothing changes.
 */
export function collected(
  state: InOrder,
  id: number,
  now: number,
): InOrder | null {
  if (state.mode !== 'collect' || expired(state, now)) return null;
  if (state.ids.length >= MAX_IN_ORDER) return null;
  return { ...state, ids: [...state.ids, id], until: now + IN_ORDER_MS };
}

/** What a press of the hotkey does. */
export type NextStep =
  /** Pastes `id`, the `place`th of `total`; `state` is what is left. */
  | { kind: 'paste'; id: number; place: number; total: number; state: InOrder }
  /** Nothing is left to paste (every one left was deleted meanwhile). */
  | { kind: 'empty' }
  /** It was unused for too long. */
  | { kind: 'expired' }
  /** Collecting, with nothing copied yet. */
  | { kind: 'nothing-yet' };

/**
 * The next copy to paste. Collecting stops at the first press, so a copy
 * made while pasting isn't added. Those deleted meanwhile (`exists` says)
 * are skipped, and not counted in the total.
 */
export function takeNext(
  state: InOrder,
  exists: (id: number) => boolean,
  now: number,
): NextStep {
  if (expired(state, now)) return { kind: 'expired' };
  if (state.mode === 'collect' && state.ids.length === 0) {
    return { kind: 'nothing-yet' };
  }
  let done = state.done;
  while (done < state.ids.length && !exists(state.ids[done])) done += 1;
  if (done >= state.ids.length) return { kind: 'empty' };
  const left = state.ids.slice(done + 1).filter(exists).length;
  const place = state.pasted + 1;
  return {
    kind: 'paste',
    id: state.ids[done],
    place,
    total: place + left,
    state: {
      ...state,
      mode: 'paste',
      done: done + 1,
      pasted: place,
      until: now + IN_ORDER_MS,
    },
  };
}

/** Whether the last one has been pasted, so it ends. */
export const finished = (state: InOrder) =>
  state.mode === 'paste' && state.done >= state.ids.length;

/** The count shown as each is pasted: "2 of 5". */
export const countLine = (place: number, total: number) =>
  `${place} of ${total}`;

/** Picks a copy, or unpicks it if it was: the picks in their order. */
export function togglePick(picks: readonly number[], id: number): number[] {
  if (picks.includes(id)) return picks.filter((one) => one !== id);
  return picks.length >= MAX_IN_ORDER ? [...picks] : [...picks, id];
}

/** The small note on screen while it lasts, and how it ended. */
export const IN_ORDER_OVERLAY_ID = 'paste-in-order';

/** How long the note that it ended stays. */
const ENDED_MS = 2500;
/** How long any other note stays: it is shown again at each copy and
 *  each paste, and never stays on screen should the core stop. */
const NOTE_MS = 60_000;

/** What the note says. `hotkey` is Paste Next in Order's, as shown, if it
 *  has one. */
export type InOrderNote =
  | { kind: 'collecting'; count: number; hotkey: string | null }
  | { kind: 'ready'; total: number; hotkey: string | null }
  | { kind: 'pasted'; place: number; total: number }
  | { kind: 'ended'; why: 'done' | 'stopped' | 'expired' | 'secure' };

/** How the next one is pasted, in words. */
const pressLine = (hotkey: string | null) =>
  hotkey
    ? `Press ${hotkey} to paste each. Esc stops.`
    : 'Give Paste Next in Order a hotkey to paste each. Esc stops.';

/** The overlay for a note: a HUD at the top of the screen, which takes no
 *  keys or clicks. One that says it ended goes by itself. */
export function inOrderOverlay(note: InOrderNote): OverlayView {
  const hud = (
    title: string,
    detail: string,
    tone: 'plain' | 'done' | 'warning' = 'plain',
  ): OverlayView['content'] => ({ kind: 'hud', title, detail, tone });
  const content = (() => {
    switch (note.kind) {
      case 'collecting':
        return hud(
          note.count === 0
            ? 'Collecting Copies'
            : `Collected ${note.count} ${note.count === 1 ? 'Copy' : 'Copies'}`,
          note.count === 0
            ? 'Copy as usual, then paste them back in order.'
            : pressLine(note.hotkey),
        );
      case 'ready':
        return hud(`Paste in Order: ${note.total}`, pressLine(note.hotkey));
      case 'pasted':
        return hud(
          countLine(note.place, note.total),
          note.place === note.total ? 'All pasted.' : 'Esc stops.',
          note.place === note.total ? 'done' : 'plain',
        );
      case 'ended':
        return note.why === 'done'
          ? hud('Paste in Order', 'All pasted.', 'done')
          : note.why === 'secure'
            ? hud(
                'Paste in Order Stopped',
                'A password field has the keys.',
                'warning',
              )
            : note.why === 'expired'
              ? hud('Paste in Order Ended', 'It wasn’t used for 10 minutes.')
              : hud('Paste in Order Stopped', 'Nothing more is pasted.');
    }
  })();
  return {
    type: 'overlay',
    id: IN_ORDER_OVERLAY_ID,
    place: { at: 'top' },
    content,
    clickThrough: true,
    ms:
      note.kind === 'ended' ||
      (note.kind === 'pasted' && note.place === note.total)
        ? ENDED_MS
        : NOTE_MS,
  };
}
