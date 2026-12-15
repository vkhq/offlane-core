// SPDX-License-Identifier: GPL-3.0-or-later
// The register of where everything Offlane keeps belongs. These fail when a
// setting, a field of launcher.json, a table or a file in the data folder is
// added without being given a place, and when the register names something
// that no longer exists: the checks of types run under tsc, the rest here.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  APP_SETTINGS,
  FILES,
  type FileEntry,
  FOLDER_RULE_PARTS,
  FOLDER_RULES_FIELDS,
  LAUNCHER_FIELDS,
  LAUNCHER_SETTINGS,
  placeOf,
  TABLES,
  WORK_SESSIONS_PARTS,
} from '../../../shared/folder/register';
import type { WorkSessionsKept } from '../../../shared/launcher/workSessions';
import {
  type LauncherData,
  LauncherStore,
  readLauncherData,
} from '../../../src/launcher/store';
import {
  emptyState,
  type KeptRule,
  type RulesState,
} from '../../../src/rules/file';
import { inventoryPaths } from '../../../src/storage/inventory';
import { defaultSettings } from '../../../src/storage/settings';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'register-')));
after(() => rmSync(root, { recursive: true, force: true }));

const repo = path.resolve(__dirname, '..', '..', '..');

// --- Checked by tsc: a field added to either type fails to compile until it
// is placed, and a place for a field that is gone fails too.

type Same<A, B> = [Exclude<A, B> | Exclude<B, A>] extends [never]
  ? true
  : false;
const fieldsPlaced: Same<keyof LauncherData, keyof typeof LAUNCHER_FIELDS> =
  true;
const workSessionsPlaced: Same<
  keyof WorkSessionsKept,
  keyof typeof WORK_SESSIONS_PARTS
> = true;
const rulesPlaced: Same<keyof RulesState, keyof typeof FOLDER_RULES_FIELDS> =
  true;
const rulePartsPlaced: Same<keyof KeptRule, keyof typeof FOLDER_RULE_PARTS> =
  true;

const sorted = (keys: Iterable<string>) => [...keys].sort();

describe('every setting and field has a place', () => {
  test('the types agree with the register', () => {
    assert.equal(fieldsPlaced, true);
    assert.equal(workSessionsPlaced, true);
    assert.equal(rulesPlaced, true);
    assert.equal(rulePartsPlaced, true);
  });

  test('every field of folder-rules, as it is made', () => {
    assert.deepEqual(
      sorted(Object.keys(FOLDER_RULES_FIELDS)),
      sorted(Object.keys(emptyState())),
    );
  });

  test('folder rules move, and what they saw and did stays', () => {
    const file = placeOf('launcher/folder-rules');
    assert.ok(file?.belongs === 'split' && file.by === 'folder-rules');
    const { rules } = FOLDER_RULES_FIELDS;
    assert.ok(rules.belongs === 'split' && rules.by === 'folder-rule-parts');
    // The rule itself moves, locked: its folders and actions say what the
    // person works on. It arrives off.
    const { rule, ...rest } = FOLDER_RULE_PARTS;
    assert.equal(rule.belongs, 'moves');
    assert.equal(rule.form, 'locked');
    assert.match(rule.what, /off when it arrives/);
    // What each rule saw and did, and the rules' log, never leave the Mac.
    for (const [key, placed] of Object.entries(rest)) {
      assert.equal(placed.belongs, 'never', key);
    }
    for (const key of ['paused', 'log', 'placed'] as const) {
      assert.equal(FOLDER_RULES_FIELDS[key].belongs, 'never', key);
    }
  });

  test('the app’s settings, as they are made', () => {
    assert.deepEqual(
      sorted(Object.keys(APP_SETTINGS)),
      sorted(Object.keys(defaultSettings(path.join(root, 'saved')))),
    );
  });

  test('the launcher’s settings, as the store gives them', () => {
    const store = new LauncherStore(path.join(root, 'settings', 'l.json'));
    assert.deepEqual(
      sorted(Object.keys(LAUNCHER_SETTINGS)),
      sorted(Object.keys(store.getSettings())),
    );
  });

  test('every field launcher.json is written with', () => {
    const file = path.join(root, 'fields', 'launcher.json');
    const store = new LauncherStore(file);
    // A change, so the file is written, with a setting of its own in it.
    store.setSettings({ slimStart: true });
    store.flush();
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    const fields = new Set(Object.keys(LAUNCHER_FIELDS));
    for (const key of Object.keys(written)) {
      assert.ok(fields.has(key), `launcher.json’s ${key} has no place`);
    }
    for (const key of Object.keys(readLauncherData({}))) {
      assert.ok(fields.has(key), `launcher.json’s ${key} has no place`);
    }
    const settings = written.settings as Record<string, unknown>;
    for (const key of Object.keys(settings)) {
      assert.ok(key in LAUNCHER_SETTINGS, `the setting ${key} has no place`);
    }
    const sessions = readLauncherData({}).workSessions;
    assert.deepEqual(
      sorted(Object.keys(sessions)),
      sorted(Object.keys(WORK_SESSIONS_PARTS)),
    );
  });
});

// --- Tables -------------------------------------------------------------------

/** The databases each source file makes tables in, by their names in
 *  TABLES. A new file that makes a table must be added here and its
 *  tables to the register. */
const MAKERS: Record<string, readonly (keyof typeof TABLES)[]> = {
  'src/launcher/db.ts': ['launcher/launcher.db', 'memory'],
  'src/storage/sessions.ts': ['sessions.db'],
  'src/grants/audit.ts': ['core/audit.db'],
  'src/launcher/fileIndex/layout.ts': ['launcher/file-index*.db'],
  'src/recordings/saidIndex.ts': ['memory'],
};

const CREATE = /CREATE\s+(?:VIRTUAL\s+)?TABLE\b/gi;
const NAMED =
  /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`[]?(\w+)/gi;

/** Every .ts file under `dir`, as paths from the repository's top. */
function sources(dir: string): string[] {
  return readdirSync(path.join(repo, dir), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) =>
      path
        .relative(repo, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join('/'),
    );
}

describe('every table has a place', () => {
  const made = new Map<string, Set<string>>();
  for (const file of ['src', 'shared', 'tools'].flatMap(sources)) {
    const text = readFileSync(path.join(repo, file), 'utf8');
    const all = text.match(CREATE)?.length ?? 0;
    if (all === 0) continue;
    const names = [...text.matchAll(NAMED)].map((found) => found[1]);
    made.set(file, new Set(names));
    test(`${file}: every table it makes is named plainly`, () => {
      assert.equal(names.length, all, 'a table’s name isn’t written out');
    });
  }

  test('each file that makes tables is known', () => {
    assert.deepEqual(sorted(made.keys()), sorted(Object.keys(MAKERS)));
  });

  test('each table made is in the register, in its database', () => {
    for (const [file, names] of made) {
      const databases = MAKERS[file] ?? [];
      for (const name of names) {
        assert.ok(
          databases.some((database) => name in TABLES[database]),
          `${file} makes the table ${name}, which has no place`,
        );
      }
    }
  });

  test('each table in the register is still made', () => {
    for (const [database, tables] of Object.entries(TABLES)) {
      const makers = Object.entries(MAKERS)
        .filter(([, into]) => (into as readonly string[]).includes(database))
        .map(([file]) => made.get(file) ?? new Set<string>());
      for (const name of Object.keys(tables)) {
        assert.ok(
          makers.some((names) => names.has(name)),
          `${database}’s ${name} is no longer made`,
        );
      }
    }
  });

  test('each database split by tables is listed in TABLES', () => {
    for (const entry of FILES) {
      if (entry.belongs === 'split' && entry.by === 'tables') {
        assert.ok(entry.path in TABLES, entry.path);
      }
    }
  });
});

// --- Files ---------------------------------------------------------------------

describe('every file has a place', () => {
  test('every item Settings › Storage lists', () => {
    // A folder the inventory counts whole is placed by what is in it.
    for (const relative of inventoryPaths()) {
      assert.ok(
        placeOf(relative) ||
          FILES.some((entry) => entry.path.startsWith(`${relative}/`)),
        `${relative} has no place`,
      );
    }
  });

  test('each path is listed once', () => {
    const paths = FILES.map((entry) => entry.path);
    assert.deepEqual(paths, [...new Set(paths)]);
  });

  test('a file is found by its name, a folder by what is in it', () => {
    const at = (relative: string) => placeOf(relative)?.path ?? null;
    assert.equal(at('settings.json'), 'settings.json');
    assert.equal(at('settings.json.tmp'), 'settings.json');
    assert.equal(
      at('launcher/projects.0f8fad5b-d9cb-469f-a165-70867728950e.tmp'),
      'launcher/projects',
    );
    // A write that stops half-way leaves these, named by the core's pid.
    assert.equal(at('launcher/rates.json.4242.tmp'), 'launcher/rates.json');
    assert.equal(at('core-busy.json.4242.partial'), 'core-busy.json');
    assert.equal(at('launcher/launcher.db-wal'), 'launcher/launcher.db');
    assert.equal(at('launcher/file-index-2.db'), 'launcher/file-index*.db');
    assert.equal(at('launcher/file-index.db-shm'), 'launcher/file-index*.db');
    assert.equal(at('launcher/pad/ab/cd'), 'launcher/pad/');
    assert.equal(at('launcher/blobs/x.tmp'), 'launcher/blobs/');
    assert.equal(at('signatures/key'), 'signatures/key');
    assert.equal(at('signatures/one'), 'signatures/');
    assert.equal(at('Scripts/tidy.sh'), 'Scripts/');
    assert.equal(at('Cookies-journal'), 'Cookies');
    assert.equal(at('core/audit.db-wal'), 'core/audit.db');
    assert.equal(at('core/grants.json'), 'core/');
  });

  test('nothing unknown is claimed', () => {
    for (const relative of [
      'new.json',
      'launcher/new',
      'launcher',
      'settings.json/inside',
      '.tmp',
      'launcher/.tmp',
      'launcher/file-index-2.dbx',
    ]) {
      assert.equal(placeOf(relative), null, relative);
    }
  });

  test('a path that leaves the data folder is never placed', () => {
    for (const relative of [
      '',
      '/settings.json',
      '../settings.json',
      'Scripts/../../x',
      'Scripts/./x',
      'Scripts//x',
      'settings.json\0',
    ]) {
      assert.equal(placeOf(relative), null, JSON.stringify(relative));
    }
  });

  test('a list of its own is searched when one is given', () => {
    const own: FileEntry[] = [
      { path: 'a/', belongs: 'never', what: 'A' },
      { path: 'a/b*', belongs: 'never', what: 'B' },
      { path: 'a/bc', belongs: 'never', what: 'C' },
    ];
    assert.equal(placeOf('a/x', own)?.what, 'A');
    assert.equal(placeOf('a/bx', own)?.what, 'B');
    assert.equal(placeOf('a/bc', own)?.what, 'C');
    assert.equal(placeOf('a/bc/d', own)?.what, 'A');
  });
});

describe('what the register says', () => {
  const placements = [
    ...Object.values(APP_SETTINGS),
    ...Object.values(LAUNCHER_SETTINGS),
    ...Object.values(LAUNCHER_FIELDS),
    ...Object.values(WORK_SESSIONS_PARTS),
    ...Object.values(FOLDER_RULES_FIELDS),
    ...Object.values(FOLDER_RULE_PARTS),
    ...Object.values(TABLES).flatMap((tables) => Object.values(tables)),
    ...FILES,
  ];

  test('each thing says what it is, shortly and without a full stop', () => {
    for (const placed of placements) {
      assert.ok(
        placed.what.length > 0 && placed.what.length <= 80,
        placed.what,
      );
      assert.ok(!placed.what.endsWith('.'), placed.what);
    }
  });

  test('what the folder must never be able to change stays out of it', () => {
    // These are read from a folder only to set up a Mac like another, and
    // never all by themselves: what the person or this Mac decides.
    for (const key of [
      'enabled',
      'hotkey',
      'scriptsFolder',
      'clipboardHistory',
      'fileIndex',
      'fileIndexFolders',
    ] as const) {
      assert.notEqual(LAUNCHER_SETTINGS[key].belongs, 'moves', key);
    }
    for (const key of ['downloadDir', 'proxy', 'rateLimit'] as const) {
      assert.equal(APP_SETTINGS[key].belongs, 'this-mac', key);
    }
    assert.equal(APP_SETTINGS.cookiesBrowser.belongs, 'never');
    assert.equal(LAUNCHER_FIELDS.scriptApprovals.belongs, 'never');
    assert.equal(LAUNCHER_FIELDS.jobs.belongs, 'never');
    for (const folder of ['core/', 'account/', 'usage/', 'toolkits/']) {
      assert.equal(placeOf(`${folder}x`)?.belongs, 'never', folder);
    }
    assert.equal(placeOf('signatures/key')?.belongs, 'never');
    assert.equal(TABLES['launcher/launcher.db'].meta.belongs, 'never');
  });

  test('what is private is locked', () => {
    const locked = (placed: { belongs: string; form?: string }) =>
      placed.belongs === 'moves' && placed.form === 'locked';
    const db = TABLES['launcher/launcher.db'];
    for (const table of [
      db.snippet,
      db.pad_page,
      db.pad_picture,
      db.recipe,
      db.clip,
      db.speech,
      TABLES['sessions.db'].sessions,
      TABLES['sessions.db'].files,
    ]) {
      assert.ok(locked(table), table.what);
    }
    for (const relative of [
      'signatures/one',
      'launcher/pad/one',
      'launcher/blobs/one',
    ]) {
      const placed = placeOf(relative);
      assert.ok(placed && locked(placed), relative);
    }
    assert.ok(locked(LAUNCHER_FIELDS.frecency));
    assert.ok(locked(LAUNCHER_FIELDS.calcHistory));
    assert.ok(locked(FOLDER_RULE_PARTS.rule));
  });

  test('clipboard and dictation history stay out until chosen', () => {
    const db = TABLES['launcher/launcher.db'];
    for (const placed of [
      db.clip,
      db.speech,
      db.speech_day,
      placeOf('launcher/blobs/one'),
    ]) {
      assert.ok(
        placed && 'onlyWhenChosen' in placed && placed.onlyWhenChosen,
        String(placed?.what),
      );
    }
  });
});
