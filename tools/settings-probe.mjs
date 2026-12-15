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
// It only reads: the Settings extensions, System Settings' own folder of
// them, the old preference panes, and `sw_vers`, or the same files taken from an installer. The reader's cache
// goes to a temporary folder, deleted after.
// Apple documents none of these files, so each is read as untrusted, and one
// that can't be read is reported and skipped.
//
//   npx tsx tools/settings-probe.mjs [--out probe.json] [--summary notes.md]
//     [--check failures.md] [--image macos-26] [--static folder]
//
// For a macOS GitHub has no image of, the files are taken from Apple's full
// installer first, and the probe reads them with --static:
//
//   npx tsx tools/settings-probe.mjs --find-installer 13 [--github-output f]
//   npx tsx tools/settings-probe.mjs --fetch-installer 13 --to folder
//     [--build 22H730]
import { execFile, spawn } from 'node:child_process';
import {
  appendFile,
  constants,
  mkdir,
  mkdtemp,
  open,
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
  isOnMacos,
  SETTING_KEYWORDS,
  settingWords,
} from '../shared/launcher/settingsKeywords';
import { panesHere, settingItems } from '../shared/launcher/settingsPanes';

/** What this probe's output looks like; raised when its shape changes. */
export const PROBE_VERSION = 3;

/** Where macOS keeps System Settings' panes, the ones System Settings
 *  keeps itself (Siri & Spotlight's on macOS 13), and its older ones. */
export const EXTENSIONS = '/System/Library/ExtensionKit/Extensions';
export const SETTINGS_PLUGINS =
  '/System/Library/PrivateFrameworks/Settings.framework/PlugIns';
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
 *  version has was first listed (13 and 14 from Apple's installers of
 *  13.7.8 and 14.8.9). Fewer than half of these means the reader has
 *  stopped understanding that version's files. */
export const OPTIONS_SEEN = {
  13: 2290,
  14: 2651,
  15: 2950,
  26: 3079,
  27: 3089,
};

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

/** At most `size` bytes from the start of an open file: fewer where it
 *  ends sooner. */
async function readUpTo(handle, size) {
  const bytes = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const { bytesRead } = await handle.read(bytes, read, size - read, read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return bytes.subarray(0, read);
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
  // One open file is checked and read, so the size checked is that of the
  // file read even if another takes its name meanwhile, and no more than
  // that size is read if it grows. Opening without waiting keeps a pipe in
  // its place from holding the probe up: it is then refused as not a file.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ProbeError('not a file');
    if (info.size > MAX_FILE_BYTES) throw new ProbeError('too large');
    bytes = await readUpTo(handle, info.size);
  } finally {
    await handle.close().catch(() => {});
  }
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
 * Every Settings pane under the three folders: the extensions that declare
 * Settings' extension point, in either folder of them, and the old
 * preference panes. Other extensions are only counted.
 */
export async function inventory({
  extensions = EXTENSIONS,
  plugIns = SETTINGS_PLUGINS,
  preferencePanes = PREFERENCE_PANES,
  read,
}) {
  const panes = [];
  let otherExtensions = 0;
  for (const folder of [extensions, plugIns]) {
    for (const name of await entriesOf(folder)) {
      if (!name.endsWith('.appex')) continue;
      const found = await inventoryBundle(
        path.join(folder, name),
        'extension',
        read,
      );
      if (found) panes.push(found);
      else otherExtensions += 1;
    }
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
 * the reader gives the words out, or null where it has none or the Mac's
 * major version, `macos`, is older than the word's `since`. `found` is the
 * panes the reader found.
 */
export function keywordTargets(found, reader, search, macos = null) {
  const here = found.length > 0 ? panesHere(found) : new Set();
  return SETTING_KEYWORDS.map((keyword) => {
    const [target = null] = settingWords(
      here,
      reader.options(),
      [keyword],
      macos,
    ).keys();
    return {
      words: keyword.words,
      ...(keyword.since === undefined ? {} : { since: keyword.since }),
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
 * where each hand-written word goes. `roots` are the folders of extensions
 * it reads. `readPlist` replaces the reader's own (plutil) in tests and off
 * a Mac, and `build` the build it reads from the Mac where the files are
 * another macOS's. `macos` is the major version the files are of, where
 * known.
 *
 * @param {{ roots?: string[], readPlist?: (file: string) => Promise<unknown>,
 *   build?: () => Promise<string>, queries?: string[],
 *   macos?: number | null }} [options]
 */
export async function runReader({
  roots = [EXTENSIONS, SETTINGS_PLUGINS],
  readPlist,
  build,
  queries = PROBE_QUERIES,
  macos = null,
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
      roots,
      ...(readPlist ? { readPlist } : {}),
      ...(build ? { build } : {}),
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
    const keywords = keywordTargets(found, reader, search, macos);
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

/** Text from the Mac's files, made safe to write into a Markdown table
 *  cell: no pipes to break the table, with backslashes escaped first, so
 *  that one in the text can't undo a pipe's escape or be lost. */
const cellText = (value) =>
  String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

/** Text from the Mac's files, made safe to write as a code span in a line
 *  of Markdown, never in a table: no backticks to end it, and no line
 *  breaks. Nothing is escaped, as a code span shows a backslash as it is:
 *  outside a table, a pipe escaped there would show with its backslash. */
const quoteText = (value) => `\`${String(value).replace(/[`\r\n]+/g, ' ')}\``;

/**
 * Whether what the probe found would keep Settings search working on this
 * Mac. Each failure is a line a person reads: a probe query with no row in
 * its best three that is in a pane this Mac has (a query listed in
 * QUERY_SINCE isn't asked of an older version), a hand-written word that
 * goes to nothing here (unless it is for something that came after this
 * version) or whose row isn't listed when it is searched for, and fewer
 * options than the floor. The panes this Mac has are those of its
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
  for (const { words, since, target, listed } of found.reader.keywords) {
    const absent = !isOnMacos({ words, targets: [], since }, major);
    if (target === null && absent) continue;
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
    found.static ? 'read from Apple’s installer' : null,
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
// An older macOS, read from Apple's installer.
//
// GitHub has no image of macOS 13 or 14 any more, so their Settings files
// are taken from Apple's own full installer, the one System Settings'
// software update fetches, found in Apple's software update catalog. The
// installer is never installed, and not even downloaded whole (it is 12 GB
// or more): only the parts that lead to the files are read, by range.
//
// The installer is a xar archive holding a disk image, whose volume holds
// a zip, whose pieces hold the system, as Apple Archives cut into pbzx
// chunks of xz. Each step is read as untrusted: sizes are bounded, a form
// not known is refused rather than guessed at, and only the files the
// probe reads are written, each where its own checked path says.

/** Apple's software update catalog, which lists the full installers. */
export const INSTALLER_CATALOG =
  'https://swscan.apple.com/content/catalogs/others/index-15-14-13-12-10.16-10.15-10.14-10.13-10.12-10.11-10.10-10.9-mountainlion-lion-snowleopard-leopard.merged-1.sucatalog.gz';

/** The hosts the installer and what describes it are read from: Apple's. */
const APPLE_HOSTS = ['swscan.apple.com', 'swdist.apple.com', 'swcdn.apple.com'];

/** How files are taken from the installer; raised when what is taken, or
 *  how, changes, so that a tree cached by an older way is read again. 2:
 *  System Settings' own folder of panes is taken too. */
export const STATIC_VERSION = 2;

/** The most read in one piece, and the most any file read whole may be. */
const MAX_READ_BYTES = 64 * 1024 * 1024;

/** How many times a range is asked for before giving up. */
const RANGE_TRIES = 4;

/** How much of a payload piece is read at a time. */
const PIECE_BLOCK = 32 * 1024 * 1024;

/** How many payload pieces are read at once. */
const PIECES_AT_ONCE = 3;

/** The most written from one installer: many times what the probe reads. */
const MAX_WRITTEN_BYTES = 1024 * 1024 * 1024;

/** An https URL on one of Apple's hosts, or null. */
export function appleUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && APPLE_HOSTS.includes(url.hostname)
      ? url
      : null;
  } catch {
    return null;
  }
}

/**
 * The full installers a catalog lists: each one's product, its package's
 * URL and the URL of its English description, which gives its version.
 * The catalog is several megabytes, so its URLs are taken from its text
 * rather than by reading it whole as a list: a product's files all sit in
 * one folder, named by the product.
 */
export function catalogInstallers(text) {
  const urls = [
    ...String(text).matchAll(/<string>(https:\/\/[^<\s]+)<\/string>/g),
  ]
    .map((match) => appleUrl(match[1]))
    .filter(Boolean);
  const folderOf = (url) =>
    url.pathname.slice(0, url.pathname.lastIndexOf('/'));
  const dists = new Map();
  for (const url of urls) {
    if (url.pathname.endsWith('.English.dist')) dists.set(folderOf(url), url);
  }
  const found = [];
  for (const url of urls) {
    if (!url.pathname.endsWith('/InstallAssistant.pkg')) continue;
    const folder = folderOf(url);
    const dist = dists.get(folder);
    const product = /\/([0-9]{3}-[0-9]{5})-[^/]*\/[^/]+$/.exec(folder)?.[1];
    if (!dist || !product) continue;
    found.push({ product, url: url.href, dist: dist.href });
  }
  return found;
}

/** The version and build an installer's description gives; null where it
 *  gives none that looks right. */
export function parseDist(text) {
  const value = (key) =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]{1,32})</string>`).exec(
      String(text),
    )?.[1];
  const version = value('VERSION');
  const build = value('BUILD');
  if (!version || !/^\d+(?:\.\d+){0,3}$/.test(version)) return null;
  if (!build || !/^[0-9A-Za-z]{3,16}$/.test(build)) return null;
  return { version, build };
}

/** Compares two versions, "13.7.8" and "13.10", part by part. */
export function compareVersions(a, b) {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The newest installer of a major version, among those with their version
 * read. Where one version has several builds, the shortest is the one for
 * every Mac (a longer one is for Macs newer than the release).
 */
export function pickInstaller(installers, major) {
  const mine = installers.filter((each) => majorOf(each.version) === major);
  mine.sort(
    (a, b) =>
      compareVersions(b.version, a.version) ||
      a.build.length - b.build.length ||
      (a.build < b.build ? 1 : a.build > b.build ? -1 : 0),
  );
  return mine[0] ?? null;
}

/** What the files taken from an installer are cached under: the major
 *  version, its build, and how they were taken. */
export function staticCacheKey({ major, build }) {
  if (!Number.isInteger(major) || major < 10 || major > 99) {
    throw new ProbeError('a major version that isn’t one');
  }
  if (!/^[0-9A-Za-z]{3,16}$/.test(String(build))) {
    throw new ProbeError('a build that isn’t one');
  }
  return `settings-static-${major}-${build}-v${STATIC_VERSION}`;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads ranges of one file on Apple's servers. Each answer must be the
 * range asked for, of the length asked for; one that isn't is asked for
 * again, a few times, then refused.
 */
export function rangeSource(href, { fetchImpl = fetch, pause = wait } = {}) {
  if (!appleUrl(href)) throw new ProbeError('not one of Apple’s URLs');
  return async (offset, length) => {
    if (length === 0) return Buffer.alloc(0);
    if (!(length > 0 && length <= MAX_READ_BYTES && offset >= 0)) {
      throw new ProbeError('a range out of bounds');
    }
    let last = null;
    for (let tries = 0; tries < RANGE_TRIES; tries += 1) {
      if (tries > 0) await pause(1000 * 2 ** tries);
      try {
        const response = await fetchImpl(href, {
          headers: { Range: `bytes=${offset}-${offset + length - 1}` },
          redirect: 'error',
        });
        const range = response.headers.get('content-range') ?? '';
        if (
          response.status !== 206 ||
          !range.startsWith(`bytes ${offset}-${offset + length - 1}/`)
        ) {
          await response.body?.cancel();
          last = new ProbeError(`a range answered with ${response.status}`);
          continue;
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length === length) return bytes;
        last = new ProbeError('a range cut short');
      } catch (error) {
        last = error;
      }
    }
    throw last instanceof ProbeError
      ? last
      : new ProbeError('a range could not be read');
  };
}

/** A whole small file from Apple's servers, as text, gunzipped if it is
 *  gzip: fetch may have unpacked it already, as it does where the server
 *  says the gzip is only how it was sent. */
async function fetchText(href, fetchImpl) {
  if (!appleUrl(href)) throw new ProbeError('not one of Apple’s URLs');
  const response = await fetchImpl(href, { redirect: 'error' });
  if (!response.ok) throw new ProbeError(`answered with ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_READ_BYTES) throw new ProbeError('too large');
  const { gunzipSync } = await import('node:zlib');
  return (
    bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes, { maxOutputLength: MAX_READ_BYTES })
      : bytes
  ).toString('utf8');
}

/**
 * The newest full installer Apple lists for a major version, with its
 * version, build and cache key; null where there is none.
 */
export async function findInstaller(major, { fetchImpl = fetch } = {}) {
  const listed = catalogInstallers(
    await fetchText(INSTALLER_CATALOG, fetchImpl),
  );
  const read = [];
  for (const each of listed) {
    // Only the description says which version a product is.
    const found = parseDist(
      await fetchText(each.dist, fetchImpl).catch(() => ''),
    );
    if (found) read.push({ ...each, ...found });
  }
  const chosen = pickInstaller(read, major);
  return chosen
    ? { major, ...chosen, key: staticCacheKey({ major, build: chosen.build }) }
    : null;
}

// The installer package: a xar archive.

/**
 * Where a file sits in a xar archive: its data's offset from the start of
 * the archive and its length. `head` is at least the archive's header and
 * table of contents. Only a file stored as it is can be read by range, so
 * one stored compressed is refused.
 */
export function xarFile(head, name, inflate) {
  const buffer = Buffer.from(head);
  if (buffer.length < 28 || buffer.toString('latin1', 0, 4) !== 'xar!') {
    throw new ProbeError('not a xar archive');
  }
  const headerSize = buffer.readUInt16BE(4);
  const tocLength = Number(buffer.readBigUInt64BE(8));
  if (headerSize < 28 || tocLength > MAX_READ_BYTES) {
    throw new ProbeError('a xar archive with a broken header');
  }
  if (buffer.length < headerSize + tocLength) {
    return { need: headerSize + tocLength };
  }
  const toc = inflate(
    buffer.subarray(headerSize, headerSize + tocLength),
  ).toString('utf8');
  const heap = headerSize + tocLength;
  // Each file's own name and data, leaving out its extended attributes,
  // which have names and offsets of their own.
  for (const part of toc.split(/<file\b/).slice(1)) {
    const own = part.replace(/<ea\b[\s\S]*?<\/ea>/g, '');
    const fileName = /<name>([^<]*)<\/name>/.exec(own)?.[1];
    if (fileName !== name) continue;
    const data = /<data>([\s\S]*?)<\/data>/.exec(own)?.[1] ?? '';
    const number = (key) => {
      const found = new RegExp(`<${key}>(\\d{1,15})</${key}>`).exec(data);
      return found ? Number(found[1]) : null;
    };
    const offset = number('offset');
    const length = number('length');
    const size = number('size');
    const encoding = /<encoding style="([^"]*)"/.exec(data)?.[1];
    if (offset === null || length === null || length !== size) {
      throw new ProbeError(`${name} isn’t stored as it is`);
    }
    if (encoding !== 'application/octet-stream') {
      throw new ProbeError(`${name} is stored compressed`);
    }
    return { offset: heap + offset, length };
  }
  throw new ProbeError(`no ${name} in the installer`);
}

// The disk image: a UDIF image whose blocks are stored as they are.

/** Where a UDIF image's block list is, from its last 512 bytes. */
export function udifTrailer(tail) {
  const buffer = Buffer.from(tail);
  if (buffer.length !== 512 || buffer.toString('latin1', 0, 4) !== 'koly') {
    throw new ProbeError('not a disk image');
  }
  const dataOffset = Number(buffer.readBigUInt64BE(24));
  const xmlOffset = Number(buffer.readBigUInt64BE(216));
  const xmlLength = Number(buffer.readBigUInt64BE(224));
  if (xmlLength < 1 || xmlLength > 16 * 1024 * 1024) {
    throw new ProbeError('a disk image with a broken trailer');
  }
  return { dataOffset, xmlOffset, xmlLength };
}

/** UDIF block kinds: stored, zeros, nothing there, a comment, the end. */
const BLOCK_STORED = 0x1;
const BLOCK_ZERO = 0x0;
const BLOCK_FREE = 0x2;
const BLOCK_COMMENT = 0x7ffffffe;
const BLOCK_END = 0xffffffff;

/**
 * The partitions of a UDIF image, from its block list: each one's name,
 * where it starts on the disk, and its runs, each a stretch of the disk
 * stored at `at` in the image, or zeros (`at` null). An image whose blocks
 * are compressed can't be read by range, so it is refused.
 */
export function udifPartitions(xml) {
  const list = parsePlist(String(xml));
  const blkx =
    isDict(list) && isDict(list['resource-fork'])
      ? list['resource-fork'].blkx
      : null;
  if (!Array.isArray(blkx)) throw new ProbeError('a disk image with no blocks');
  return blkx.map((entry) => {
    const data = Buffer.from(
      String(isDict(entry) ? entry.Data : '').replace(/\s/g, ''),
      'base64',
    );
    if (data.length < 204 || data.toString('latin1', 0, 4) !== 'mish') {
      throw new ProbeError('a disk image with a broken block list');
    }
    const first = Number(data.readBigUInt64BE(8));
    const count = data.readUInt32BE(200);
    if (data.length < 204 + count * 40) {
      throw new ProbeError('a disk image with a broken block list');
    }
    const runs = [];
    for (let index = 0; index < count; index += 1) {
      const at = 204 + index * 40;
      const kind = data.readUInt32BE(at);
      const sector = Number(data.readBigUInt64BE(at + 8));
      const sectors = Number(data.readBigUInt64BE(at + 16));
      const offset = Number(data.readBigUInt64BE(at + 24));
      if (kind === BLOCK_END || kind === BLOCK_COMMENT || sectors === 0) {
        continue;
      }
      if (kind !== BLOCK_STORED && kind !== BLOCK_ZERO && kind !== BLOCK_FREE) {
        throw new ProbeError('a disk image with compressed blocks');
      }
      runs.push({
        start: (first + sector) * 512,
        length: sectors * 512,
        at: kind === BLOCK_STORED ? offset : null,
      });
    }
    return {
      name: String(isDict(entry) ? (entry.Name ?? '') : ''),
      start: first * 512,
      runs,
    };
  });
}

/**
 * Reads the disk inside an image: `read` reads the image, and `runs` are
 * every partition's runs. What no run covers reads as zeros.
 */
export function diskReader(read, runs) {
  const sorted = [...runs].sort((a, b) => a.start - b.start);
  return async (offset, length) => {
    const parts = [];
    let at = offset;
    const end = offset + length;
    while (at < end) {
      const run = sorted.find(
        (each) => each.start <= at && at < each.start + each.length,
      );
      if (!run) {
        const next = sorted.find((each) => each.start > at);
        const gap = Math.min(end, next ? next.start : end) - at;
        parts.push(Buffer.alloc(gap));
        at += gap;
        continue;
      }
      const take = Math.min(end, run.start + run.length) - at;
      parts.push(
        run.at === null
          ? Buffer.alloc(take)
          : await read(run.at + (at - run.start), take),
      );
      at += take;
    }
    return Buffer.concat(parts);
  };
}

/** Reads from `start` of another reader: a partition of a disk. */
const within = (read, start) => (offset, length) =>
  read(start + offset, length);

/** Reads a stretch of `length` bytes made of `extents` of whole blocks. */
const extentReader =
  (read, extents, blockSize, length) => async (offset, size) => {
    if (offset + size > length)
      throw new ProbeError('a read past a file’s end');
    const parts = [];
    let at = offset;
    let base = 0;
    for (const { block, count } of extents) {
      const bytes = count * blockSize;
      if (size > 0 && at < base + bytes) {
        const take = Math.min(size, base + bytes - at);
        parts.push(await read(block * blockSize + (at - base), take));
        at += take;
        size -= take;
      }
      base += bytes;
    }
    if (size > 0) throw new ProbeError('a file longer than its blocks');
    return Buffer.concat(parts);
  };

// The volume: HFS+.

/** A fork's length and its first eight extents, as HFS+ keeps them. */
function hfsFork(buffer, at) {
  const length = Number(buffer.readBigUInt64BE(at));
  const extents = [];
  for (let index = 0; index < 8; index += 1) {
    const block = buffer.readUInt32BE(at + 16 + index * 8);
    const count = buffer.readUInt32BE(at + 20 + index * 8);
    if (count > 0) extents.push({ block, count });
  }
  return { length, extents };
}

/** An HFS+ volume's block size and catalog file, from its header. */
export function hfsVolume(header) {
  const buffer = Buffer.from(header);
  const signature = buffer.toString('latin1', 0, 2);
  if (buffer.length < 512 || (signature !== 'H+' && signature !== 'HX')) {
    throw new ProbeError('not an HFS+ volume');
  }
  const blockSize = buffer.readUInt32BE(40);
  if (blockSize < 512 || blockSize > 65536 || blockSize & (blockSize - 1)) {
    throw new ProbeError('an HFS+ volume with a broken header');
  }
  return { blockSize, catalog: hfsFork(buffer, 272) };
}

/** Whether a fork's eight extents hold all of it: more are kept elsewhere,
 *  which this reader doesn't follow. */
const wholeFork = ({ length, extents }, blockSize) =>
  extents.reduce((sum, { count }) => sum + count * blockSize, 0) >= length;

/**
 * Every file in an HFS+ catalog, with its path and data fork, from the
 * catalog file's bytes: its leaf nodes are walked in order from the first.
 */
export function hfsFiles(catalog) {
  const buffer = Buffer.from(catalog);
  if (buffer.length < 512) throw new ProbeError('a catalog cut short');
  const nodeSize = buffer.readUInt16BE(14 + 18);
  if (nodeSize < 512 || nodeSize > 32768 || nodeSize & (nodeSize - 1)) {
    throw new ProbeError('a catalog with a broken header');
  }
  const nodes = Math.floor(buffer.length / nodeSize);
  const folders = new Map();
  const files = [];
  const seen = new Set();
  let node = buffer.readUInt32BE(14 + 10);
  while (node !== 0) {
    if (node >= nodes || seen.has(node)) {
      throw new ProbeError('a catalog that loops');
    }
    seen.add(node);
    const base = node * nodeSize;
    const next = buffer.readUInt32BE(base);
    const count = buffer.readUInt16BE(base + 10);
    if (buffer.readInt8(base + 8) !== -1 || count * 2 + 14 > nodeSize) {
      throw new ProbeError('a catalog with a broken leaf');
    }
    for (let index = 0; index < count; index += 1) {
      const at = base + buffer.readUInt16BE(base + nodeSize - 2 * (index + 1));
      if (at < base + 14 || at + 8 > base + nodeSize) {
        throw new ProbeError('a catalog with a broken record');
      }
      const keyLength = buffer.readUInt16BE(at);
      const parent = buffer.readUInt32BE(at + 2);
      const nameLength = buffer.readUInt16BE(at + 6);
      const record = at + 2 + keyLength;
      if (nameLength * 2 + 6 > keyLength || record + 12 > base + nodeSize) {
        throw new ProbeError('a catalog with a broken record');
      }
      const name = Buffer.from(buffer.subarray(at + 8, at + 8 + nameLength * 2))
        .swap16()
        .toString('utf16le');
      const kind = buffer.readUInt16BE(record);
      if (kind === 1) {
        folders.set(buffer.readUInt32BE(record + 8), { parent, name });
      } else if (kind === 2) {
        if (record + 248 > base + nodeSize) {
          throw new ProbeError('a catalog with a broken record');
        }
        files.push({ parent, name, data: hfsFork(buffer, record + 88) });
      }
    }
    node = next;
  }
  const pathOf = (id) => {
    const parts = [];
    for (let at = id, depth = 0; folders.has(at) && at !== 1; depth += 1) {
      if (depth > 256) throw new ProbeError('a catalog that loops');
      const { parent, name } = folders.get(at);
      parts.unshift(name);
      at = parent;
    }
    return parts;
  };
  return files.map(({ parent, name, data }) => ({
    path: [...pathOf(parent), name].join('/'),
    data,
  }));
}

// The zip in the volume.

/** A zip's central directory, from the end of the zip. `tail` is its last
 *  bytes and `length` its whole length. */
export function zipDirectory(tail, length) {
  const buffer = Buffer.from(tail);
  const end = buffer.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new ProbeError('not a zip');
  let offset = buffer.readUInt32LE(end + 16);
  let size = buffer.readUInt32LE(end + 12);
  const locator = end - 20;
  if (
    locator >= 0 &&
    buffer.toString('latin1', locator, locator + 4) === 'PK\x06\x07'
  ) {
    const at =
      Number(buffer.readBigUInt64LE(locator + 8)) - (length - buffer.length);
    if (at < 0 || buffer.toString('latin1', at, at + 4) !== 'PK\x06\x06') {
      throw new ProbeError('a zip with a broken end');
    }
    size = Number(buffer.readBigUInt64LE(at + 40));
    offset = Number(buffer.readBigUInt64LE(at + 48));
  }
  if (size > MAX_READ_BYTES || offset + size > length) {
    throw new ProbeError('a zip with a broken end');
  }
  return { offset, size };
}

/** The entries in a zip's central directory: name, method, sizes and
 *  where each one's local header is. */
export function zipEntries(directory) {
  const buffer = Buffer.from(directory);
  const entries = [];
  let at = 0;
  while (at + 46 <= buffer.length) {
    if (buffer.toString('latin1', at, at + 4) !== 'PK\x01\x02') break;
    const method = buffer.readUInt16LE(at + 10);
    let packed = buffer.readUInt32LE(at + 20);
    let size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    let local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const extra = buffer.subarray(
      at + 46 + nameLength,
      at + 46 + nameLength + extraLength,
    );
    for (let e = 0; e + 4 <= extra.length;) {
      const id = extra.readUInt16LE(e);
      const fieldLength = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let field = e + 4;
        const take = () => {
          if (field + 8 > e + 4 + fieldLength) {
            throw new ProbeError('a zip with a broken entry');
          }
          const value = Number(extra.readBigUInt64LE(field));
          field += 8;
          return value;
        };
        if (size === 0xffffffff) size = take();
        if (packed === 0xffffffff) packed = take();
        if (local === 0xffffffff) local = take();
      }
      e += 4 + fieldLength;
    }
    entries.push({ name, method, packed, size, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// The payload: pbzx chunks of xz, holding an Apple Archive.

/** Decompresses one xz stream with the `xz` program. */
export function unxz(bytes, expected) {
  return new Promise((resolve, reject) => {
    const child = spawn('xz', ['-dc'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const parts = [];
    let length = 0;
    child.stdout.on('data', (part) => {
      length += part.length;
      if (length > expected) child.kill();
      else parts.push(part);
    });
    child.on('error', () => reject(new ProbeError('xz isn’t here')));
    child.on('close', (code) => {
      if (code === 0 && length === expected) resolve(Buffer.concat(parts));
      else reject(new ProbeError('an xz chunk that doesn’t decompress'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
}

/** Bytes as they come, taken in the sizes asked for. */
class Bytes {
  constructor(source) {
    this.source =
      Symbol.asyncIterator in source
        ? source[Symbol.asyncIterator]()
        : source[Symbol.iterator]();
    this.parts = [];
    this.length = 0;
  }

  /** Waits for `count` bytes; false where the source ends first. */
  async fill(count) {
    while (this.length < count) {
      const { value, done } = await this.source.next();
      if (done) return false;
      if (value.length > 0) {
        this.parts.push(value);
        this.length += value.length;
      }
    }
    return true;
  }

  /** The next `count` bytes, or null where the source ends first. */
  async take(count) {
    if (!(await this.fill(count))) return null;
    const all =
      this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    const taken = all.subarray(0, count);
    const rest = all.subarray(count);
    this.parts = rest.length > 0 ? [rest] : [];
    this.length = rest.length;
    return taken;
  }

  /** Passes over `count` bytes without keeping them. */
  async skip(count) {
    let left = count;
    while (left > 0) {
      if (this.length === 0 && !(await this.fill(1))) {
        throw new ProbeError('an archive cut short');
      }
      const part = this.parts[0];
      if (part.length <= left) {
        this.parts.shift();
        this.length -= part.length;
        left -= part.length;
      } else {
        this.parts[0] = part.subarray(left);
        this.length -= left;
        left = 0;
      }
    }
  }
}

/** What a pbzx stream holds, chunk by chunk. A chunk is stored as it is
 *  where compressing it saved nothing, else as xz. */
export async function* pbzxChunks(source, decompress = unxz) {
  const bytes = new Bytes(source);
  const head = await bytes.take(12);
  if (head === null || head.toString('latin1', 0, 4) !== 'pbzx') {
    throw new ProbeError('not a pbzx stream');
  }
  for (;;) {
    const sizes = await bytes.take(16);
    if (sizes === null) return;
    const size = Number(sizes.readBigUInt64BE(0));
    const packed = Number(sizes.readBigUInt64BE(8));
    if (size > MAX_READ_BYTES || packed > size || packed === 0) {
      throw new ProbeError('a pbzx stream with a broken chunk');
    }
    const chunk = await bytes.take(packed);
    if (chunk === null) throw new ProbeError('a pbzx stream cut short');
    if (packed === size) yield chunk;
    else if (chunk.toString('latin1', 0, 6) === '\xfd7zXZ\x00') {
      yield await decompress(chunk, size);
    } else throw new ProbeError('a pbzx chunk of an unknown kind');
  }
}

/** The sizes of an Apple Archive field's value, by its type; blobs give
 *  the size of their length, as their bytes come after the header. */
const FIELD_SIZES = {
  '*': 0,
  1: 1,
  2: 2,
  4: 4,
  8: 8,
  F: 4,
  G: 20,
  H: 32,
  I: 48,
  J: 64,
  S: 8,
  T: 12,
};
const BLOB_SIZES = { A: 2, B: 4, C: 8 };

/**
 * One Apple Archive header: the entry's type, path and the blobs after it
 * (data, extended attributes and the rest), in their order. Throws a
 * ProbeError for a header it can't read.
 */
export function yaaHeader(header) {
  const buffer = Buffer.from(header);
  const entry = { type: null, path: null, blobs: [] };
  let at = 6;
  while (at < buffer.length) {
    if (at + 4 > buffer.length) throw new ProbeError('a broken archive header');
    const key = buffer.toString('latin1', at, at + 3);
    const type = String.fromCharCode(buffer[at + 3]);
    at += 4;
    if (type === 'P') {
      const length = buffer.readUInt16LE(at);
      if (at + 2 + length > buffer.length) {
        throw new ProbeError('a broken archive header');
      }
      const value = buffer.toString('utf8', at + 2, at + 2 + length);
      if (key === 'PAT') entry.path = value;
      at += 2 + length;
    } else if (type in BLOB_SIZES) {
      const size = BLOB_SIZES[type];
      if (at + size > buffer.length)
        throw new ProbeError('a broken archive header');
      const length =
        size === 2
          ? buffer.readUInt16LE(at)
          : size === 4
            ? buffer.readUInt32LE(at)
            : Number(buffer.readBigUInt64LE(at));
      entry.blobs.push({ key, length });
      at += size;
    } else if (type in FIELD_SIZES) {
      if (at + FIELD_SIZES[type] > buffer.length) {
        throw new ProbeError('a broken archive header');
      }
      if (key === 'TYP' && type === '1')
        entry.type = String.fromCharCode(buffer[at]);
      at += FIELD_SIZES[type];
    } else {
      throw new ProbeError('an archive field of an unknown type');
    }
  }
  return entry;
}

/** The bundles whose files the probe reads, under the system's root. */
const BUNDLE =
  '(?:System/Library/ExtensionKit/Extensions/[^/]+\\.appex|System/Library/PrivateFrameworks/Settings\\.framework/PlugIns/[^/]+\\.appex|System/Library/PreferencePanes/[^/]+\\.prefPane)/Contents';
const STRINGS_FILE = '[^/]+\\.(?:loctable|searchTerms|strings|stringsdict)';
const WANTED_FILES = new RegExp(
  `^(?:System/Library/CoreServices/SystemVersion\\.plist|${BUNDLE}/Info\\.plist|${BUNDLE}/Resources/${STRINGS_FILE}|${BUNDLE}/Resources/(?:${LISTED_FOLDERS.join('|')})\\.lproj/${STRINGS_FILE}|${BUNDLE}/Resources/[^/]+\\.lproj/[^/]+\\.searchTerms)$`,
);
const WANTED_FOLDERS = new RegExp(
  `^${BUNDLE}(?:/Resources(?:/[^/]+\\.lproj)?)?$`,
);

/** A path in an archive, as a safe relative path: no empty, `.` or `..`
 *  part, nothing absolute, no control character. Null where it isn't. */
export function safeArchivePath(value) {
  const text = String(value ?? '').replace(/^\.\//, '');
  const control = [...text].some((char) => char.charCodeAt(0) < 0x20);
  if (!text || text.startsWith('/') || control) return null;
  const parts = text.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return null;
  }
  return parts.join('/');
}

/** Whether the probe reads a file at this path in the system: what
 *  becomes of a file in the archive. */
export const wantedFile = (relative) => WANTED_FILES.test(relative);

/** Whether a folder at this path is made, so that the panes and their
 *  languages are counted as on the Mac, though few of their files are. */
export const wantedFolder = (relative) => WANTED_FOLDERS.test(relative);

/**
 * The files the probe reads that the archive leaves out because they are
 * the same as another file, by that other file's path. Apple's list of
 * them names a file kept in the archive on a line starting `=`, and the
 * files the same as it on the `+` lines after it.
 */
export function linkedCopies(text) {
  const copies = new Map();
  let kept = null;
  for (const line of String(text).split('\n')) {
    const place = safeArchivePath(line.slice(1));
    if (line.startsWith('=')) kept = place;
    else if (line.startsWith('+') && kept !== null && place !== null) {
      if (!wantedFile(place)) continue;
      if (!copies.has(kept)) copies.set(kept, []);
      copies.get(kept).push(place);
    }
  }
  return copies;
}

/**
 * Writes what the probe reads from an Apple Archive into `to`: the files
 * `wantedFile` names, the copies `copies` gives of other files, and the
 * folders `wantedFolder` names. Every other entry is passed over. Gives
 * counts of what was written and of wanted entries that weren't files
 * (symbolic links), which aren't followed.
 */
export async function extractArchive(
  source,
  to,
  budget = { left: MAX_WRITTEN_BYTES },
  copies = new Map(),
) {
  const bytes = new Bytes(source);
  const counts = { entries: 0, files: 0, folders: 0, links: 0 };
  for (;;) {
    const start = await bytes.take(6);
    if (start === null) return counts;
    const magic = start.toString('latin1', 0, 4);
    if (magic !== 'YAA1' && magic !== 'AA01') {
      throw new ProbeError('not an Apple Archive');
    }
    const size = start.readUInt16LE(4);
    if (size < 6) throw new ProbeError('a broken archive header');
    const rest = await bytes.take(size - 6);
    if (rest === null) throw new ProbeError('an archive cut short');
    const entry = yaaHeader(Buffer.concat([start, rest]));
    counts.entries += 1;
    const relative = safeArchivePath(entry.path);
    const places =
      entry.type === 'F' && relative !== null
        ? [
            ...(wantedFile(relative) ? [relative] : []),
            ...(copies.get(relative) ?? []),
          ]
        : [];
    for (const blob of entry.blobs) {
      if (blob.key !== 'DAT' || places.length === 0) {
        await bytes.skip(blob.length);
        continue;
      }
      const cost = blob.length * places.length;
      if (blob.length > MAX_READ_BYTES || cost > budget.left) {
        throw new ProbeError('more to write than was expected');
      }
      budget.left -= cost;
      const data = await bytes.take(blob.length);
      if (data === null) throw new ProbeError('an archive cut short');
      for (const place of places) {
        const file = path.join(to, place);
        await mkdir(path.dirname(file), { recursive: true });
        // Never over a file already there, nor through a link.
        await writeFile(file, data, { flag: 'wx' });
        counts.files += 1;
      }
    }
    if (relative === null) continue;
    if (entry.type === 'D' && wantedFolder(relative)) {
      await mkdir(path.join(to, relative), { recursive: true });
      counts.folders += 1;
    } else if (
      entry.type !== 'F' &&
      entry.type !== 'D' &&
      wantedFile(relative)
    ) {
      counts.links += 1;
    }
  }
}

/** A stretch of `length` bytes read `PIECE_BLOCK` at a time. */
async function* blocks(read, offset, length) {
  for (let at = 0; at < length; at += PIECE_BLOCK) {
    yield await read(offset + at, Math.min(PIECE_BLOCK, length - at));
  }
}

/**
 * Takes the files the probe reads out of a macOS installer, by range, into
 * `to`, which must be empty or not there. Writes `static.json` beside them
 * with what was read. `log` is told each step.
 *
 * @param {{ url: string, product: string, version: string, build: string }} found
 * @param {string} to
 * @param {{ fetchImpl?: typeof fetch,
 *   decompress?: (bytes: Buffer, size: number) => Promise<Buffer>,
 *   log?: (line: string) => void,
 *   pause?: (ms: number) => Promise<void> }} [options]
 */
export async function fetchInstaller(
  found,
  to,
  { fetchImpl = fetch, decompress = unxz, log = () => {}, pause = wait } = {},
) {
  const { inflateSync, createInflateRaw } = await import('node:zlib');
  const { Readable } = await import('node:stream');
  await mkdir(to, { recursive: true });
  if ((await readdir(to)).length > 0) {
    throw new ProbeError('the folder to write into isn’t empty');
  }
  const read = rangeSource(found.url, { fetchImpl, pause });

  log(`Reading the installer for macOS ${found.version} (${found.build}).`);
  // The header says how long the table of contents after it is.
  const unpack = (bytes) =>
    inflateSync(bytes, { maxOutputLength: MAX_READ_BYTES });
  const { need } = xarFile(await read(0, 28), 'SharedSupport.dmg', unpack);
  const dmg = xarFile(await read(0, need), 'SharedSupport.dmg', unpack);
  const image = within(read, dmg.offset);
  const trailer = udifTrailer(await image(dmg.length - 512, 512));
  const partitions = udifPartitions(
    (await image(trailer.xmlOffset, trailer.xmlLength)).toString('utf8'),
  );
  const disk = diskReader(
    within(image, trailer.dataOffset),
    partitions.flatMap((each) => each.runs),
  );
  const volumes = partitions.filter((each) => /Apple_HFS/.test(each.name));
  if (volumes.length !== 1) {
    throw new ProbeError('no single HFS+ volume in the installer’s image');
  }
  const volume = within(disk, volumes[0].start);
  const { blockSize, catalog } = hfsVolume(await volume(1024, 512));
  if (!wholeFork(catalog, blockSize) || catalog.length > MAX_READ_BYTES) {
    throw new ProbeError('a catalog this reader can’t follow');
  }
  const files = hfsFiles(
    await extentReader(
      volume,
      catalog.extents,
      blockSize,
      catalog.length,
    )(0, catalog.length),
  );
  const zips = files
    .filter(({ path: place }) =>
      /\/com_apple_MobileAsset_MacSoftwareUpdate\/[0-9a-f]{40}\.zip$/.test(
        place,
      ),
    )
    .sort((a, b) => b.data.length - a.data.length);
  if (zips.length === 0 || !wholeFork(zips[0].data, blockSize)) {
    throw new ProbeError('no update archive in the installer');
  }
  const zipLength = zips[0].data.length;
  const zip = extentReader(volume, zips[0].data.extents, blockSize, zipLength);
  const tailLength = Math.min(zipLength, 128 * 1024);
  const directory = zipDirectory(
    await zip(zipLength - tailLength, tailLength),
    zipLength,
  );
  const entries = zipEntries(await zip(directory.offset, directory.size));
  const pieces = entries
    .filter(({ name }) => /^AssetData\/payloadv2\/payload\.\d{3}$/.test(name))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  if (pieces.length === 0) throw new ProbeError('no system in the installer');
  log(`${pieces.length} pieces of the system to read.`);

  /** One entry's bytes as they come, inflated if they are deflated. */
  const entryStream = async (entry) => {
    const local = await zip(entry.local, 30);
    if (local.toString('latin1', 0, 4) !== 'PK\x03\x04') {
      throw new ProbeError('a zip with a broken entry');
    }
    const start =
      entry.local + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const raw = blocks(zip, start, entry.packed);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return Readable.from(raw).pipe(createInflateRaw());
    throw new ProbeError('a zip entry compressed in an unknown way');
  };

  // The files left out as the same as others, read before the pieces so
  // that each piece's copy of them is written where they belong.
  const linkList = entries.find(
    ({ name }) => name === 'AssetData/payloadv2/links.txt',
  );
  let copies = new Map();
  if (linkList) {
    if (linkList.packed > MAX_READ_BYTES || linkList.size > MAX_READ_BYTES) {
      throw new ProbeError('a list of links too large');
    }
    const parts = [];
    let length = 0;
    for await (const part of await entryStream(linkList)) {
      length += part.length;
      if (length > MAX_READ_BYTES)
        throw new ProbeError('a list of links too large');
      parts.push(part);
    }
    copies = linkedCopies(Buffer.concat(parts).toString('utf8'));
    log(`${[...copies.values()].flat().length} files to copy from others.`);
  }

  const budget = { left: MAX_WRITTEN_BYTES };
  const totals = { entries: 0, files: 0, folders: 0, links: 0 };
  let next = 0;
  // Once a piece fails, no other is started: the whole read has failed.
  let failed = false;
  const worker = async () => {
    while (next < pieces.length && !failed) {
      const piece = pieces[next];
      next += 1;
      try {
        const counts = await extractArchive(
          pbzxChunks(await entryStream(piece), decompress),
          to,
          budget,
          copies,
        );
        for (const key of Object.keys(totals)) totals[key] += counts[key];
        log(
          `${piece.name.slice(piece.name.lastIndexOf('/') + 1)}: ${counts.files} files.`,
        );
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: PIECES_AT_ONCE }, worker));
  const taken = {
    product: found.product,
    version: found.version,
    build: found.build,
    staticVersion: STATIC_VERSION,
    ...totals,
  };
  await writeFile(
    path.join(to, 'static.json'),
    `${JSON.stringify(taken, null, 2)}\n`,
  );
  return taken;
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
    ...(probe.static ? [STATIC_NOTE(probe.static), ''] : []),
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
        `| ${cellText(query)} | ${
          cellText(top.map((row) => `${row.title} (${row.pane})`).join('; ')) ||
          '**nothing**'
        } |`,
    ),
    '',
  ];
  return lines.join('\n');
}

/** What a summary says of a probe of files taken from an installer. */
const STATIC_NOTE = (taken) =>
  `Read from Apple’s full installer (product ${taken.product ?? 'unknown'}), not from a running Mac: the panes, words and options were checked, but opening a pane can’t be.`;

/** Everything the probe finds on this Mac. */
export async function probe({
  extensions = EXTENSIONS,
  plugIns = SETTINGS_PLUGINS,
  preferencePanes = PREFERENCE_PANES,
} = {}) {
  const plutil = await hasPlutil();
  const read = (file) => readPlistFile(file, { plutil });
  const found = await inventory({ extensions, plugIns, preferencePanes, read });
  const mac = await system();
  const probed = {
    probe: PROBE_VERSION,
    system: mac,
    otherExtensions: found.otherExtensions,
    panes: found.panes,
    formats: formatSummary(found.panes),
    handWritten: handWrittenDifferences(found.panes),
    reader: await runReader({
      roots: [extensions, plugIns],
      macos: majorOf(mac.version),
    }),
  };
  return { ...probed, check: checkProbe(probed) };
}

/**
 * Everything the probe finds in a macOS taken from its installer into
 * `root`, as `fetchInstaller` writes it: the same inventory, reader and
 * checks as on a Mac, with the macOS version and build read from the
 * files. plutil reads the property lists where it is here, as it does for
 * the core; elsewhere the probe's own reader does.
 */
export async function probeStatic(root) {
  const plutil = await hasPlutil();
  const read = (file) => readPlistFile(file, { plutil });
  const extensions = path.join(root, 'System/Library/ExtensionKit/Extensions');
  const plugIns = path.join(
    root,
    'System/Library/PrivateFrameworks/Settings.framework/PlugIns',
  );
  const preferencePanes = path.join(root, 'System/Library/PreferencePanes');
  const version = await read(
    path.join(root, 'System/Library/CoreServices/SystemVersion.plist'),
  ).then(
    ({ value }) => (isDict(value) ? value : {}),
    () => ({}),
  );
  const taken = await readFile(path.join(root, 'static.json'), 'utf8').then(
    (json) => {
      const value = JSON.parse(json);
      return isDict(value) ? value : {};
    },
    () => ({}),
  );
  const build = text(version.ProductBuildVersion) ?? text(taken.build);
  const found = await inventory({ extensions, plugIns, preferencePanes, read });
  const macVersion = text(version.ProductVersion) ?? text(taken.version);
  const probed = {
    probe: PROBE_VERSION,
    system: {
      name: text(version.ProductName) ?? 'macOS',
      version: macVersion,
      extra: null,
      build,
      arch: 'installer',
    },
    static: {
      product: text(taken.product),
      staticVersion: STATIC_VERSION,
    },
    otherExtensions: found.otherExtensions,
    panes: found.panes,
    formats: formatSummary(found.panes),
    handWritten: handWrittenDifferences(found.panes),
    reader: await runReader({
      roots: [extensions, plugIns],
      macos: majorOf(macVersion),
      build: async () => build ?? '',
      ...(plutil
        ? {}
        : { readPlist: async (file) => (await read(file)).value }),
    }),
  };
  return { ...probed, check: checkProbe(probed) };
}

/** The value after `flag` on the command line, if given. */
const option = (args, flag) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
};

/** A major version given on the command line: 13 or 14, or any other. */
const majorArg = (value) => {
  const major = Number(value);
  if (!Number.isInteger(major) || major < 10 || major > 99) {
    throw new ProbeError('give a major version of macOS, such as 13');
  }
  return major;
};

async function main(args) {
  const log = (line) => process.stderr.write(`${line}\n`);
  const finding = option(args, '--find-installer');
  if (finding !== undefined) {
    const found = await findInstaller(majorArg(finding));
    if (!found)
      throw new ProbeError(`Apple lists no installer of macOS ${finding}`);
    process.stdout.write(`${JSON.stringify(found, null, 2)}\n`);
    const output = option(args, '--github-output');
    if (output) {
      await appendFile(
        output,
        `version=${found.version}\nbuild=${found.build}\nkey=${found.key}\n`,
      );
    }
    return;
  }
  const fetching = option(args, '--fetch-installer');
  if (fetching !== undefined) {
    const to = option(args, '--to');
    if (!to) throw new ProbeError('give --to, the folder to write into');
    const found = await findInstaller(majorArg(fetching));
    if (!found)
      throw new ProbeError(`Apple lists no installer of macOS ${fetching}`);
    const build = option(args, '--build');
    if (build && build !== found.build) {
      throw new ProbeError(`Apple now lists ${found.build}, not ${build}`);
    }
    const taken = await fetchInstaller(found, to, { log });
    process.stdout.write(`${JSON.stringify(taken, null, 2)}\n`);
    return;
  }
  const staticRoot = option(args, '--static');
  const found = staticRoot ? await probeStatic(staticRoot) : await probe();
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
    process.stderr.write(
      staticRoot
        ? 'No Settings panes were found in the files given.\n'
        : 'No Settings panes were found: run this on a Mac.\n',
    );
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
