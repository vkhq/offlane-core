// SPDX-License-Identifier: GPL-3.0-or-later
// Copy Text from Screen: the person picks an area of the screen with
// macOS's own selection, and the text in it is copied. Where the area holds
// a QR code or a barcode, what it says is offered instead: a web link is
// shown in full in a view first, never opened by itself, and anything else
// a code holds is only ever copied. What is copied, what is offered, the
// rows and notes for each, and which links may be opened are decided here;
// the launcher's service (src/launcher/features/screenText.ts) takes the
// picture and reads it. No Electron, Node or React.
import type { CodeType, FoundCode } from '../helper/protocol';
import type { OverlayView } from './overlay';
import type { ActionId, LauncherItem } from './types';
import type { ListView } from './views';

export const SCREEN_TEXT_COMMAND = {
  id: 'command:copy-screen-text',
  title: 'Copy Text from Screen',
  keywords: [
    'ocr',
    'read',
    'capture',
    'recognise',
    'recognize',
    'qr code',
    'barcode',
    'scan',
  ],
} as const;

/** The rows of the view a reading is offered in: each code found, by its
 *  place, the text found, and the row that asks for Screen Recording. */
const PREFIX = 'screen-code:';
export const SCREEN_TEXT_ROW_ID = `${PREFIX}text`;
export const SCREEN_ALLOW_ID = `${PREFIX}allow`;

/** The row of the code at `place` in a reading. */
export const screenCodeId = (place: number) => `${PREFIX}${place}`;

/** Whether an item id is one of this view's rows. */
export const isScreenTextId = (itemId: string) => itemId.startsWith(PREFIX);

/** The place of the code a row is for, or null for any other row. */
export function screenCodeOf(itemId: string): number | null {
  if (!itemId.startsWith(PREFIX)) return null;
  const rest = itemId.slice(PREFIX.length);
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(rest)) return null;
  return Number(rest);
}

/** The id of the note shown once something is copied, or nothing found. */
export const SCREEN_TEXT_OVERLAY_ID = 'screen-text';
export const SCREEN_TEXT_OVERLAY_MS = 1600;

/** The longest web link offered to be opened: anything longer is only
 *  copied, as no one can read it to check where it goes. */
export const MAX_OPENED_LINK = 2048;

/** The most codes offered from one area, and the most of a code's or the
 *  text's characters shown in a row's side pane: a view stays far under
 *  what one answer on the socket may hold. What is copied is whole. */
export const MAX_OFFERED_CODES = 20;
export const MAX_SHOWN_TEXT = 4000;

/** Text cut to what a side pane shows. */
const shownText = (text: string) =>
  text.length > MAX_SHOWN_TEXT ? `${text.slice(0, MAX_SHOWN_TEXT - 1)}…` : text;

/** What a code says, as it is offered: a web link that may be opened, by
 *  the address it opens and the site that is; or anything else, which is
 *  only copied. */
export type CodeContent =
  | { kind: 'link'; url: string; host: string }
  | { kind: 'text' };

// Spaces, control characters and those that hide or turn text around,
// which no link a person should open has.
const NOT_IN_LINK =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/**
 * What a code's text is: a link that may be opened only if it is a whole
 * http or https address, with nothing before its host (a name and password
 * there can make one site look like another) and nothing in it that hides
 * part of it. The address offered is as the URL parser writes it, so a
 * name in other scripts shows as the punycode it really opens.
 */
export function codeContent(text: string): CodeContent {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OPENED_LINK) {
    return { kind: 'text' };
  }
  if (NOT_IN_LINK.test(trimmed)) return { kind: 'text' };
  if (!/^https?:\/\//i.test(trimmed)) return { kind: 'text' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { kind: 'text' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'text' };
  }
  if (url.username !== '' || url.password !== '' || url.hostname === '') {
    return { kind: 'text' };
  }
  if (url.href.length > MAX_OPENED_LINK) return { kind: 'text' };
  return { kind: 'link', url: url.href, host: url.hostname };
}

/** What each kind of code is called. */
export const CODE_NAMES: Record<CodeType, string> = {
  qr: 'QR Code',
  aztec: 'Aztec Code',
  'data-matrix': 'Data Matrix Code',
  pdf417: 'PDF417 Code',
  barcode: 'Barcode',
};

/** What reading the area found: its text, or null where no engine could
 *  read it here, and its codes, or null where they couldn't be looked for. */
export interface ScreenReading {
  text: string | null;
  codes: readonly FoundCode[] | null;
}

/** What is done with a reading. */
export type ScreenOutcome =
  /** Nothing in it: said so. */
  | { kind: 'nothing' }
  /** Its text couldn't be read on this Mac, and it had no code. */
  | { kind: 'no-engine' }
  /** Text alone, or one code that isn't a link: copied at once. */
  | { kind: 'copy'; text: string; what: 'text' | CodeType }
  /** A link, several codes, or text and codes: offered in a view, with
   *  nothing copied or opened until the person picks. */
  | { kind: 'offer'; text: string | null; codes: FoundCode[] };

/** Whether text holds anything but spaces. */
const hasText = (text: string | null): text is string =>
  text !== null && text.trim() !== '';

/** What is done with what was read in the area. */
export function screenOutcome(reading: ScreenReading): ScreenOutcome {
  const codes = (reading.codes ?? []).filter((code) => code.text !== '');
  const text = hasText(reading.text) ? reading.text.trim() : null;
  if (codes.length === 0) {
    if (text) return { kind: 'copy', text, what: 'text' };
    return reading.text === null ? { kind: 'no-engine' } : { kind: 'nothing' };
  }
  const [only] = codes;
  if (codes.length === 1 && !text && codeContent(only.text).kind === 'text') {
    return { kind: 'copy', text: only.text, what: only.type };
  }
  return { kind: 'offer', text, codes: codes.slice(0, MAX_OFFERED_CODES) };
}

/** A line of text cut to fit a row. */
function firstLine(text: string, most = 200): string {
  const line = text.split(/\r\n|\r|\n/, 1)[0].trim();
  return line.length > most ? `${line.slice(0, most - 1)}…` : line;
}

/** How many lines a text has, in words. */
function linesOf(text: string): string {
  const count = text.split(/\r\n|\r|\n/).filter((line) => line.trim()).length;
  return count === 1 ? '1 line' : `${count} lines`;
}

/** The actions a code's row has: a link opens, after it is seen in full,
 *  and is copied; anything else is only copied. */
export function codeActions(code: Pick<FoundCode, 'text'>): ActionId[] {
  return codeContent(code.text).kind === 'link'
    ? ['open-link', 'copy-screen-text']
    : ['copy-screen-text'];
}

/** The row of one code found. A link's title is the whole address it
 *  opens, and its site is said again beside it. */
export function codeRow(code: FoundCode, place: number): LauncherItem {
  const content = codeContent(code.text);
  const name = CODE_NAMES[code.type];
  const shown = content.kind === 'link' ? content.url : code.text;
  return {
    id: screenCodeId(place),
    source: 'screen-code',
    title: content.kind === 'link' ? content.url : firstLine(code.text),
    subtitle:
      content.kind === 'link' ? `${name} · Opens ${content.host}` : name,
    actions: codeActions(code),
    detail: {
      text: shownText(shown),
      metadata: [
        { label: 'Kind', value: name },
        ...(content.kind === 'link'
          ? [{ label: 'Opens', value: content.host }]
          : []),
      ],
    },
  };
}

/** The row of the text found beside the codes. */
export function textRow(text: string): LauncherItem {
  return {
    id: SCREEN_TEXT_ROW_ID,
    source: 'screen-code',
    title: firstLine(text),
    subtitle: `Text · ${linesOf(text)}`,
    actions: ['copy-screen-text'],
    detail: {
      text: shownText(text),
      metadata: [{ label: 'Lines', value: linesOf(text) }],
    },
  };
}

/** The view a reading with codes is offered in. */
export function offerView(
  outcome: Extract<ScreenOutcome, { kind: 'offer' }>,
): ListView {
  return {
    type: 'list',
    title: 'Found on Screen',
    detail: 'side',
    sections: [
      {
        title: outcome.codes.length === 1 ? 'Code' : 'Codes',
        items: outcome.codes.map((code, place) => codeRow(code, place)),
      },
      {
        title: 'Text',
        items: outcome.text ? [textRow(outcome.text)] : [],
      },
    ],
  };
}

/** The view shown where Screen Recording isn't allowed: one row that asks
 *  for it. Nothing is taken until it is. */
export function allowView(): ListView {
  return {
    type: 'list',
    title: SCREEN_TEXT_COMMAND.title,
    sections: [
      {
        items: [
          {
            id: SCREEN_ALLOW_ID,
            source: 'screen-code',
            title: 'Allow Screen Recording',
            subtitle: 'Needed to read text on the screen',
            actions: ['allow-screen-recording'],
          },
        ],
      },
    ],
  };
}

/** What a row of the view offers, by its id. */
export function rowActions(
  itemId: string,
  codes: readonly Pick<FoundCode, 'text'>[] | null,
  text: string | null,
): ActionId[] {
  if (itemId === SCREEN_ALLOW_ID) return ['allow-screen-recording'];
  if (itemId === SCREEN_TEXT_ROW_ID) return text ? ['copy-screen-text'] : [];
  const place = screenCodeOf(itemId);
  const code = place === null ? undefined : codes?.[place];
  return code ? codeActions(code) : [];
}

/** The note said near the pointer once something is copied, or nothing
 *  was found. */
export function screenNote(
  outcome: Exclude<ScreenOutcome, { kind: 'offer' }>,
): OverlayView {
  const content = ((): OverlayView['content'] => {
    switch (outcome.kind) {
      case 'nothing':
        return { kind: 'hud', title: 'No Text Found', tone: 'warning' };
      case 'no-engine':
        return {
          kind: 'hud',
          title: 'Text Can’t Be Read Here',
          detail: 'Download a text engine in Settings › Engines',
          tone: 'warning',
        };
      case 'copy':
        return outcome.what === 'text'
          ? {
              kind: 'hud',
              title: 'Text Copied',
              detail: linesOf(outcome.text),
              tone: 'done',
            }
          : {
              kind: 'hud',
              title: `${CODE_NAMES[outcome.what]} Copied`,
              detail: firstLine(outcome.text, 60),
              tone: 'done',
            };
    }
  })();
  return {
    type: 'overlay',
    id: SCREEN_TEXT_OVERLAY_ID,
    place: { at: 'pointer' },
    content,
    clickThrough: true,
    ms: SCREEN_TEXT_OVERLAY_MS,
  };
}
