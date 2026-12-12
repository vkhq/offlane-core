// SPDX-License-Identifier: GPL-3.0-or-later
// Lists what System Settings is made of on the Mac it runs on: each pane's
// extension, its name and where that name came from, whether it may be
// opened by link, and which strings files it has, in which format and with
// how many entries. Then it runs the core's own reader of Settings options
// on the same Mac and prints what a few searches find. It is run by a
// workflow on each of GitHub's macOS images, so that what each macOS
// version uses is known from its own files rather than guessed.
//
// The searches go through the whole of the launcher's Settings search, as
// main search lists it: the panes with their words, and the options inside
// them. Then the probe checks what it found: that each search finds
// something in a pane this Mac has, that every hand-written word goes to a
// row this Mac has, and that about as many options were read as before on
// this version. A check that fails makes the probe end with an error, so
// that a new macOS that breaks Settings search is seen before people
// upgrade to it.
//
// It only reads: the Settings extensions, the old preference panes, and
// `sw_vers`. The reader's cache goes to a temporary folder, deleted after.
// Apple documents none of these files, so each is read as untrusted, and one
// that can't be read is reported and skipped.
//
//   npx tsx tools/settings-probe.mjs [--out probe.json] [--summary notes.md]
//     [--check failures.md] [--image macos-26]
import { execFile } from 'node:child_process';
import {
  appendFile,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePlist } from '../shared/launcher/plist';
import {
  parseSearchTerms,
  pickLanguage,
  SETTINGS_EXTENSION_POINT,
} from '../shared/launcher/settingsOptions';
import {
  SETTING_KEYWORDS,
  settingWords,
} from '../shared/launcher/settingsKeywords';
import { panesHere, settingItems } from '../shared/launcher/settingsPanes';

/** What this probe's output looks like; raised when its shape changes. */
export const PROBE_VERSION = 2;

/** Where macOS keeps System Settings' panes, and its older ones. */
export const EXTENSIONS = '/System/Library/ExtensionKit/Extensions';
export const PREFERENCE_PANES = '/System/Library/PreferencePanes';

/** The searches run against the reader: the ones that must keep working. */
export const PROBE_QUERIES = [
  'menubar background',
  'night shift',
  'true tone',
  'firewall',
  'natural scrolling',
  'hot corners',
  'tap to click',
  'stage manager',
  'dark mode',
  'screen saver',
  'wifi',
  'bluetooth',
  'key repeat',
  'fast user switching',
  'login items',
  'full disk access',
];

/** The first macOS version on which a probe query has something to find,
 *  where that isn't every version: the menu bar's background option came
 *  with macOS 26. Before it, finding nothing is right. */
export const QUERY_SINCE = { 'menubar background': 26 };

/** How many rows of each search must hold a hit. */
export const TOP = 3;

/** How many options the reader found on each macOS version, when what each
 *  version has was first listed. Fewer than half of these means the reader
 *  has stopped understanding that version's files. */
export const OPTIONS_SEEN = { 15: 2950, 26: 3079, 27: 3089 };

/** The largest file read: several times the largest strings table a pane
 *  has, in every language. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** How deep values may nest, and how many objects a binary list may hold:
 *  far past what these files have, so that a list made to loop is refused. */
const MAX_DEPTH = 64;
const MAX_OBJECTS = 4_000_000;

/** How long a program run here may take. */
const RUN_TIMEOUT_MS = 30_000;

/** The `.lproj` folders whose files are listed one by one. Every other
 *  language's folder is only counted. */
const LISTED_FOLDERS = ['en', 'English', 'Base'];

/** The strings files' kinds, by their extension. */
const STRINGS_KINDS = ['.loctable', '.searchTerms', '.strings', '.stringsdict'];

class ProbeError extends Error {}

const isDict = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Binary property lists ("bplist00").

/**
 * The value a binary property list holds. Dates become their ISO text, data
 * its length in a `{ data }` record, and keyed archives' references their
 * number: nothing here reads them, only counts. Throws a ProbeError for a
 * list that is cut short, points outside itself or loops.
 */
export function parseBinaryPlist(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 40 || buffer.toString('latin1', 0, 6) !== 'bplist') {
    throw new ProbeError('not a binary property list');
  }
  const trailer = buffer.length - 32;
  const offsetSize = buffer[trailer + 6];
  const refSize = buffer[trailer + 7];
  const count = Number(buffer.readBigUInt64BE(trailer + 8));
  const top = Number(buffer.readBigUInt64BE(trailer + 16));
  const table = Number(buffer.readBigUInt64BE(trailer + 24));
  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    count < 1 ||
    count > MAX_OBJECTS ||
    top >= count ||
    table < 8 ||
    table + count * offsetSize > trailer
  ) {
    throw new ProbeError('a binary property list with a broken trailer');
  }

  /** An unsigned number of `size` bytes at `at`, within the list. */
  const uint = (at, size) => {
    if (at < 0 || at + size > trailer) {
      throw new ProbeError('a binary property list cut short');
    }
    let value = 0;
    for (let index = 0; index < size; index += 1) {
      value = value * 256 + buffer[at + index];
    }
    return value;
  };

  const offsetOf = (ref) => {
    if (ref >= count) throw new ProbeError('a reference past the list');
    const at = uint(table + ref * offsetSize, offsetSize);
    if (at < 8 || at >= table) throw new ProbeError('an object past the list');
    return at;
  };

  /** The length an object's marker gives, and where its content starts. */
  const lengthAt = (at, marker) => {
    const low = marker & 0x0f;
    if (low !== 0x0f) return { length: low, start: at + 1 };
    const sizeMarker = uint(at + 1, 1);
    if (sizeMarker >> 4 !== 0x1) throw new ProbeError('a broken length');
    const size = 1 << (sizeMarker & 0x0f);
    if (size > 8) throw new ProbeError('a broken length');
    return { length: uint(at + 2, size), start: at + 2 + size };
  };

  /** The references in a list or dictionary, each read as a number. */
  const refsAt = (start, length) => {
    if (start + length * refSize > trailer) {
      throw new ProbeError('a binary property list cut short');
    }
    return Array.from({ length }, (_, index) =>
      uint(start + index * refSize, refSize),
    );
  };

  // The objects being read, so that one that holds itself is refused.
  const open = new Set();
  const read = (ref, depth) => {
    if (depth > MAX_DEPTH || open.has(ref)) {
      throw new ProbeError('a binary property list that loops');
    }
    const at = offsetOf(ref);
    const marker = uint(at, 1);
    const high = marker >> 4;
    switch (high) {
      case 0x0:
        if (marker === 0x08) return false;
        if (marker === 0x09) return true;
        return null;
      case 0x1: {
        const size = 1 << (marker & 0x0f);
        if (size > 16) throw new ProbeError('a number too long');
        // Only the last eight bytes hold the value, signed, of 8 or more.
        if (size >= 8) {
          if (at + 1 + size > trailer) throw new ProbeError('cut short');
          return Number(buffer.readBigInt64BE(at + 1 + size - 8));
        }
        return uint(at + 1, size);
      }
      case 0x2: {
        const size = 1 << (marker & 0x0f);
        if (at + 1 + size > trailer) throw new ProbeError('cut short');
        if (size === 4) return buffer.readFloatBE(at + 1);
        if (size === 8) return buffer.readDoubleBE(at + 1);
        throw new ProbeError('a number of an unknown size');
      }
      case 0x3: {
        if (at + 9 > trailer) throw new ProbeError('cut short');
        // Seconds since 1 January 2001.
        const seconds = buffer.readDoubleBE(at + 1);
        const time = Date.UTC(2001, 0, 1) + seconds * 1000;
        return Number.isFinite(time) ? new Date(time).toISOString() : null;
      }
      case 0x4: {
        const { length, start } = lengthAt(at, marker);
        if (start + length > trailer) throw new ProbeError('cut short');
        return { data: length };
      }
      case 0x5:
      case 0x6:
      case 0x7: {
        const { length, start } = lengthAt(at, marker);
        const bytesLong = high === 0x6 ? length * 2 : length;
        if (start + bytesLong > trailer) throw new ProbeError('cut short');
        if (high === 0x5)
          return buffer.toString('latin1', start, start + length);
        if (high === 0x7) return buffer.toString('utf8', start, start + length);
        const swapped = Buffer.from(buffer.subarray(start, start + bytesLong));
        return swapped.swap16().toString('utf16le');
      }
      case 0x8:
        return uint(at + 1, (marker & 0x0f) + 1);
      case 0xa:
      case 0xc: {
        const { length, start } = lengthAt(at, marker);
        open.add(ref);
        const list = refsAt(start, length).map((item) => read(item, depth + 1));
        open.delete(ref);
        return list;
      }
      case 0xd: {
        const { length, start } = lengthAt(at, marker);
        const keys = refsAt(start, length);
        const values = refsAt(start + length * refSize, length);
        open.add(ref);
        const dict = {};
        keys.forEach((keyRef, index) => {
          const key = read(keyRef, depth + 1);
          if (typeof key !== 'string') throw new ProbeError('a key not text');
          Object.defineProperty(dict, key, {
            value: read(values[index], depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        });
        open.delete(ref);
        return dict;
      }
      default:
        throw new ProbeError('an object of an unknown kind');
    }
  };
  return read(top, 0);
}

// ---------------------------------------------------------------------------
// Text property lists, as `.strings` files are written: `"key" = "value";`
// pairs, with or without the braces of a dictionary around them.

/** Text from a file's bytes: UTF-16 where it starts with a byte order mark
 *  or looks like it (every other byte nought), else UTF-8. */
export function decodeText(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    return Buffer.from(buffer.subarray(2)).swap16().toString('utf16le');
  }
  if (buffer.length >= 4 && buffer[1] === 0 && buffer[3] === 0) {
    return buffer.toString('utf16le');
  }
  if (buffer.length >= 4 && buffer[0] === 0 && buffer[2] === 0) {
    return Buffer.from(buffer).swap16().toString('utf16le');
  }
  const text = buffer.toString('utf8');
  return text.startsWith('﻿') ? text.slice(1) : text;
}

const ESCAPES = {
  n: '\n',
  t: '\t',
  r: '\r',
  a: '\x07',
  b: '\b',
  f: '\f',
  v: '\v',
};

/**
 * The value of a text property list in the old form: a dictionary, a list,
 * text or data, or a strings file's bare pairs. Throws a ProbeError where
 * it isn't one.
 */
export function parseTextPlist(source) {
  const text = String(source);
  let at = 0;

  const fail = (what) => {
    throw new ProbeError(`a text property list with ${what}`);
  };

  /** Moves past space and comments. */
  const skip = () => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at])) at += 1;
      if (text.startsWith('//', at)) {
        const end = text.indexOf('\n', at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at + 2);
        if (end < 0) fail('a comment not closed');
        at = end + 2;
      } else {
        return;
      }
    }
  };

  const quoted = () => {
    const quote = text[at];
    at += 1;
    let out = '';
    while (at < text.length && text[at] !== quote) {
      if (text[at] !== '\\') {
        out += text[at];
        at += 1;
        continue;
      }
      const next = text[at + 1];
      if (next === 'U' || next === 'u') {
        const hex = /^[0-9a-fA-F]{4}/.exec(text.slice(at + 2, at + 6));
        if (!hex) fail('a broken escape');
        out += String.fromCharCode(Number.parseInt(hex[0], 16));
        at += 6;
      } else if (/[0-7]/.test(next ?? '')) {
        const octal = /^[0-7]{1,3}/.exec(text.slice(at + 1, at + 4))[0];
        out += String.fromCharCode(Number.parseInt(octal, 8));
        at += 1 + octal.length;
      } else if (next === undefined) {
        fail('text not closed');
      } else {
        out += ESCAPES[next] ?? next;
        at += 2;
      }
    }
    if (at >= text.length) fail('text not closed');
    at += 1;
    return out;
  };

  const bare = () => {
    const match = /^[\w.$:/+-]+/.exec(text.slice(at, at + 4096));
    if (!match) fail(`something unexpected at ${at}`);
    at += match[0].length;
    return match[0];
  };

  /** Pairs up to `end`: a dictionary's, or a strings file's to its end. */
  const pairs = (end, depth) => {
    const dict = {};
    for (;;) {
      skip();
      if (end === null ? at >= text.length : text[at] === end) break;
      if (at >= text.length) fail('a dictionary not closed');
      const key = text[at] === '"' || text[at] === "'" ? quoted() : bare();
      skip();
      // A strings file may give a key alone, which is its own value.
      let item = key;
      if (text[at] === '=') {
        at += 1;
        skip();
        item = value(depth + 1);
        skip();
      }
      if (text[at] !== ';') fail('a pair not ended by ;');
      at += 1;
      Object.defineProperty(dict, key, {
        value: item,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (end !== null) at += 1;
    return dict;
  };

  const value = (depth) => {
    if (depth > MAX_DEPTH) fail('too deep a nesting');
    skip();
    const char = text[at];
    if (char === '{') {
      at += 1;
      return pairs('}', depth);
    }
    if (char === '(') {
      at += 1;
      const list = [];
      for (;;) {
        skip();
        if (text[at] === ')') break;
        list.push(value(depth + 1));
        skip();
        if (text[at] === ',') at += 1;
        else if (text[at] !== ')') fail('a list not closed');
      }
      at += 1;
      return list;
    }
    if (char === '<') {
      const end = text.indexOf('>', at);
      if (end < 0) fail('data not closed');
      const hex = text.slice(at + 1, end).replace(/\s/g, '');
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) fail('broken data');
      at = end + 1;
      return { data: hex.length / 2 };
    }
    if (char === '"' || char === "'") return quoted();
    return bare();
  };

  skip();
  if (at >= text.length) return {};
  // A strings file starts with a key and `=` or `;`; anything else is one
  // value, which must be all there is.
  const start = at;
  if (text[at] !== '{' && text[at] !== '(' && text[at] !== '<') {
    if (text[at] === '"' || text[at] === "'") quoted();
    else bare();
    skip();
    const isPairs = text[at] === '=' || text[at] === ';';
    at = start;
    if (isPairs) return pairs(null, 0);
  }
  const found = value(0);
  skip();
  if (at < text.length) fail('more after its value');
  return found;
}

// ---------------------------------------------------------------------------
// Any property list.

/** Which format a property list's bytes are in. */
export function plistFormat(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.toString('latin1', 0, 8) === 'bplist00') return 'binary';
  if (buffer.toString('latin1', 0, 6) === 'bplist') return 'binary-other';
  const head = decodeText(buffer.subarray(0, 512)).trimStart();
  if (/^<(?:\?xml|!DOCTYPE plist|plist[\s>])/.test(head)) return 'xml';
  return 'text';
}

/** A property list's value, by its format. Throws a ProbeError for one it
 *  can't read. */
export function parseAnyPlist(bytes) {
  const format = plistFormat(bytes);
  if (format === 'binary') return { format, value: parseBinaryPlist(bytes) };
  if (format === 'binary-other') {
    throw new ProbeError('a binary property list of another version');
  }
  if (format === 'xml') {
    const value = parsePlist(decodeText(bytes));
    if (value === null) throw new ProbeError('a broken XML property list');
    return { format, value };
  }
  return { format, value: parseTextPlist(decodeText(bytes)) };
}

// ---------------------------------------------------------------------------
// Reading files and running programs.

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: MAX_FILE_BYTES, timeout: RUN_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** Whether plutil is here to read what this probe's own reader can't. */
const hasPlutil = () =>
  stat('/usr/bin/plutil').then(
    () => process.platform === 'darwin',
    () => false,
  );

/**
 * Reads a property list file: its format, its value, and which reader read
 * it. This probe's own reader is tried first, so that what it can't read
 * shows; plutil then reads it where it is here. Throws a ProbeError where
 * neither can.
 */
export async function readPlistFile(file, { plutil = false } = {}) {
  const info = await stat(file);
  if (!info.isFile()) throw new ProbeError('not a file');
  if (info.size > MAX_FILE_BYTES) throw new ProbeError('too large');
  const bytes = await readFile(file);
  const format = plistFormat(bytes);
  try {
    return { ...parseAnyPlist(bytes), reader: 'probe' };
  } catch (error) {
    if (!plutil) throw error;
    try {
      const json = await run('/usr/bin/plutil', [
        '-convert',
        'json',
        '-o',
        '-',
        file,
      ]);
      return { format, value: JSON.parse(json), reader: 'plutil' };
    } catch {
      throw error instanceof ProbeError ? error : new ProbeError('unreadable');
    }
  }
}

/** A folder's entries, sorted; none where it can't be listed. */
const entriesOf = async (dir) => {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------
// What each file holds.

const stringsIn = (value) =>
  isDict(value)
    ? Object.values(value).filter((v) => typeof v === 'string')
    : [];

/** What a `.loctable` holds: its languages, and English's strings and the
 *  plural rules beside them (which the reader skips). */
export function countLoctable(value) {
  if (!isDict(value)) return { languages: 0, english: 0, plurals: 0 };
  const languages = Object.keys(value).filter((key) => isDict(value[key]));
  const english = pickLanguage(languages, 'en');
  const table = english === null ? {} : value[english];
  const all = Object.values(table);
  return {
    languages: languages.length,
    english: all.filter((v) => typeof v === 'string').length,
    plurals: all.filter((v) => typeof v !== 'string').length,
  };
}

/** What a `.searchTerms` holds: its spots, every entry under them, and the
 *  entries the core's reader keeps. */
export function countSearchTerms(value) {
  if (!isDict(value)) return { spots: 0, entries: 0, kept: 0 };
  let entries = 0;
  for (const spot of Object.values(value)) {
    const list = isDict(spot) ? spot.localizableStrings : spot;
    entries += Array.isArray(list) ? list.length : 1;
  }
  return {
    spots: Object.keys(value).length,
    entries,
    kept: parseSearchTerms(value).length,
  };
}

/** What any strings file holds, by its kind. */
export function countFile(kind, value) {
  if (kind === '.loctable') return countLoctable(value);
  if (kind === '.searchTerms') return countSearchTerms(value);
  if (kind === '.stringsdict') {
    return { entries: isDict(value) ? Object.keys(value).length : 0 };
  }
  return { entries: stringsIn(value).length };
}

const kindOf = (name) => STRINGS_KINDS.find((kind) => name.endsWith(kind));

// ---------------------------------------------------------------------------
// One pane.

/** Where an Info.plist declares its extension point, if anywhere. */
function declaration(info) {
  if (!isDict(info)) return { point: null, declaredIn: null };
  for (const [place, key] of [
    ['EXAppExtensionAttributes', 'EXExtensionPointIdentifier'],
    ['NSExtension', 'NSExtensionPointIdentifier'],
  ]) {
    const found = isDict(info[place]) ? info[place][key] : undefined;
    if (typeof found === 'string') return { point: found, declaredIn: place };
  }
  return { point: null, declaredIn: null };
}

/** Whether any of the places macOS keeps a pane's attributes allows it to
 *  be opened by link, and which, as the reader looks. */
function urlScheme(info) {
  if (!isDict(info)) return { allowed: false, in: null };
  const older = isDict(info.NSExtension) ? info.NSExtension : null;
  const places = [
    ['Info.plist', info],
    ['EXAppExtensionAttributes', info.EXAppExtensionAttributes],
    ['NSExtension', older],
    ['NSExtensionAttributes', older?.NSExtensionAttributes],
  ];
  for (const [name, place] of places) {
    const attributes = isDict(place) ? place.SettingsExtensionAttributes : null;
    if (
      isDict(attributes) &&
      'allowsXAppleSystemPreferencesURLScheme' in attributes
    ) {
      return {
        allowed: attributes.allowsXAppleSystemPreferencesURLScheme === true,
        in: name,
      };
    }
  }
  return { allowed: false, in: null };
}

const text = (value) =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/**
 * One bundle's inventory: its id, English name and where that came from,
 * how it is declared, and its strings files with what each holds. Null for
 * an extension that isn't a Settings pane. `read` reads a property list.
 */
export async function inventoryBundle(bundle, kind, read) {
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  let info;
  try {
    info = (await read(path.join(contents, 'Info.plist'))).value;
  } catch (error) {
    return {
      bundle: path.basename(bundle),
      kind,
      error: error instanceof ProbeError ? error.message : 'unreadable',
    };
  }
  if (!isDict(info)) {
    return {
      bundle: path.basename(bundle),
      kind,
      error: 'an Info.plist that isn’t a dictionary',
    };
  }
  const { point, declaredIn } = declaration(info);
  if (kind === 'extension' && point !== SETTINGS_EXTENSION_POINT) return null;
  const scheme = urlScheme(info);

  const files = [];
  const parsed = new Map();
  const listed = await entriesOf(resources);
  const folders = listed.filter((name) => name.endsWith('.lproj'));
  const places = listed.filter((name) => kindOf(name));
  for (const folder of LISTED_FOLDERS) {
    if (!folders.includes(`${folder}.lproj`)) continue;
    for (const name of await entriesOf(
      path.join(resources, `${folder}.lproj`),
    )) {
      if (kindOf(name)) places.push(`${folder}.lproj/${name}`);
    }
  }
  places.sort();
  for (const place of places) {
    const fileKind = kindOf(place);
    try {
      const found = await read(path.join(resources, place));
      parsed.set(place, found.value);
      files.push({
        path: place,
        kind: fileKind,
        format: found.format,
        ...(found.reader === 'probe' ? {} : { reader: found.reader }),
        ...countFile(fileKind, found.value),
      });
    } catch (error) {
      files.push({
        path: place,
        kind: fileKind,
        error: error instanceof ProbeError ? error.message : 'unreadable',
      });
    }
  }

  // Every language's search terms are counted, but only by folder.
  let termLanguages = 0;
  for (const folder of folders) {
    const names = await entriesOf(path.join(resources, folder));
    if (names.some((name) => name.endsWith('.searchTerms'))) termLanguages += 1;
  }

  // The English name, from the newest source that has one.
  let name = null;
  let nameFrom = null;
  const loctable = parsed.get('InfoPlist.loctable');
  if (isDict(loctable)) {
    const english = pickLanguage(Object.keys(loctable), 'en');
    const found = english === null ? null : loctable[english];
    if (isDict(found) && text(found.CFBundleDisplayName)) {
      name = text(found.CFBundleDisplayName);
      nameFrom = 'InfoPlist.loctable';
    }
  }
  for (const folder of ['en', 'English', 'Base']) {
    if (name) break;
    const place = `${folder}.lproj/InfoPlist.strings`;
    const strings = parsed.get(place);
    const found =
      isDict(strings) &&
      (text(strings.CFBundleDisplayName) ??
        text(strings.CFBundleName) ??
        text(strings.NSPrefPaneIconLabel));
    if (found) {
      name = found;
      nameFrom = place;
    }
  }
  if (!name && isDict(info)) {
    name =
      text(info.CFBundleDisplayName) ??
      text(info.NSPrefPaneIconLabel) ??
      text(info.CFBundleName);
    nameFrom = name ? 'Info.plist' : null;
  }

  return {
    id: isDict(info) ? text(info.CFBundleIdentifier) : null,
    bundle: path.basename(bundle),
    kind,
    name,
    nameFrom,
    declaredIn,
    urlScheme: scheme.allowed,
    urlSchemeIn: scheme.in,
    languages: folders.length,
    searchTermsLanguages: termLanguages,
    files,
  };
}

/**
 * Every Settings pane under the two folders: the extensions that declare
 * Settings' extension point, and the old preference panes. Other
 * extensions are only counted.
 */
export async function inventory({
  extensions = EXTENSIONS,
  preferencePanes = PREFERENCE_PANES,
  read,
}) {
  const panes = [];
  let otherExtensions = 0;
  for (const name of await entriesOf(extensions)) {
    if (!name.endsWith('.appex')) continue;
    const found = await inventoryBundle(
      path.join(extensions, name),
      'extension',
      read,
    );
    if (found) panes.push(found);
    else otherExtensions += 1;
  }
  for (const name of await entriesOf(preferencePanes)) {
    if (!name.endsWith('.prefPane')) continue;
    const found = await inventoryBundle(
      path.join(preferencePanes, name),
      'preferencePane',
      read,
    );
    if (found) panes.push(found);
  }
  return { panes, otherExtensions };
}

/** How many files of each kind are in each format, over every pane: what
 *  the reader must understand on this macOS. */
export function formatSummary(panes) {
  const summary = {};
  for (const pane of panes) {
    for (const file of pane.files ?? []) {
      const key = `${pane.kind} ${file.kind}`;
      summary[key] ??= {};
      const format = file.error ? 'unreadable' : file.format;
      summary[key][format] = (summary[key][format] ?? 0) + 1;
    }
  }
  return summary;
}

/** The hand-written panes this Mac lacks, and the panes it has that the
 *  hand-written table doesn't know. */
export function handWrittenDifferences(panes) {
  const known = new Set(
    settingItems.map((item) => item.id.slice('setting:'.length)),
  );
  const here = new Set(
    panes
      .filter((pane) => pane.kind === 'extension' && pane.id)
      .map((pane) => pane.id),
  );
  return {
    missing: [...known].filter((id) => !here.has(id)).sort(),
    unknown: [...here].filter((id) => !known.has(id)).sort(),
  };
}

// ---------------------------------------------------------------------------
// The core's own reader, on this Mac.

/** The pane a System Settings row is in, by its id: a pane's row is the
 *  pane, and an option's adds its spot after `?` or its title after `/`. */
export const paneOfRow = (id) =>
  /^setting:([^?/]+)/.exec(String(id))?.[1] ?? null;

/**
 * The System Settings rows main search lists for `query`, in its order: the
 * panes, found by their names and words among the rest of the results, and
 * the options inside them in their own section after. It is the launcher's
 * own ordering, given what the core's main search gives it, with no apps,
 * tools or use learnt, so that only Settings' rows decide what is found.
 * `ordered` is the core's ordered.ts, and `reader` its reader, read.
 */
export function settingsSearch(query, reader, ordered) {
  const learnt = { frecency: {}, affinity: {}, aliases: {} };
  const sections = ordered.orderedSections({
    query,
    now: Date.now(),
    state: {
      enabledExternal: [],
      ready: [],
      cantRun: {},
      ...learnt,
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: false,
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      hints: [],
      settingPanes: [...reader.panes()],
    },
    tools: [],
    main: {
      items: [],
      // As the core's main search asks the reader.
      settings: query.trim()
        ? reader.search(query, { ...learnt, now: Date.now() })
        : [],
    },
    files: { items: [], done: true },
    shown: ordered.NO_CONTEXT,
    held: null,
    typed: null,
    calc: null,
  });
  const names = new Map(
    reader.panes().map((row) => [paneOfRow(row.id), row.title]),
  );
  return sections.flatMap(({ heading, items }) =>
    items
      .filter((item) => item.source === 'setting')
      .map((item) => {
        const paneId = paneOfRow(item.id);
        return {
          id: item.id,
          title: item.title,
          pane: names.get(paneId) ?? item.subtitle ?? null,
          paneId,
          section: heading,
        };
      }),
  );
}

/**
 * Where each hand-written word goes on this Mac, and whether searching for
 * it lists that row: the row of the first of its targets the Mac has, as
 * the reader gives the words out, or null where it has none. `found` is the
 * panes the reader found.
 */
export function keywordTargets(found, reader, search) {
  const here = found.length > 0 ? panesHere(found) : new Set();
  return SETTING_KEYWORDS.map((keyword) => {
    const [target = null] = settingWords(here, reader.options(), [
      keyword,
    ]).keys();
    return {
      words: keyword.words,
      target,
      listed:
        target !== null &&
        search(keyword.words).some(({ id }) => id === target),
    };
  });
}

/**
 * Runs the core's reader of Settings options over `root`, in English, with
 * its cache in a temporary folder, and gives how many options it found, how
 * many files it skipped, how long it took, the panes it found, the best
 * three System Settings rows main search lists for each probe query, and
 * where each hand-written word goes. `readPlist` replaces the reader's own
 * (plutil) only in tests.
 *
 * @param {{ root?: string, readPlist?: (file: string) => Promise<unknown>,
 *   queries?: string[] }} [options]
 */
export async function runReader({
  root = EXTENSIONS,
  readPlist,
  queries = PROBE_QUERIES,
} = {}) {
  const { createSettingsOptions } =
    await import('../src/launcher/providers/settingsOptions');
  const ordered = await import('../src/launcher/ordered');
  const folder = await realpath(
    await mkdtemp(path.join(tmpdir(), 'settings-probe-')),
  );
  try {
    const reader = createSettingsOptions({
      file: path.join(folder, 'settings-index.json'),
      language: () => 'en',
      root,
      ...(readPlist ? { readPlist } : {}),
      later: (task) => task(),
      log: () => {},
    });
    const began = performance.now();
    reader.start();
    await reader.idle();
    const ms = Math.round(performance.now() - began);
    const { count, skipped } = reader.status();
    const search = (query) => settingsSearch(query, reader, ordered);
    const results = queries.map((query) => ({
      query,
      top: search(query).slice(0, TOP),
    }));
    const found = reader
      .paneIcons()
      .map(({ bundleId, name }) => ({ id: bundleId, name }));
    const keywords = keywordTargets(found, reader, search);
    reader.stop();
    return {
      count,
      skipped,
      ms,
      panes: found.map(({ id }) => id),
      queries: results,
      keywords,
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// What must hold on every macOS.

/** The major version in "15.8.3"; null where there is none. */
export const majorOf = (version) => {
  const found = /^(\d+)/.exec(String(version ?? ''));
  return found ? Number(found[1]) : null;
};

/**
 * The fewest options the reader may find on this macOS: half of what it
 * found on the same version before, or on the nearest version listed for
 * one not listed (a newer macOS is held to the newest's); for an unknown
 * version, the lowest of them.
 */
export function optionsFloor(version, seen = OPTIONS_SEEN) {
  const known = Object.keys(seen)
    .map(Number)
    .sort((a, b) => a - b);
  if (known.length === 0) return 0;
  const major = majorOf(version);
  const nearest =
    major === null
      ? null
      : known.reduce((best, each) =>
          Math.abs(each - major) < Math.abs(best - major) ||
          (Math.abs(each - major) === Math.abs(best - major) && each > best)
            ? each
            : best,
        );
  const count =
    nearest === null ? Math.min(...known.map((k) => seen[k])) : seen[nearest];
  return Math.floor(count / 2);
}

/** Text from the Mac's files, made safe to write into Markdown: no pipes
 *  to break a table, no backticks to end a code span, and no line breaks. */
const quoteText = (value) =>
  `\`${String(value)
    .replace(/[`\r\n]+/g, ' ')
    .replace(/\|/g, '\\|')}\``;

/**
 * Whether what the probe found would keep Settings search working on this
 * Mac. Each failure is a line a person reads: a probe query with no row in
 * its best three that is in a pane this Mac has (a query listed in
 * QUERY_SINCE isn't asked of an older version), a hand-written word that
 * goes to nothing here or whose row isn't listed when it is searched for,
 * and fewer options than the floor. The panes this Mac has are those of its
 * extensions that may be opened by link, with the ones System Settings
 * builds in.
 */
export function checkProbe(found) {
  const linkable = found.panes
    .filter((pane) => pane.kind === 'extension' && pane.urlScheme && pane.id)
    .map((pane) => ({ id: pane.id, name: pane.name ?? pane.id }));
  const here = linkable.length > 0 ? panesHere(linkable) : new Set();
  const major = majorOf(found.system.version);
  const failures = [];
  if (linkable.length === 0) {
    failures.push('No Settings pane that opens by link was found.');
  }
  for (const { query, top } of found.reader.queries) {
    const since = Object.hasOwn(QUERY_SINCE, query)
      ? QUERY_SINCE[query]
      : undefined;
    if (since !== undefined && major !== null && major < since) continue;
    if (top.some((row) => here.has(row.paneId))) continue;
    const listed = top.map(
      (row) =>
        `${quoteText(row.title)} in ${quoteText(row.pane ?? row.paneId)}`,
    );
    failures.push(
      top.length === 0
        ? `"${query}" finds nothing.`
        : `"${query}" finds nothing in a pane this Mac has: ${listed.join(', ')}.`,
    );
  }
  for (const { words, target, listed } of found.reader.keywords) {
    if (target === null) {
      failures.push(`The words "${words}" go to nothing on this Mac.`);
    } else if (!listed) {
      failures.push(
        `The words "${words}" go to ${quoteText(target)}, which searching for them doesn’t list.`,
      );
    }
  }
  const floor = optionsFloor(found.system.version);
  if (found.reader.count < floor) {
    failures.push(
      `Only ${found.reader.count} options were read, fewer than ${floor}.`,
    );
  }
  return { ok: failures.length === 0, floor, failures };
}

/** The check's account, in Markdown: what an issue about a failing image
 *  says, and what the workflow's summary ends with. `image` is the runner
 *  image's label, where known. */
export function checkMarkdown(found, check, image) {
  const mac = found.system;
  const where = [
    image ? `\`${image}\`` : null,
    `${mac.name ?? 'macOS'} ${mac.version ?? 'unknown'} (${mac.build ?? 'no build'}, ${mac.arch})`,
  ]
    .filter(Boolean)
    .join(', ');
  if (check.ok) {
    return `### Settings search check passed on ${where}\n\n${found.reader.count} options read (at least ${check.floor} wanted).\n`;
  }
  return [
    `### Settings search check failed on ${where}`,
    '',
    ...check.failures.map((line) => `- ${line}`),
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// The whole probe.

/** `sw_vers`'s answer, by its names; null off a Mac. */
export function parseSwVers(output) {
  const found = {};
  for (const line of String(output).split('\n')) {
    const match = /^(\w+):\s*(.*)$/.exec(line.trim());
    if (match) found[match[1]] = match[2].trim();
  }
  return {
    name: found.ProductName ?? null,
    version: found.ProductVersion ?? null,
    extra: found.ProductVersionExtra ?? null,
    build: found.BuildVersion ?? null,
  };
}

async function system() {
  const swVers = await run('/usr/bin/sw_vers', []).catch(() => null);
  return {
    ...(swVers === null
      ? { name: null, version: null, extra: null, build: null }
      : parseSwVers(swVers)),
    arch: process.arch,
  };
}

/** A short Markdown account of the probe, for the workflow's summary. */
export function summaryMarkdown(probe) {
  const { system: mac, panes, formats, handWritten, reader } = probe;
  const lines = [
    `## ${mac.name ?? 'Unknown'} ${mac.version ?? ''} (${mac.build ?? 'no build'}, ${mac.arch})`,
    '',
    `Settings panes: ${panes.filter((p) => p.kind === 'extension').length} extensions, ${panes.filter((p) => p.kind === 'preferencePane').length} preference panes. Options read: ${reader.count} in ${reader.ms} ms, ${reader.skipped} files skipped.`,
    '',
    '| Files | Formats |',
    '|---|---|',
    ...Object.entries(formats).map(
      ([key, counts]) =>
        `| ${key} | ${Object.entries(counts)
          .map(([format, n]) => `${format} ${n}`)
          .join(', ')} |`,
    ),
    '',
    `Hand-written panes missing here: ${handWritten.missing.join(', ') || 'none'}.`,
    `Panes the hand-written table doesn't know: ${handWritten.unknown.join(', ') || 'none'}.`,
    '',
    '| Query | Best three |',
    '|---|---|',
    ...reader.queries.map(
      ({ query, top }) =>
        `| ${query.replace(/\|/g, '\\|')} | ${
          top
            .map((row) => `${row.title} (${row.pane})`)
            .join('; ')
            .replace(/\|/g, '\\|') || '**nothing**'
        } |`,
    ),
    '',
  ];
  return lines.join('\n');
}

/** Everything the probe finds on this Mac. */
export async function probe({
  extensions = EXTENSIONS,
  preferencePanes = PREFERENCE_PANES,
} = {}) {
  const plutil = await hasPlutil();
  const read = (file) => readPlistFile(file, { plutil });
  const found = await inventory({ extensions, preferencePanes, read });
  const probed = {
    probe: PROBE_VERSION,
    system: await system(),
    otherExtensions: found.otherExtensions,
    panes: found.panes,
    formats: formatSummary(found.panes),
    handWritten: handWrittenDifferences(found.panes),
    reader: await runReader({ root: extensions }),
  };
  return { ...probed, check: checkProbe(probed) };
}

/** The value after `flag` on the command line, if given. */
const option = (args, flag) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
};

async function main(args) {
  const found = await probe();
  const json = `${JSON.stringify(found, null, 2)}\n`;
  const out = option(args, '--out');
  if (out) await writeFile(out, json);
  else process.stdout.write(json);
  const account = checkMarkdown(found, found.check, option(args, '--image'));
  const summary = option(args, '--summary');
  if (summary)
    await appendFile(summary, `${summaryMarkdown(found)}\n${account}`);
  const failures = option(args, '--check');
  if (failures) await writeFile(failures, account);
  if (found.panes.length === 0) {
    process.stderr.write('No Settings panes were found: run this on a Mac.\n');
    process.exitCode = 1;
  } else if (!found.check.ok) {
    process.stderr.write(
      `Settings search check failed:\n${found.check.failures.join('\n')}\n`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`The probe failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
