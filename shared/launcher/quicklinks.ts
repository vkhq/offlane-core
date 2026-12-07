// Quicklinks: links the person saved, with placeholders ("{query}") to fill.
// The model, the checks it passes before it is kept, and its row. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.
import { aliasProblem, sameAlias } from './bindings';
import { isQuicklinkIcon, type QuicklinkIcon } from './quicklinkIcons';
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
  /** What it is run by: "yt", so that "yt cats" fills it with "cats". The
   *  name is the same, unless it came with one of its own. */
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
  /** The icon of the app it opens in, by key. */
  iconKey?: string;
}

/** What can be done to one, the first being what ↵ does. Filling in is only
 *  for one that takes arguments. */
export const QUICKLINK_ACTIONS = [
  'open',
  'fill',
  'edit',
  'delete',
  'set-alias',
  'set-hotkey',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** The most that are kept. */
export const MAX_QUICKLINKS = 200;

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
  const { id, name, template, openWith, alias, icon, tags } = value as Record<
    string,
    unknown
  >;
  if (typeof id !== 'string' || !ID.test(id)) return null;
  if (others.some((other) => other.id === id)) return null;
  if (typeof name !== 'string' || typeof template !== 'string') return null;
  const link: Quicklink = {
    id,
    name,
    template,
    ...(typeof openWith === 'string' &&
      openWith.startsWith('/') && { openWith }),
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
    subtitle: text || undefined,
    keywords: [...(link.alias ? [link.alias] : []), ...(link.tags ?? [])],
    symbol: link.icon,
    ...(link.iconKey && {
      icon: { type: 'cached' as const, key: link.iconKey },
    }),
    actions: QUICKLINK_ACTIONS.filter(
      (action) => action !== 'fill' || link.arguments.length > 0,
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
): QuicklinkSummary => ({
  id: link.id,
  name: link.name,
  ...(link.alias && { alias: link.alias }),
  arguments: argumentsOf(link.template),
  icon: link.icon ?? automaticIcon(link.template),
  ...(link.tags && { tags: link.tags }),
  // One picked for it comes before its app's.
  ...(iconKey && !link.icon && { iconKey }),
});
