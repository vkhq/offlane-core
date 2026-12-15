// SPDX-License-Identifier: GPL-3.0-or-later
// The Settings probe's own reading of property lists and its inventory of
// panes, on hand-written fixtures in each format macOS uses for them. The
// binary lists were written by another implementation (Python's plistlib),
// so that this reader is checked against more than itself. No Apple file is
// used: the fixtures only have the shapes Apple's have.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  checkMarkdown,
  checkProbe,
  countLoctable,
  countSearchTerms,
  decodeText,
  formatSummary,
  handWrittenDifferences,
  inventory,
  majorOf,
  OPTIONS_SEEN,
  optionsFloor,
  paneOfRow,
  parseBinaryPlist,
  parseSwVers,
  parseTextPlist,
  plistFormat,
  probe,
  PROBE_QUERIES,
  readPlistFile,
  runReader,
  summaryMarkdown,
} from '../../../tools/settings-probe.mjs';
import {
  BUILDS,
  isOlder,
  type MacVersion,
  PANES,
  writeVersion,
} from './settingsVersions';

const MENU_BAR = 'com.example.Menu-Settings.extension';

/** `{ en: { A: 'Show menu bar background', B: 'Change show menu bar
 *  background', P: { NSStringLocalizedFormatKey: '%#@n@' } }, de: { A:
 *  'Menüleistenhintergrund anzeigen' } }`, as plistlib writes it. */
const LOCTABLE = Buffer.from(
  'YnBsaXN0MDDSAQIDDFJlblJkZdMEBQYHCAlRQVFCUVBfEBhTaG93IG1lbnUgYmFyIGJhY2tncm91bmRfEB9DaGFuZ2Ugc2hvdyBtZW51IGJhciBiYWNrZ3JvdW5k0QoLXxAaTlNTdHJpbmdMb2NhbGl6ZWRGb3JtYXRLZXlVJSNAbkDRBA1vEB8ATQBlAG4A/ABsAGUAaQBzAHQAZQBuAGgAaQBuAHQAZQByAGcAcgB1AG4AZAAgAGEAbgB6AGUAaQBnAGUAbggNEBMaHB4gO11gfYOGAAAAAAAAAQEAAAAAAAAADgAAAAAAAAAAAAAAAAAAAMc=',
  'base64',
);

/** `{ CFBundleDisplayName: 'Menü Bar ✓', Hint: 'Night Shift…' }`. */
const STRINGS = Buffer.from(
  'YnBsaXN0MDDSAQIDBF8QE0NGQnVuZGxlRGlzcGxheU5hbWVUSGludGoATQBlAG4A/AAgAEIAYQByACAnE2wATgBpAGcAaAB0ACAAUwBoAGkAZgB0ICYIDSMoPQAAAAAAAAEBAAAAAAAAAAUAAAAAAAAAAAAAAAAAAABW',
  'base64',
);

/** An Info.plist declaring a Settings pane that may be opened by link,
 *  with numbers of several sizes, a list and a boolean beside it. */
const INFO = Buffer.from(
  'YnBsaXN0MDDUAQIDBAUGBwpfEBJDRkJ1bmRsZUlkZW50aWZpZXJfEBNDRkJ1bmRsZURpc3BsYXlOYW1lXxAYRVhBcHBFeHRlbnNpb25BdHRyaWJ1dGVzXxAbU2V0dGluZ3NFeHRlbnNpb25BdHRyaWJ1dGVzXxAjY29tLmV4YW1wbGUuTWVudS1TZXR0aW5ncy5leHRlbnNpb25YTWVudSBCYXLRCAlfEBpFWEV4dGVuc2lvblBvaW50SWRlbnRpZmllcl8QH2NvbS5hcHBsZS5TZXR0aW5ncy5leHRlbnNpb24udWnWCwwNDg8QERITFBUWXxAmYWxsb3dzWEFwcGxlU3lzdGVtUHJlZmVyZW5jZXNVUkxTY2hlbWVbbGVnYWN5SW5kZXhWd2VpZ2h0U2JpZ1NuZWdUbGlzdAkQByM/+AAAAAAAABMAAAEAAAAAABP//////////aMXGBkQAVN0d28IAAgAEQAmADwAVwB1AJsApACnAMQA5gDzARwBKAEvATMBNwE8AT0BPwFIAVEBWgFeAWABZAAAAAAAAAIBAAAAAAAAABoAAAAAAAAAAAAAAAAAAAFl',
  'base64',
);

/** A binary list whose one object, a list, holds itself. */
function loopingPlist(): Buffer {
  const trailer = Buffer.alloc(32);
  trailer[6] = 1; // offset size
  trailer[7] = 1; // reference size
  trailer.writeBigUInt64BE(1n, 8); // objects
  trailer.writeBigUInt64BE(0n, 16); // top object
  trailer.writeBigUInt64BE(10n, 24); // offset table
  return Buffer.concat([
    Buffer.from('bplist00', 'latin1'),
    Buffer.from([0xa1, 0x00]), // a list of one: itself
    Buffer.from([0x08]), // object 0 is at 8
    trailer,
  ]);
}

const xml = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${body}</plist>
`;

const utf16 = (text: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

describe('binary property lists', () => {
  test('are read as another implementation wrote them', () => {
    assert.deepEqual(parseBinaryPlist(INFO), {
      CFBundleIdentifier: MENU_BAR,
      CFBundleDisplayName: 'Menu Bar',
      EXAppExtensionAttributes: {
        EXExtensionPointIdentifier: 'com.apple.Settings.extension.ui',
      },
      SettingsExtensionAttributes: {
        allowsXAppleSystemPreferencesURLScheme: true,
        legacyIndex: 7,
        weight: 1.5,
        big: 2 ** 40,
        neg: -3,
        list: [1, 'two', false],
      },
    });
    assert.deepEqual(parseBinaryPlist(STRINGS), {
      CFBundleDisplayName: 'Menü Bar ✓',
      Hint: 'Night Shift…',
    });
  });

  test('refuse one that holds itself, one cut short and one that isn’t', () => {
    assert.throws(() => parseBinaryPlist(loopingPlist()), /loops/);
    assert.throws(() => parseBinaryPlist(INFO.subarray(0, INFO.length - 12)));
    assert.throws(() =>
      parseBinaryPlist(Buffer.from('not a plist at all, really')),
    );
  });

  test('keep a key named like an object’s own parts as plain data', () => {
    const value = parseTextPlist('"__proto__" = "x";') as Record<
      string,
      unknown
    >;
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal(value.__proto__, 'x');
  });
});

describe('a property list file', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'probe-file-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('is read whole, and says which reader read it', async () => {
    const file = path.join(root, 'Info.plist');
    writeFileSync(file, STRINGS);
    const read = await readPlistFile(file);
    assert.equal(read.format, 'binary');
    assert.equal(read.reader, 'probe');
    assert.deepEqual(read.value, parseBinaryPlist(STRINGS));
  });

  test('refuses a folder, and a pipe without waiting for it', async () => {
    const folder = path.join(root, 'Info.plist');
    mkdirSync(folder);
    await assert.rejects(readPlistFile(folder), /^Error: not a file$/);
    const pipe = path.join(root, 'Pipe.plist');
    execFileSync('mkfifo', [pipe]);
    await assert.rejects(readPlistFile(pipe), /^Error: not a file$/);
  });

  test('refuses one too large to read, by its size alone', async () => {
    // Sparse, so the disk holds none of it.
    const file = path.join(root, 'Large.plist');
    writeFileSync(file, '');
    truncateSync(file, 64 * 1024 * 1024 + 1);
    await assert.rejects(readPlistFile(file), /^Error: too large$/);
  });

  test('refuses one that isn’t there with the reason the system gave', async () => {
    await assert.rejects(readPlistFile(path.join(root, 'Gone.plist')), {
      code: 'ENOENT',
    });
  });
});

describe('text property lists', () => {
  test('read a strings file with comments, escapes and a bare key', () => {
    const value = parseTextPlist(`/* The pane's name. */
"CFBundleName" = "Screen Saver";
// A line comment.
"Quoted" = "Say \\"hello\\"\\nthen go";
"Accent" = "Caf\\U00e9";
NSHumanReadableCopyright = "Copyright";
"Alone";
`);
    assert.deepEqual(value, {
      CFBundleName: 'Screen Saver',
      Quoted: 'Say "hello"\nthen go',
      Accent: 'Café',
      NSHumanReadableCopyright: 'Copyright',
      Alone: 'Alone',
    });
  });

  test('read a dictionary with lists and data', () => {
    assert.deepEqual(
      parseTextPlist('{ a = (1, "b", ); c = <0a0b 0c>; d = {}; }'),
      {
        a: ['1', 'b'],
        c: { data: 3 },
        d: {},
      },
    );
  });

  test('refuse a pair without its end, and text not closed', () => {
    assert.throws(() => parseTextPlist('"a" = "b"'), /ended/);
    assert.throws(() => parseTextPlist('"a" = "b;'), /not closed/);
    assert.throws(() => parseTextPlist('/* never closed'), /not closed/);
  });

  test('are decoded as UTF-16 either way round, or UTF-8', () => {
    assert.equal(decodeText(utf16('"a" = "é";')), '"a" = "é";');
    const bigEndian = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from('"a"', 'utf16le').swap16(),
    ]);
    assert.equal(decodeText(bigEndian), '"a"');
    assert.equal(decodeText(Buffer.from('﻿"é"')), '"é"');
  });
});

test('each format is told apart by its first bytes', () => {
  assert.equal(plistFormat(INFO), 'binary');
  assert.equal(plistFormat(Buffer.from('bplist15xxxx')), 'binary-other');
  assert.equal(plistFormat(Buffer.from(xml('<dict/>'))), 'xml');
  assert.equal(
    plistFormat(Buffer.from('  <plist version="1.0"><dict/></plist>')),
    'xml',
  );
  assert.equal(plistFormat(utf16('"a" = "b";')), 'text');
});

test('a loctable is counted by its languages, and English’s strings', () => {
  assert.deepEqual(countLoctable(parseBinaryPlist(LOCTABLE)), {
    languages: 2,
    english: 2,
    plurals: 1,
  });
  assert.deepEqual(countLoctable('nonsense'), {
    languages: 0,
    english: 0,
    plurals: 0,
  });
});

test('search terms are counted by spot, entry and what the reader keeps', () => {
  assert.deepEqual(
    countSearchTerms({
      nightShiftSection: {
        localizableStrings: [
          { title: 'Night Shift', index: 'blue light, warm' },
          { title: '' },
        ],
      },
      TrueTone: { title: 'True Tone' },
    }),
    { spots: 2, entries: 3, kept: 2 },
  );
});

test('sw_vers is read by its names', () => {
  assert.deepEqual(
    parseSwVers(
      'ProductName:\t\tmacOS\nProductVersion:\t\t15.7.2\nBuildVersion:\t\t24G325\n',
    ),
    { name: 'macOS', version: '15.7.2', extra: null, build: '24G325' },
  );
});

test('the hand-written panes this Mac lacks, and the ones it doesn’t know', () => {
  const found = handWrittenDifferences([
    { kind: 'extension', id: 'com.apple.wifi-settings-extension' },
    { kind: 'extension', id: 'com.example.New-Settings.extension' },
    { kind: 'preferencePane', id: 'com.apple.preference.old' },
  ]);
  assert.ok(!found.missing.includes('com.apple.wifi-settings-extension'));
  assert.ok(found.missing.includes('com.apple.BluetoothSettings'));
  assert.deepEqual(found.unknown, ['com.example.New-Settings.extension']);
});

describe('the inventory of a Mac’s panes', () => {
  let root: string;
  let extensions: string;
  let plugIns: string;
  let preferencePanes: string;

  /** Writes a file under `root`, making its folders. */
  const put = (relative: string, content: string | Buffer) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'settings-probe-test-')),
    );
    extensions = path.join(root, 'Extensions');
    plugIns = path.join(root, 'PlugIns');
    preferencePanes = path.join(root, 'PreferencePanes');

    // The newest layout: binary Info.plist and loctables.
    const menu = 'Extensions/Menu.appex/Contents';
    put(`${menu}/Info.plist`, INFO);
    put(
      `${menu}/Resources/InfoPlist.loctable`,
      xml(
        '<dict><key>en</key><dict><key>CFBundleDisplayName</key><string>Menu Bar</string></dict>' +
          '<key>de</key><dict><key>CFBundleDisplayName</key><string>Menüleiste</string></dict></dict>',
      ),
    );
    put(`${menu}/Resources/Localizable.loctable`, LOCTABLE);
    put(
      `${menu}/Resources/en.lproj/Menu.searchTerms`,
      xml(
        '<dict><key>RecentItems</key><dict><key>localizableStrings</key><array>' +
          '<dict><key>title</key><string>Recent documents</string><key>index</key><string>recents, history</string></dict>' +
          '</array></dict></dict>',
      ),
    );
    put(`${menu}/Resources/de.lproj/Menu.searchTerms`, xml('<dict/>'));
    put(`${menu}/Resources/fr.lproj/Other.strings`, '"a" = "b";');

    // An older layout: the NSExtension form, and .strings in each format.
    const older = 'Extensions/Older.appex/Contents';
    put(
      `${older}/Info.plist`,
      xml(
        '<dict><key>CFBundleIdentifier</key><string>com.example.Older-Settings.extension</string>' +
          '<key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.Settings.extension.ui</string>' +
          '<key>NSExtensionAttributes</key><dict><key>SettingsExtensionAttributes</key><dict>' +
          '<key>allowsXAppleSystemPreferencesURLScheme</key><true/></dict></dict></dict></dict>',
      ),
    );
    put(
      `${older}/Resources/en.lproj/InfoPlist.strings`,
      utf16('"CFBundleDisplayName" = "Older Pane";\n'),
    );
    put(`${older}/Resources/en.lproj/Localizable.strings`, STRINGS);
    put(
      `${older}/Resources/Base.lproj/Main.strings`,
      '/* A label. */\n"x.title" = "Tap to click";\n',
    );
    put(
      `${older}/Resources/en.lproj/Plurals.stringsdict`,
      xml('<dict><key>%d items</key><dict/><key>%d files</key><dict/></dict>'),
    );
    put(`${older}/Resources/en.lproj/Broken.strings`, '"never closed = ;');

    // An extension of another kind, only counted.
    put(
      'Extensions/Widget.appex/Contents/Info.plist',
      xml(
        '<dict><key>CFBundleIdentifier</key><string>com.example.widget</string>' +
          '<key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string></dict></dict>',
      ),
    );
    // An extension whose Info.plist can't be read.
    put('Extensions/Bad.appex/Contents/Info.plist', 'garbage');

    // A preference pane as macOS 13 still has them.
    const pane = 'PreferencePanes/Saver.prefPane/Contents';
    put(
      `${pane}/Info.plist`,
      xml(
        '<dict><key>CFBundleIdentifier</key><string>com.example.preference.saver</string></dict>',
      ),
    );
    put(
      `${pane}/Resources/English.lproj/InfoPlist.strings`,
      'CFBundleName = "Screen Saver";\n',
    );
    put(
      `${pane}/Resources/English.lproj/Saver.searchTerms`,
      xml(
        '<dict><key>Saver</key><dict><key>title</key><string>Screen Saver</string></dict></dict>',
      ),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const read = (file: string) => readPlistFile(file);

  test('lists each pane with its name’s source and its files', async () => {
    const found = await inventory({
      extensions,
      plugIns,
      preferencePanes,
      read,
    });
    assert.equal(found.otherExtensions, 1);
    const byBundle = new Map(found.panes.map((pane) => [pane.bundle, pane]));
    assert.deepEqual(
      [...byBundle.keys()],
      ['Bad.appex', 'Menu.appex', 'Older.appex', 'Saver.prefPane'],
    );

    assert.equal(
      byBundle.get('Bad.appex')?.error,
      'an Info.plist that isn’t a dictionary',
    );

    const menu = byBundle.get('Menu.appex');
    assert.equal(menu?.id, MENU_BAR);
    assert.equal(menu?.name, 'Menu Bar');
    assert.equal(menu?.nameFrom, 'InfoPlist.loctable');
    assert.equal(menu?.declaredIn, 'EXAppExtensionAttributes');
    assert.equal(menu?.urlScheme, true);
    assert.equal(menu?.urlSchemeIn, 'Info.plist');
    assert.equal(menu?.languages, 3);
    assert.equal(menu?.searchTermsLanguages, 2);
    assert.deepEqual(menu?.files, [
      {
        path: 'InfoPlist.loctable',
        kind: '.loctable',
        format: 'xml',
        languages: 2,
        english: 1,
        plurals: 0,
      },
      {
        path: 'Localizable.loctable',
        kind: '.loctable',
        format: 'binary',
        languages: 2,
        english: 2,
        plurals: 1,
      },
      {
        path: 'en.lproj/Menu.searchTerms',
        kind: '.searchTerms',
        format: 'xml',
        spots: 1,
        entries: 1,
        kept: 1,
      },
    ]);

    const older = byBundle.get('Older.appex');
    assert.equal(older?.id, 'com.example.Older-Settings.extension');
    assert.equal(older?.name, 'Older Pane');
    assert.equal(older?.nameFrom, 'en.lproj/InfoPlist.strings');
    assert.equal(older?.declaredIn, 'NSExtension');
    assert.equal(older?.urlSchemeIn, 'NSExtensionAttributes');
    assert.deepEqual(older?.files, [
      {
        path: 'Base.lproj/Main.strings',
        kind: '.strings',
        format: 'text',
        entries: 1,
      },
      {
        path: 'en.lproj/Broken.strings',
        kind: '.strings',
        error: 'a text property list with text not closed',
      },
      {
        path: 'en.lproj/InfoPlist.strings',
        kind: '.strings',
        format: 'text',
        entries: 1,
      },
      {
        path: 'en.lproj/Localizable.strings',
        kind: '.strings',
        format: 'binary',
        entries: 2,
      },
      {
        path: 'en.lproj/Plurals.stringsdict',
        kind: '.stringsdict',
        format: 'xml',
        entries: 2,
      },
    ]);

    const saver = byBundle.get('Saver.prefPane');
    assert.equal(saver?.kind, 'preferencePane');
    assert.equal(saver?.name, 'Screen Saver');
    assert.equal(saver?.nameFrom, 'English.lproj/InfoPlist.strings');
    assert.equal(saver?.declaredIn, null);
    assert.equal(saver?.urlScheme, false);

    assert.deepEqual(formatSummary(found.panes), {
      'extension .loctable': { xml: 1, binary: 1 },
      'extension .searchTerms': { xml: 1 },
      'extension .strings': { text: 2, unreadable: 1, binary: 1 },
      'extension .stringsdict': { xml: 1 },
      'preferencePane .strings': { text: 1 },
      'preferencePane .searchTerms': { xml: 1 },
    });
  });

  test('finds nothing, and throws nothing, where there are no panes', async () => {
    const found = await inventory({
      extensions: path.join(root, 'missing'),
      plugIns: path.join(root, 'missing as well'),
      preferencePanes: path.join(root, 'missing too'),
      read,
    });
    assert.deepEqual(found, { panes: [], otherExtensions: 0 });
  });

  test('runs the core’s reader over the same panes', async () => {
    const found = await runReader({
      roots: [extensions],
      readPlist: async (file: string) => (await readPlistFile(file)).value,
      queries: [
        'menubar background',
        'recent documents',
        'no such thing',
        'menu bar',
      ],
    });
    assert.ok(found.count >= 2);
    assert.equal(found.queries[0].top[0]?.title, 'Show menu bar background');
    assert.equal(found.queries[0].top[0]?.pane, 'Menu Bar');
    assert.equal(found.queries[0].top[0]?.paneId, MENU_BAR);
    assert.equal(found.queries[0].top[0]?.section, 'System Settings');
    assert.equal(
      found.queries[1].top[0]?.id,
      `setting:${MENU_BAR}?RecentItems`,
    );
    assert.deepEqual(found.queries[2].top, []);
    // A pane is found by its name, as main search lists it: among the
    // results, before the options.
    assert.deepEqual(found.queries[3].top[0], {
      id: `setting:${MENU_BAR}`,
      title: 'Menu Bar',
      pane: 'Menu Bar',
      paneId: MENU_BAR,
      section: 'Results',
    });
    assert.deepEqual(found.panes, [
      MENU_BAR,
      'com.example.Older-Settings.extension',
    ]);
  });

  test('gives the whole probe, and a summary of it', async () => {
    const found = await probe({ extensions, plugIns, preferencePanes });
    assert.equal(found.probe, 3);
    assert.equal(found.system.arch, process.arch);
    assert.equal(found.panes.length, 4);
    assert.equal(found.reader.queries.length, 16);
    const notes = summaryMarkdown({
      ...found,
      reader: {
        ...found.reader,
        queries: [
          {
            query: 'a|b',
            top: [{ id: 'x', title: 'Pipe | Title', pane: 'P' }],
          },
          {
            query: 'c\\|d',
            top: [{ id: 'y', title: 'Back\\| Slash\\', pane: 'P' }],
          },
          { query: 'none', top: [] },
        ],
      },
    });
    assert.match(notes, /\| extension \.loctable \| xml 1, binary 1 \|/);
    assert.match(notes, /Pipe \\\| Title \(P\)/);
    // A backslash before a pipe neither undoes the pipe's escape nor is
    // lost: the row has its two cells, each reading as the text it came
    // from once the table and then the text are unescaped, as GitHub does.
    const row = notes.split('\n').find((line) => line.startsWith('| c')) ?? '';
    assert.equal(row, '| c\\\\\\|d | Back\\\\\\| Slash\\\\ (P) |');
    const cells = row
      .slice(2, -2)
      .split(/(?<!\\) \| /)
      .map((cell) =>
        cell.replace(/\\\|/g, '|').replace(/\\([!-/:-@[-`{-~])/g, '$1'),
      );
    assert.deepEqual(cells, ['c\\|d', 'Back\\| Slash\\ (P)']);
    assert.match(notes, /\| none \| \*\*nothing\*\* \|/);
    // Its panes aren't Apple's, so the hand-written words go nowhere and
    // the check says so.
    assert.equal(found.check.ok, false);
    assert.ok(
      found.check.failures.includes(
        'The words "firewall" go to nothing on this Mac.',
      ),
    );
  });
});

describe('the whole Settings search on a Mac shaped like a real one', () => {
  const NETWORK = 'com.apple.Network-Settings.extension';
  const WALLPAPER = 'com.apple.Wallpaper-Settings.extension';
  let root: string;

  /** A Settings pane that opens by link, with its English name and the
   *  search terms given, as macOS 27 lays one out. */
  const pane = (
    folder: string,
    id: string,
    name: string,
    terms: Record<string, string>,
  ) => {
    const contents = path.join(root, `${folder}.appex`, 'Contents');
    mkdirSync(path.join(contents, 'Resources', 'en.lproj'), {
      recursive: true,
    });
    writeFileSync(
      path.join(contents, 'Info.plist'),
      xml(
        `<dict><key>CFBundleIdentifier</key><string>${id}</string>` +
          '<key>EXAppExtensionAttributes</key><dict><key>EXExtensionPointIdentifier</key><string>com.apple.Settings.extension.ui</string></dict>' +
          '<key>SettingsExtensionAttributes</key><dict><key>allowsXAppleSystemPreferencesURLScheme</key><true/></dict></dict>',
      ),
    );
    writeFileSync(
      path.join(contents, 'Resources', 'InfoPlist.loctable'),
      xml(
        `<dict><key>en</key><dict><key>CFBundleDisplayName</key><string>${name}</string></dict></dict>`,
      ),
    );
    writeFileSync(
      path.join(contents, 'Resources', 'en.lproj', `${folder}.searchTerms`),
      xml(
        `<dict>${Object.entries(terms)
          .map(
            ([key, title]) =>
              `<key>${key}</key><dict><key>localizableStrings</key><array><dict><key>title</key><string>${title}</string></dict></array></dict>`,
          )
          .join('')}</dict>`,
      ),
    );
  };

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'settings-probe-search-')),
    );
    pane('Network', NETWORK, 'Network', { Proxies: 'Proxies' });
    pane('Wallpaper', WALLPAPER, 'Wallpaper', {
      ScreenSaver: 'Screen Saver',
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('finds panes by their hand-written words, and options by theirs', async () => {
    const found = await runReader({
      roots: [root],
      readPlist: async (file: string) => (await readPlistFile(file)).value,
      queries: ['firewall', 'screen saver', 'proxies'],
    });
    const [firewall, saver, proxies] = found.queries;
    // "firewall" is only a word of Network's.
    assert.equal(firewall.top[0]?.id, `setting:${NETWORK}`);
    assert.equal(firewall.top[0]?.section, 'Results');
    // With no Screen Saver pane, it is Wallpaper's option.
    assert.equal(saver.top[0]?.id, `setting:${WALLPAPER}?ScreenSaver`);
    assert.equal(saver.top[0]?.pane, 'Wallpaper');
    assert.equal(proxies.top[0]?.id, `setting:${NETWORK}?Proxies`);

    const byWords = new Map(found.keywords.map((k) => [k.words, k]));
    assert.deepEqual(byWords.get('firewall'), {
      words: 'firewall',
      target: `setting:${NETWORK}`,
      listed: true,
    });
    assert.deepEqual(byWords.get('screen saver'), {
      words: 'screen saver',
      target: `setting:${WALLPAPER}?ScreenSaver`,
      listed: true,
    });
    // A pane this Mac lacks gets no words.
    assert.equal(byWords.get('wifi wireless internet')?.target, null);
  });
});

describe('the check of what the probe found', () => {
  const NETWORK = 'com.apple.Network-Settings.extension';
  const GENERAL = 'com.apple.systempreferences.GeneralSettings';

  /** A probe of a Mac with the Network pane, where every query finds
   *  Network and every word goes to it, with `more` over it. */
  const probed = (more: {
    version?: string | null;
    count?: number;
    panes?: unknown[];
    queries?: unknown[];
    keywords?: unknown[];
  }) => ({
    system: {
      name: 'macOS',
      version: more.version === undefined ? '26.7.3' : more.version,
      build: '25G342',
      arch: 'arm64',
    },
    panes: more.panes ?? [
      { kind: 'extension', id: NETWORK, name: 'Network', urlScheme: true },
    ],
    reader: {
      count: more.count ?? 3000,
      queries:
        more.queries ??
        PROBE_QUERIES.map((query) => ({
          query,
          top: [
            {
              id: `setting:${NETWORK}`,
              title: 'Network',
              pane: 'Network',
              paneId: NETWORK,
            },
          ],
        })),
      keywords: more.keywords ?? [
        { words: 'firewall', target: `setting:${NETWORK}`, listed: true },
      ],
    },
  });

  test('passes where every search and word finds a pane this Mac has', () => {
    const check = checkProbe(probed({}));
    assert.deepEqual(check, { ok: true, floor: 1539, failures: [] });
    assert.match(
      checkMarkdown(probed({}), check, 'macos-26'),
      /^### Settings search check passed on `macos-26`, macOS 26\.7\.3/,
    );
  });

  test('fails a search that finds nothing, or only panes this Mac lacks', () => {
    const check = checkProbe(
      probed({
        queries: [
          { query: 'wifi', top: [] },
          {
            query: 'bluetooth',
            top: [
              {
                id: 'setting:com.apple.BluetoothSettings',
                title: 'Bluetooth \\| Pairing',
                pane: 'Bluetooth`',
                paneId: 'com.apple.BluetoothSettings',
              },
            ],
          },
          // General is built into System Settings, extension or not.
          {
            query: 'general',
            top: [
              {
                id: `setting:${GENERAL}`,
                title: 'General',
                pane: 'General',
                paneId: GENERAL,
              },
            ],
          },
        ],
      }),
    );
    assert.equal(check.ok, false);
    assert.deepEqual(check.failures, [
      '"wifi" finds nothing.',
      // Each is a line of a list, not a table, and a code span there shows
      // its text as it is: only the backtick, which would end it, goes.
      '"bluetooth" finds nothing in a pane this Mac has: `Bluetooth \\| Pairing` in `Bluetooth `.',
    ]);
  });

  test('fails a hand-written word that goes to nothing, or isn’t listed', () => {
    const check = checkProbe(
      probed({
        keywords: [
          { words: 'wifi wireless internet', target: null, listed: false },
          {
            words: 'firewall',
            target: `setting:${NETWORK}`,
            listed: false,
          },
        ],
      }),
    );
    assert.deepEqual(check.failures, [
      'The words "wifi wireless internet" go to nothing on this Mac.',
      'The words "firewall" go to `setting:com.apple.Network-Settings.extension`, which searching for them doesn’t list.',
    ]);
  });

  test('fails too few options for the version, and no pane at all', () => {
    assert.deepEqual(checkProbe(probed({ count: 1500 })).failures, [
      'Only 1500 options were read, fewer than 1539.',
    ]);
    const empty = checkProbe(probed({ panes: [], count: 0 }));
    assert.equal(empty.ok, false);
    assert.equal(
      empty.failures[0],
      'No Settings pane that opens by link was found.',
    );
    // Nothing found counts as no pane, whatever the rows say.
    assert.ok(
      empty.failures.includes(
        '"wifi" finds nothing in a pane this Mac has: `Network` in `Network`.',
      ),
    );
    // A preference pane, or a pane that won't open by link, isn't one.
    assert.equal(
      checkProbe(
        probed({
          panes: [
            { kind: 'preferencePane', id: NETWORK, urlScheme: true },
            { kind: 'extension', id: NETWORK, urlScheme: false },
          ],
        }),
      ).failures[0],
      'No Settings pane that opens by link was found.',
    );
  });

  test('doesn’t ask an older macOS for what came later', () => {
    const queries = [{ query: 'menubar background', top: [] }];
    assert.deepEqual(
      checkProbe(probed({ version: '15.8.3', queries })).failures,
      [],
    );
    assert.deepEqual(
      checkProbe(probed({ version: '26.0', queries })).failures,
      ['"menubar background" finds nothing.'],
    );
    assert.deepEqual(checkProbe(probed({ version: null, queries })).failures, [
      '"menubar background" finds nothing.',
    ]);
  });

  test('expects a word for what came later to go nowhere on an older macOS, and only there', () => {
    const keywords = [
      { words: 'apple intelligence', since: 15, target: null, listed: false },
      { words: 'erase', target: null, listed: false },
    ];
    // On 13 the first is expected to go nowhere; the second, which every
    // version should have, still fails.
    assert.deepEqual(
      checkProbe(probed({ version: '13.7.8', keywords })).failures,
      ['The words "erase" go to nothing on this Mac.'],
    );
    // From its first version on, going nowhere is a failure again.
    assert.deepEqual(
      checkProbe(probed({ version: '15.0', keywords })).failures,
      [
        'The words "apple intelligence" go to nothing on this Mac.',
        'The words "erase" go to nothing on this Mac.',
      ],
    );
    // As it is where the version isn't known.
    assert.equal(
      checkProbe(probed({ version: null, keywords })).failures.length,
      2,
    );
  });

  test('holds each version to half what it had, or its nearest', () => {
    assert.equal(optionsFloor('15.8.3'), 1475);
    assert.equal(optionsFloor('26.7.3'), 1539);
    assert.equal(optionsFloor('27.0.1'), 1544);
    // 13 and 14 were counted from Apple's installers.
    assert.equal(optionsFloor('13.7.8'), 1145);
    assert.equal(optionsFloor('14.8.9'), 1325);
    // A newer macOS is held to the newest known, an older to the oldest.
    assert.equal(optionsFloor('28.0'), 1544);
    assert.equal(optionsFloor('12.7'), 1145);
    assert.equal(optionsFloor(null), 1145);
    assert.equal(majorOf('26.7.3'), 26);
    assert.equal(majorOf(undefined), null);
  });

  test('says which image failed and why, in Markdown', () => {
    const found = probed({ count: 10, queries: [{ query: 'wifi', top: [] }] });
    const notes = checkMarkdown(found, checkProbe(found), 'xcode-27');
    assert.equal(
      notes,
      [
        '### Settings search check failed on `xcode-27`, macOS 26.7.3 (25G342, arm64)',
        '',
        '- "wifi" finds nothing.',
        '- Only 10 options were read, fewer than 1539.',
        '',
      ].join('\n'),
    );
  });

  test('a row’s pane is read from its id', () => {
    assert.equal(paneOfRow(`setting:${NETWORK}`), NETWORK);
    assert.equal(paneOfRow(`setting:${NETWORK}?Firewall`), NETWORK);
    assert.equal(paneOfRow(`setting:${NETWORK}/turn-firewall-on`), NETWORK);
    assert.equal(paneOfRow('app:com.example'), null);
  });
});

describe('the check on 13 and 14, as their installers lay them out', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'settings-probe-versions-')),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** What the probe finds on a version's panes: the reader's searches for
   *  `queries` and where each word goes, and the panes as the inventory
   *  lists them. The fixtures hold a few dozen options rather than the
   *  thousands a Mac has, so they are counted as that version had. */
  const probeVersion = async (
    version: MacVersion,
    queries: string[],
    drop: (id: string) => boolean = () => false,
  ) => {
    const extensions = path.join(root, version, 'Extensions');
    const plugIns = path.join(root, version, 'PlugIns');
    writeVersion(extensions, version, plugIns);
    for (const pane of PANES[version].filter(({ id }) => drop(id))) {
      rmSync(path.join(pane.plugIn ? plugIns : extensions, pane.bundle), {
        recursive: true,
      });
    }
    const reader = await runReader({
      roots: [extensions, plugIns],
      readPlist: async (file: string) =>
        JSON.parse(readFileSync(file, 'utf8')) as unknown,
      build: async () => BUILDS[version],
      queries,
      macos: Number(version),
    });
    const panes = PANES[version]
      .filter(({ id }) => !drop(id))
      .map((pane) => ({
        kind: 'extension',
        id: pane.id,
        name: pane.name,
        urlScheme: pane.link !== false,
      }));
    return {
      system: {
        name: 'macOS',
        version: `${version}.7`,
        build: BUILDS[version],
        arch: 'installer',
      },
      panes,
      reader: {
        ...reader,
        count: (OPTIONS_SEEN as Record<number, number>)[Number(version)] ?? 0,
      },
    };
  };

  for (const version of ['13', '14'] as const) {
    test(`passes on macOS ${version}`, async () => {
      assert.ok(isOlder(version));
      const found = await probeVersion(version, [
        'key repeat',
        'firewall',
        'night shift',
      ]);
      assert.deepEqual(checkProbe(found).failures, []);
      const words = new Map(
        found.reader.keywords.map((each) => [each.words, each]),
      );
      // Expected to go nowhere, as it came later; not a failure.
      assert.equal(words.get('apple intelligence')?.target, null);
      assert.equal(
        words.get('erase')?.target,
        'setting:com.apple.systempreferences.GeneralSettings',
      );
      assert.equal(
        words.get('search indexing')?.target,
        'setting:com.apple.Siri-Settings.extension',
      );
      const repeat = found.reader.queries.find(
        ({ query }) => query === 'key repeat',
      );
      assert.ok(
        repeat?.top.some(
          ({ title }: { title: string }) => title === 'Keyboard sensitivity',
        ),
      );
    });
  }

  test('still fails on 13 for a word that should go somewhere and doesn’t', async () => {
    // Without Siri & Spotlight, as when its folder isn't read, Spotlight's
    // words have nowhere to go, and Siri's own only come later.
    const found = await probeVersion(
      '13',
      ['key repeat'],
      (id) => id === 'com.apple.Siri-Settings.extension',
    );
    assert.deepEqual(checkProbe(found).failures, [
      'The words "search indexing" go to nothing on this Mac.',
    ]);
  });
});
