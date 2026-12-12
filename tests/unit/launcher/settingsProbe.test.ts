// SPDX-License-Identifier: GPL-3.0-or-later
// The Settings probe's own reading of property lists and its inventory of
// panes, on hand-written fixtures in each format macOS uses for them. The
// binary lists were written by another implementation (Python's plistlib),
// so that this reader is checked against more than itself. No Apple file is
// used: the fixtures only have the shapes Apple's have.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  countLoctable,
  countSearchTerms,
  decodeText,
  formatSummary,
  handWrittenDifferences,
  inventory,
  parseBinaryPlist,
  parseSwVers,
  parseTextPlist,
  plistFormat,
  probe,
  readPlistFile,
  runReader,
  summaryMarkdown,
} from '../../../tools/settings-probe.mjs';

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
    const found = await inventory({ extensions, preferencePanes, read });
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
      preferencePanes: path.join(root, 'missing too'),
      read,
    });
    assert.deepEqual(found, { panes: [], otherExtensions: 0 });
  });

  test('runs the core’s reader over the same panes', async () => {
    const found = await runReader({
      root: extensions,
      readPlist: async (file: string) => (await readPlistFile(file)).value,
      queries: ['menubar background', 'recent documents', 'no such thing'],
    });
    assert.ok(found.count >= 2);
    assert.equal(found.queries[0].top[0]?.title, 'Show menu bar background');
    assert.equal(found.queries[0].top[0]?.pane, 'Menu Bar');
    assert.equal(
      found.queries[1].top[0]?.id,
      `setting:${MENU_BAR}?RecentItems`,
    );
    assert.deepEqual(found.queries[2].top, []);
  });

  test('gives the whole probe, and a summary of it', async () => {
    const found = await probe({ extensions, preferencePanes });
    assert.equal(found.probe, 1);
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
          { query: 'none', top: [] },
        ],
      },
    });
    assert.match(notes, /\| extension \.loctable \| xml 1, binary 1 \|/);
    assert.match(notes, /Pipe \\\| Title \(P\)/);
    assert.match(notes, /\| none \| \*\*nothing\*\* \|/);
  });
});
