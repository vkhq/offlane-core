// Quicklinks: links the person saved, with placeholders ("{query}") to fill.
// The model, the checks it passes before it is kept, and its row. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.
import { aliasProblem, sameAlias } from './bindings';
import { isBundleId } from './clipboard';
import { isQuicklinkIcon, type QuicklinkIcon } from './quicklinkIcons';
import type { LeftOut } from './snippets';
import {
  type ArgumentSpec,
  argumentsOf,
  templateProblem,
  usesField,
} from './template';
import type { ActionId, LauncherItem } from './types';

/** One saved link, as kept in launcher.json. */
export interface Quicklink {
  id: string;
  name: string;
  /** A link, a file: URL or a path, with placeholders. */
  template: string;
  /** The app it opens in, if not the usual one: its path. */
  openWith?: string;
  /** That app's bundle id, so it is found on another Mac where its path
   *  differs. */
  openWithBundleId?: string;
  /** What it is run by: "yt", so that "yt cats" fills it with "cats". Only
   *  ever one the person typed, or one that came with it from the library
   *  or a file; it has none otherwise. */
  alias?: string;
  /** The icon picked for it, if not the automatic one. */
  icon?: QuicklinkIcon;
  /** Words to find it by. */
  tags?: string[];
}

/** What the launcher page knows of one: not where it goes. */
export interface QuicklinkSummary {
  id: string;
  name: string;
  alias?: string;
  arguments: ArgumentSpec[];
  icon: QuicklinkIcon;
  tags?: string[];
  /** The icon of the app it opens in, by key; or its site's own icon,
   *  where Settings › Launcher has a source for those (favicons.ts). */
  iconKey?: string;
  /** It came from the Offlane folder and would run something: it opens
   *  only once approved on this Mac. */
  needsApproval?: true;
}

/** What can be done to one, the first being what ↵ does. Filling in is only
 *  for one that takes arguments. */
export const QUICKLINK_ACTIONS = [
  'open',
  'fill',
  'show-qr-code',
  'edit',
  'delete',
  'set-alias',
  'set-hotkey',
  'copy-deep-link',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** The most that are kept. */
export const MAX_QUICKLINKS = 200;

/** The largest file that is imported. */
export const MAX_QUICKLINK_IMPORT_BYTES = 1024 * 1024;
/** The most entries of an import file that are looked at. */
export const MAX_QUICKLINK_IMPORT_ENTRIES = 1000;

const MAX_NAME = 80;
const MAX_TEMPLATE = 2000;
const MAX_TAGS = 10;
const MAX_TAG = 30;
const ID = /^[a-z0-9-]{1,64}$/;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
// What a link may never be: these run or show what is in the link itself.
const REFUSED = new Set(['javascript', 'data', 'vbscript', 'blob', 'about']);

/** How a template is opened: what kind of place it names. */
export type TargetKind = 'web' | 'file' | 'path' | 'other';

/** The kind of place a template names, told from its own text alone: what
 *  is filled in can't change it. Null for what is none. */
export function targetKind(template: string): TargetKind | null {
  if (/^(?:\/|~\/|~$)/.test(template)) return 'path';
  const scheme = SCHEME.exec(template)?.[1].toLowerCase();
  if (!scheme || REFUSED.has(scheme)) return null;
  if (scheme === 'http' || scheme === 'https') return 'web';
  return scheme === 'file' ? 'file' : 'other';
}

/** The icon a link has unless another is picked. */
export function automaticIcon(text: string): QuicklinkIcon {
  switch (targetKind(wholeTemplate(text))) {
    case 'web':
      return 'globe';
    case 'file':
    case 'path':
      return 'folder';
    default:
      return 'link';
  }
}

/** Tags as typed, with commas between: each once, however capitalised. */
export function splitTags(text: string): string[] {
  const tags: string[] = [];
  for (const part of text.split(',')) {
    const tag = part.trim().replace(/\s+/g, ' ');
    const known = tags.some((one) => one.toLowerCase() === tag.toLowerCase());
    if (tag && !known) tags.push(tag);
  }
  return tags;
}

/** A template as typed, made whole: "example.com/{query}" is a web link. */
export function wholeTemplate(text: string): string {
  const template = text.trim();
  return /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#]|$)/i.test(
    template,
  )
    ? `https://${template}`
    : template;
}

/** A name as typed, made plain: on one line, with nothing in it that turns
 *  the text around or hides, and words one space apart. */
export const plainName = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A name for a link that was given none: its site, its file or folder,
 *  or its scheme, as plain words. A part with a placeholder in it says
 *  nothing, so it is passed over. */
export function nameOfLink(template: string): string {
  const kind = targetKind(template);
  let found = '';
  try {
    if (kind === 'web') {
      found = new URL(template).hostname
        .split('.')
        .filter((part) => part && !/[{}]/.test(part))
        .join('.')
        .replace(/^www\./i, '');
    } else if (kind === 'file' || kind === 'path') {
      const where =
        kind === 'file'
          ? decodeURIComponent(new URL(template).pathname)
          : template;
      found =
        where
          .split('/')
          .filter((part) => part && !/[{}]/.test(part))
          .at(-1) ?? '';
    } else if (kind === 'other') {
      found = SCHEME.exec(template)?.[1] ?? '';
    }
  } catch {
    // Not whole enough to read: the link itself, below, names it.
  }
  const name = plainName(found || template).slice(0, MAX_NAME);
  // Never half of a pair that makes one letter, nor a space at its end.
  return name.replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/** What is wrong with a quicklink's fields, by field; empty if nothing is.
 *  `taken` is whether something that isn't a quicklink has an alias, or
 *  what has it, which is then said. */
export function quicklinkErrors(
  link: Omit<Quicklink, 'id'>,
  others: readonly Quicklink[] = [],
  taken: (alias: string) => boolean | string | null = () => false,
): Partial<Record<'name' | 'template' | 'alias' | 'tags', string>> {
  const errors: ReturnType<typeof quicklinkErrors> = {};
  if (!link.name) errors.name = 'Give it a name';
  else if (link.name.length > MAX_NAME) errors.name = 'That name is too long';
  if (!link.template) errors.template = 'Give a link, or a path';
  else {
    const problem = templateError(link.template);
    if (problem) errors.template = problem;
  }
  const { alias, tags = [] } = link;
  if (tags.length > MAX_TAGS) errors.tags = `Use up to ${MAX_TAGS}`;
  else if (tags.some((tag) => tag.length > MAX_TAG)) {
    errors.tags = `Use up to ${MAX_TAG} letters in each`;
  }
  if (alias !== undefined) {
    const problem = aliasProblem(alias);
    if (problem) errors.alias = problem;
    else if (taken(alias)) {
      const owner = taken(alias);
      errors.alias =
        typeof owner === 'string'
          ? `${owner} has that as its keyword`
          : 'Something else has that alias';
    } else if (others.some((other) => sameAlias(other.alias, alias))) {
      errors.alias = 'Another quicklink has that alias';
    }
  }
  return errors;
}

function templateError(template: string): string | null {
  if (template.length > MAX_TEMPLATE) return 'That link is too long';
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(template)) return 'It must be on one line';
  const kind = targetKind(template);
  if (!kind) {
    return SCHEME.test(template)
      ? 'Links of that kind can’t be opened'
      : 'Start with https://, another scheme, or a path';
  }
  const problem = templateProblem(template);
  if (problem) return problem;
  if (usesField(template, 'selection')) return '{selection} can’t be used yet';
  if (kind === 'web') {
    try {
      // Placeholders as a plain word, so only its own text is judged.
      const url = new URL(template.replace(/\{[^{}]*\}/g, 'x'));
      if (!url.hostname) return 'That isn’t a whole link';
    } catch {
      return 'That isn’t a whole link';
    }
  }
  return null;
}

/** A quicklink read from disk; null if it isn't a sound one. */
export function readQuicklink(
  value: unknown,
  others: readonly Quicklink[],
): Quicklink | null {
  if (!value || typeof value !== 'object') return null;
  const { id, name, template, openWith, openWithBundleId, alias, icon, tags } =
    value as Record<string, unknown>;
  if (typeof id !== 'string' || !ID.test(id)) return null;
  if (others.some((other) => other.id === id)) return null;
  if (typeof name !== 'string' || typeof template !== 'string') return null;
  const link: Quicklink = {
    id,
    name,
    template,
    ...(typeof openWith === 'string' &&
      openWith.startsWith('/') && { openWith }),
    ...(typeof openWith === 'string' &&
      openWith.startsWith('/') &&
      isBundleId(openWithBundleId) && { openWithBundleId }),
    ...(isQuicklinkIcon(icon) && { icon }),
    ...(Array.isArray(tags) &&
      tags.length > 0 &&
      tags.every((tag) => typeof tag === 'string') && {
        tags: splitTags(tags.join(',')),
      }),
  };
  if (Object.keys(quicklinkErrors(link)).length > 0) return null;
  // One that clashes is kept without its alias.
  return typeof alias === 'string' &&
    !quicklinkErrors({ ...link, alias }, others).alias
    ? { ...link, alias }
    : link;
}

export const quicklinkItemId = (id: string) => `quicklink:${id}`;

/** The quicklink an item id names, if it names one. */
export const quicklinkIdOf = (itemId: string) =>
  itemId.startsWith('quicklink:') ? itemId.slice('quicklink:'.length) : null;

/** A quicklink's row; `text` is what its alias is followed by. */
export function quicklinkItem(link: QuicklinkSummary, text = ''): LauncherItem {
  return {
    id: quicklinkItemId(link.id),
    source: 'quicklink',
    title: link.name,
    subtitle:
      text || (link.needsApproval ? 'Needs approval on this Mac' : undefined),
    keywords: [...(link.alias ? [link.alias] : []), ...(link.tags ?? [])],
    symbol: link.icon,
    ...(link.iconKey && {
      icon: { type: 'cached' as const, key: link.iconKey },
    }),
    // Filling in is for one that takes something; a code, for one that
    // doesn't, whose address is whole.
    actions: QUICKLINK_ACTIONS.filter((action) =>
      action === 'fill'
        ? link.arguments.length > 0
        : action !== 'show-qr-code' || link.arguments.length === 0,
    ),
  };
}

/** What a query asks of a quicklink by its alias. */
export interface AliasMatch {
  link: QuicklinkSummary;
  /** What follows the alias. */
  text: string;
  /** The same, as arguments. */
  args: Record<string, string>;
}

/** The quicklink a query names by alias: just that ("yt"), or with a value
 *  after it, for one that takes any ("yt cats"). */
export function matchAlias(
  query: string,
  links: readonly QuicklinkSummary[],
): AliasMatch | null {
  const typed = query.trimStart().replace(/\s+/g, ' ');
  // "yt music" before "yt", should there be both.
  const [link] = links
    .filter(
      ({ alias }) =>
        alias !== undefined &&
        `${typed} `.toLowerCase().startsWith(`${alias.toLowerCase()} `),
    )
    .sort((a, b) => (b.alias?.length ?? 0) - (a.alias?.length ?? 0));
  if (!link) return null;
  const text = typed.slice(link.alias?.length).trim();
  if (text && link.arguments.length === 0) return null;
  // {query} if it has one; the first thing it asks for otherwise.
  const target =
    link.arguments.find(({ name }) => name === 'query') ?? link.arguments[0];
  return { link, text, args: text && target ? { [target.name]: text } : {} };
}

/** The arguments of a run request from the page, which is untrusted: a few
 *  strings by name. Null for anything else. */
export function checkArgs(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 3) return null;
  return entries.every(
    ([name, text]) =>
      name.length <= 100 && typeof text === 'string' && text.length <= 1000,
  )
    ? Object.fromEntries(entries)
    : null;
}

/** What the page is told of a quicklink. */
export const summaryOf = (
  link: Quicklink,
  iconKey?: string,
  needsApproval = false,
): QuicklinkSummary => ({
  id: link.id,
  name: link.name,
  ...(link.alias && { alias: link.alias }),
  arguments: argumentsOf(link.template),
  icon: link.icon ?? automaticIcon(link.template),
  ...(link.tags && { tags: link.tags }),
  // One picked for it comes before its app's.
  ...(iconKey && !link.icon && { iconKey }),
  ...(needsApproval && { needsApproval: true as const }),
});

// ---- Tags, typed

/** What "#work jira" asks for: quicklinks tagged with something that starts
 *  with "work", narrowed by "jira". Null for what doesn't start with #. */
export function tagQuery(query: string): { tag: string; rest: string } | null {
  const found = /^#(\S*)(?:\s+(.*))?$/s.exec(query.trim());
  return found
    ? { tag: found[1].toLowerCase(), rest: (found[2] ?? '').trim() }
    : null;
}

/** Those with a tag that starts with `tag`, however capitalised, by name.
 *  With no letters after the #, every one that has a tag. */
export function taggedWith<T extends { name: string; tags?: string[] }>(
  links: readonly T[],
  tag: string,
): T[] {
  return links
    .filter(({ tags = [] }) =>
      tags.some((one) => one.toLowerCase().startsWith(tag)),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

// ---- Backup

/** A quicklink as a backup file holds it: all but its id, which is this
 *  Mac's own. */
export type QuicklinkEntry = Omit<Quicklink, 'id'>;

/** A backup file. */
export interface QuicklinkFile {
  offlane: 'quicklinks';
  version: 1;
  quicklinks: QuicklinkEntry[];
}

/** What to do with an imported quicklink that has the name or alias of one
 *  already here. */
export type ClashChoice = 'keep-both' | 'replace';

export const isClashChoice = (value: unknown): value is ClashChoice =>
  value === 'keep-both' || value === 'replace';

/** The quicklinks as a backup file, in the order they are kept. */
export const exportQuicklinks = (
  links: readonly Quicklink[],
): QuicklinkFile => ({
  offlane: 'quicklinks',
  version: 1,
  quicklinks: links.map(({ name, template, openWith, alias, icon, tags }) => ({
    name,
    template,
    ...(openWith && { openWith }),
    ...(alias && { alias }),
    ...(icon && { icon }),
    ...(tags && tags.length > 0 && { tags }),
  })),
});

/**
 * A backup file's entries, checked: what exportQuicklinks makes, or just its
 * list, all of it untrusted. Each that is sound is taken, as it would be
 * typed in; the rest are said, with why. Null if it holds no list at all, or
 * is of a version made after this one.
 */
export function readQuicklinkImport(
  value: unknown,
): { entries: (QuicklinkEntry & { at: number })[]; leftOut: LeftOut[] } | null {
  let list = value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const file = value as Record<string, unknown>;
    if (file.offlane !== 'quicklinks' || file.version !== 1) return null;
    list = file.quicklinks;
  }
  if (!Array.isArray(list)) return null;
  const entries: (QuicklinkEntry & { at: number })[] = [];
  const leftOut: LeftOut[] = [];
  const all = list as unknown[];
  all.slice(0, MAX_QUICKLINK_IMPORT_ENTRIES).forEach((entry, index) => {
    const at = index + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      leftOut.push({ at, reason: 'Not a quicklink' });
      return;
    }
    const { name, template, openWith, alias, icon, tags } = entry as Record<
      string,
      unknown
    >;
    const tidy = (text: string) =>
      text
        .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const shown =
      typeof name === 'string' && tidy(name)
        ? tidy(name).slice(0, MAX_NAME)
        : undefined;
    const said = (reason: string) =>
      leftOut.push({ at, ...(shown && { name: shown }), reason });
    if (typeof name !== 'string' || typeof template !== 'string') {
      said('It needs a name and a link');
      return;
    }
    if (alias !== undefined && alias !== null && typeof alias !== 'string') {
      said('Its alias isn’t text');
      return;
    }
    if (
      tags !== undefined &&
      tags !== null &&
      !(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'))
    ) {
      said('Its tags aren’t a list of words');
      return;
    }
    const words = splitTags(
      ((tags as string[] | null) ?? []).map(tidy).join(','),
    );
    const keyword = alias ? tidy(alias) : '';
    const link: QuicklinkEntry = {
      name: tidy(name),
      template: wholeTemplate(template),
      // An app is a place on this Mac; anything else is opened as usual.
      ...(typeof openWith === 'string' &&
        /^\/[^\p{Cc}]*\.app$/u.test(openWith) &&
        openWith.length <= MAX_TEMPLATE && { openWith }),
      ...(keyword && { alias: keyword }),
      ...(isQuicklinkIcon(icon) && { icon }),
      ...(words.length > 0 && { tags: words }),
    };
    const errors = quicklinkErrors(link);
    const reason =
      errors.name ?? errors.template ?? errors.alias ?? errors.tags;
    if (reason) {
      const field = errors.name
        ? 'Name'
        : errors.template
          ? 'Link'
          : errors.alias
            ? 'Alias'
            : 'Tags';
      said(`${field}: ${reason}`);
      return;
    }
    entries.push({ ...link, at });
  });
  if (all.length > MAX_QUICKLINK_IMPORT_ENTRIES) {
    leftOut.push({
      at: MAX_QUICKLINK_IMPORT_ENTRIES + 1,
      reason: `Only the first ${MAX_QUICKLINK_IMPORT_ENTRIES.toLocaleString('en-GB')} are looked at`,
    });
  }
  return { entries, leftOut };
}

/** What importing does, worked out before anything is kept. */
export interface ImportPlan {
  /** Every quicklink as it would then be kept. */
  links: Quicklink[];
  added: number;
  replaced: number;
  /** Those here already, just as they are in the file. */
  same: number;
  /** Those with the name or alias of one here, whatever is done of it. */
  clashes: number;
  leftOut: LeftOut[];
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const sameTags = (a: readonly string[] = [], b: readonly string[] = []) =>
  a.length === b.length && a.every((tag, index) => tag === b[index]);

/** Whether a quicklink is an entry over again: nothing to import. */
const sameLink = (link: Quicklink, entry: QuicklinkEntry) =>
  link.name === entry.name &&
  link.template === entry.template &&
  link.openWith === entry.openWith &&
  link.alias === entry.alias &&
  link.icon === entry.icon &&
  sameTags(link.tags, entry.tags);

/**
 * What importing `entries` does to the quicklinks kept. One that is here
 * already is passed over. One with the name or alias of another here
 * clashes: it is kept beside it, or takes its place and its id, so what the
 * person set on that one (a hotkey, its ranking) stays. An alias something
 * else has is never taken from it: the quicklink comes without. `taken` is
 * whether something that isn't a quicklink has an alias.
 */
export function planImport(
  existing: readonly Quicklink[],
  entries: readonly (QuicklinkEntry & { at: number })[],
  choice: ClashChoice,
  newId: () => string,
  taken: (alias: string) => boolean | string | null = () => false,
): ImportPlan {
  const links = [...existing];
  const plan: ImportPlan = {
    links,
    added: 0,
    replaced: 0,
    same: 0,
    clashes: 0,
    leftOut: [],
  };
  const withFreeAlias = (link: Quicklink, others: readonly Quicklink[]) => {
    const { alias, ...plain } = link;
    return alias && !quicklinkErrors(link, others, taken).alias ? link : plain;
  };
  for (const { at, ...entry } of entries) {
    if (links.some((link) => sameLink(link, entry))) {
      plan.same += 1;
      continue;
    }
    // The one of its name, before one that only shares its alias.
    const named = links.findIndex((link) => sameText(link.name, entry.name));
    const clash =
      named >= 0
        ? named
        : links.findIndex(
            (link) =>
              entry.alias !== undefined && sameAlias(link.alias, entry.alias),
          );
    if (clash >= 0) plan.clashes += 1;
    if (clash >= 0 && choice === 'replace') {
      links[clash] = withFreeAlias(
        { ...entry, id: links[clash].id },
        links.filter((_, index) => index !== clash),
      );
      plan.replaced += 1;
      continue;
    }
    if (links.length >= MAX_QUICKLINKS) {
      plan.leftOut.push({
        at,
        name: entry.name,
        reason: `There can be ${MAX_QUICKLINKS} quicklinks at most`,
      });
      continue;
    }
    links.push(withFreeAlias({ ...entry, id: newId() }, links));
    plan.added += 1;
  }
  return plan;
}
