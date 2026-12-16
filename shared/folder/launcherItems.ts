// SPDX-License-Identifier: GPL-3.0-or-later
// What the launcher's own things are as files in the Offlane folder, and
// back: quicklinks, colour schemes, window layouts and their commands, work
// session lists, and a few choices that are one thing each (Translate's
// pairs, Character Finder's characters, Speak to Type's words, and the
// colour scheme in use). Each is checked field by field as it is read, by
// the same rules the launcher reads its own file by, as anything in the
// folder is untrusted.
//
// A file holds the thing as another Mac can use it: a quicklink's paths as a
// place and the rest (./places.ts), and the app it opens in by its bundle id
// as well as its path, so the app is found where its path differs. Reading
// a file back gives this Mac's paths.
//
// No Electron, Node or React imports.
import { characterKept, type CharacterKept } from '../launcher/characters/kept';
import type { CharacterSet } from '../launcher/characters/set';
import { isBundleId } from '../launcher/clipboard';
import { type Quicklink, readQuicklink } from '../launcher/quicklinks';
import {
  APPEARANCES,
  isSchemeId,
  type Scheme,
  schemeBodyOf,
} from '../launcher/scheme';
import { DEFAULT_SCHEME_ID, isBuiltInScheme } from '../launcher/schemeBuiltIns';
import type { SchemeState } from '../launcher/schemeList';
import { isVocabulary } from '../launcher/speakText';
import { readTranslateKept, type TranslateKept } from '../launcher/translate';
import { readWorkSessions, type WorkList } from '../launcher/workSessions';
import {
  type CustomCommand,
  readWindowSets,
  type SavedLayout,
} from '../windows/saved';
import type { Fields } from './envelope';
import { readChoice } from './forms';
import { argumentsOf, fill } from '../launcher/template';
import { fromPlace, type PlaceRoots, toPlace } from './places';

/** What reading and writing these needs to know of this Mac. */
export interface LauncherPlace {
  roots: PlaceRoots;
  /** The path of the app with this bundle id here; null for none. */
  appPath(bundleId: string): string | null;
  /** The bundle id of the app at this path here; null for none known. */
  bundleOf(path: string): string | null;
}

/** Values as their JSON, keys in the order given. */
const plain = (value: unknown): Fields =>
  JSON.parse(JSON.stringify(value)) as Fields;

// ---- Quicklinks

/** Where a quicklink's target is, as far as its own text says. */
export type TargetPath =
  /** The path it names, made whole: its `.` and `..` parts followed, and
   *  cut at its first placeholder, after which anything may be filled in.
   *  `partial` when the cut falls inside the last part's name. */
  | { path: string; filled: boolean; partial: boolean }
  /** Not a file at all: a link to a site or an app. */
  | 'none'
  /** One that would be a path but can't be read as one, and so is never
   *  taken in. */
  | 'unreadable';

const PLACE_SCHEME = /^(offlane|home|disk|file):/i;

/**
 * The path a quicklink's target names on this Mac: one starting `/` or
 * `~`, a `file:` link with its escapes undone, or a place (`offlane:`,
 * `home:`, `disk:`), whatever their case. Anything that would lead out of a
 * place is followed, not refused, so that where it lands is what is
 * checked.
 */
export function targetPath(text: string, roots: PlaceRoots): TargetPath {
  const cut = text.indexOf('{');
  const fixed = cut < 0 ? text : text.slice(0, cut);
  const filled = cut >= 0;
  let isFile = false;
  let rest: string;
  if (fixed.startsWith('/')) rest = fixed;
  else if (/^~(\/|$)/.test(fixed)) {
    rest = `${roots.home}/${fixed.slice(1)}`;
  } else if (fixed === '' && filled) {
    // All of it is filled in, as the person asks: nothing to check yet.
    return 'none';
  } else {
    const scheme = PLACE_SCHEME.exec(fixed)?.[1]?.toLowerCase();
    if (!scheme) return 'none';
    let after = fixed.slice(scheme.length + 1);
    isFile = scheme === 'file';
    if (scheme === 'file') {
      // As a link opens, what follows `#` or `?` is dropped, `\` is read
      // as `/`, and tabs and line breaks are left out: the path checked
      // would not be the one opened, so such a link is never taken in.
      // oxlint-disable-next-line no-control-regex
      if (/[#?\\\u0000-\u001f\u007f]/.test(after)) return 'unreadable';
      // A file link names this Mac only with no host, or `localhost`.
      const host = /^\/\/([^/]*)/.exec(after);
      if (host) {
        if (host[1] !== '' && host[1]!.toLowerCase() !== 'localhost') {
          return 'unreadable';
        }
        after = after.slice(host[0].length);
      }
      try {
        after = decodeURIComponent(after);
      } catch {
        return 'unreadable';
      }
      rest = after;
    } else {
      const root =
        scheme === 'disk' ? '' : scheme === 'home' ? roots.home : roots.folder;
      if (root === null) return 'unreadable';
      rest = `${root}/${after}`;
    }
  }
  if (rest.includes('\0') || !rest.startsWith('/')) return 'unreadable';
  // A placeholder and a `..` part together are never taken in, wherever
  // the `..` is: what is filled in could make it lead anywhere.
  if (filled && rest.split('/').includes('..')) return 'unreadable';
  if (filled && !afterSound(text.slice(cut), roots.folder, isFile)) {
    return 'unreadable';
  }
  const parts: string[] = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  // A cut inside a name leaves only the start of the last part's name.
  const partial = filled && !fixed.endsWith('/') && parts.length > 0;
  return { path: `/${parts.join('/')}`, filled, partial };
}

const PLACEHOLDER = /\{[^{}]*\}/g;

/**
 * The paths a template names as it would open with nothing typed: with each
 * argument's default, and again with each of its options, the others at
 * their defaults. Null for one that can't be filled, or one of whose paths
 * can't be read as a path. Fields such as the clipboard are left empty.
 */
export function defaultTargets(
  template: string,
  roots: PlaceRoots,
): string[] | null {
  const specs = argumentsOf(template);
  const tries: Record<string, string>[] = [{}];
  for (const spec of specs) {
    for (const option of spec.options ?? [])
      tries.push({ [spec.name]: option });
  }
  const context = {
    now: 0,
    timeZone: 'UTC',
    uuid: () => '',
  };
  const paths: string[] = [];
  for (const args of tries) {
    let text: string;
    try {
      text = fill(template, { ...context, args }, { encode: 'none' }).text;
    } catch {
      return null;
    }
    // A `{` left in it, one that is no placeholder, is cut at as any is.
    const where = targetPath(text, roots);
    if (where === 'unreadable') return null;
    if (where !== 'none') paths.push(where.path);
  }
  return paths;
}

/**
 * Whether what follows a path's first placeholder can be checked: no `..`
 * part anywhere in it, which could lead back out of whatever is filled in,
 * and none of its fixed text could make the Offlane folder's name, in full
 * or finished by a placeholder beside it, as the text before the first one
 * is checked. What a placeholder is given when nothing is typed counts as
 * fixed text too.
 */
function afterSound(
  text: string,
  folder: string | null,
  isFile: boolean,
): boolean {
  const name = folder === null ? '' : sameName(folder.split('/').pop() ?? '');
  const inner = [...text.matchAll(PLACEHOLDER)].map((found) => found[0]);
  const chunks = text.split(PLACEHOLDER);
  for (const one of inner) {
    if (one.includes('..')) return false;
    if (name !== '' && sameName(one).includes(name)) return false;
  }
  // The text after each placeholder, up to the next one, if any.
  for (let n = 1; n < chunks.length; n += 1) {
    let chunk = chunks[n]!;
    if (isFile) {
      try {
        chunk = decodeURIComponent(chunk);
      } catch {
        return false;
      }
    }
    const segments = sameName(chunk).split('/');
    const followed = n < chunks.length - 1;
    for (const [at, segment] of segments.entries()) {
      if (segment === '..') return false;
      if (name === '' || segment === '') continue;
      // A part right after a placeholder may end a name it starts, and one
      // right before the next may start a name it ends.
      const ends = at === 0;
      const starts = followed && at === segments.length - 1;
      const could =
        ends && starts
          ? name.includes(segment)
          : ends
            ? name.endsWith(segment)
            : starts
              ? name.startsWith(segment)
              : name === segment;
      if (could) return false;
    }
  }
  return true;
}

/** A path as macOS compares names on its usual disks: whatever their case,
 *  and whichever way their accents were written. */
export const sameName = (path: string): string =>
  path.normalize('NFC').toLowerCase();

/** Whether `path` is the Offlane folder or anywhere inside it. With
 *  `filled`, its last part is only the start of a name, and a name it
 *  could still become counts too. */
export function inFolder(
  path: string,
  folder: string | null,
  filled = false,
): boolean {
  if (folder === null) return false;
  const root = sameName(folder).replace(/\/+$/, '');
  if (root === '') return true;
  const at = sameName(path);
  if (at === root || at.startsWith(`${root}/`)) return true;
  // Filled in from a partial name: `/Users/a/Off{…}` could be the folder.
  return filled && root.startsWith(at) && !root.slice(at.length).includes('/');
}

/** Endings of what macOS runs when it is opened. */
const RUNS = /\.(app|command|tool)\/*$/i;

/** Whether opening `path` would run something, as its name alone says. */
export const runsByName = (path: string): boolean =>
  RUNS.test(path.normalize('NFC'));

/**
 * A quicklink as its file holds it. A template that is a path is kept as
 * `path`, a place and the rest; any other template, a link, as it is. The
 * app it opens in is kept as a place and by its bundle id.
 */
export function quicklinkFile(link: Quicklink, here: LauncherPlace): Fields {
  const out: Fields = { name: link.name };
  const place = link.template.startsWith('/')
    ? toPlace(link.template, here.roots)
    : null;
  if (place) out.path = place;
  else out.template = link.template;
  if (link.openWith) {
    const app = toPlace(link.openWith, here.roots);
    if (app) out.openWith = app;
    const bundle = link.openWithBundleId ?? here.bundleOf(link.openWith);
    if (isBundleId(bundle)) out.openWithApp = bundle;
  }
  if (link.alias !== undefined) out.alias = link.alias;
  if (link.icon !== undefined) out.icon = link.icon;
  if (link.tags && link.tags.length > 0) out.tags = [...link.tags];
  return out;
}

/**
 * The quicklink a file holds, with this Mac's paths: its app found by its
 * bundle id where that is installed here, else by its place. Null for one
 * that isn't sound, as the launcher would refuse it from its own file. An
 * alias is checked against no other: the part that takes it in drops one
 * that clashes.
 */
export function quicklinkOf(
  id: string,
  value: Readonly<Fields>,
  here: LauncherPlace,
): Quicklink | null {
  const { name, template, path, openWith, openWithApp, alias, icon, tags } =
    value;
  let target: unknown = template;
  if (path !== undefined) {
    target = fromPlace(path, here.roots);
    if (target === null) return null;
  }
  // Never anything inside the Offlane folder itself: whoever can write
  // there could put something to be opened beside the link. Its path or
  // template is followed to where it lands, whatever the case or the way
  // its accents are written.
  if (typeof target !== 'string') return null;
  const where = targetPath(target, here.roots);
  if (where === 'unreadable') return null;
  // As it would open with nothing typed, with each default and option.
  const filled = defaultTargets(target, here.roots);
  if (filled === null) return null;
  if (filled.some((at) => inFolder(at, here.roots.folder))) return null;
  if (
    where !== 'none' &&
    inFolder(where.path, here.roots.folder, where.partial)
  ) {
    return null;
  }
  const bundle = isBundleId(openWithApp) ? openWithApp : undefined;
  // The app it opens in is only ever one installed here, found by its
  // bundle id or its path: never any other file, nor an app that came in
  // the folder beside the link. One not installed here is left out, and
  // the link opens as links of its kind do.
  // An app named by a place inside the Offlane folder, or one found by
  // its bundle id there, refuses the whole link: it was put there to run.
  const folder = here.roots.folder;
  if (typeof openWith === 'string') {
    const named = targetPath(openWith, here.roots);
    if (named === 'unreadable') return null;
    if (named !== 'none' && inFolder(named.path, folder)) return null;
  }
  const saved = openWith === undefined ? null : fromPlace(openWith, here.roots);
  const app =
    (bundle && here.appPath(bundle)) ||
    (saved && here.bundleOf(saved) !== null ? saved : null);
  if (app && inFolder(app, folder)) return null;
  const appBundle = app
    ? (bundle ?? here.bundleOf(app) ?? undefined)
    : undefined;
  return readQuicklink(
    {
      id,
      name,
      template: target,
      ...(app && { openWith: app }),
      ...(app && appBundle && { openWithBundleId: appBundle }),
      alias,
      icon,
      tags,
    },
    [],
  );
}

// ---- Colour schemes

/** One of the person's colour schemes as its file holds it. */
export function schemeFile(scheme: Scheme): Fields {
  const { id: _id, ...body } = scheme;
  return plain(body);
}

/** The scheme a file holds; null for one that isn't sound, or whose id is
 *  one of Offlane's own, which are never kept. */
export function schemeOf(id: string, value: Readonly<Fields>): Scheme | null {
  if (!isSchemeId(id) || isBuiltInScheme(id)) return null;
  try {
    return { id, ...schemeBodyOf(value) };
  } catch {
    return null;
  }
}

// ---- Window layouts and their commands

/** What a file in the layouts folder holds: a layout, or a command. */
export type WindowSet =
  | { of: 'layout'; layout: SavedLayout }
  | { of: 'command'; command: CustomCommand };

export function windowSetFile(set: WindowSet): Fields {
  if (set.of === 'layout') {
    const { id: _id, ...rest } = set.layout;
    return plain({ of: 'layout', ...rest });
  }
  const { id: _id, ...rest } = set.command;
  return plain({ of: 'command', ...rest });
}

/** The layout or command a file holds; null for one that isn't sound, or
 *  of a sort this Offlane doesn't know. */
export function windowSetOf(
  id: string,
  value: Readonly<Fields>,
): WindowSet | null {
  const { of, ...rest } = value;
  if (of === 'layout') {
    const [layout] = readWindowSets({ layouts: [{ ...rest, id }] }).layouts;
    return layout ? { of, layout } : null;
  }
  if (of === 'command') {
    const [command] = readWindowSets({ commands: [{ ...rest, id }] }).commands;
    return command ? { of, command } : null;
  }
  return null;
}

// ---- Work session lists

/** A work list as its file holds it. Lists are known by their names, so a
 *  list's id is made from its name (see the core's part). */
export const workListFile = (list: WorkList): Fields => plain(list);

/** The list a file holds; null for one that isn't sound, or whose name
 *  doesn't give its id, so two files can never hold one list. */
export function workListOf(
  id: string,
  value: Readonly<Fields>,
  idOf: (name: string) => string,
): WorkList | null {
  const [list] = readWorkSessions({ lists: [value] }).lists;
  if (!list || idOf(list.name) !== id) return null;
  return list;
}

// ---- Choices: one thing each

/** The choices kept as one file each, by their ids. */
export const CHOICES = [
  'translate',
  'characters',
  'dictation-words',
  'scheme-in-use',
] as const;
export type Choice = (typeof CHOICES)[number];

export const isChoice = (id: unknown): id is Choice =>
  (CHOICES as readonly unknown[]).includes(id);

/** What the choices are taken from, and given back to. */
export interface ChoicesKept {
  translate: TranslateKept;
  characters: CharacterKept;
  words: readonly string[];
  schemes: Pick<SchemeState, 'chosen' | 'appearance'>;
}

/**
 * Each choice's file, for those that hold anything: one left as it starts
 * has none, so a Mac that has never made it can't write over the one in the
 * folder, and one emptied by the person has its file deleted.
 */
export function choiceFiles(kept: ChoicesKept): Map<Choice, Fields> {
  const files = new Map<Choice, Fields>();
  const { translate, characters, words, schemes } = kept;
  if (translate.to !== undefined || translate.pairs.length > 0) {
    files.set('translate', plain(translate));
  }
  if (
    characters.recents.length > 0 ||
    Object.keys(characters.own).length > 0 ||
    characters.tone !== null
  ) {
    files.set('characters', plain(characters));
  }
  if (words.length > 0) files.set('dictation-words', { words: [...words] });
  if (schemes.chosen !== DEFAULT_SCHEME_ID || schemes.appearance !== 'dark') {
    files.set('scheme-in-use', {
      chosen: schemes.chosen,
      appearance: schemes.appearance,
    });
  }
  return files;
}

/** What one choice's file holds, as it is kept; null for one that isn't
 *  sound. `set` is the characters there are, for Character Finder's. */
export function choiceOf(
  id: Choice,
  value: Readonly<Fields>,
  set: () => CharacterSet,
):
  | { id: 'translate'; kept: TranslateKept }
  | { id: 'characters'; kept: CharacterKept }
  | { id: 'dictation-words'; kept: string[] }
  | { id: 'scheme-in-use'; kept: Pick<SchemeState, 'chosen' | 'appearance'> }
  | null {
  switch (id) {
    case 'translate':
      return { id, kept: readTranslateKept(value) };
    case 'characters':
      return { id, kept: characterKept(value, set()) };
    case 'dictation-words':
      return isVocabulary(value.words) ? { id, kept: [...value.words] } : null;
    case 'scheme-in-use': {
      if (!isSchemeId(value.chosen)) return null;
      // A set this Offlane doesn't know is shown as the usual one, and kept
      // in the file as it was.
      const appearance = readChoice(value.appearance, APPEARANCES, 'dark');
      return { id, kept: { chosen: value.chosen, appearance } };
    }
  }
}

/** A choice's file as it reads back: what this Offlane makes of it. */
export function choiceFile(
  read: NonNullable<ReturnType<typeof choiceOf>>,
): Fields {
  switch (read.id) {
    case 'translate':
    case 'characters':
      return plain(read.kept);
    case 'dictation-words':
      return { words: [...read.kept] };
    case 'scheme-in-use':
      return { chosen: read.kept.chosen, appearance: read.kept.appearance };
  }
}
