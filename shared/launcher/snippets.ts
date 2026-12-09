// Snippets: saved text with placeholders, inserted from the launcher. Their
// limits, the checks a snippet passes before it is kept, an import file's
// entries, and how far back the cursor goes after one is pasted. No Electron,
// Node or React imports, so main, the launcher page and the unit tests all
// load it.
import { aliasProblem } from './bindings';
import { isSnippetFormat, type SnippetFormat } from './richText';
import { templateProblem } from './template';
import type { ActionId } from './types';

/** The most that are kept. */
export const MAX_SNIPPETS = 2000;
/** The longest text one may have. */
export const MAX_SNIPPET_TEXT = 100_000;
/** The longest name. */
export const MAX_SNIPPET_NAME = 80;
/** The largest file that is imported. */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
/** The most entries of an import file that are looked at. */
export const MAX_IMPORT_ENTRIES = 10_000;
/** Further back than this, the cursor is left at the end. */
export const MAX_CURSOR_BACK = 500;
/** How much of a text its side pane shows. */
export const SNIPPET_PREVIEW = 500;
/** The most tags one may have, and the longest a tag may be. */
export const MAX_TAGS = 10;
export const MAX_TAG = 30;

/** What can be done to one, the first being what ↵ does. */
export const SNIPPET_ACTIONS = [
  'insert-snippet',
  'copy-snippet',
  'edit-snippet',
  'delete-snippet',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** One as it is typed in, or found in an import file. */
export interface SnippetInput {
  name: string;
  text: string;
  /** Typed alone in the launcher, it puts the snippet first; typed in any
   *  app with Typed Expansions on, it is replaced by the snippet. */
  keyword?: string;
  /** Words to group and find it by. */
  tags?: string[];
  /** How its text is read; plain if not said. */
  format?: SnippetFormat;
}

/** Tags as they are kept: each on one line and trimmed, the same one
 *  (however it is capitalised) once, in the order given. */
export function snippetTags(given: readonly string[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of given) {
    const tag = snippetName(raw);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return tags;
}

/** Tags typed in one field, with commas between. */
export const tagsOfText = (text: string): string[] =>
  snippetTags(text.split(','));

/**
 * Tags and format from an import file or a backup, which are untrusted:
 * tags as a list or as text with commas, and the format if it is one there
 * is. What can't be read is left out.
 */
export function readSnippetExtras(
  tags: unknown,
  format: unknown,
): Pick<SnippetInput, 'tags' | 'format'> {
  const list = Array.isArray(tags)
    ? snippetTags(tags.filter((tag): tag is string => typeof tag === 'string'))
    : typeof tags === 'string'
      ? tagsOfText(tags)
      : [];
  return {
    ...(list.length > 0 && { tags: list }),
    ...(isSnippetFormat(format) && format !== 'plain' && { format }),
  };
}

// Random: it says nothing of what the snippet holds.
const SNIPPET_ID = /^snippet:([0-9a-f]{32})$/;

export const snippetItemId = (id: string) => `snippet:${id}`;

/** The id behind a snippet's row, or null for any other item id. */
export function snippetIdOf(itemId: unknown): string | null {
  if (typeof itemId !== 'string') return null;
  return SNIPPET_ID.exec(itemId)?.[1] ?? null;
}

/** A keyword as it is matched and kept unique: however it is capitalised. */
export const keywordKey = (keyword: string) => keyword.trim().toLowerCase();

/** A name as it is kept: on one line, its spaces run together, with
 *  nothing in it that changes the order text is shown in. */
export const snippetName = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** What is wrong with a snippet's fields, by field; empty if nothing is. */
export function snippetErrors(
  snippet: SnippetInput,
): Partial<Record<'name' | 'text' | 'keyword' | 'tags', string>> {
  const errors: ReturnType<typeof snippetErrors> = {};
  const name = snippetName(snippet.name);
  if (!name) errors.name = 'Give it a name';
  else if (name.length > MAX_SNIPPET_NAME) {
    errors.name = `Use up to ${MAX_SNIPPET_NAME} letters`;
  }
  if (!snippet.text.trim()) errors.text = 'Give it some text';
  else if (snippet.text.length > MAX_SNIPPET_TEXT) {
    errors.text = `Use up to ${MAX_SNIPPET_TEXT.toLocaleString('en-GB')} characters`;
  } else {
    const problem = templateProblem(snippet.text);
    if (problem) errors.text = problem;
  }
  const keyword = snippet.keyword?.trim();
  if (keyword) {
    const problem = aliasProblem(keyword);
    if (problem) errors.keyword = problem;
  }
  const tags = snippet.tags ?? [];
  if (tags.length > MAX_TAGS) errors.tags = `Use up to ${MAX_TAGS} tags`;
  else if (tags.some((tag) => tag.length > MAX_TAG)) {
    errors.tags = `Use up to ${MAX_TAG} letters in a tag`;
  }
  return errors;
}

/** An entry of an import file that was left out, and why. */
export interface LeftOut {
  /** Its place in the file, from 1. */
  at: number;
  /** Its name, if it has one that can be shown. */
  name?: string;
  reason: string;
}

/**
 * An import file's entries, checked: an array of `{ name, text, keyword? }`,
 * which is untrusted. Each that is sound is taken, as it would be typed in;
 * the rest are said, with why. Null if it isn't an array at all.
 */
export function readSnippetImport(
  value: unknown,
): { entries: (SnippetInput & { at: number })[]; leftOut: LeftOut[] } | null {
  if (!Array.isArray(value)) return null;
  const entries: (SnippetInput & { at: number })[] = [];
  const leftOut: LeftOut[] = [];
  const all = value as unknown[];
  all.slice(0, MAX_IMPORT_ENTRIES).forEach((entry, index) => {
    const at = index + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      leftOut.push({ at, reason: 'Not a snippet' });
      return;
    }
    const { name, text, keyword, tags, format } = entry as Record<
      string,
      unknown
    >;
    const shown =
      typeof name === 'string' && snippetName(name)
        ? snippetName(name).slice(0, MAX_SNIPPET_NAME)
        : undefined;
    const said = (reason: string) =>
      leftOut.push({ at, ...(shown && { name: shown }), reason });
    if (typeof name !== 'string' || typeof text !== 'string') {
      said('It needs a name and a text');
      return;
    }
    if (
      keyword !== undefined &&
      keyword !== null &&
      typeof keyword !== 'string'
    ) {
      said('Its keyword isn’t text');
      return;
    }
    const snippet: SnippetInput = {
      name: snippetName(name),
      text,
      ...(typeof keyword === 'string' &&
        keyword.trim() && { keyword: keyword.trim() }),
      ...readSnippetExtras(tags, format),
    };
    const errors = snippetErrors(snippet);
    const wrong = errors.name ?? errors.text ?? errors.keyword ?? errors.tags;
    if (wrong) {
      said(
        errors.keyword && !errors.name && !errors.text
          ? `Keyword: ${wrong}`
          : errors.tags && wrong === errors.tags
            ? `Tags: ${wrong}`
            : wrong,
      );
      return;
    }
    entries.push({ ...snippet, at });
  });
  // Those past it, all at once.
  if (all.length > MAX_IMPORT_ENTRIES) {
    leftOut.push({
      at: MAX_IMPORT_ENTRIES + 1,
      reason: `This and the ${(all.length - MAX_IMPORT_ENTRIES - 1).toLocaleString('en-GB')} after it: a file is read up to its ${MAX_IMPORT_ENTRIES.toLocaleString('en-GB')}th entry`,
    });
  }
  return { entries, leftOut };
}

/**
 * How many times ← takes the cursor from the end of `text` to `offset`, as
 * a person sees characters (an emoji with its skin tone is one), so that it
 * lands where {cursor} was. Zero for the end, and for further back than
 * MAX_CURSOR_BACK, where it is left at the end.
 */
export function cursorBack(text: string, offset: number | undefined): number {
  if (offset === undefined || offset >= text.length) return 0;
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let count = 0;
  for (const _ of segments.segment(text.slice(Math.max(0, offset)))) {
    count += 1;
    if (count > MAX_CURSOR_BACK) return 0;
  }
  return count;
}
