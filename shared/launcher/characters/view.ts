// SPDX-License-Identifier: GPL-3.0-or-later
// Character Finder's screen, as the core decides it: a grid of the
// characters found or browsed, what its keys do, the list its groups are
// chosen from, and the small grid a skin tone is chosen from. The faces
// only draw what this gives. No Electron, Node or React imports.
import type { ActionId } from '../types';
import type { GridCell, GridKey, GridSection, ViewFilter } from '../views';
import type { CharacterKept } from './kept';
import {
  browseCharacters,
  type CharacterMatch,
  RECENTS_TITLE,
  SEARCH_LIMIT,
  searchCharacters,
} from './search';
import type { CharacterSet } from './set';
import { SKIN_TONES, type SkinTone, skinToneForms } from './skinTone';

export const CHARACTER_FINDER_COMMAND = {
  id: 'command:character-finder',
  title: 'Character Finder',
  keywords: [
    'emoji',
    'symbol',
    'symbols',
    'smiley',
    'emoticon',
    'special characters',
    'unicode',
    'arrow',
  ],
} as const;

/** How many characters are in each row of the grid. */
export const CHARACTER_COLUMNS = 8;

/** Where a cell is: among all the characters, among those used lately, or
 *  in the grid a skin tone is chosen from. Each has ids of its own, since a
 *  character used lately is in the grid twice and a cell's id is its
 *  alone. */
export type CharacterRow = 'cell' | 'lately' | 'tone';

const PREFIXES: Record<CharacterRow, string> = {
  cell: 'character:',
  lately: 'character-lately:',
  tone: 'character-tone:',
};

/** The longest character there is, in UTF-16 units, with room to spare: a
 *  family of four with skin tones is under thirty. */
const MAX_FORM = 40;

export const characterItemId = (
  character: string,
  row: CharacterRow = 'cell',
) => `${PREFIXES[row]}${character}`;

/** The character an item id names and where its cell is, or null for any
 *  other id. Whether the character is one there is, is for whoever holds
 *  the set to say. */
export function characterOf(
  itemId: unknown,
): { character: string; row: CharacterRow } | null {
  if (typeof itemId !== 'string') return null;
  for (const row of ['cell', 'lately', 'tone'] as const) {
    if (!itemId.startsWith(PREFIXES[row])) continue;
    const character = itemId.slice(PREFIXES[row].length);
    if (character.length === 0 || character.length > MAX_FORM) return null;
    return { character, row };
  }
  return null;
}

/** The filter's choice that shows every group. */
export const ALL_GROUPS = 'all';

/** The choice of which group to show (⌘P): all of them, or one. */
export function groupFilter(set: CharacterSet): ViewFilter {
  return {
    label: 'Group',
    options: [
      { value: ALL_GROUPS, label: 'All Characters' },
      ...set.groups.map((group, at) => ({
        value: String(at),
        label: group.title,
      })),
    ],
    value: ALL_GROUPS,
  };
}

/** The group a filter's choice names, or null for all of them and for
 *  anything that isn't one. */
function groupOf(set: CharacterSet, filter: string | undefined): number | null {
  if (filter === undefined || !/^\d{1,3}$/.test(filter)) return null;
  const at = Number(filter);
  return at < set.groups.length ? at : null;
}

const cellOf = (match: CharacterMatch, row: CharacterRow): GridCell => ({
  id: characterItemId(match.character, row),
  title: match.name,
  glyph: match.character,
});

/**
 * The grid's cells for what is typed and the group chosen. With nothing
 * typed: the characters used lately, then every group under its name, or
 * the one group chosen alone. With something typed: what it finds, best
 * first, in one section with no name, from the chosen group only.
 */
export function characterCells(
  set: CharacterSet,
  kept: CharacterKept,
  query: string,
  filter?: string,
): GridSection[] {
  const group = groupOf(set, filter);
  if (!query.trim()) {
    return browseCharacters(set, kept)
      .filter(({ title }, at) =>
        group === null
          ? true
          : // Those used lately come first, when there are any.
            title !== RECENTS_TITLE &&
            at - (kept.recents.length > 0 ? 1 : 0) === group,
      )
      .map(({ title, characters }) => ({
        title,
        cells: characters.map((match) =>
          cellOf(match, title === RECENTS_TITLE ? 'lately' : 'cell'),
        ),
      }));
  }
  const found =
    group === null
      ? searchCharacters(set, query, kept)
      : searchCharacters(set, query, kept, set.characters.length)
          .filter(({ plain }) => set.byForm.get(plain)?.group === group)
          .slice(0, SEARCH_LIMIT);
  if (found.length === 0) return [];
  return [{ cells: found.map((match) => cellOf(match, 'cell')) }];
}

/** What the grid says when nothing is found. */
export const NO_CHARACTERS = 'No Characters Found';

/** What the grid's keys do: ↵ pastes into the app in front and ⌘C copies.
 *  Where this Mac can't paste, ↵ copies. */
export function characterKeys(canPaste: boolean): GridKey[] {
  return canPaste
    ? [
        { keys: ['↵'], action: 'paste-character', label: 'Paste' },
        { keys: ['⌘', 'C'], action: 'copy-character', label: 'Copy' },
      ]
    : [{ keys: ['↵'], action: 'copy-character', label: 'Copy' }];
}

/**
 * What can be done to a character in the grid, the first being what ↵
 * does: a skin tone is chosen only for one that takes them, and those used
 * lately are cleared only where there are some.
 */
export function characterActions(given: {
  canPaste: boolean;
  toned: boolean;
  recents: boolean;
}): ActionId[] {
  return [
    ...(given.canPaste ? (['paste-character'] as const) : []),
    'copy-character',
    ...(given.toned ? (['set-skin-tone'] as const) : []),
    'set-character-words',
    ...(given.recents ? (['clear-recent-characters'] as const) : []),
  ];
}

/** What each choice of skin tone is called; the first is none. */
export const SKIN_TONE_TITLES = [
  'No Skin Tone',
  'Light Skin Tone',
  'Medium-Light Skin Tone',
  'Medium Skin Tone',
  'Medium-Dark Skin Tone',
  'Dark Skin Tone',
] as const;

/** The cells a skin tone is chosen from: the character with none, then in
 *  each tone, lightest first. None for a character that takes no tone. */
export function skinToneCells(
  set: CharacterSet,
  character: string,
): GridCell[] {
  const forms = skinToneForms(set, character);
  if (forms.length !== SKIN_TONE_TITLES.length) return [];
  return forms.map((form, at) => ({
    id: characterItemId(form, 'tone'),
    title: SKIN_TONE_TITLES[at],
    glyph: form,
  }));
}

/** The tone a form of a character is in: null for the plain one. Undefined
 *  for a character that takes no tone, or that the set doesn't list. */
export function skinToneOf(
  set: CharacterSet,
  form: string,
): SkinTone | null | undefined {
  const forms = skinToneForms(set, form);
  const at = forms.indexOf(form);
  if (forms.length !== SKIN_TONE_TITLES.length || at === -1) return undefined;
  return at === 0 ? null : SKIN_TONES[at - 1];
}

/** Search words as typed in one field, with commas between. */
export const wordsTyped = (text: string): string[] =>
  text
    .split(/[,\n]/)
    .map((word) => word.trim())
    .filter(Boolean);
