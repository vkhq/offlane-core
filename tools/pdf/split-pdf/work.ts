// What Split PDF makes of its Board and its choices: the parts each way of
// splitting gives, which pages are left out, what each part is called and
// about how big it is, whether there is anything to save, and the values a
// run is given. Pure, so the page, the handler and the tests all load it.
//
// Every way but My Cuts fills in the places a new part starts, which the
// Board then shows; changing one by hand turns the way to My Cuts, keeping
// the rest. Odd and even pages aren't runs of pages, so they are parts
// without cuts; Blank Pages also leaves the blank pages out.
import { cleanName, partNames, uniqueNames } from '../../../shared/pdf/names';
import { MAX_PLAN_PARTS, type PagePlan } from '../../../shared/pdf/plan';
import { MAX_PLAN_BYTES } from '../../../shared/tools';
import {
  type OutlineMark,
  type SplitPart,
  blankCuts,
  blankParts,
  cleanCuts,
  everyCuts,
  oddEvenParts,
  outlineParts,
  partsAtCuts,
} from '../../../shared/pdf/split';
import type { OutlineItem } from '../../../shared/pdf/text';
import {
  type PageWeights,
  partBytes,
  sizeCutsOf,
} from '../../../shared/pdf/weights';

/** The ways to split, as the panel offers them. */
export type SplitBy =
  | 'cuts'
  | 'each'
  | 'every'
  | 'outline'
  | 'size'
  | 'odd-even'
  | 'blank';

export const SPLIT_BY: readonly { id: SplitBy; label: string }[] = [
  { id: 'cuts', label: 'My Cuts' },
  { id: 'each', label: 'Every Page' },
  { id: 'every', label: 'Every N Pages' },
  { id: 'outline', label: 'Bookmarks' },
  { id: 'size', label: 'Size' },
  { id: 'odd-even', label: 'Odd and Even Pages' },
  { id: 'blank', label: 'Blank Pages' },
];

/** How deep into the bookmarks a split goes. */
export const LEVELS = [
  { level: 1, label: 'Top Bookmarks' },
  { level: 2, label: 'Two Levels Down' },
  { level: 3, label: 'Three Levels Down' },
] as const;

/** What the panel holds, kept with the tab. Numbers are kept as typed. */
export interface SplitChoice {
  by: SplitBy;
  /** Pages in each part, for Every N Pages. */
  every: string;
  /** How deep into the bookmarks, from 1. */
  level: number;
  /** The most a part should be, in MB, for Size. */
  size: string;
}

export const FIRST_CHOICE: SplitChoice = {
  by: 'cuts',
  every: '2',
  level: 1,
  size: '5',
};

/** A choice kept with the tab or in History, taken only as far as it is
 *  one: anything else is as at first. */
export function choiceFrom(raw: unknown): SplitChoice {
  const kept =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const by = SPLIT_BY.find(({ id }) => id === kept.by)?.id ?? FIRST_CHOICE.by;
  const level = LEVELS.find(({ level }) => level === kept.level)?.level;
  const typed = (value: unknown, first: string) =>
    typeof value === 'string' && value.length <= 20 ? value : first;
  return {
    by,
    every: typed(kept.every, FIRST_CHOICE.every),
    level: level ?? FIRST_CHOICE.level,
    size: typed(kept.size, FIRST_CHOICE.size),
  };
}

/** A whole number of pages typed, or null if it isn't one. */
export function pagesTyped(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= 1 ? n : null;
}

const MB = 1024 * 1024;
/** The least a part may be asked to be under: smaller is no PDF at all. */
export const LEAST_MB = 0.1;
/** The most: more than any one save may make. */
export const MOST_MB = 300;

/** A size typed in MB ("5", "2.5", "5 MB"), in bytes, or null. */
export function sizeTyped(text: string): number | null {
  const match = /^\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:mb)?\s*$/i.exec(text);
  if (!match) return null;
  const mb = Number(match[1].replace(',', '.'));
  if (!(mb >= LEAST_MB && mb <= MOST_MB)) return null;
  return Math.round(mb * MB);
}

/** Bookmarks, as the outline gives them, flattened with their depth from
 *  1. Those that go nowhere in the PDF are left out. */
export function marksOf(items: readonly OutlineItem[]): OutlineMark[] {
  const marks: OutlineMark[] = [];
  const walk = (list: readonly OutlineItem[], level: number) => {
    for (const item of list) {
      if (item.page !== null) {
        marks.push({ title: item.title, page: item.page, level });
      }
      walk(item.down, level + 1);
    }
  };
  walk(items, 1);
  return marks;
}

/** What the choices need to know of the PDF; null while it is still being
 *  found out. */
export interface SplitFacts {
  count: number;
  /** The Board's own cuts, as places: My Cuts. */
  cuts: readonly number[];
  marks: readonly OutlineMark[] | null;
  /** Whether each page looks blank. */
  blank: readonly boolean[] | null;
  weights: PageWeights | null;
}

/** What a choice makes of the PDF. */
export interface Split {
  parts: SplitPart[];
  /** Where parts start, as places, for the Board to show; none for odd
   *  and even pages, which aren't runs. */
  cuts: number[];
  /** Pages left out, as places. */
  drop: number[];
  /** Parts that will be over the size asked for, as their one page. */
  over: number[];
  /** Said while what the choice needs is being found out; '' when not. */
  waiting: string;
  /** Why it can't be saved as it is; '' when it can. */
  reason: string;
  /** What to call parts: "{name}", "{n}", "{title}" (see names.ts). */
  pattern: string;
}

/** Said when the choice makes one part, so there is nothing to split. */
export const ONE_PART = 'Click between two pages to cut there, or press K.';
/** Said when the parts can't go in one run as they are: too many pages
 *  and long names together. */
export const TOO_LONG =
  'That’s more than Offlane can save in one go. Choose fewer parts or shorter names.';
/** Said when parts would be more than a save can make. */
export const TOO_MANY = `That’s more than ${MAX_PLAN_PARTS.toLocaleString(
  'en-GB',
)} PDFs. Choose fewer parts.`;
export const NO_BOOKMARKS = 'This PDF has no bookmarks to split at.';
export const NO_BLANKS = 'No pages look blank, so there is nowhere to split.';
export const ALL_BLANK = 'Every page looks blank, so there is nothing to save.';
export const EVERY_TYPED = 'Type how many pages go in each part.';
export const SIZE_TYPED = `Type a size from ${LEAST_MB} to ${MOST_MB} MB.`;
/** What the part before the first bookmark is called. */
export const OPENING = 'Opening Pages';
export const READING_BOOKMARKS = 'Reading the bookmarks…';
export const FINDING_BLANKS = 'Looking for blank pages…';
export const WORKING_SIZES = 'Working out sizes…';

/** One part of every page, as a choice that can't be made gives. */
const whole = (count: number): SplitPart[] => partsAtCuts(count, []);

/** What `choice` makes of a PDF, given what is known of it. */
export function splitOf(choice: SplitChoice, facts: SplitFacts): Split {
  const { count } = facts;
  const plain = (parts: SplitPart[], extra: Partial<Split> = {}): Split => ({
    parts,
    cuts: [],
    drop: [],
    over: [],
    waiting: '',
    reason: '',
    pattern: '{name} {n}',
    ...extra,
  });
  const atCuts = (cuts: number[], extra: Partial<Split> = {}) => {
    const clean = cleanCuts(count, cuts);
    return plain(partsAtCuts(count, clean), { cuts: clean, ...extra });
  };
  let split: Split;
  switch (choice.by) {
    case 'cuts':
      split = atCuts([...facts.cuts]);
      break;
    case 'each':
      split = atCuts(everyCuts(count, 1));
      break;
    case 'every': {
      const n = pagesTyped(choice.every);
      split =
        n === null
          ? plain(whole(count), { reason: EVERY_TYPED })
          : atCuts(everyCuts(count, n));
      break;
    }
    case 'outline': {
      if (facts.marks === null) {
        split = plain(whole(count), { waiting: READING_BOOKMARKS });
        break;
      }
      // Pages before the first bookmark are a part with a name of their
      // own, as they have no bookmark to be named after.
      const parts = outlineParts(count, facts.marks, choice.level).map((part) =>
        part.title === undefined ? { ...part, title: OPENING } : part,
      );
      split = plain(parts, {
        cuts: parts.slice(1).map((part) => part.pages[0]),
        pattern: '{n} {title}',
        reason: facts.marks.length === 0 ? NO_BOOKMARKS : '',
      });
      break;
    }
    case 'size': {
      const limit = sizeTyped(choice.size);
      if (limit === null) {
        split = plain(whole(count), { reason: SIZE_TYPED });
        break;
      }
      if (facts.weights === null || facts.weights.pages.length !== count) {
        split = plain(whole(count), { waiting: WORKING_SIZES });
        break;
      }
      const { cuts, over } = sizeCutsOf(facts.weights, limit);
      split = atCuts(cuts, { over });
      break;
    }
    case 'odd-even':
      split = plain(
        oddEvenParts(count).map((part, i) => ({
          ...part,
          title: i === 0 ? 'Odd Pages' : 'Even Pages',
        })),
        { pattern: '{name} {title}' },
      );
      break;
    case 'blank': {
      if (facts.blank === null) {
        split = plain(whole(count), { waiting: FINDING_BLANKS });
        break;
      }
      const { cuts, drop } = blankCuts(count, facts.blank);
      const parts = blankParts(count, facts.blank);
      split = plain(parts, {
        cuts,
        drop,
        reason:
          parts.length === 0 ? ALL_BLANK : drop.length === 0 ? NO_BLANKS : '',
      });
      break;
    }
  }
  if (!split.reason && !split.waiting) {
    if (split.parts.length > MAX_PLAN_PARTS) split.reason = TOO_MANY;
    // Blank pages left out still make a change worth saving, even as one
    // part; anything else that is one part is only the PDF again.
    else if (split.parts.length < 2 && split.drop.length === 0)
      split.reason = ONE_PART;
  }
  return split;
}

/** Each page's part, by place; null for one left out. */
export function partAtOf(
  count: number,
  parts: readonly SplitPart[],
): (number | null)[] {
  const at: (number | null)[] = Array.from(
    { length: Math.max(0, count) },
    () => null,
  );
  parts.forEach((part, index) => {
    for (const page of part.pages) if (page < at.length) at[page] = index;
  });
  return at;
}

/** A file's name without ".pdf", as parts are named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The most names typed for parts that are kept with the tab. */
export const MAX_NAMED = 2_000;

/**
 * What each part is called: a name typed for it (kept by the page it
 * starts at, so it stays with its part as other cuts change), or one made
 * from the way's pattern. Unique, as a Mac's disk tells names apart.
 */
export function namesOf(
  split: Pick<Split, 'parts' | 'pattern'>,
  file: string,
  starts: readonly string[],
  typed: Readonly<Record<string, string>>,
): string[] {
  const made = partNames(split.pattern, {
    name: stemOf(file),
    count: split.parts.length,
    titles: split.parts.map((part) => part.title),
  });
  return uniqueNames(
    made.map((name, i) => {
      const own = Object.hasOwn(typed, starts[i] ?? '') ? typed[starts[i]] : '';
      // A name kept with the tab is taken only if it is text.
      return typeof own === 'string' && own.trim()
        ? cleanName(own, name)
        : name;
    }),
  );
}

/** Names typed, with one more for the part starting at `start`; '' takes
 *  it away. Those for pages no longer starting a part are let go of. */
export function renamed(
  typed: Readonly<Record<string, string>>,
  start: string,
  name: string,
  starts: readonly string[],
): Record<string, string> {
  const live = new Set(starts);
  // A Map, so a key such as "__proto__" is only a key.
  const next = new Map<string, string>();
  for (const [key, value] of Object.entries(typed)) {
    if (live.has(key) && key !== start && typeof value === 'string')
      next.set(key, value);
  }
  const trimmed = name.trim().slice(0, 200);
  if (trimmed) next.set(start, trimmed);
  // Never more than a save can make parts.
  return Object.fromEntries([...next].slice(0, MAX_NAMED));
}

/** About how big each part will be, once the sizes are known. */
export function partSizes(
  parts: readonly SplitPart[],
  weights: PageWeights | null,
): number[] | null {
  if (!weights) return null;
  return parts.map((part) => partBytes(weights, part.pages));
}

/** More parts than this, and the main button asks first. */
export const ASK_OVER = 50;

/** The main button's words: "Split into 4 PDFs". */
export function mainLabel(parts: number): string {
  return parts >= 2
    ? `Split into ${parts.toLocaleString('en-GB')} PDFs`
    : 'Split';
}

/** Added to the PDF's name for the folder its parts are saved in. */
export const FOLDER = ' parts';

/** What a run is given. */
export interface SplitRun {
  values: { plan: string; size: number };
}

/**
 * The run that saves `split` of the PDF opened as `file`'s first input,
 * each part named as `names` says; null when it can't be saved. `size` is
 * the most each part was asked to be, in bytes, or 0, so the run can say
 * which came out over it.
 */
export function runOf(
  split: Split,
  names: readonly string[],
  size: number,
): SplitRun | null {
  if (split.reason || split.waiting || split.parts.length === 0) return null;
  const plan: PagePlan = {
    v: 1,
    parts: split.parts.map((part, i) => ({
      name: names[i] ?? '',
      pages: part.pages.map((page) => ['p', 0, page, 0] as const),
    })),
  };
  const text = JSON.stringify(plan);
  // A plan longer than a run may carry would reach the run as none.
  if (new TextEncoder().encode(text).length > MAX_PLAN_BYTES) return null;
  return { values: { plan: text, size } };
}

/** Said after a run of the parts that came out over the size asked for:
 *  each a single page bigger than that on its own, or not. */
export function overNote(
  over: readonly { pages: number; bytes: number }[],
  limit: number,
  sizeWords: (bytes: number) => string,
): string {
  if (over.length === 0 || !(limit > 0)) return '';
  const most = sizeWords(limit);
  const single = over.filter(({ pages }) => pages === 1).length;
  const several = over.length - single;
  const lines: string[] = [];
  if (single === 1)
    lines.push(
      `1 PDF is over ${most}: it is one page bigger than that on its own.`,
    );
  else if (single > 1)
    lines.push(
      `${single} PDFs are over ${most}: each is one page bigger than that on its own.`,
    );
  if (several === 1)
    lines.push(`1 PDF came out over ${most}. Try a smaller size.`);
  else if (several > 1)
    lines.push(`${several} PDFs came out over ${most}. Try a smaller size.`);
  return lines.join(' ');
}
