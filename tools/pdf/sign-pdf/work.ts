// What Sign PDF makes of what is placed on its pages: where things snap to
// (empty signature fields, and lines labelled "Signature", "Sign here",
// "Date" or "Initials"), what the main button says and why it can't be
// pressed, what a run sends, and the handler's check of what it is sent.
// Pure, so the page, the handler and the tests all load it.

import {
  type Box,
  type FieldValue,
  type TextColour,
  isTextColour,
} from '../../../shared/pdf/jobs';
import {
  type Carried,
  type Thing,
  MAX_THINGS,
  TEXT_SIZES,
} from '../../../shared/pdf/place';
import {
  type SignatureInfo,
  isSignatureId,
} from '../../../shared/pdf/signatures';
import { MAX_TARGETS, type SnapTarget } from '../../../shared/pdf/snap';
import { type FormField, type Word, fold } from '../../../shared/pdf/text';
import { isBlank } from '../../../shared/pdf/typing';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-signed';

/**
 * Whether a signed copy can be saved: the job that writes what is placed
 * into the file is in. Left as a switch so the button's words for a
 * version that can't save stay tested.
 */
export const SAVES = true;

/** Why the main button is off while saving isn't there yet. */
export const NOT_YET =
  'Saving a signed copy comes in a later version of Offlane. You can place everything now.';

/** Why the main button is off with nothing on the pages. */
export const NOTHING_PLACED = 'Place your signature on a page first.';

/** Why it is off with nothing placed or filled in, on a form. */
export const NOTHING_DONE = 'Place your signature or fill in a field first.';

/** Why it is off while a placed signature's picture is gone. */
export const PICTURE_GONE =
  'A signature placed here was deleted. Remove it, or place another.';

/** Said by the handler when what the page sent can't be read. */
export const UNREADABLE =
  'What was placed on the pages couldn’t be read. Place it again and save.';

/** Said by the handler when a placed signature can't be found. */
export const SIGNATURE_GONE =
  'A signature placed on the PDF was deleted. Place it again and save.';

/** The line under the main button: what a signature here is, and isn't. */
export const NOT_A_CERTIFICATE =
  'This adds a picture of your signature. It isn’t a certificate.';

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** The file what is placed belongs to, as History opens it again: its
 *  name, size and page count, as no id outlives the tab. */
export const markOf = (name: string, bytes: number, pages: number) =>
  `${name}\n${bytes}\n${pages}`;

// What is placed.

/** Whether a thing puts anything on its page: text with nothing typed
 *  doesn't, and isn't saved. */
export const counts = (thing: Pick<Thing, 'kind'> & { text?: string }) =>
  thing.kind !== 'text' || !isBlank(thing.text ?? '');

/** How many pages have something on them. */
export const pagesSigned = (
  things: readonly (Pick<Thing, 'page' | 'kind'> & { text?: string })[],
) => new Set(things.filter(counts).map(({ page }) => page)).size;

/** The main button: "Sign", "Sign 1 Page", "Sign 3 Pages"; with only
 *  fields filled in, "Fill In 2 Fields". */
export function mainLabel(
  things: readonly (Pick<Thing, 'page' | 'kind'> & { text?: string })[],
  filled = 0,
): string {
  const pages = pagesSigned(things);
  if (pages === 0 && filled > 0) {
    return `Fill In ${filled} ${filled === 1 ? 'Field' : 'Fields'}`;
  }
  if (pages === 0) return 'Sign';
  return `Sign ${pages} ${pages === 1 ? 'Page' : 'Pages'}`;
}

/** What a save did, in words for its strip and History: "3 pages
 *  signed", "2 fields filled in", or both. */
export function doneWords(
  things: readonly (Pick<Thing, 'page' | 'kind'> & { text?: string })[],
  filled = 0,
): string {
  const pages = pagesSigned(things);
  return [
    pages > 0 ? `${pages} ${pages === 1 ? 'page' : 'pages'} signed` : '',
    filled > 0
      ? `${filled} ${filled === 1 ? 'field' : 'fields'} filled in`
      : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** Whether a signature was made as initials: by its label, which the New
 *  Initials sheet gives when nothing else is typed. */
export const isInitials = (info: Pick<SignatureInfo, 'label'>) =>
  /\binitials?\b/i.test(info.label);

/** How tall a signature and initials are first placed, in points: about
 *  as a hand writes them on a line. */
export const SIGNATURE_HEIGHT = 40;
export const INITIALS_HEIGHT = 28;
/** The widest either is first placed. */
export const WIDEST = 220;

/** A saved signature picked up to be placed, its picture's shape kept. */
export function carriedFor(
  info: Pick<SignatureInfo, 'id' | 'label' | 'width' | 'height'>,
): Carried {
  const tall = isInitials(info) ? INITIALS_HEIGHT : SIGNATURE_HEIGHT;
  const ratio =
    info.width > 0 && info.height > 0 ? info.width / info.height : 3;
  const fit = Math.min(1, WIDEST / (tall * ratio));
  return {
    kind: 'picture',
    picture: info.id,
    name: isInitials(info) ? 'Initials' : 'Signature',
    width: tall * ratio * fit,
    height: tall * fit,
  };
}

/** A tick and a cross, as the panel picks them up. */
export const TICK: Carried = { kind: 'tick', width: 14, height: 14 };
export const CROSS: Carried = { kind: 'cross', width: 14, height: 14 };

/** Pictures placed whose signature isn't among those there are. */
export const picturesGone = (
  things: readonly Thing[],
  have: ReadonlySet<string>,
): string[] =>
  things.flatMap((thing) =>
    thing.kind === 'picture' && !have.has(thing.picture) ? [thing.id] : [],
  );

/** Why the main button is off, or '' when it can be pressed. `have` are
 *  the ids of the signatures there are; `filled`, how many fields are
 *  filled in, or null for a PDF with no form to fill in. */
export function saveReason(
  things: readonly Thing[],
  have: ReadonlySet<string>,
  saves = SAVES,
  filled: number | null = null,
): string {
  if (!things.some(counts) && !filled) {
    return filled === null ? NOTHING_PLACED : NOTHING_DONE;
  }
  if (picturesGone(things, have).length > 0) return PICTURE_GONE;
  return saves ? '' : NOT_YET;
}

// What a run sends.

/** One thing as a run sends it: a picture by its signature's id, never a
 *  path or the picture itself. Pages are counted from 0. */
export type SentThing =
  | { kind: 'picture'; page: number; box: Box; signature: string }
  | {
      kind: 'text';
      page: number;
      box: Box;
      text: string;
      size: number;
      colour?: TextColour;
    }
  | { kind: 'tick' | 'cross'; page: number; box: Box };

/** A hundredth of a point is finer than anything drawn. */
const fine = (value: number) => Math.round(value * 100) / 100;

/** What a run sends of the things placed, in the order they are read;
 *  a box, which a PDF can't draw, and text with nothing typed are left
 *  out. Text is sent with its colour only when it isn't black. */
export function sentOf(things: readonly Thing[]): SentThing[] {
  return things.filter(counts).flatMap((thing): SentThing[] => {
    const box = thing.box.map(fine) as unknown as Box;
    switch (thing.kind) {
      case 'picture':
        return [
          { kind: 'picture', page: thing.page, box, signature: thing.picture },
        ];
      case 'text':
        return [
          {
            kind: 'text',
            page: thing.page,
            box,
            text: thing.text,
            size: thing.size,
            ...(thing.colour === 'blue' && { colour: thing.colour }),
          },
        ];
      case 'tick':
      case 'cross':
        return [{ kind: thing.kind, page: thing.page, box }];
      default:
        return [];
    }
  });
}

/** What a save of the things would make, as a short text: two saves of
 *  the same things are the same text. */
export const workOf = (things: readonly Thing[]) =>
  JSON.stringify(sentOf(things));

/** The values a run is given; `fields`, what is filled in, as
 *  `fillWork` writes it. */
export function runValues(
  things: readonly Thing[],
  name: string,
  flatten: boolean,
  fields = '',
): { things: string; fields: string; name: string; flatten: boolean } {
  return { things: workOf(things), fields, name: name.trim(), flatten };
}

// The handler's check of what it is sent. The page may be hostile: only
// the kinds, sizes and ids a screen makes get through.

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A side or a place on a page, in points: PDFs allow up to 14,400. */
const isPoints = (value: unknown, low: number): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= 14_400;

function readBox(raw: unknown): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [x, y, w, h] = raw as unknown[];
  if (!isPoints(x, 0) || !isPoints(y, 0)) return null;
  if (!isPoints(w, 0.1) || !isPoints(h, 0.1)) return null;
  return [x, y, w, h];
}

function readSentThing(raw: unknown): SentThing | null {
  const thing = record(raw);
  if (!thing) return null;
  const { page } = thing;
  if (typeof page !== 'number' || !Number.isInteger(page)) return null;
  if (page < 0 || page >= 20_000) return null;
  const box = readBox(thing.box);
  if (!box) return null;
  switch (thing.kind) {
    case 'picture':
      return isSignatureId(thing.signature)
        ? { kind: 'picture', page, box, signature: thing.signature }
        : null;
    case 'text': {
      const { text, size } = thing;
      if (typeof text !== 'string' || text.length > 2_000) return null;
      if (typeof size !== 'number' || !Number.isFinite(size)) return null;
      if (size < TEXT_SIZES.min || size > TEXT_SIZES.max) return null;
      const { colour } = thing;
      if (colour === undefined) return { kind: 'text', page, box, text, size };
      return isTextColour(colour)
        ? { kind: 'text', page, box, text, size, colour }
        : null;
    }
    case 'tick':
    case 'cross':
      return { kind: thing.kind, page, box };
    default:
      return null;
  }
}

/**
 * The things a run was sent, checked whole: one that isn't what a screen
 * makes, or more than a screen keeps, and none are read. Null then, or
 * when there are none.
 */
export function readSent(text: unknown): SentThing[] | null {
  if (typeof text !== 'string' || text === '') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_THINGS)
    return null;
  const things: SentThing[] = [];
  for (const item of raw as unknown[]) {
    const thing = readSentThing(item);
    if (!thing) return null;
    things.push(thing);
  }
  return things;
}

/**
 * What a run was sent: the things placed and the fields filled in, as
 * `readFilled` read them (null if it couldn't). Either may be none, but
 * not both; null if either can't be read.
 */
export function readWork(
  things: unknown,
  fields: FieldValue[] | null,
): { things: SentThing[]; fields: FieldValue[] } | null {
  if (!fields) return null;
  if ((things === '' || things === '[]') && fields.length > 0) {
    return { things: [], fields };
  }
  const sent = readSent(things);
  return sent ? { things: sent, fields } : null;
}

// Where things snap to on a page.

/** Words that label a place to sign, as they are read once folded: each
 *  a list of words in a row, and what its target is called. */
const CUES: readonly { words: readonly string[]; name: string }[] = [
  { words: ['sign', 'here'], name: 'Sign Here' },
  { words: ['signature'], name: 'Signature' },
  { words: ['signed'], name: 'Signature' },
  { words: ['initials'], name: 'Initials' },
  { words: ['initial', 'here'], name: 'Initials' },
  { words: ['date'], name: 'Date' },
  { words: ['dated'], name: 'Date' },
];

/** A word drawn as a rule to write on: underscores, dots or dashes. */
const RULE = /^[_.…–—-]{3,}$/u;

/** A word that is a label with a rule run on from it, as typed with no
 *  space between: its letters, then the rule. */
const JOINED_RULE = /^(.*\p{L}[:\s]*)([_.\u2026\u2013\u2014-]{3,})$/u;

/** The shortest rule taken as a line to write on, in points: an ellipsis
 *  in a sentence is not one. */
export const MIN_RULE = 36;

/** A word as it is compared with a cue: folded, without the marks round
 *  it. Whether it ended with a colon is told apart. */
function plain(word: string): { text: string; colon: boolean } {
  const folded = fold(word).trim();
  return {
    text: folded.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''),
    colon: /:\s*$/u.test(folded),
  };
}

/** The most labels looked at on one page. */
export const MAX_LABELS = 200;

/** The narrowest space after a label that is taken as a place to write. */
export const MIN_ROOM = 72;
/** Room left between a target and the words beside it, in points. */
const GAP = 4;
/** How far from a page's edge a line after a label stops. */
const MARGIN = 36;
/** How far above a label, as a share of its height, a rule over it is
 *  looked for. */
const ABOVE = 2.5;

const right = (box: Box) => box[0] + box[2];
const bottom = (box: Box) => box[1] + box[3];

/** The box round several. */
function around(boxes: readonly Box[]): Box {
  const x = Math.min(...boxes.map((box) => box[0]));
  const y = Math.min(...boxes.map((box) => box[1]));
  const r = Math.max(...boxes.map(right));
  const b = Math.max(...boxes.map(bottom));
  return [x, y, r - x, b - y];
}

/** Two boxes that are the same place, near enough. */
const samePlace = (a: Box, b: Box) =>
  a.every((side, i) => Math.abs(side - b[i]) < 1);

/**
 * Where things snap to on one page: each empty signature field, and the
 * line beside each label to sign or date on. A label counts when it ends
 * with a colon, is followed by a rule of underscores or dots, or is a line
 * of its own: the rule after it is the line; with no rule, the space after
 * a label with a colon up to the next words; for a label on its own, a
 * rule just over it. `size` is the page's as seen; words and fields are in
 * points on it, as seen.
 */
export function targetsFrom(
  words: readonly Word[],
  fields: readonly FormField[],
  page: number,
  size: readonly [number, number],
): SnapTarget[] {
  const targets: SnapTarget[] = [];
  const add = (target: SnapTarget) => {
    if (targets.length >= MAX_TARGETS) return;
    const [, , w, h] = target.box;
    if (!(w > 0) || !(h >= 0)) return;
    if (targets.some((one) => samePlace(one.box, target.box))) return;
    targets.push(target);
  };

  for (const field of fields) {
    if (targets.length >= MAX_TARGETS) break;
    if (field.page !== page || field.kind !== 'signature') continue;
    if (field.readOnly || field.value === true) continue;
    add({ kind: 'field', box: field.box, name: 'Signature Field' });
  }

  // Words by line, in reading order.
  const lines = new Map<number, Word[]>();
  for (const word of words) {
    const line = lines.get(word.line);
    if (line) line.push(word);
    else lines.set(word.line, [word]);
  }
  const ordered = [...lines.values()].map((line) =>
    [...line].sort((a, b) => a.box[0] - b.box[0]),
  );
  const rules = words.filter(
    (word) => RULE.test(word.text.trim()) && word.box[2] >= MIN_RULE,
  );

  // A page made to have thousands of labels is looked at only so far.
  let labels = 0;
  for (const line of ordered) {
    if (labels >= MAX_LABELS || targets.length >= MAX_TARGETS) break;
    const read = line.map((word) => plain(word.text));
    for (let at = 0; at < line.length; at++) {
      const cue = CUES.find(({ words: want }) =>
        want.every((one, i) => read[at + i]?.text === one),
      );
      if (!cue) continue;
      if (++labels > MAX_LABELS) break;
      const end = at + cue.words.length - 1;
      const label = around(line.slice(at, end + 1).map(({ box }) => box));
      const after = line.slice(end + 1);
      // A rule following the label, whole: its words in a row.
      const ruleWords: Word[] = [];
      for (const word of after) {
        if (RULE.test(word.text.trim())) ruleWords.push(word);
        else if (ruleWords.length > 0 || !/^[:\s]*$/u.test(word.text)) break;
      }
      if (ruleWords.length > 0) {
        const box = around(ruleWords.map(({ box }) => box));
        if (box[2] >= MIN_RULE) add({ kind: 'line', box, name: cue.name });
        continue;
      }
      // A rule run on from the label with no space ("Signature:_____"):
      // the part of the word after its letters, by its share of them.
      const joined = JOINED_RULE.exec(line[end].text.trim());
      if (joined) {
        const [whole, , rule] = joined;
        const word = line[end].box;
        const share = [...rule].length / [...whole].length;
        const box: Box = [
          right(word) - word[2] * share,
          word[1],
          word[2] * share,
          word[3],
        ];
        if (box[2] >= MIN_RULE) add({ kind: 'line', box, name: cue.name });
        continue;
      }
      // A label with a colon: the space after it, to the next words.
      if (read[end].colon || /^\s*:\s*$/u.test(after[0]?.text ?? 'x')) {
        const next = after.find((word) => !/^[:\s]*$/u.test(word.text));
        const from = right(label) + GAP;
        const to = next ? next.box[0] - GAP : size[0] - MARGIN;
        if (to - from >= MIN_ROOM) {
          add({
            kind: 'line',
            box: [from, label[1], to - from, label[3]],
            name: cue.name,
          });
        }
        continue;
      }
      // A label on a line of its own, as under a line to sign on: a rule
      // just over it.
      if (line.length === cue.words.length) {
        const over = rules.find(
          (rule) =>
            bottom(rule.box) <= label[1] + 1 &&
            label[1] - bottom(rule.box) <= label[3] * ABOVE &&
            rule.box[0] < right(label) &&
            right(rule.box) > label[0],
        );
        if (over) add({ kind: 'line', box: over.box, name: cue.name });
      }
    }
  }
  return targets;
}
