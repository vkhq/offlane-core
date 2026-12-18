// What the launcher holds: files from Finder's selection, a search or any
// other way in, and what can be done with them. Main keeps the files
// themselves; the page is only ever told their names, kinds and rows. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.
import { type FileKind, fileKindOf } from '../fileKinds';
import { megapixelsText, takenText } from '../images/camera';
import { normalize } from './normalize';
import { rankScored } from './rank';
import type { ActionId, LauncherItem } from './types';

/** How the held things came in. */
export type HeldOrigin =
  | 'finder'
  | 'drop'
  | 'paste'
  | 'search'
  | 'choose'
  | 'dock'
  | 'app';

/** What a row in the File section does to the files held. */
export type HeldFileAction =
  | 'open'
  | 'reveal'
  | 'quick-look'
  | 'copy-file'
  | 'copy-path'
  | 'privacy'
  | 'open-link'
  | 'copy-link';

/** One of the files held, as the launcher's answer of where a run will
 *  save names it: its place among the files held, in the order they were
 *  held, and its name as the page shows it. Never its path. */
export type HeldSaveInput = { held: number; name: string };

/** What main tells the page is held. Names, never paths. */
export interface HeldState {
  /** New each time what is held changes. */
  id: string;
  what: 'files' | 'link';
  origin: HeldOrigin;
  /** One file's name, "4 images", or a link's site. */
  label: string;
  /** The kind they all are; "file" for a mixture. */
  kind: FileKind;
  count: number;
  rows: HeldRow[];
  /** Each follows later, and never moves the rows. */
  thumbnail?: string;
  details?: string;
  /** Why there is nothing to do: "Image tools aren't ready yet." */
  note?: string;
  /** The row to select to begin with, by its id, in place of the one done
   *  last (HeldRow.last), which ⌘R still repeats: the first row the files
   *  need before anything else, a scan's Extract Text (see startRow). It
   *  may come only once the files are looked at, after the rows are
   *  shown. Absent, the row done last is selected, or else the first. */
  startAt?: string;
}

/** Files given with the panel to be shown first: whether a screen showed
 *  it, and once one did, what is held then. Nothing is held when none did,
 *  so the files can be given somewhere else. */
export type HeldShown = (HeldState & { shown: true }) | { shown: boolean };

export interface HeldRow {
  /** "held:<hold>:trim-video", "held:<hold>:convert-audio:mp3": good for
   *  this hold only. */
  id: string;
  /** The tool it opens or runs, for a tool's row. */
  toolId?: string;
  /** Which of the tool's choices it runs (launch.ts), for a choice's row. */
  choice?: string;
  /** What it does to the files, for a row in the File section. */
  file?: HeldFileAction;
  title: string;
  /** What will happen: "quality 80". */
  detail?: string;
  section: 'now' | 'adjust' | 'file';
  /** What ↵ does. A row `blocked` with no fix (heldRefused) wins over it:
   *  ↵ only says why (see heldStep), its item says nothing of running or
   *  opening, and this is what ↵ would have done, kept so the row is as it
   *  was should what refused it change. Read it only with `blocked`. */
  does: 'run' | 'open';
  /** Shown dimmed, and can't be run: "Needs the Media toolkit". With a
   *  fix, ↵ opens its tool, where it is put right: the toolkit installed
   *  there, or what only its page can take (a PDF's password) given. One
   *  this Mac can't run (`mac`) says why in a few words (`short`) in place
   *  of its detail, and is dimmed or not again as the Mac's answer
   *  changes. */
  blocked?: {
    reason: string;
    fix?: 'install-toolkit' | 'open';
    mac?: true;
    short?: string;
  };
  /** Shown only once something is typed: there are more rows than fit. */
  typed?: true;
  /** What was done last to a file of this kind: selected to begin with.
   *  Never on a row refused for these files. ⌘R repeats it (repeatRow)
   *  even where another row is selected first (HeldState.startAt). */
  last?: true;
  /** For a folder held: holds instead the files inside of this kind, or
   *  (`all`) every file inside it and its subfolders. */
  inside?: FileKind | 'all';
  /** Does again two runs done one after the other, the second on what the
   *  first made. */
  again?: true;
  /** Runs a kept recipe on all the files, by its id. */
  recipe?: string;
  /** Does what was typed: a setting main read from it ("1.5x"), whose
   *  values main keeps. */
  setting?: true;
}

/** A section's rows, with those for settings typed first, in Do Now,
 *  which comes first; a choice's row that says the same as one gives way
 *  to it, so nothing is listed twice. A row typed that would only open its
 *  tool gives way in turn to that tool's own row in Open to Adjust, while
 *  that is listed (`yields`). */
export function withTyped(
  sections: readonly { heading: string; items: LauncherItem[] }[],
  typed: readonly {
    item: LauncherItem;
    replaces?: string;
    yields?: string;
  }[],
): { heading: string; items: LauncherItem[] }[] {
  if (typed.length === 0) return [...sections];
  const replaced = new Set(typed.flatMap(({ replaces }) => replaces ?? []));
  const now = sections.find(({ heading }) => heading === HEADINGS.now);
  const rest = sections
    .filter((section) => section !== now)
    .map((section) => ({
      ...section,
      items: section.items.filter(({ id }) => !replaced.has(id)),
    }));
  const listed = new Set(
    rest.flatMap(({ items }) => items.map(({ id }) => id)),
  );
  const kept = typed.filter(
    ({ yields }) => yields === undefined || !listed.has(yields),
  );
  return [
    {
      heading: HEADINGS.now,
      items: [
        ...kept.map(({ item }) => item),
        ...(now?.items ?? []).filter(({ id }) => !replaced.has(id)),
      ],
    },
    ...rest,
  ];
}

/** What ⌘R does with what is held: the row of what was done last to a
 *  file of this kind, if it is offered as it was. */
export const repeatRow = (state: HeldState | null): HeldRow | null =>
  state?.rows.find((row) => row.last && !row.blocked) ?? null;

/** What the footer says ⌘R will do: "Repeat: Compress Video, quality 60". */
export const repeatHint = (row: HeldRow) =>
  `Repeat: ${row.title}${row.detail ? `, ${row.detail}` : ''}`;

/** The most files held at once: the most the app runs a tool on. */
export const MAX_HELD = 1000;

/** What a hold's id may be: main makes them, and they name nothing. */
const HOLD_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** A row's key: a File row's, a folder's (what is inside it), or a tool's
 *  id, then its choice's, then the kind of file it is for, of several
 *  kinds. */
const ROW_ID =
  /^held:([A-Za-z0-9_-]{1,32}):((?:file-[a-z-]{1,24})|(?:inside-(?:video|audio|image|pdf|document|file|all))|again|(?:(?!file-|inside-|again$)[a-z0-9-]{1,64}(?::[a-z0-9-]{1,32})?(?:@(?:video|audio|image|pdf|document))?))$/;

/** The key of the row that does again two runs done one after the other. */
export const AGAIN_KEY = 'again';

/** The key of a row that runs a kept recipe on what is held. */
export const heldRecipeKey = (recipeId: string) => `recipe-${recipeId}`;

/** The kept recipe a held row runs, by its id; null for any other row. */
export function heldRecipeOf(itemId: string): string | null {
  const key = parseHeldRowId(itemId)?.key;
  const id = key?.startsWith('recipe-') ? key.slice('recipe-'.length) : '';
  return /^[0-9a-f]{32}$/.test(id) ? id : null;
}

/** Whether a held row does again two runs done one after the other. */
export const heldAgainOf = (itemId: string) =>
  parseHeldRowId(itemId)?.key === AGAIN_KEY;

/** The id of a row of one hold. */
export const heldRowId = (holdId: string, key: string) =>
  `held:${holdId}:${key}`;

export const isHoldId = (id: string) => HOLD_ID.test(id);

/** A held row's id taken apart: which hold, and which row of it. */
export function parseHeldRowId(
  itemId: string,
): { holdId: string; key: string } | null {
  const match = ROW_ID.exec(itemId);
  return match ? { holdId: match[1], key: match[2] } : null;
}

const FILE_KEYS: Record<string, HeldFileAction> = {
  'file-open': 'open',
  'file-reveal': 'reveal',
  'file-quick-look': 'quick-look',
  'file-copy-file': 'copy-file',
  'file-copy-path': 'copy-path',
  'file-privacy': 'privacy',
  'file-open-link': 'open-link',
  'file-copy-link': 'copy-link',
};

/** The key of a row in the File section. */
export const heldFileKey = (action: HeldFileAction) => `file-${action}`;

/** What a row of the File section does, by its id; null for a tool's. */
export function heldFileOf(itemId: string): HeldFileAction | null {
  const key = parseHeldRowId(itemId)?.key;
  return key !== undefined && Object.hasOwn(FILE_KEYS, key)
    ? FILE_KEYS[key]
    : null;
}

/** The key of a row that holds what is inside a folder instead. */
export const heldInsideKey = (inside: FileKind | 'all') => `inside-${inside}`;

/** What a folder's row holds instead of it, by its id; null for any other
 *  row. */
export function heldInsideOf(itemId: string): FileKind | 'all' | null {
  const key = parseHeldRowId(itemId)?.key;
  return key?.startsWith('inside-')
    ? (key.slice('inside-'.length) as FileKind | 'all')
    : null;
}

/** Whether a held row is only done (↵), never opened to adjust: a File
 *  row, or a folder's. */
export const heldOnlyDone = (itemId: string) =>
  heldFileOf(itemId) !== null ||
  heldInsideOf(itemId) !== null ||
  heldAgainOf(itemId) ||
  heldRecipeOf(itemId) !== null;

/** The tool a held row opens or runs, by its id; null for a row of the
 *  File section, or a folder's. */
export function heldToolOf(itemId: string): string | null {
  const key = parseHeldRowId(itemId)?.key;
  if (key === undefined || key.startsWith('file-')) return null;
  if (key.startsWith('inside-') || key === AGAIN_KEY) return null;
  if (heldRecipeOf(itemId) !== null) return null;
  return key.split(/[:@]/)[0];
}

/** Which of the files held (by their kinds, in order) a row is for: all of
 *  them, or those of its kind alone. */
export function heldFilesOf(
  itemId: string,
  kinds: readonly FileKind[],
): number[] {
  const only = heldKindOf(itemId);
  return kinds.flatMap((kind, at) =>
    only === null || kind === only ? [at] : [],
  );
}

/** The kind of file a held row is for, by its id, when files of several
 *  kinds are held and it is for those of one; null otherwise. */
export function heldKindOf(itemId: string): FileKind | null {
  const kind = parseHeldRowId(itemId)?.key.split('@')[1];
  return kind ? (kind as FileKind) : null;
}

/** Which of its tool's choices a held row runs, by its id; null for a row
 *  that has none. */
export function heldChoiceOf(itemId: string): string | null {
  const key = parseHeldRowId(itemId)?.key;
  if (key === undefined || key.startsWith('file-')) return null;
  if (key.startsWith('inside-') || key === AGAIN_KEY) return null;
  return key.split('@')[0].split(':')[1] ?? null;
}

const FILE_TITLES: Record<HeldFileAction, string> = {
  open: 'Open',
  reveal: 'Reveal in Finder',
  'quick-look': 'Quick Look',
  'copy-file': 'Copy File',
  'copy-path': 'Copy Path',
  privacy: 'Open Privacy Settings',
  'open-link': 'Open in Browser',
  'copy-link': 'Copy Link',
};

/** A row of the File section's title; those that copy name several. */
export const heldFileTitle = (action: HeldFileAction, count = 1) =>
  (action === 'copy-path' || action === 'copy-file') && count > 1
    ? `${FILE_TITLES[action]}s`
    : FILE_TITLES[action];

const NOUNS: Record<FileKind, string> = {
  video: 'videos',
  audio: 'audio files',
  image: 'images',
  pdf: 'PDFs',
  document: 'documents',
  file: 'files',
};

const NOUN: Record<FileKind, string> = {
  video: 'video',
  audio: 'audio file',
  image: 'image',
  pdf: 'PDF',
  document: 'document',
  file: 'file',
};

/** "3 videos", "1 image": how many files of a kind. */
export const countOf = (count: number, kind: FileKind) =>
  `${count} ${count === 1 ? NOUN[kind] : NOUNS[kind]}`;

/** One file's name; of several, "4 images", or of several kinds "3 videos,
 *  2 images", each kind in the order it first comes. */
export function selectionLabel(
  names: readonly string[],
  kinds: readonly FileKind[],
): string {
  if (names.length === 1) return names[0];
  const kind = commonKind(kinds);
  if (kind !== 'file' || kinds.every((one) => one === 'file')) {
    return `${names.length} ${NOUNS[kind]}`;
  }
  return kindCounts(kinds)
    .map(([one, count]) => countOf(count, one))
    .join(', ');
}

/** How many files there are of each kind, each in the order it first
 *  comes. */
export function kindCounts(kinds: readonly FileKind[]): [FileKind, number][] {
  const counts = new Map<FileKind, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts];
}

/** The longest name shown whole. */
const MAX_LABEL = 20;

/** A name cut in the middle to fit the search field, as Finder cuts them,
 *  its extension kept: "a very long…goes.png". */
export function shortLabel(label: string): string {
  const letters = Array.from(label);
  if (letters.length <= MAX_LABEL) return label;
  const extension = /\.[^.\s]{1,5}$/.exec(label)?.[0] ?? '';
  // The extension and the last few letters before it.
  const end = letters.slice(-(Array.from(extension).length + 4));
  const start = letters.slice(0, MAX_LABEL - 1 - end.length);
  return `${start.join('').trimEnd()}…${end.join('').trimStart()}`;
}

/** The kind they all are, or "file" for a mixture. */
export const commonKind = (kinds: readonly FileKind[]): FileKind =>
  kinds.every((kind) => kind === kinds[0]) ? (kinds[0] ?? 'file') : 'file';

/** The longest name shown, in letters: a file's name may be 255 bytes. */
const MAX_NAME = 120;

/**
 * A file's name as it is safe to show: no line breaks or other control
 * characters, which would break a row, and no marks that change the
 * direction of the text, which could make "gpj.exe" read as "exe.jpg".
 * Long names are cut in the middle, keeping their ends.
 */
export function displayName(name: string): string {
  const plain = name
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
  const letters = Array.from(plain || '?');
  if (letters.length <= MAX_NAME) return letters.join('');
  const half = Math.floor((MAX_NAME - 1) / 2);
  return `${letters.slice(0, half).join('')}…${letters.slice(-half).join('')}`;
}

const KIND_NAMES: Partial<Record<FileKind, string>> = {
  video: 'Video',
  audio: 'Audio',
  image: 'Image',
  pdf: 'PDF',
  document: 'Document',
};

/** Said of a folder held with other things: what is in it is offered only
 *  for a folder on its own. */
export const FOLDER_NOTE = 'Hold a folder on its own to use what’s in it.';

/** Said of a folder with nothing in it to use. */
export const EMPTY_FOLDER_NOTE = 'There’s nothing in this folder to use.';

/** Why nothing can be done with files of these kinds. */
export function heldNote(kinds: readonly FileKind[]): string {
  const kind = commonKind(kinds);
  const name = KIND_NAMES[kind];
  if (name) return `${name} tools aren’t ready yet.`;
  return new Set(kinds).size > 1
    ? 'Nothing here takes all of these together.'
    : 'Nothing here opens this kind of file.';
}

/** What ↵ is called on a held row refused for the files: it only says
 *  why. */
export const SEE_WHY = 'See Why';

/** Whether a held row is refused for the files: dimmed with no fix, so ↵
 *  only says why (see heldStep), whatever `does` says. */
export const heldRefused = (row: Pick<HeldRow, 'blocked'>): boolean =>
  !!row.blocked && !row.blocked.fix;

/** Whether a held item, as the page is given it, is a refused row's: one
 *  is dimmed, and says nothing of running or opening (see rowItem). */
export const heldRefusedItem = (
  item: Pick<LauncherItem, 'source' | 'dimmed' | 'does'>,
): boolean => item.source === 'held' && item.dimmed !== undefined && !item.does;

/** Whether ⌘↵ can open a held row's tool to adjust it: only one that
 *  runs, as ↵ otherwise opens it the same. One refused for the files has
 *  nothing to adjust: what its tool can still do (a scan's PDF/A) is
 *  offered as rows of its own. */
export function heldAdjusts(row: HeldRow): boolean {
  if (!row.toolId || heldRefused(row)) return false;
  return row.does === 'run';
}

/** What can be asked of a held row: ↵ does it (or, refused, says why);
 *  a tool's row can also be opened to adjust (heldAdjusts). */
export function heldActions(row: HeldRow): ActionId[] {
  return heldAdjusts(row) ? ['do', 'adjust'] : ['do'];
}

/** What a tool is also found by, and said to be, by its id; and what one of
 *  its choices alone goes by (`own`): "square" for 1:1. */
export type ToolWords = (
  toolId: string,
  choice?: string,
) =>
  | (Pick<LauncherItem, 'subtitle' | 'keywords' | 'description'> & {
      own?: readonly string[];
    })
  | undefined;

/** A held row, as the list shows it; a tool's is found by the same words
 *  as when nothing is held. */
export const heldItem = (row: HeldRow, words?: ToolWords): LauncherItem => {
  const { own = [], ...found } =
    (row.toolId && words?.(row.toolId, row.choice)) || {};
  if (own.length > 0) found.keywords = [...(found.keywords ?? []), ...own];
  return { ...found, ...rowItem(row) };
};

const rowItem = (row: HeldRow): LauncherItem => {
  // A refused row says why in place of what it would do, as one this Mac
  // can't run says it in a few words.
  const subtitle =
    row.blocked?.short ?? (heldRefused(row) ? row.blocked?.reason : row.detail);
  return {
    id: row.id,
    source: 'held',
    title: row.title,
    ...(subtitle && { subtitle }),
    // What ↵ does, for a row that can open instead; a recipe and two runs
    // done again are only ever run. A refused row neither runs nor opens.
    ...((row.toolId || row.recipe || row.again) &&
      !heldRefused(row) && { does: row.does }),
    ...(row.blocked && { dimmed: row.blocked.reason }),
    actions: heldActions(row),
  };
};

const HEADINGS: Record<HeldRow['section'], string> = {
  now: 'Do Now',
  adjust: 'Open to Adjust',
  file: 'File',
};

/** What its own word lifts a choice by, over its tool's other choices,
 *  which the tool's words find as well. */
const OWN_WORD = 0.05;

/**
 * The rows for what is held, in their sections: those shown before anything
 * is typed. With something typed, all that match it, best first, and the
 * section with the best match first, so ↵ does what was typed whichever
 * section it is in. Of those that match alike, one that can't be done comes
 * last, and the rest keep the order they are offered in.
 */
export function heldSections(
  state: HeldState,
  query: string,
  words?: ToolWords,
): { heading: string; items: LauncherItem[] }[] {
  const typed = normalize(query);
  const headingOf = (section: HeldRow['section']) =>
    section === 'file' && state.what === 'link' ? 'Link' : HEADINGS[section];
  const rowsOf = (section: HeldRow['section']) =>
    state.rows.filter((row) => row.section === section);
  const sections = ['now', 'adjust', 'file'] as const;
  if (!typed) {
    return sections.map((section) => ({
      heading: headingOf(section),
      items: rowsOf(section)
        .filter((row) => !row.typed)
        .map((row) => heldItem(row, words)),
    }));
  }
  const lift = (row: HeldRow) =>
    row.toolId &&
    words?.(row.toolId, row.choice)?.own?.some((word) =>
      normalize(word).startsWith(typed),
    )
      ? OWN_WORD
      : 0;
  return sections
    .map((section) => {
      const rows = rowsOf(section);
      const items = rows.map((row) => heldItem(row, words));
      const found = rankScored(query, items, undefined, items.length)
        .map(({ item, score }) => {
          const place = items.indexOf(item);
          return { item, place, score: score + lift(rows[place]) };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(!!a.item.dimmed) - Number(!!b.item.dimmed) ||
            a.place - b.place,
        );
      return {
        heading: headingOf(section),
        items: found.map(({ item }) => item),
        best: found[0]?.score ?? 0,
      };
    })
    .sort((a, b) => b.best - a.best)
    .map(({ heading, items }) => ({ heading, items }));
}

/**
 * Whether the page takes what main says is held now. Letting go always is.
 * Finder's selection, which comes a moment after the panel shows, never
 * replaces a search already being typed, nor comes back once taken off this
 * show (`detached`).
 */
export function takesHeld(
  current: HeldState | null,
  incoming: HeldState | null,
  { typing, detached }: { typing: boolean; detached: boolean },
): boolean {
  if (!incoming) return true;
  if (incoming.origin !== 'finder') return true;
  // What follows for what is held now (its picture), not something else.
  if (current) return current.origin === 'finder';
  return !typing && !detached;
}

/** What VoiceOver says when what is held changes: "Holding 3 videos. 8
 *  actions.", and why there is little to do, if so. */
export function heldAnnouncement(state: HeldState): string {
  // Those shown: the rest wait for typing.
  const count = state.rows.filter((row) => !row.typed).length;
  return [
    `Holding ${state.label}.`,
    state.note,
    `${count} ${count === 1 ? 'action' : 'actions'}.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** What is said when nothing offered for what is held matches the text:
 *  never a search of everything instead. */
export function nothingMatches(query: string, state: HeldState): string {
  const what =
    state.what === 'link'
      ? 'this link'
      : state.count === 1
        ? 'this file'
        : 'these files';
  return `Nothing matches “${query.trim()}” for ${what}`;
}

/** Whether a request to let go is for the file added last only; anything
 *  but `{}` or `{ last: true }` is refused. */
export function checkRelease(request: unknown): boolean {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Not a request to let go');
  }
  const keys = Object.keys(request);
  if (keys.length === 0) return false;
  if (
    keys.length === 1 &&
    keys[0] === 'last' &&
    (request as { last: unknown }).last === true
  ) {
    return true;
  }
  throw new Error('Not a request to let go');
}

/** The longest item id that can name a file to hold: "file:" and a path. */
const MAX_ITEM_ID = 1100;

/** A request to hold files by the ids of their rows, from the page, which
 *  is untrusted: a list of ids, and whether they are added to what is
 *  held. */
export function checkHoldItems(request: unknown): {
  ids: string[];
  add: boolean;
} {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Not a request to hold files');
  }
  const { ids, add } = request as { ids?: unknown; add?: unknown };
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_HELD ||
    !ids.every((id) => typeof id === 'string' && id.length <= MAX_ITEM_ID) ||
    (add !== undefined && add !== true)
  ) {
    throw new Error('Not a request to hold files');
  }
  return { ids: [...new Set(ids as string[])], add: add === true };
}

/** What is known of a held file, for the person and for choosing what to
 *  offer. Several files: their count, and the size of them all. */
export interface HeldFacts {
  name: string;
  ext: string;
  kind: FileKind;
  count: number;
  size?: number;
  /** Seconds. */
  duration?: number;
  /** As the picture is seen, after a phone's rotation. */
  width?: number;
  height?: number;
  videoCodec?: string;
  audioTracks?: number;
  /** A PDF's pages, once it has been opened; never known of a locked one. */
  pages?: number;
  /** Whether a PDF needs its password to be opened at all. */
  locked?: boolean;
  /** Whether a PDF is a scan: its pages are pictures with no text, as
   *  Convert PDF decides it. Never known of a locked one, nor of one that
   *  asks not to have its text copied, nor while its pages are still
   *  being read. */
  scanned?: boolean;
  /** A camera RAW file's details, where the camera RAW reader is
   *  installed: the camera ("Canon EOS R5"), the lens, the exposure ("1/250
   *  s · f/4 · ISO 400") and when it was taken, by the camera's own clock
   *  ("2026-12-12T09:30:05"). Its width and height are the full picture's. */
  camera?: string;
  lens?: string;
  exposure?: string;
  taken?: string;
}

/** A size as the footer says it: "248 MB", "1.2 GB", "900 KB". */
export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit += 1;
  }
  if (unit === 0) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[unit]}`;
}

/** A length as the footer says it: "1:42", "1:02:05". */
export function durationText(seconds: number): string {
  const whole = Math.round(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** A PDF's pages as the footer says them: "1 page", "1,204 pages". */
export const pagesText = (pages: number) =>
  pages === 1 ? '1 page' : `${pages.toLocaleString('en-GB')} pages`;

/** What the footer says of what is held: "1:42 · 248 MB · 1920 × 1080" for
 *  one file, "12 pages · 3.4 MB" or "Locked · 3.4 MB" for a PDF; the count
 *  and their total size for several. */
export function factsDetails(facts: HeldFacts): string | undefined {
  const parts =
    facts.count > 1
      ? [
          `${facts.count} files`,
          facts.size !== undefined && sizeText(facts.size),
        ]
      : facts.camera !== undefined
        ? [
            // A RAW file read by the camera RAW reader: what a photographer
            // looks for first.
            facts.camera,
            facts.lens,
            facts.exposure,
            facts.width &&
              facts.height &&
              megapixelsText(facts.width, facts.height),
            takenText(facts.taken),
            facts.size !== undefined && sizeText(facts.size),
          ]
        : [
            facts.locked && 'Locked',
            facts.pages !== undefined && pagesText(facts.pages),
            facts.duration !== undefined && durationText(facts.duration),
            facts.size !== undefined && sizeText(facts.size),
            facts.width && facts.height && `${facts.width} × ${facts.height}`,
          ];
  const said = parts.filter((part): part is string => !!part);
  return said.length > (facts.count > 1 ? 1 : 0) ? said.join(' · ') : undefined;
}

/** Whether a name can't tell its kind: a ".ts" is TypeScript far more often
 *  than video, and macOS itself calls both video. */
export const needsLook = (name: string) => /\.ts$/i.test(name);

/** A file's kind by its name; a ".ts" is video only once it has been looked
 *  inside (`stream`), and until then a plain file. */
export const kindOf = (name: string, stream = false): FileKind =>
  needsLook(name) && !stream ? 'file' : fileKindOf(name);

/** A transport stream's packets begin with this byte, every 188 bytes; a
 *  camera's (192) have four bytes before it. */
const SYNC = 0x47;

/** How much of a file tells whether it is one. */
export const STREAM_HEAD = 4 + 192 * 3;

/** Whether a file that begins so is an MPEG transport stream: video. */
export const isTransportStream = (head: Uint8Array): boolean =>
  [
    [0, 188],
    [4, 192],
  ].some(([start, size]) =>
    [0, 1, 2].every((packet) => head[start + size * packet] === SYNC),
  );

/** Folders macOS shows as one file: apps, libraries, documents of some
 *  apps. They are held as they are, with only the file actions. */
const PACKAGES = new Set([
  'app',
  'bundle',
  'framework',
  'plugin',
  'kext',
  'pkg',
  'mpkg',
  'photoslibrary',
  'photolibrary',
  'musiclibrary',
  'tvlibrary',
  'imovielibrary',
  'fcpbundle',
  'logicx',
  'band',
  'rtfd',
  'pages',
  'numbers',
  'key',
  'xcodeproj',
  'xcworkspace',
  'playground',
  'scriptd',
  'wdgt',
  'prefpane',
  'saver',
  'qlgenerator',
  'mdimporter',
]);

export const isPackage = (name: string) =>
  PACKAGES.has(
    name.replace(/\/+$/, '').split('.').pop()?.toLowerCase() ?? '',
  ) && name.includes('.');

/** What is said when a held file can't be read because macOS won't let
 *  Offlane: the row after it opens the settings to change that. */
export const PERMISSION_NOTE = 'macOS won’t let Offlane read this folder.';

/** What is said of files that have gone since they were held. */
export function goneNote(names: readonly string[]): string {
  const shown = names.slice(0, 2).map(displayName);
  const more = names.length - shown.length;
  return more > 0
    ? `Couldn’t find ${shown.join(', ')} and ${more} more`
    : `Couldn’t find ${shown.join(' or ')}`;
}
