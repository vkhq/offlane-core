// SPDX-License-Identifier: GPL-3.0-or-later
// Every file a running core keeps has a place in the Offlane folder's
// register. A whole core, its launcher included, is put together over a
// temporary data folder, used through its methods as the app would, and
// stopped; then every file and folder it left, and every table in every
// database among them, must be in the register. So a new file can't be kept
// without saying where it belongs. Nothing here reaches a real data folder.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { type Core, composeCore, type ToolModules } from '../../../src/compose';
import {
  FixturePasteboard,
  fixtureFinders,
  STAND_IN_ACCESS,
  testElectron,
} from '../../../src/launcher/testServer';
import {
  APP_SETTINGS,
  LAUNCHER_FIELDS,
  LAUNCHER_SETTINGS,
  placeOf,
  TABLES,
} from '../../../shared/folder/register';
import {
  connectionOf,
  LOCAL_CONNECTION,
  localOwner,
} from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';

const NO_TOOLS: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

const app: CallContext = {
  principal: { kind: 'app' },
  scopes: scopesFor({ kind: 'app' }),
  owner: localOwner(1),
  signal: new AbortController().signal,
  audit: () => {},
};

let folder = '';
let userData = '';
/** Every path the core left in its data folder, `/` between names. */
let kept: string[] = [];

/** Calls a method as the app would; it must answer. */
async function call(core: Core, method: string, params: unknown) {
  const outcome = await core.registry.call(method, app, params);
  assert.ok('result' in outcome, `${method}: ${JSON.stringify(outcome)}`);
  return outcome.result;
}

before(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olr-')));
  const home = path.join(folder, 'home');
  userData = path.join(folder, 'data');
  await mkdir(userData, { recursive: true });
  await mkdir(path.join(folder, 'tmp'));
  await mkdir(path.join(home, 'Downloads'), { recursive: true });
  const core = composeCore({
    dataRoot: userData,
    isPackaged: false,
    target: `${process.platform}-${process.arch}`,
    electron: testElectron({
      folder,
      home,
      pasteboard: new FixturePasteboard(),
      log: () => {},
      quit: () => {},
    }),
    tools: NO_TOOLS,
    launcher: true,
    launcherAlone: true,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: path.join(folder, 'tmp'),
    feed: null,
    env: {},
    launcherFinders: fixtureFinders(home),
    launcherAccess: () => STAND_IN_ACCESS,
  });
  try {
    core.start();
    await core.launcher?.service.warm();
    // What a person does on a first day: settings changed, the launcher's
    // too, a page of Pad written, a project kept, break nudges turned on,
    // and History and the storage page looked at.
    await call(core, 'settings.update', { maxConcurrent: 2 });
    await call(core, 'launcher.settings.set', {
      slimStart: true,
      clipboardHistory: { enabled: true },
    });
    await call(core, 'pad.create', { text: 'A page' });
    await call(core, 'projects.save', { project: { name: 'Work' } });
    await call(core, 'breaks.set', { on: true });
    await call(core, 'sessions.list', {});
    await call(core, 'storage.report', {});
  } finally {
    await core.shutdown();
  }
  const entries = await readdir(userData, {
    recursive: true,
    withFileTypes: true,
  });
  kept = entries.map((entry) =>
    path
      .relative(userData, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join('/'),
  );
});

after(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
});

describe('a core’s data folder', () => {
  test('holds what a first day keeps', () => {
    for (const relative of [
      'settings.json',
      'launcher.json',
      'sessions.db',
      'launcher/launcher.db',
      'launcher/projects',
      'breaks.json',
    ]) {
      assert.ok(kept.includes(relative), `${relative} wasn’t made`);
    }
  });

  test('every file and folder in it has a place', () => {
    // A folder is placed by what is in it, when it isn't itself listed.
    const missing = kept.filter(
      (relative) =>
        !placeOf(relative) &&
        !kept.some(
          (inside) => inside.startsWith(`${relative}/`) && placeOf(inside),
        ),
    );
    assert.deepEqual(missing, [], `${missing.join(', ')} have no place`);
  });

  test('every table in every database has a place', async () => {
    let databases = 0;
    for (const relative of kept) {
      const placed = placeOf(relative);
      if (
        !placed ||
        placed.belongs !== 'split' ||
        placed.by !== 'tables' ||
        // What SQLite keeps beside a database goes with it.
        !relative.endsWith('.db')
      ) {
        continue;
      }
      databases += 1;
      const tables = TABLES[placed.path as keyof typeof TABLES] as Record<
        string,
        unknown
      >;
      const db = new DatabaseSync(path.join(userData, relative), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare(
            "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
          )
          .all() as { name: string }[];
        assert.ok(rows.length > 0, relative);
        for (const { name } of rows) {
          assert.ok(name in tables, `${relative}’s ${name} has no place`);
        }
      } finally {
        db.close();
      }
    }
    assert.ok(databases >= 3, 'the databases weren’t found');
  });

  test('every setting and field it wrote has a place', async () => {
    const settings = JSON.parse(
      await readFile(path.join(userData, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    for (const key of Object.keys(settings)) {
      assert.ok(key in APP_SETTINGS, `the setting ${key} has no place`);
    }
    const launcher = JSON.parse(
      await readFile(path.join(userData, 'launcher.json'), 'utf8'),
    ) as Record<string, unknown>;
    for (const key of Object.keys(launcher)) {
      assert.ok(key in LAUNCHER_FIELDS, `launcher.json’s ${key} has no place`);
    }
    const own = launcher.settings as Record<string, unknown>;
    assert.ok(Object.keys(own).length > 0);
    for (const key of Object.keys(own)) {
      assert.ok(key in LAUNCHER_SETTINGS, `the setting ${key} has no place`);
    }
  });
});
