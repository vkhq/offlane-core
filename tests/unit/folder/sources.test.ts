// SPDX-License-Identifier: GPL-3.0-or-later
// Every name the core joins to its data folder, or to the launcher's folder
// inside it, has a place in the Offlane folder's register. The sources that
// are handed one of those folders are read, each `path.join` or
// `path.resolve` on that folder is found, and the names joined to it are
// worked out from the string literals and named constants it uses. One that
// has no place fails, so a file can't be added to the data folder without
// saying where it belongs, even where no test happens to make it.
//
// A join whose names are only known at run time is listed in RUNTIME, with
// where its names come from. Where a source hands one of the folders on to
// another part, that part must be listed too, so a new owner of files there
// can't go unread.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { FILES, placeOf } from '../../../shared/folder/register';
import { reportNames } from '../../../shared/launcher/permissionCheck';
import { DB_PATHS } from '../../../src/launcher/db';
import {
  INDEX_FILE,
  OLDER_FILE,
  partsOf,
} from '../../../src/launcher/fileIndex/layout';

const repo = path.resolve(__dirname, '..', '..', '..');

/** A source that joins names to one of the folders: each expression that
 *  stands for a folder there, with the folder's path in the data folder. */
type Scanned = {
  roots: Record<string, string>;
  /** For a source that hands a folder on: for each of its expressions, the
   *  sources it is handed to, one for each time it is. */
  passes?: Record<string, readonly string[]>;
};

const LAUNCHER = 'launcher/';

const SCANNED: Record<string, Scanned> = {
  'src/compose.ts': {
    roots: { userData: '' },
    passes: {
      userData: [
        // Settings › Storage measures what is there, and its paths are
        // checked against the register in register.test.ts.
        'src/storage/inventory.ts',
        // An AI app's files are checked to be outside it (by
        // src/grants/paths.ts, through the tools' methods); nothing is
        // written there.
        'src/grants/paths.ts',
        'src/usage/consent.ts',
        // A picked Offlane folder is refused inside it; nothing is written
        // there.
        'src/folder/place.ts',
      ],
    },
  },
  'src/main.ts': {
    roots: { userData: '' },
    passes: {
      userData: [
        // coreProfile, in the same file.
        'src/main.ts',
        'src/lifecycle/busy.ts',
        'src/lifecycle/startAtLogin.ts',
        'src/compose.ts',
        'src/serve.ts',
      ],
    },
  },
  'src/serve.ts': {
    roots: { 'options.userData': '' },
    passes: { 'options.userData': ['src/transport/folder.ts'] },
  },
  'src/transport/folder.ts': { roots: { userData: '' } },
  'src/usage/consent.ts': { roots: { dataRoot: '', dir: 'usage/' } },
  'src/lifecycle/busy.ts': {
    roots: { 'deps.dir': '', 'this.#deps.dir': '' },
  },
  'src/lifecycle/startAtLogin.ts': { roots: { userData: '' } },
  'src/launcher/index.ts': {
    roots: { launcherDir: LAUNCHER, 'path.dirname(deps.storeFile)': '' },
    passes: {
      launcherDir: [
        'src/launcher/fileIndex/host.ts',
        'src/launcher/fileIndex/client.ts',
        'src/launcher/database.ts',
        'src/pad/pages.ts',
        'src/projects/store.ts',
        'src/rules/file.ts',
        'src/recordings/saidIndex.ts',
        'src/launcher/shelfFile.ts',
        'src/launcher/edgeTrayFile.ts',
      ],
      'path.dirname(deps.storeFile)': [
        'src/launcher/features/permissionCheck.ts',
      ],
    },
  },
  'src/launcher/database.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/launcher/db.ts': { roots: { dir: LAUNCHER, 'this.dir': LAUNCHER } },
  'src/pad/pages.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/projects/store.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/rules/file.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/recordings/saidIndex.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/launcher/shelfFile.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/launcher/edgeTrayFile.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/launcher/fileIndex/host.ts': { roots: { 'this.deps.dir': LAUNCHER } },
  'src/launcher/fileIndex/client.ts': {
    roots: { dir: LAUNCHER, 'this.deps.dir': LAUNCHER },
  },
  'src/launcher/fileIndex/reader.ts': { roots: { dir: LAUNCHER } },
  'src/launcher/fileIndex/writer.ts': { roots: { dir: LAUNCHER } },
  'src/launcher/fileIndex/convert.ts': { roots: { dir: LAUNCHER } },
  'src/launcher/fileIndex/erase.ts': { roots: { dir: LAUNCHER } },
  'src/launcher/fileIndex/layout.ts': { roots: { dir: LAUNCHER } },
  'src/launcher/fileIndex/indexer.ts': {
    roots: { dir: LAUNCHER, 'this.deps.dir': LAUNCHER },
  },
  'src/launcher/features/permissionCheck.ts': {
    roots: { 'this.deps.folder': '' },
  },
};

/** Sources a folder is handed to that write nothing there of their own. */
const READ_ONLY = new Set([
  'src/storage/inventory.ts',
  'src/grants/paths.ts',
  'src/folder/place.ts',
]);

const reports = (() => {
  const names = reportNames(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
  return [names.json, names.markdown];
})();

/** Joins whose names are made at run time, by the source and the join as
 *  it is written (spaces aside), with the names it can make. */
const RUNTIME: readonly {
  file: string;
  join: string;
  names: readonly string[];
  from: string;
}[] = [
  {
    file: 'src/lifecycle/startAtLogin.ts',
    join: 'path.join(userData, file)',
    names: [
      'settings.json',
      'launcher.json',
      'sessions.db',
      'tool-settings.json',
      'tools/jobs.json',
      'core/grants.json',
    ],
    from: 'Its list of files an earlier run left, only looked for',
  },
  {
    file: 'src/usage/consent.ts',
    join: 'path.join(dir, name)',
    names: ['usage/queue.jsonl', 'usage/install.json'],
    from: 'What is in its folder, deleted as sharing is turned off',
  },
  {
    file: 'src/lifecycle/busy.ts',
    join: 'path.join(this.#deps.dir, name)',
    names: ['core-busy.json.4242.partial'],
    from: 'Half-written busy notes a stopped core left, deleted',
  },
  {
    file: 'src/launcher/db.ts',
    join: 'path.join(dir, name)',
    names: DB_PATHS.map((name) => `${LAUNCHER}${name}`),
    from: 'DB_PATHS, deleted when the database is erased',
  },

  ...['erase.ts', 'layout.ts'].map((file) => ({
    file: `src/launcher/fileIndex/${file}`,
    join: 'path.join(dir, name)',
    names: [...partsOf(INDEX_FILE), ...partsOf(OLDER_FILE)].map(
      (name) => `${LAUNCHER}${name}`,
    ),
    from: 'The files of the index of every layout, and their parts',
  })),
  {
    file: 'src/launcher/fileIndex/writer.ts',
    join: 'path.join(dir, name)',
    names: [...partsOf(INDEX_FILE), ...partsOf(OLDER_FILE)].map(
      (name) => `${LAUNCHER}${name}`,
    ),
    from: 'The files of the index of every layout, and their parts',
  },
  {
    file: 'src/launcher/fileIndex/indexer.ts',
    join: 'path.join(this.deps.dir, name)',
    names: partsOf(INDEX_FILE).map((name) => `${LAUNCHER}${name}`),
    from: 'The parts of the index’s database',
  },
  ...['names.json', 'names.markdown', 'name', 'markdownOf(name)'].map(
    (argument) => ({
      file: 'src/launcher/features/permissionCheck.ts',
      join: `path.join(this.deps.folder, ${argument})`,
      names: reports,
      from: 'Permission Check’s reports, named by when each was made',
    }),
  ),
];

// --- Reading the sources ---------------------------------------------------

const read = (file: string) => readFileSync(path.join(repo, file), 'utf8');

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

const CONSTANT =
  /^\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*(?:'([^'\\\n]*)'|(\d+)|`([^`\\\n]*)`)\s*;/gm;

/** Every constant that is a plain text or number, by its source. */
const constants = new Map<string, Map<string, string>>();
for (const file of ['src', 'shared'].flatMap(sources)) {
  const found = new Map<string, string>();
  for (const match of read(file).matchAll(CONSTANT)) {
    found.set(match[1], match[2] ?? match[3] ?? `\`${match[4]}\``);
  }
  constants.set(file, found);
}

const IMPORT = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(\.[^']*)'/g;

/** The source `file` imports `name` from, if it imports it by name from
 *  one of ours. */
function importedFrom(file: string, name: string): string | null {
  for (const match of read(file).matchAll(IMPORT)) {
    const names = match[1].split(',').map((one) => one.trim());
    if (!names.includes(name)) continue;
    return path.posix.join(path.posix.dirname(file), `${match[2]}.ts`);
  }
  return null;
}

/** A constant's value as `file` sees it: its own, else the one it imports,
 *  else the only one of that name. */
function constant(file: string, name: string): string | null {
  const from = importedFrom(file, name);
  const own =
    constants.get(file)?.get(name) ??
    (from ? constants.get(from)?.get(name) : undefined);
  const value =
    own ??
    (() => {
      const all = [...constants.values()].flatMap((found) =>
        found.has(name) ? [found.get(name) as string] : [],
      );
      return new Set(all).size === 1 ? all[0] : null;
    })();
  if (value === null) return null;
  const home = constants.get(file)?.has(name) ? file : (from ?? file);
  return value.startsWith('`') ? template(home, value.slice(1, -1)) : value;
}

/** A template's text with each `${NAME}` in it worked out, or null. */
function template(file: string, text: string): string | null {
  let missing = false;
  const out = text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_all, name) => {
    const value = constant(file, name);
    if (value === null) missing = true;
    return value ?? '';
  });
  return missing || out.includes('${') ? null : out;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');

/** One argument at `text`'s start: its length and value (null where it
 *  can't be told), or null where it isn't one that can be read at all. */
function argument(
  file: string,
  text: string,
): { length: number; value: string | null } | null {
  const quoted = /^'([^'\\\n]*)'/.exec(text);
  if (quoted) return { length: quoted[0].length, value: quoted[1] };
  const backticked = /^`([^`\\\n]*)`/.exec(text);
  if (backticked) {
    return {
      length: backticked[0].length,
      value: template(file, backticked[1]),
    };
  }
  const named = /^[A-Za-z_$#][\w$.#]*(?:\([\w$.#]*\))?/.exec(text);
  if (named) {
    const value = /^[A-Z][A-Z0-9_]*$/.test(named[0])
      ? constant(file, named[0])
      : null;
    return { length: named[0].length, value };
  }
  return null;
}

type Join = { file: string; text: string; path: string | null };

/** Every join on one of `file`'s folders. */
function joinsIn(file: string, scanned: Scanned): Join[] {
  const text = read(file);
  const joins: Join[] = [];
  for (const [root, prefix] of Object.entries(scanned.roots)) {
    const start = new RegExp(
      `path\\.(?:join|resolve)\\(\\s*${escape(root)}\\s*,\\s*`,
      'g',
    );
    for (const match of text.matchAll(start)) {
      let at = (match.index ?? 0) + match[0].length;
      const names: (string | null)[] = [];
      let readable = true;
      for (;;) {
        const one = argument(file, text.slice(at));
        if (!one) {
          readable = false;
          break;
        }
        names.push(one.value);
        at += one.length;
        const after = /^\s*(,\s*)?/.exec(text.slice(at)) as RegExpExecArray;
        at += after[0].length;
        if (text[at] === ')') break;
        if (!after[1]) {
          readable = false;
          break;
        }
      }
      const written = text
        .slice(match.index, at + 1)
        .replace(/\s+/g, ' ')
        .replace(/\( /g, '(')
        .replace(/ \)/g, ')')
        .replace(/, \)$/, ')');
      const known = readable && names.every((name) => name !== null);
      joins.push({
        file,
        text: written,
        path: known ? `${prefix}${names.join('/')}` : null,
      });
    }
  }
  return joins;
}

/** How many times `file` hands the folder `root` stands for to another
 *  part: every time it is named but to join to it, to make it, or as a
 *  parameter's or a field's name. */
function handedOn(file: string, root: string): number {
  let count = 0;
  for (const line of read(file).split('\n')) {
    const trimmed = line.trim();
    if (/^(\/\/|\/\*|\*)/.test(trimmed)) continue;
    const each = new RegExp(`(?<![\\w$.#'])${escape(root)}(?![\\w$'])`, 'g');
    for (const match of line.matchAll(each)) {
      const before = line.slice(0, match.index);
      const after = line.slice((match.index ?? 0) + match[0].length);
      if (/path\.(?:join|resolve)\(\s*$/.test(before)) continue;
      if (/^\s*(?:export\s+)?(?:const|let)\b[^=]*$/.test(before)) continue;
      if (/^\s*:\s*string\b/.test(after)) continue;
      count += 1;
    }
  }
  return count;
}

const placed = (relative: string) =>
  placeOf(relative) !== null ||
  // A folder whose contents are placed one by one, as the launcher's is.
  FILES.some((entry) => entry.path.startsWith(`${relative}/`));

const joins = Object.entries(SCANNED).flatMap(([file, scanned]) =>
  joinsIn(file, scanned),
);

describe('every name joined to the data folder has a place', () => {
  test('the sources are read', () => {
    // So a source that moves or changes its names fails here, not silently.
    for (const [file, scanned] of Object.entries(SCANNED)) {
      for (const root of Object.keys(scanned.roots)) {
        assert.ok(
          joins.some((join) => join.file === file) || handedOn(file, root) > 0,
          `${file} no longer uses ${root}`,
        );
      }
    }
    assert.ok(joins.filter((join) => join.path !== null).length > 50);
  });

  test('every name read from the sources is placed', () => {
    const missing = joins.filter(
      (join) => join.path !== null && !placed(join.path),
    );
    assert.deepEqual(
      missing.map((join) => `${join.file}: ${join.path}`),
      [],
      'these have no place in the register',
    );
  });

  test('every name made at run time is listed, with where it comes from', () => {
    const unread = joins
      .filter((join) => join.path === null)
      .map((join) => `${join.file}: ${join.text}`);
    const listed = RUNTIME.map((one) => `${one.file}: ${one.join}`);
    assert.deepEqual(
      [...new Set(unread)].filter((one) => !listed.includes(one)),
      [],
      'these are made at run time and aren’t listed in RUNTIME',
    );
    assert.deepEqual(
      listed.filter((one) => !unread.includes(one)),
      [],
      'these are listed in RUNTIME but no longer made',
    );
  });

  test('every name a join made at run time can make is placed', () => {
    for (const one of RUNTIME) {
      assert.ok(one.names.length > 0 && one.from.length > 0, one.join);
      for (const name of one.names) {
        assert.ok(placed(name), `${one.file}: ${name} has no place`);
      }
    }
  });

  test('every part a folder is handed to is read too', () => {
    for (const [file, scanned] of Object.entries(SCANNED)) {
      for (const [root, receivers] of Object.entries(scanned.passes ?? {})) {
        assert.equal(
          handedOn(file, root),
          receivers.length,
          `${file} hands ${root} on a different number of times than listed`,
        );
        for (const receiver of receivers) {
          assert.ok(
            receiver in SCANNED || READ_ONLY.has(receiver),
            `${receiver} is handed a folder but isn’t read`,
          );
        }
      }
    }
  });
});

describe('names easily missed are each where they belong', () => {
  // Each is placed by what it holds: what the person makes moves, what
  // names this Mac's own calendars, folders or devices is this Mac's own,
  // and caches, work under way and sign-ins never leave it.
  const expected: Record<string, 'moves' | 'this-mac' | 'never' | 'split'> = {
    'agenda.json': 'this-mac',
    'agenda-alerts.json': 'moves',
    'notes.json': 'this-mac',
    'meeting-notes.json': 'this-mac',
    'recordings-library.json': 'this-mac',
    'breaks.json': 'moves',
    'core-busy.json': 'never',
    'account/session.bin': 'never',
    'captures/one.png': 'never',
    'previews/one': 'never',
    'engines/one': 'never',
    'ffmpeg/ffmpeg': 'never',
    'shortcuts/one': 'never',
    'recipe-runs/one': 'never',
    'core/grants.json': 'never',
    'launcher/shelf': 'never',
    'launcher/edge-tray': 'never',
    'launcher/folder-rules': 'split',
    'launcher/rates.json': 'never',
    'launcher/icons/one.png': 'never',
    'launcher/favicons/one.png': 'never',
    'launcher/backups/automatic.json': 'never',
    'launcher/screen-text/one.png': 'never',
    'launcher/recording-words/one': 'never',
    'launcher/apps-index.json': 'never',
    'launcher/settings-index.json': 'never',
  };
  for (const [relative, belongs] of Object.entries(expected)) {
    test(relative, () => {
      assert.equal(placeOf(relative)?.belongs, belongs);
      // And the scan reads it from the sources, but for those inside a
      // folder, which the scan reads as the folder.
      const folder = relative.includes('/')
        ? relative.slice(0, relative.lastIndexOf('/'))
        : null;
      assert.ok(
        joins.some(
          (join) =>
            join.path === relative ||
            (folder !== null && join.path === folder) ||
            join.path?.startsWith(`${relative}`),
        ),
        `${relative} isn’t found in the sources`,
      );
    });
  }
});
