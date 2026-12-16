// SPDX-License-Identifier: GPL-3.0-or-later
// What snippets, Pad's pages and pictures, recipes, folder rules and saved
// signatures are in the Offlane folder, where each is a locked file of its
// own, and how one read from there is checked. Everything read from the
// folder is untrusted: someone may have been given it, or changed it, so
// each field is checked again as the part that keeps it here checks it.
//
// Each check gives every field it knows, with what is shown for it: a
// choice this Offlane doesn't know is shown as its default and kept as it
// was in the file. The values written always hold the same fields, so that
// what was read and what is written can be compared field by field.
//
// Paths are saved as a place and the rest (./places.ts). A recipe's folder
// and a rule arriving from the folder never choose where things are saved
// or turn anything on: a recipe saves where Settings says, and a rule
// arrives off. What a rule has seen and done stays on its Mac.
//
// No Electron, Node or React imports.
import { SNIPPET_FORMATS, type SnippetFormat } from '../launcher/richText';
import {
  isPadId,
  isPadPictureType,
  type PadPictureType,
  padTextProblem,
  padTitle,
  sniffPicture,
  titleFromText,
} from '../launcher/pad';
import {
  keywordKey,
  MAX_TAG,
  MAX_TAGS,
  snippetErrors,
  snippetName,
  snippetTags,
} from '../launcher/snippets';
import {
  checkEntry,
  isSignatureKind,
  MAX_SIGNATURE_BYTES,
  pngFacts,
  type SignatureKind,
} from '../pdf/signatures';
import { checkRecipe, readRecipe, type RecipeTools } from '../recipes/check';
import type { Recipe } from '../recipes/types';
import { folderProblem, readRule } from '../rules/check';
import type { FolderRule } from '../rules/types';
import { type Fields, isFields } from './envelope';
import { readChoice } from './forms';
import { fromPlace, type PlaceRoots, toPlace } from './places';

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const timeOr = (value: unknown, fallback: number): number =>
  isTime(value) ? value : fallback;

// ---- Bytes as text

/** Canonical base64: groups of four, padded at the end only. */
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** How many bytes base64 text of this length holds. */
const decodedLength = (text: string) =>
  (text.length / 4) * 3 -
  (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0);

/** Bytes kept as base64 text, or null where the text isn't that, or holds
 *  more than `max` bytes, which is told before anything is decoded. */
export function bytesOf(text: unknown, max: number): Uint8Array | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  if (text.length % 4 !== 0 || decodedLength(text) > max) return null;
  if (!BASE64.test(text)) return null;
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The first bytes base64 text holds, decoding no more than those. */
function startOf(text: string, bytes: number): Uint8Array | null {
  const chars = Math.ceil(bytes / 3) * 4;
  return bytesOf(text.slice(0, Math.min(chars, text.length)), bytes + 3);
}

// ---- Snippets

/** A snippet as the folder keeps it. Its use count stays on this Mac, as
 *  learnt ranking does. */
export interface SnippetItem {
  name: string;
  text: string;
  keyword: string | null;
  tags: string[];
  format: SnippetFormat;
  created: number;
}

export const snippetFields = (item: SnippetItem): Fields => ({
  name: item.name,
  text: item.text,
  keyword: item.keyword,
  tags: [...item.tags],
  format: item.format,
  created: item.created,
});

/**
 * A snippet read from the folder, as a snippet typed in is checked; null
 * for one that can't be kept. A keyword or tags that can't be had are left
 * out rather than the snippet refused.
 */
export function checkSnippet(value: Readonly<Fields>): SnippetItem | null {
  if (typeof value.name !== 'string' || typeof value.text !== 'string') {
    return null;
  }
  const name = snippetName(value.name);
  const tags = Array.isArray(value.tags)
    ? snippetTags(
        value.tags.filter(
          (tag): tag is string =>
            typeof tag === 'string' && tag.length <= MAX_TAG,
        ),
      ).slice(0, MAX_TAGS)
    : [];
  let keyword =
    typeof value.keyword === 'string' && value.keyword.trim()
      ? value.keyword.trim()
      : null;
  const errors = snippetErrors({
    name,
    text: value.text,
    ...(keyword !== null && { keyword }),
    tags,
  });
  if (errors.name || errors.text) return null;
  if (errors.keyword) keyword = null;
  return {
    name,
    text: value.text,
    keyword,
    tags,
    format: readChoice(value.format, SNIPPET_FORMATS, 'plain'),
    created: timeOr(value.created, 0),
  };
}

/** The keyword a snippet taken in keeps: none where another snippet, or
 *  anything else, has it already. */
export function keywordKept(
  keyword: string | null,
  taken: (key: string) => boolean,
): string | null {
  if (keyword === null) return null;
  return taken(keywordKey(keyword)) ? null : keyword;
}

// ---- Pad

/** A page of Pad as the folder keeps it, the bin's among them. */
export interface PadPageItem {
  title: string;
  text: string;
  created: number;
  pinned: boolean;
  /** When it went in the bin, or null. */
  binned: number | null;
}

export const padPageFields = (item: PadPageItem): Fields => ({
  title: item.title,
  text: item.text,
  created: item.created,
  pinned: item.pinned,
  binned: item.binned,
});

export function checkPadPage(value: Readonly<Fields>): PadPageItem | null {
  if (padTextProblem(value.text) !== null) return null;
  const text = value.text as string;
  const title =
    (typeof value.title === 'string' && padTitle(value.title)) ||
    titleFromText(text);
  return {
    title,
    text,
    created: timeOr(value.created, 0),
    pinned: value.pinned === true,
    binned: isTime(value.binned) ? value.binned : null,
  };
}

/**
 * The largest picture of Pad's kept in the folder. Its file holds it as
 * text, and the folder reads files of up to 4 MB as one item's; a larger
 * picture stays on this Mac only.
 */
export const MAX_FOLDER_PICTURE_BYTES = 3 * 1024 * 1024 - 64 * 1024;

/** A picture of Pad's as the folder keeps it. Whether its page's text
 *  still shows it is this Mac's own, and worked out again from the page as
 *  it is taken in, so a page saved never writes its pictures again. */
export interface PadPictureItem {
  page: string;
  type: PadPictureType;
  /** Its bytes, as base64. */
  bytes: string;
  created: number;
}

export const padPictureFields = (item: PadPictureItem): Fields => ({
  page: item.page,
  type: item.type,
  bytes: item.bytes,
  created: item.created,
});

/** A picture read from the folder: the kind it says it is must be what its
 *  bytes are, and it must be small enough to have been saved there. */
export function checkPadPicture(
  value: Readonly<Fields>,
): PadPictureItem | null {
  if (!isPadId(value.page) || !isPadPictureType(value.type)) return null;
  const { bytes } = value;
  if (typeof bytes !== 'string') return null;
  if (bytesOf(bytes, MAX_FOLDER_PICTURE_BYTES) === null) return null;
  const start = startOf(bytes, 16);
  if (!start || sniffPicture(start) !== value.type) return null;
  return {
    page: value.page,
    type: value.type,
    bytes,
    created: timeOr(value.created, 0),
  };
}

// ---- Recipes

/** A recipe as the folder keeps it, with the folder it saves in, if any,
 *  as a place. Its use count stays on this Mac. */
export function recipeFields(
  recipe: Recipe,
  created: number,
  roots: PlaceRoots,
): Fields {
  const { save } = recipe.end;
  const placed = typeof save === 'object' ? toPlace(save.folder, roots) : null;
  return {
    recipe: {
      ...recipe,
      end: {
        ...recipe.end,
        save:
          typeof save === 'object'
            ? placed === null
              ? 'settings'
              : { folder: placed }
            : save,
      },
    },
    created,
  };
}

/**
 * A recipe read from the folder, checked as untrusted and then against
 * the tools here: one that names another id, or that no longer fits a
 * tool, is refused. A folder it saved in is dropped, as for a backup: what
 * is read from the folder never chooses where results go.
 */
export function checkRecipeItem(
  id: string,
  value: Readonly<Fields>,
  tools: RecipeTools,
): { recipe: Recipe; created: number } | null {
  if (!isFields(value.recipe)) return null;
  const raw = value.recipe;
  const end = isFields(raw.end)
    ? {
        ...raw.end,
        ...(isFields(raw.end.save) && { save: 'settings' }),
      }
    : raw.end;
  const read = readRecipe({ ...raw, end });
  if (!read.ok || read.recipe.id !== id) return null;
  const checked = checkRecipe(read.recipe, tools);
  if (!checked.ok) return null;
  return { recipe: checked.recipe, created: timeOr(value.created, 0) };
}

// ---- Folder rules

/** The fields of a rule this Offlane knows: any other is a later one's,
 *  kept in the file and not looked at here. */
const RULE_KEYS = ['v', 'id', 'on', 'folder', 'match', 'recipeId', 'original'];

/** A rule as the folder keeps it: the rule alone, its folders as places.
 *  Whether it is on is kept, but a rule read from the folder arrives off.
 *  Null where a folder can't be saved as a place. */
export function ruleFields(rule: FolderRule, roots: PlaceRoots): Fields | null {
  const folder = toPlace(rule.folder, roots);
  if (folder === null) return null;
  let original: unknown = rule.original;
  if (typeof rule.original === 'object') {
    const moveTo = toPlace(rule.original.moveTo, roots);
    if (moveTo === null) return null;
    original = { moveTo };
  }
  return { rule: { ...rule, folder, original } };
}

/**
 * A rule read from the folder: its folders must be places on this Mac a
 * rule may watch or move to, and it must be the rule its file names. It
 * arrives off whatever the file says; its folders are given back as
 * places, as it is written, and `rule` holds it as this Mac runs it.
 */
export function checkRuleItem(
  id: string,
  value: Readonly<Fields>,
  roots: PlaceRoots,
): { fields: Fields; rule: FolderRule } | null {
  if (!isFields(value.rule)) return null;
  const raw = Object.fromEntries(
    Object.entries(value.rule).filter(([key]) => RULE_KEYS.includes(key)),
  );
  const folder = fromPlace(raw.folder, roots);
  if (folder === null) return null;
  let original: unknown = raw.original;
  if (isFields(raw.original)) {
    const moveTo = fromPlace(raw.original.moveTo, roots);
    if (moveTo === null) return null;
    original = { moveTo };
  }
  const read = readRule({ ...raw, on: false, folder, original });
  if (!read.ok || read.rule.id !== id) return null;
  const { rule } = read;
  if (folderProblem(rule.folder, roots.home) !== null) return null;
  if (
    typeof rule.original === 'object' &&
    folderProblem(rule.original.moveTo, roots.home) !== null
  ) {
    return null;
  }
  const fields = ruleFields(rule, roots);
  return fields ? { fields, rule } : null;
}

// ---- Saved signatures

/** A signature as the folder keeps it: its facts and its picture. */
export interface SignatureItem {
  label: string;
  kind: SignatureKind;
  made: number;
  width: number;
  height: number;
  /** The PNG, as base64. */
  png: string;
}

export const signatureFields = (item: SignatureItem): Fields => ({
  label: item.label,
  kind: item.kind,
  made: item.made,
  width: item.width,
  height: item.height,
  png: item.png,
});

/** A signature read from the folder: its facts as a kept one's are
 *  checked, and its picture must be a PNG of the size it says. It is made
 *  again from its pixels before it is kept. */
export function checkSignatureItem(
  id: string,
  value: Readonly<Fields>,
): { item: SignatureItem; png: Uint8Array } | null {
  if (!isSignatureKind(value.kind)) return null;
  const entry = checkEntry({
    id,
    label: value.label,
    kind: value.kind,
    made: value.made,
    width: value.width,
    height: value.height,
  });
  if (!entry) return null;
  const png = bytesOf(value.png, MAX_SIGNATURE_BYTES);
  const facts = png && pngFacts(png);
  if (!png || !facts) return null;
  if (facts.width !== entry.width || facts.height !== entry.height) return null;
  return {
    item: {
      label: entry.label,
      kind: entry.kind,
      made: entry.made,
      width: entry.width,
      height: entry.height,
      png: value.png as string,
    },
    png,
  };
}
