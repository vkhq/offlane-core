// SPDX-License-Identifier: GPL-3.0-or-later
// Finding System Settings' options for what is typed, in the main search.
// There are thousands of them, and the main search runs on every key, so
// what each is matched by is worked out once, as the options are taken in,
// and a search looks closely only at the few that could match at all. They
// are matched by the prefix rules alone: a fuzzy match over thousands of
// short labels is mostly noise. No Electron, Node or React imports, so the
// unit tests and every face load it.
import { normalize, squash } from './normalize';
import { affinityKeys } from './frecency';
import {
  byScore,
  isAlias,
  matchNormalized,
  matchesTitle,
  MIN_MATCH,
  type RankContext,
  rankScored,
  titleHolds,
} from './rank';
import { optionItem, type SettingOption } from './settingsOptions';
import { isPaneId, settingItems, tableName } from './settingsPanes';
import type { LauncherItem } from './types';

/** How many options the main search lists, at most. */
export const SETTING_RESULTS = 5;

/** An option picked by the loose rule counts this much of one from search
 *  terms or a "Change …" label: below it, for the same match. */
const WEAK_WEIGHT = 0.8;

/** One option as it is searched: its row, and its words worked out once. */
export interface OptionEntry {
  item: LauncherItem;
  strong: boolean;
  /** Its title and its words, normalised. */
  title: string;
  keywords: string[];
  /** Its title and words, normalised, one per line. */
  words: string;
  /** The same with the spaces and hyphens taken out, one per line. */
  squashed: string;
  /** The first letter of each word of its title. */
  initials: string;
  /** Its place among all the options' titles in alphabetical order, as
   *  byScore orders equal scores: compared as a number, it is quick. */
  order: number;
}

/** Whether an option was picked from its pane's strings rather than its
 *  search terms: its spot, if any, is only made from its label. */
const fromStrings = (option: SettingOption) =>
  option.id.startsWith(`setting:${option.paneId}/`);

/** The name of a pane's row as the hand-written table lists it, where the
 *  Mac's panes aren't known. */
const tablePaneName = (paneId: string) =>
  settingItems.some(({ id }) => id === `setting:${paneId}`)
    ? tableName(paneId)
    : undefined;

/**
 * Whether an option is the row of its pane again: the name the pane's row
 * has (`paneName`), with no spot of the pane's own in it. That row is
 * listed with the apps already.
 */
const isPaneAgain = (
  option: SettingOption,
  paneName: (paneId: string) => string | undefined,
) => {
  const name = paneName(option.paneId);
  return (
    name !== undefined &&
    (!option.anchor || fromStrings(option)) &&
    normalize(option.title) === normalize(name)
  );
};

/** The options as they are searched, made once as they are taken in. Each
 *  row may carry `icon`, its pane's, given by `iconOf`. `paneName` gives
 *  the name of each pane's own row: the Mac's panes', where they are known,
 *  else the hand-written table's. */
export function optionEntries(
  options: readonly SettingOption[],
  iconOf: (paneId: string) => LauncherItem['icon'] = () => undefined,
  paneName: (paneId: string) => string | undefined = tablePaneName,
): OptionEntry[] {
  const entries = options
    .filter((option) => !isPaneAgain(option, paneName))
    .map((option): OptionEntry => {
      const icon = iconOf(option.paneId);
      const item = optionItem(option);
      const texts = [option.title, ...(option.keywords ?? [])].map(normalize);
      const [title, ...keywords] = texts;
      return {
        item: icon ? { ...item, icon } : item,
        strong: option.strong,
        title,
        keywords,
        words: texts.join('\n'),
        squashed: texts.map(squash).join('\n'),
        initials: (title.match(/[\p{L}\p{N}]+/gu) ?? [])
          .map((word) => word[0])
          .join(''),
        order: 0,
      };
    });
  [...entries]
    .sort((a, b) => a.item.title.localeCompare(b.item.title))
    .forEach((entry, place) => {
      entry.order = place;
    });
  return entries;
}

/**
 * Whether an option could match `query` (normalised) by the prefix rules
 * at all: some of its words hold what is typed, with or without spaces, or
 * its initials start with it. Cheap, and never false where matchNormalized
 * would find a match, so only these are matched closely.
 */
function couldMatch(entry: OptionEntry, query: string, squashed: string) {
  return (
    entry.words.includes(query) ||
    (squashed.length > 0 && entry.squashed.includes(squashed)) ||
    entry.initials.startsWith(query.replace(/ /g, ''))
  );
}

/** The ids whose score use can raise for this query: those used before,
 *  those picked after typing its start, and those given an alias. */
function learntIds(text: string, context: RankContext): Set<string> {
  const ids = new Set(Object.keys(context.frecency));
  for (const key of affinityKeys(text)) {
    for (const id of Object.keys(context.affinity[key] ?? {})) ids.add(id);
  }
  for (const id of Object.keys(context.aliases ?? {})) ids.add(id);
  return ids;
}

/**
 * The options that match what is typed, best first, at most `limit`: by
 * the prefix rules (matchNormalized), raised by use as every row is
 * (rankScored), one picked by the loose rule counting less than one that
 * isn't. An option whose alias is typed whole comes first; then those whose
 * title holds what is typed, above those found only by their words,
 * whatever their weight or use ("hot corners" lists Hot Corners above an
 * option that has it among its words). None for nothing typed.
 *
 * There may be thousands, so only those that could match are matched, and
 * only those use has raised, with the best few of the rest, are ranked in
 * full: the rest score their match alone, and none of them could come
 * higher than those few.
 */
export function findOptions(
  text: string,
  entries: readonly OptionEntry[],
  context: RankContext,
  limit = SETTING_RESULTS,
): LauncherItem[] {
  const query = normalize(text);
  if (!query || limit <= 0) return [];
  const squashed = squash(query);
  const learnt = learntIds(text, context);
  const weight = (entry: OptionEntry) => (entry.strong ? 1 : WEAK_WEIGHT);
  // 0 for an option whose title holds what is typed, 1 for one found only
  // by its words: compared before the score.
  const tier = (entry: OptionEntry) => (titleHolds(query, entry.title) ? 0 : 1);

  const raised: OptionEntry[] = [];
  const plain: { entry: OptionEntry; tier: number; score: number }[] = [];
  for (const entry of entries) {
    if (learnt.has(entry.item.id)) {
      raised.push(entry);
      continue;
    }
    if (!couldMatch(entry, query, squashed)) continue;
    const match = matchNormalized(query, entry);
    if (match >= MIN_MATCH) {
      plain.push({ entry, tier: tier(entry), score: match * weight(entry) });
    }
  }
  const best = plain
    .sort(
      (a, b) =>
        a.tier - b.tier || b.score - a.score || a.entry.order - b.entry.order,
    )
    .slice(0, limit)
    .map(({ entry }) => entry);

  const chosen = [...raised, ...best];
  const byItem = new Map(chosen.map((entry) => [entry.item, entry]));
  const scored = rankScored(
    text,
    chosen.map(({ item }) => item),
    { ...context, strictness: 'strict' },
    chosen.length,
    // Their words were normalised as they were taken in.
    (item) => {
      const entry = byItem.get(item);
      return entry ? matchNormalized(query, entry) : 0;
    },
  ).map(({ item, score }) => {
    const entry = byItem.get(item);
    // Typed whole, an alias wins whatever the option is.
    const named = isAlias(text, context.aliases?.[item.id]);
    return {
      item,
      score: entry && !named ? score * weight(entry) : score,
      tier: named || !entry ? -1 : tier(entry),
    };
  });
  return scored
    .sort((a, b) => a.tier - b.tier || byScore(a, b))
    .slice(0, limit)
    .map(({ item }) => item);
}

/**
 * The results and the System Settings section, with every row whose title
 * holds what is typed above every row found only by its words: a pane
 * listed by hand that is found only by its words ("night shift" finds
 * Displays) leaves the results for the section, after the options whose
 * title holds it (Night Shift) and before the rest. Where no option's title
 * holds it, nothing moves. `keep` is a row that stays where it is, as one
 * whose alias was typed whole does.
 */
export function settleSettingRows(
  text: string,
  results: readonly LauncherItem[],
  options: readonly LauncherItem[],
  keep?: string,
): { results: LauncherItem[]; options: LauncherItem[] } {
  const titled = options.filter(({ title }) => matchesTitle(text, title));
  if (titled.length === 0)
    return { results: [...results], options: [...options] };
  const moved = results.filter(
    ({ id, title }) =>
      id !== keep && isPaneId(id) && !matchesTitle(text, title),
  );
  return {
    results: results.filter((item) => !moved.includes(item)),
    options: [
      ...titled,
      ...moved,
      ...options.filter((item) => !titled.includes(item)),
    ],
  };
}
