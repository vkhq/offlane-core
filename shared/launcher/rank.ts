// Orders launcher items for a query. How well each matches (prefix rules,
// or a fuzzy match that forgives missing letters) is scaled up by how often
// and how lately it was used (frecency), and by how often this query led to
// it before (affinity).
// No Electron, Node or React imports, since both sides load this.
import fuzzysort from 'fuzzysort';

import {
  FOLDER_COMMANDS,
  SHOW_FOLDER_COMMAND,
} from '../folder/launcherCommands';
import {
  affinityKeys,
  AFFINITY_HALF_LIFE,
  type FrecencyTable,
  FRECENCY_HALF_LIFE,
  valueAt,
} from './frecency';
import { normalize, squash } from './normalize';
import type { LauncherItem, ScoredItem, Source } from './types';

export { normalize };

/** Score for each way a query can match, best first. */
const SCORE = {
  titlePrefix: 1,
  wordPrefix: 0.92,
  /** One of the words it goes by, typed whole ("dl" for Downloads): above
   *  initials and every weaker match, but under a word of a title that
   *  starts with it, as those words are often generic ("trash" finds Empty
   *  Trash before a command that goes by "trash"). */
  keywordWhole: 0.91,
  initials: 0.9,
  keywordPrefix: 0.85,
  titleContains: 0.7,
  keywordContains: 0.6,
  /** A word of its description starts with what is typed: below every
   *  match of its name or its words, so it only adds what they miss. */
  descriptionWord: 0.4,
} as const;

/** The shortest query a description is searched for: shorter ones ("a",
 *  "to", "the") start a word in nearly every sentence. */
const DESCRIPTION_MIN = 4;

/** Words of a sentence that say nothing of what a tool does: typed, they
 *  aren't looked for in descriptions. */
const DESCRIPTION_SKIPS = new Set([
  'from',
  'into',
  'that',
  'them',
  'then',
  'this',
  'what',
  'when',
  'with',
  'your',
]);

/** Matches weaker than this are dropped: below it, fuzzy matches are noise.
 *  Near misses above it trail the list, after what matches well. */
export const MIN_MATCH = 0.25;

/** How much what is typed must be like an item for it to be listed
 *  (Settings › Launcher): loosely, so that near misses are listed too; as
 *  it always was; or strictly, so that only an item whose name or words
 *  hold what is typed is. */
export const STRICTNESS = ['loose', 'default', 'strict'] as const;

export type Strictness = (typeof STRICTNESS)[number];

export const isStrictness = (value: unknown): value is Strictness =>
  (STRICTNESS as readonly unknown[]).includes(value);

/** The weakest match listed when matching loosely: fuzzy matches that the
 *  usual bar leaves out, after everything that matches well. */
const LOOSE_MIN_MATCH = 0.1;

/** What a slip of the finger scores when matching loosely: one letter
 *  wrong, missing, added or swapped with its neighbour ("safrai"). Below
 *  every match without one. */
const SLIP_SCORE = 0.2;

/** The shortest query a slip is forgiven in: shorter ones are one letter
 *  away from too much. */
const SLIP_MIN = 4;

/** The weakest match listed, by how strictly things are matched. Matched
 *  strictly, nothing fuzzy is scored at all, so the bar is the usual one. */
export const minMatch = (strictness: Strictness = 'default') =>
  strictness === 'loose' ? LOOSE_MIN_MATCH : MIN_MATCH;

/** A keyword match counts a little less than the same title match. */
const KEYWORD_WEIGHT = 0.85;

/** How much frecency (α) and affinity (β) scale up a match. */
const FRECENCY_WEIGHT = 0.35;
const AFFINITY_WEIGHT = 0.6;

/** A small lift by kind of item, and the order kinds tie-break in. Less than
 *  the step from a name that starts with the query to one with a later word
 *  that does, so an app that starts with it isn't put below that. A file
 *  row ranked here is one of the folders everyone has (the main search
 *  lists no other file), lifted as a tool is: what it goes by ("apps" for
 *  Applications) names it, where a command's title merely ends with it
 *  (Hide All Apps). */
const PRIOR: Record<Source, number> = {
  tool: 0.05,
  command: 0.03,
  app: 0,
  file: 0.05,
  output: 0,
  setting: 0,
  fallback: 0,
  context: 0,
  calc: 0,
  quicklink: 0.03,
  library: 0,
  timer: 0,
  'new-timer': 0,
  clip: 0,
  snippet: 0,
  script: 0.03,
  held: 0,
  run: 0,
  hint: 0,
  translation: 0,
  'translate-pair': 0.03,
  character: 0,
  capture: 0,
  menu: 0,
  'window-layout': 0.03,
  window: 0,
  travel: 0,
  'screen-code': 0,
  'qr-code': 0,
  pad: 0,
  phrase: 0,
  reshape: 0,
  process: 0,
  // Named by the person, as a quicklink or a script is.
  recipe: 0.03,
  project: 0.03,
  'quick-add': 0,
  said: 0,
  agenda: 0,
};
const SOURCE_ORDER: Record<Source, number> = {
  tool: 0,
  command: 1,
  app: 2,
  file: 3,
  output: 4,
  setting: 5,
  fallback: 6,
  context: 7,
  calc: 8,
  quicklink: 9,
  library: 10,
  timer: 10,
  'new-timer': 10,
  clip: 11,
  snippet: 12,
  script: 1,
  held: 0,
  run: 0,
  hint: 13,
  translation: 13,
  'translate-pair': 1,
  character: 13,
  capture: 13,
  menu: 13,
  'window-layout': 1,
  window: 13,
  travel: 8,
  'screen-code': 13,
  'qr-code': 13,
  pad: 12,
  phrase: 8,
  reshape: 13,
  process: 13,
  recipe: 1,
  project: 1,
  'quick-add': 13,
  said: 13,
  agenda: 13,
};

/**
 * Commands added after the rest, that give way to them: a word they share
 * with an older command or app ("settings", "folder") still finds what it
 * always found first. Unless one's whole title, or a phrase it goes by, is
 * typed, it counts at most as a word of a title would, without a command's
 * head start, and goes after the rest on an equal score. What use teaches
 * still raises it. Among themselves they tie-break in the order listed, not
 * by title: a word they all share ("folder") is most likely meant for Show
 * Offlane Folder, and the title would put it last.
 */
const GIVE_WAY: ReadonlyMap<string, number> = new Map(
  FOLDER_COMMANDS.map(({ id }, at) => [id, at + 1]),
);

const givesWay = (item: { id: string }) => GIVE_WAY.get(item.id) ?? 0;

/**
 * Words that name a row as surely as its whole title would, by row id: it
 * leads the list with the rows whose title was typed (leadersFirst), above
 * an app or a command that the words only start a word of. "folder" is
 * meant for one of the two folders Offlane shows, not for an app such as
 * Folder Actions Setup, nor for the Offlane folder's other commands, which
 * what use teaches would otherwise lift above Show Offlane Folder once
 * they had been run. Between the two, the score still decides: Show
 * Download Folder, the older, unless use says otherwise.
 */
const MEANT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['folder', new Set(['command:show-save-folder', SHOW_FOLDER_COMMAND.id])],
  ['offlane folder', new Set([SHOW_FOLDER_COMMAND.id])],
]);

/** Whether what is typed, normalised, names the row as its title would. */
const meant = (q: string, id: string | undefined) =>
  id !== undefined && (MEANT.get(q)?.has(id) ?? false);

/** How well an item that gives way matches: in full where its title or a
 *  phrase it goes by is typed whole, otherwise at most as a word would. */
function givenWay(query: string, item: LauncherItem, matched: number) {
  const q = normalize(query);
  if (
    normalize(item.title) === q ||
    (item.keywords ?? []).some((keyword) => normalize(keyword) === q)
  ) {
    return 1;
  }
  return Math.min(matched, SCORE.wordPrefix);
}

/** The order of scored items: by score, then those that give way last,
 *  then kind, then title, so the order never jumps around as the query
 *  grows. Also merges items scored apart (apps in main, tools in the page)
 *  into one list. */
export const byScore = (a: ScoredItem, b: ScoredItem) =>
  b.score - a.score ||
  givesWay(a.item) - givesWay(b.item) ||
  SOURCE_ORDER[a.item.source] - SOURCE_ORDER[b.item.source] ||
  a.item.title.localeCompare(b.item.title);

/** Search results as they are listed: the apps first, then everything
 *  else, each kind kept in the order given (best first). */
export const appsFirst = <T extends { source: Source }>(
  items: readonly T[],
): T[] => [
  ...items.filter(({ source }) => source === 'app'),
  ...items.filter(({ source }) => source !== 'app'),
];

/** Affinity counts fully once a prefix has led somewhere this many times. */
const AFFINITY_CONFIDENT = 3;

/** What the launcher has learnt from use, for ranking (launcher.json). */
export interface RankContext {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  /** The short names the person gave items, by id. */
  aliases?: Readonly<Record<string, string>>;
  /** How strictly what is typed is matched; as it always was, if not
   *  said. */
  strictness?: Strictness;
  /** The time to decay scores to: now. */
  now: number;
}

/** What an item scores above all others for its alias, typed whole. */
const ALIAS_BONUS = 10;

/** The words of normalised text: runs of letters and digits. */
function words(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Whether a word of `text` (not only the first) starts `query`, which may
 *  run on into the following words ("to gif" in "video to gif"). */
function wordStartsWith(text: string, query: string): boolean {
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (text.startsWith(query, match.index)) return true;
  }
  return false;
}

/** The shortest query matched with its spaces taken out: one letter is the
 *  same either way. */
const SQUASHED_MIN = 2;

/**
 * Where a query with its spaces taken out starts in `text` with its own
 * taken out: at the start, at a later word, or nowhere. Only from the start
 * of a word, so "ubar" isn't found in "menu bar".
 */
function squashedStart(
  text: string,
  squashed: string,
): 'start' | 'word' | null {
  if (squashed.length < SQUASHED_MIN) return null;
  let joined = '';
  const starts: number[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    starts.push(joined.length);
    joined += match[0];
  }
  if (joined.length < squashed.length) return null;
  if (joined.startsWith(squashed)) return 'start';
  for (const start of starts) {
    if (start > 0 && joined.startsWith(squashed, start)) return 'word';
  }
  return null;
}

/**
 * How well an item matches a query, from 0 (not at all) to 1 (its title
 * starts with it): the best of the rules in SCORE.
 */
export function matchScore(query: string, item: Matchable): number {
  const q = normalize(query);
  if (!q) return 0;
  return matchNormalized(q, {
    title: normalize(item.title),
    keywords: (item.keywords ?? []).map(normalize),
  });
}

/** A title and its words, already normalised: for a list searched on
 *  every key, normalised once rather than each time. */
export interface NormalizedMatchable {
  title: string;
  keywords: readonly string[];
}

/** matchScore, for a query and an item both normalised already. */
export function matchNormalized(
  q: string,
  { title, keywords }: NormalizedMatchable,
): number {
  if (!q) return 0;
  if (title.startsWith(q)) return SCORE.titlePrefix;
  if (wordStartsWith(title, q)) return SCORE.wordPrefix;
  // The same, with the spaces and hyphens on both sides taken out:
  // "menubar" is "Menu Bar", "wifi" is "Wi-Fi".
  const squashed = squash(q);
  const titleRunTogether = squashedStart(title, squashed);
  if (titleRunTogether === 'start') return SCORE.titlePrefix;
  if (titleRunTogether === 'word') return SCORE.wordPrefix;
  // A word it goes by, typed whole ("dl" for Downloads), names it more
  // surely than initials or letters found inside a name, which a short
  // word often is in many other titles.
  if (keywords.some((keyword) => isWholeKeyword(keyword, q, squashed))) {
    return SCORE.keywordWhole;
  }
  // "cv" → Convert Video, "vtg" → Video to GIF. Spaces in the query are
  // ignored here, and one letter is left to the prefix rules above.
  const compact = q.replace(/ /g, '');
  const initials = words(title)
    .map((word) => word[0])
    .join('');
  if (compact.length >= 2 && initials.startsWith(compact)) {
    return SCORE.initials;
  }
  if (
    keywords.some(
      (keyword) =>
        keyword.startsWith(q) || squashedStart(keyword, squashed) !== null,
    )
  ) {
    return SCORE.keywordPrefix;
  }
  if (title.includes(q)) return SCORE.titleContains;
  if (keywords.some((keyword) => keyword.includes(q))) {
    return SCORE.keywordContains;
  }
  return 0;
}

/** Whether a keyword, normalised, is all of what is typed, normalised: as
 *  it is, or with the spaces on both sides taken out ("nightshift" is
 *  "night shift"). A keyword with no letters or digits ("~") must be typed
 *  as it is. */
function isWholeKeyword(keyword: string, q: string, squashed: string) {
  return keyword === q || (squashed !== '' && squash(keyword) === squashed);
}

/** How surely what is typed names an item, by its words alone. */
const LEAD = {
  /** It is the item's title ("downloads", "wifi" for Wi-Fi), or words
   *  that name it as surely (MEANT). */
  title: 2,
  /** The item's title, or a later word of it, starts with it ("saf" for
   *  Safari, "trash" for Empty Trash), or it is one of the words the item
   *  goes by ("dl" for Downloads). */
  named: 1,
  none: 0,
} as const;

/**
 * How surely what is typed names an item, from the item's own words: its
 * title typed whole, or words that name it as surely (MEANT); then the start of its title or of a word of it,
 * letter for letter, or one of its keywords typed whole; 0 for any weaker
 * match, words run together ("apps" in "App Store") among them. What it
 * scores is left to rankScored: this only says which rows lead the list
 * (leadersFirst).
 */
export function leadOf(
  query: string,
  item: Matchable & { id?: string },
): number {
  const q = normalize(query);
  if (!q) return LEAD.none;
  const title = normalize(item.title);
  const squashed = squash(q);
  if (
    title === q ||
    (squashed !== '' && squash(title) === squashed) ||
    meant(q, item.id)
  ) {
    return LEAD.title;
  }
  if (
    wordStartsWith(title, q) ||
    (item.keywords ?? []).some((keyword) =>
      isWholeKeyword(normalize(keyword), q, squashed),
    )
  ) {
    return LEAD.named;
  }
  return LEAD.none;
}

/** Where a kind of row leads among those named surely, first to last:
 *  what the person made (quicklinks, scripts, snippets), then the folders
 *  the launcher offers of its own, then tools, then apps, then commands,
 *  settings and every other kind. A file row in the main search is one of
 *  those folders: it lists no other file. Commands and settings come after
 *  apps so that a command whose title starts with what is typed ("Safe Mode
 *  Help" for "saf") never pushes down the app the person meant. */
const LEAD_KIND = { made: 0, folder: 1, tool: 2, app: 3, other: 4 } as const;

function leadKind(source: Source): number {
  switch (source) {
    case 'quicklink':
    case 'script':
    case 'snippet':
      return LEAD_KIND.made;
    case 'file':
      return LEAD_KIND.folder;
    case 'tool':
      return LEAD_KIND.tool;
    case 'app':
      return LEAD_KIND.app;
    default:
      return LEAD_KIND.other;
  }
}

/**
 * Search results as they are listed: the rows that what is typed names
 * surely (leadOf: their title, the start of it or of a word of it, or a
 * word they go by typed whole) first, whatever their kind; then the rest,
 * as appsFirst lists them.
 *
 * Among the first, what the person made comes first, then the launcher's
 * own folders, however each was named: "apps" puts Applications, which
 * goes by it, above the Apps app. Then the rest by kind (LEAD_KIND: tools,
 * apps, then commands, settings and every other kind), with those whose
 * whole title was typed ahead of those named only by a word, so "music"
 * still lists the Music app above a tool that goes by "music", while
 * "trim" lists Trim Audio above Trimmer and "saf" lists Safari above a
 * command called "Safe Mode Help". Each kind keeps the order given (best
 * first), so use still breaks ties.
 */
export function leadersFirst<T extends Matchable & { source: Source }>(
  query: string,
  items: readonly T[],
): T[] {
  const made: T[] = [];
  const folders: T[] = [];
  const titled: T[] = [];
  const named: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    const lead = leadOf(query, item);
    const kind = leadKind(item.source);
    if (lead === LEAD.none) rest.push(item);
    else if (kind === LEAD_KIND.made) made.push(item);
    else if (kind === LEAD_KIND.folder) folders.push(item);
    else if (lead === LEAD.title) titled.push(item);
    else named.push(item);
  }
  return [
    ...made,
    ...folders,
    ...byLeadKind(titled),
    ...byLeadKind(named),
    ...appsFirst(rest),
  ];
}

/** Rows in their LEAD_KIND order, each kind kept in the order given. */
const byLeadKind = <T extends { source: Source }>(items: readonly T[]): T[] =>
  items
    .map((item, at) => ({ item, at, kind: leadKind(item.source) }))
    .sort((a, b) => a.kind - b.kind || a.at - b.at)
    .map(({ item }) => item);

/** Whether a title, normalised, holds a query, normalised, by the prefix
 *  rules (matchNormalized) without any keyword: a row that matches by its
 *  name is listed above one that matches only by the words it goes by. */
export const titleHolds = (q: string, title: string) =>
  matchNormalized(q, { title, keywords: [] }) > 0;

/** titleHolds, for what is typed and a title as shown. */
export const matchesTitle = (query: string, title: string) =>
  titleHolds(normalize(query), normalize(title));

/** A fuzzy match of the query in `text`, from 0 to 1: forgives letters
 *  left out ("trnscribe" still finds Transcribe). Only a match that starts
 *  a word counts: one begun in the middle of a word and picked out across
 *  the next ("comp" in "extraCt audiO as MP3") is noise. */
function fuzzy(query: string, text: string): number {
  const found = fuzzysort.single(query, text);
  if (!found) return 0;
  const first = found.indexes[0];
  return first === undefined || startsWord(text, first) ? found.score : 0;
}

/** Whether the letter at `at` starts a word of `text`. */
const startsWord = (text: string, at: number) =>
  at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1]);

/** Whether two short texts are the same but for one slip: a letter wrong,
 *  missing or added, or two neighbours swapped. */
function oneSlipApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at += 1;
  const restA = a.slice(at);
  const restB = b.slice(at);
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    (restA.length > 1 &&
      restB.length > 1 &&
      restA[0] === restB[1] &&
      restA[1] === restB[0] &&
      restA.slice(2) === restB.slice(2))
  );
}

/** Whether a word of `text` starts with `query` but for one slip. */
function startsNearly(text: string, query: string): boolean {
  if (query.length < SLIP_MIN) return false;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (const length of [query.length - 1, query.length, query.length + 1]) {
      // Never against fewer letters than a slip is forgiven in: "trim" is
      // not "tim" with a letter added.
      if (length < SLIP_MIN) continue;
      const start = text.slice(match.index, match.index + length);
      if (start.length === length && oneSlipApart(start, query)) return true;
    }
  }
  return false;
}

/** What is matched of something: its name, the words it goes by, and a
 *  sentence of what it does (tools only: an app or a file has none, which
 *  keeps searching them fast). */
export type Matchable = Pick<
  LauncherItem,
  'title' | 'keywords' | 'description'
>;

/**
 * How well an item matches a query, from 0 to 1: the better of the prefix
 * rules (matchScore) and a fuzzy match of its title, or of a keyword (which
 * counts a little less); failing those, a word of its description that
 * starts with the query. The one matcher for every search: the launcher's,
 * its ⌘K panel's, Quick Search's, Home's and What's Next?'s.
 *
 * Matched strictly, only the prefix rules count: no letter may be missing,
 * and a description isn't looked in. Matched loosely, a slip of the finger
 * at the start of a word of its name or its keywords is forgiven as well.
 */
export function matchQuality(
  query: string,
  item: Matchable,
  strictness: Strictness = 'default',
): number {
  const q = normalize(query);
  if (!q) return 0;
  if (strictness === 'strict') return matchScore(q, item);
  const keywordFuzzy = (item.keywords ?? []).map(
    (keyword) => fuzzy(q, normalize(keyword)) * KEYWORD_WEIGHT,
  );
  const best = Math.max(
    matchScore(q, item),
    fuzzy(q, normalize(item.title)),
    ...keywordFuzzy,
  );
  if (best >= SCORE.descriptionWord) return best;
  if (
    item.description &&
    q.length >= DESCRIPTION_MIN &&
    !DESCRIPTION_SKIPS.has(q) &&
    wordStartsWith(normalize(item.description), q)
  ) {
    return SCORE.descriptionWord;
  }
  if (best >= SLIP_SCORE || strictness !== 'loose') return best;
  return [item.title, ...(item.keywords ?? [])].some((text) =>
    startsNearly(normalize(text), q),
  )
    ? SLIP_SCORE
    : best;
}

/** Something named, as the main window lists tools and pages, to match. */
export const named = ({
  name,
  keywords,
  description,
}: {
  name: string;
  keywords?: string[];
  description?: string;
}): Matchable => ({ title: name, keywords, description });

/** Whether something matches a query well enough to be listed. */
export const matches = (
  query: string,
  item: Matchable,
  strictness: Strictness = 'default',
) => matchQuality(query, item, strictness) >= minMatch(strictness);

/** Frecency F, 0 to 1: the item's decayed use, on a log scale against the
 *  most-used item's, so the busiest item scores 1. */
function frecencyOf(id: string, context: RankContext, fMax: number): number {
  const entry = context.frecency[id];
  if (!entry || fMax <= 0) return 0;
  const f = valueAt(entry, context.now, FRECENCY_HALF_LIFE);
  return Math.log1p(f) / Math.log1p(fMax);
}

/**
 * Affinity A, 0 to 1: of the picks made after typing this query's start
 * (its 1–4-character prefixes), the share that went to this item; damped
 * until a prefix has led somewhere 3 times. The best prefix counts.
 */
function affinityOf(id: string, query: string, context: RankContext): number {
  let best = 0;
  for (const key of affinityKeys(query)) {
    const table = context.affinity[key];
    if (!table?.[id]) continue;
    const values = Object.values(table).map((entry) =>
      valueAt(entry, context.now, AFFINITY_HALF_LIFE),
    );
    const total = values.reduce((sum, value) => sum + value, 0);
    if (total <= 0) continue;
    const share = valueAt(table[id], context.now, AFFINITY_HALF_LIFE) / total;
    best = Math.max(best, share * Math.min(1, total / AFFINITY_CONFIDENT));
  }
  return best;
}

/**
 * The items that match a query, best first, at most `limit` of them.
 *
 * Each item scores S = M · (1 + 0.35·F + 0.6·A) + prior: its match M,
 * scaled up by frecency F and affinity A, plus +0.05 for tools and +0.03
 * for commands. Learning scales a match rather than adding to it, so a
 * well-used item can't outrank a much better match. Items matching under
 * 0.25 are dropped (under 0.1 when matching loosely; matched strictly,
 * nothing fuzzy scores at all). Equal scores go by kind, then title, so the
 * order never jumps around as the query grows. An empty query gives none:
 * see suggest().
 */
export function rank(
  query: string,
  items: readonly LauncherItem[],
  context?: RankContext,
  limit = 8,
): LauncherItem[] {
  return rankScored(query, items, context, limit).map(({ item }) => item);
}

/** Whether what is typed is an alias, and nothing more. */
export const isAlias = (query: string, alias: string | undefined) =>
  alias !== undefined && normalize(query) === normalize(alias);

/** rank(), with each item's score. `match`, if given, is how well each
 *  matches, in place of matchQuality: for a list that keeps its words
 *  normalised. */
export function rankScored(
  query: string,
  items: readonly LauncherItem[],
  context?: RankContext,
  limit = 8,
  match?: (item: LauncherItem) => number,
): ScoredItem[] {
  const steps = rankScoredSteps(query, items, context, limit, match);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** How many items rankScoredSteps scores between two of its stops. */
export const RANK_STEP = 256;

/**
 * rankScored() in steps: it stops (yields) after each RANK_STEP items it
 * scores, so a long list can be left part way when what it was ranked for
 * is no longer wanted. Run to its end, it gives what rankScored() gives.
 */
export function* rankScoredSteps(
  query: string,
  items: readonly LauncherItem[],
  context?: RankContext,
  limit = 8,
  match?: (item: LauncherItem) => number,
): Generator<void, ScoredItem[], void> {
  if (!normalize(query)) return [];
  const strictness = context?.strictness ?? 'default';
  const least = minMatch(strictness);
  const fMax = context
    ? Math.max(
        0,
        ...Object.values(context.frecency).map((entry) =>
          valueAt(entry, context.now, FRECENCY_HALF_LIFE),
        ),
      )
    : 0;
  const kept: ScoredItem[] = [];
  for (let i = 0; i < items.length; i++) {
    if (i > 0 && i % RANK_STEP === 0) yield;
    const item = items[i];
    const named = isAlias(query, context?.aliases?.[item.id]);
    const found = named
      ? 1
      : match
        ? match(item)
        : matchQuality(query, item, strictness);
    const gives = !named && GIVE_WAY.has(item.id);
    const matched = gives && found > 0 ? givenWay(query, item, found) : found;
    if (matched < least) continue;
    const learnt = context
      ? FRECENCY_WEIGHT * frecencyOf(item.id, context, fMax) +
        AFFINITY_WEIGHT * affinityOf(item.id, query, context)
      : 0;
    const score =
      matched * (1 + learnt) +
      (gives ? 0 : PRIOR[item.source]) +
      (named ? ALIAS_BONUS : 0);
    kept.push({ item, score });
  }
  return kept.sort(byScore).slice(0, limit);
}

/** Rows the matcher is warmed with (see warmMatcher): a title with an
 *  accent, a keyword and a description, so each of its paths is taken. */
const WARM_ITEMS: readonly LauncherItem[] = [
  {
    id: 'warm:1',
    source: 'app',
    title: 'Sample Résumé',
    keywords: ['sample-one'],
    description: 'Something to match against',
    actions: [],
  },
  { id: 'warm:2', source: 'command', title: 'Another Sample', actions: [] },
];

/**
 * Makes the matcher ready, so that the first letter typed is matched as
 * fast as the next. What only a typed query uses (its patterns, the fuzzy
 * matcher, the code that scores) is otherwise made ready by the first key
 * typed, and the second, which each pay for it. Ranks rows of its own, as
 * the first keys would be ranked, and keeps nothing of what it finds.
 */
export function warmMatcher(): void {
  // Used once, led to once, and given an alias, so learning is weighed too.
  const used = { 'warm:1': [1, 0] as [number, number] };
  for (let round = 0; round < 2; round++) {
    for (const query of ['s', 'sa', 'sample']) {
      for (const strictness of STRICTNESS) {
        rankScored(query, WARM_ITEMS, {
          frecency: used,
          affinity: { s: used },
          aliases: { 'warm:2': 'sa' },
          strictness,
          now: 1,
        });
      }
    }
  }
}

/**
 * What to suggest before anything is typed: the items used most, by their
 * frecency now, at most `limit` of them. Items never used (or whose use has
 * faded to nothing) aren't suggested, nor are ids no longer in `items` (a
 * tool turned off, say). Equal values go by title. Empty when nothing has
 * been used yet: the page then shows its defaults.
 */
export function suggest(
  items: readonly LauncherItem[],
  frecency: FrecencyTable,
  now: number,
  limit = 8,
): LauncherItem[] {
  return suggestScored(items, frecency, now, limit).map(({ item }) => item);
}

/**
 * suggest(), with each item's score: its frecency now, plus what `baseline`
 * gives it. That is how an app not yet used in the launcher is suggested,
 * by how much macOS says it's used.
 */
export function suggestScored(
  items: readonly LauncherItem[],
  frecency: FrecencyTable,
  now: number,
  limit = 8,
  baseline: (item: LauncherItem) => number = () => 0,
): ScoredItem[] {
  return items
    .map((item) => {
      const entry = frecency[item.id];
      return {
        item,
        score:
          (entry ? valueAt(entry, now, FRECENCY_HALF_LIFE) : 0) +
          baseline(item),
      };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title),
    )
    .slice(0, limit);
}
