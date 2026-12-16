// SPDX-License-Identifier: GPL-3.0-or-later
// Script commands as the Offlane folder is moved, or stops being used,
// with the launcher's own script commands running real scripts: they go on
// running, and what was learnt of each follows it. Everything is in a
// temporary folder, so no test can reach a real Offlane folder or home.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  offlaneRootOfScripts,
  scriptsFolderIn,
} from '../../../shared/folder/scripts';
import { checkRunRequest } from '../../../shared/launcher/commands';
import { scriptIdOf } from '../../../shared/launcher/scripts';
import type { RunResult } from '../../../shared/launcher/types';
import {
  FolderScripts,
  scriptIdOfPlace,
  type ScriptsKept,
  ScriptsNotMoved,
} from '../../../src/folder/scripts';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { ScriptCommands } from '../../../src/launcher/features/scripts';
import { Views } from '../../../src/launcher/views';

// As it really is: macOS's temporary folder is reached through a link.
const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'scripts-moved-')));
const made: ScriptCommands[] = [];
after(() => {
  for (const scripts of made) scripts.stop();
  rmSync(base, { recursive: true, force: true });
});
let homes = 0;

const TIDY =
  '#!/bin/sh\n# @offlane.title Tidy\n# @offlane.mode compact\necho tidy\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** An Offlane folder at `root`: what marks one, and its scripts folder. */
function offlaneFolderAt(root: string) {
  const inFolder = scriptsFolderIn(root);
  mkdirSync(inFolder, { recursive: true, mode: 0o700 });
  chmodSync(inFolder, 0o700);
  writeFileSync(path.join(root, 'support', 'folder.json'), '{}\n');
  return inFolder;
}

/** A home with an Offlane folder in use, the launcher's script commands
 *  over what it keeps, and the scripts folder's mover beside them. */
function setUp() {
  const home = path.join(base, String((homes += 1)));
  const own = path.join(home, 'Library', 'Offlane', 'Scripts');
  mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
  const state = {
    root: path.join(home, 'Offlane') as string | null,
    folder: null as string | null,
    approvals: new Map<string, string>(),
    renamed: new Map<string, string>(),
  };
  const inFolder = offlaneFolderAt(state.root as string);
  state.folder = inFolder;
  const kept: ScriptsKept = {
    folder: () => state.folder,
    approval: (file) => state.approvals.get(file),
    formerKey: () => undefined,
    use: (folder, approvals) => {
      state.folder = folder;
      state.approvals = new Map(approvals);
    },
    rename: (renamed) => {
      for (const [from, to] of renamed) state.renamed.set(from, to);
    },
  };
  const carried: Promise<void>[] = [];
  const scripts: ScriptCommands = new ScriptCommands({
    folder: () => state.folder,
    home: () => home,
    offlaneFolder: () => state.root,
    found: (listed) => void carried.push(folderScripts.carry(listed)),
    approved: (file) => state.approvals.get(file),
    approve: (file, hash) => void state.approvals.set(file, hash),
    views: new Views(() => {}),
    learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
    recordUse: () => {},
    hidePanel: async () => {},
    visible: () => true,
    tell: () => {},
    said: () => {},
  });
  made.push(scripts);
  const folderScripts: FolderScripts = new FolderScripts({
    offlaneFolder: () => state.root,
    own,
    home,
    kept,
    sync: () => scripts.sync(),
  });
  /** Reads the scripts folder, and waits for what was listed to be
   *  carried to the ids it has now. */
  const sync = async () => {
    await scripts.sync();
    await Promise.all(carried.splice(0));
  };
  const idOf = (title: string) => {
    const hit = scripts.search(title).find(({ item }) => item.title === title);
    assert.ok(hit, `no script ${title}`);
    return scriptIdOf(hit.item.id) ?? '';
  };
  /** Runs it as a hotkey does: only one approved runs, with no asking. */
  const runByHotkey = (title: string): Promise<RunResult> => {
    const checked = checkRunRequest(
      { itemId: `script:${idOf(title)}`, action: 'run-script', query: '' },
      new Set(),
      { has: (itemId) => scripts.has(itemId) },
    );
    assert.ok(checked?.kind === 'script');
    return scripts.run(checked, { hotkey: true });
  };
  /** A script in the folder in use, approved as it is. */
  const approved = (name: string, text: string) => {
    const file = path.join(inFolder, name);
    writeFileSync(file, text);
    chmodSync(file, 0o700);
    state.approvals.set(file, sha(text));
    return file;
  };
  return {
    home,
    own,
    inFolder,
    state,
    scripts,
    folderScripts,
    sync,
    idOf,
    runByHotkey,
    approved,
  };
}

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? (result.toast ?? '') : '';

describe('an Offlane folder moved', () => {
  test('the old copy binned, its script commands still run from the new place', async () => {
    const { home, state, folderScripts, sync, idOf, runByHotkey, approved } =
      setUp();
    approved('tidy.sh', TIDY);
    await sync();
    const id = idOf('Tidy');
    assert.equal(toastOf(await runByHotkey('Tidy')), 'tidy');
    // The person copies the folder to another disk, then bins the old one,
    // and Offlane is told where it is now.
    const was = state.root as string;
    const moved = path.join(home, 'Elsewhere', 'Offlane');
    mkdirSync(path.dirname(moved), { recursive: true });
    cpSync(was, moved, { recursive: true });
    const bin = path.join(home, '.Trash');
    mkdirSync(bin);
    renameSync(was, path.join(bin, 'Offlane'));
    state.root = moved;
    await folderScripts.adopt();
    await sync();
    const now = scriptsFolderIn(moved);
    assert.equal(state.folder, now);
    assert.deepEqual(
      [...state.approvals],
      [[path.join(now, 'tidy.sh'), sha(TIDY)]],
    );
    // The same id, so its alias, hotkey and ranking are still its own.
    assert.equal(idOf('Tidy'), id);
    assert.equal(toastOf(await runByHotkey('Tidy')), 'tidy');
  });

  test('the old copy kept elsewhere, the one in use is used all the same', async () => {
    const { home, state, folderScripts, sync, runByHotkey, approved } = setUp();
    approved('tidy.sh', TIDY);
    const moved = path.join(home, 'Elsewhere', 'Offlane');
    mkdirSync(path.dirname(moved), { recursive: true });
    cpSync(state.root as string, moved, { recursive: true });
    state.root = moved;
    await folderScripts.adopt();
    await sync();
    assert.equal(state.folder, scriptsFolderIn(moved));
    assert.equal(toastOf(await runByHotkey('Tidy')), 'tidy');
  });

  test('a changed script isn’t approved in its new place', async () => {
    const { home, state, folderScripts, approved } = setUp();
    approved('tidy.sh', TIDY);
    const moved = path.join(home, 'Elsewhere', 'Offlane');
    mkdirSync(path.dirname(moved), { recursive: true });
    cpSync(state.root as string, moved, { recursive: true });
    writeFileSync(
      path.join(scriptsFolderIn(moved), 'tidy.sh'),
      `${TIDY}rm -rf ~\n`,
    );
    rmSync(state.root as string, { recursive: true });
    state.root = moved;
    await folderScripts.adopt();
    assert.equal(state.folder, scriptsFolderIn(moved));
    assert.deepEqual([...state.approvals], []);
  });

  test('a folder of the person’s own of that shape is left, and moving it offered', async () => {
    const { home, state, folderScripts } = setUp();
    const mine = path.join(home, 'work', 'support', 'scripts');
    mkdirSync(mine, { recursive: true, mode: 0o700 });
    state.folder = mine;
    await folderScripts.adopt();
    assert.equal(state.folder, mine);
    assert.equal(folderScripts.offered(), true);
  });

  test('which folder a scripts folder is of, by its path alone', () => {
    assert.equal(
      offlaneRootOfScripts('/Users/sam/Offlane/support/scripts'),
      '/Users/sam/Offlane',
    );
    assert.equal(
      offlaneRootOfScripts('/Users/sam/Offlane/support/scripts/'),
      '/Users/sam/Offlane',
    );
    for (const not of [
      '/support/scripts',
      '/Users/sam/bin',
      'Offlane/support/scripts',
      '/a/support/other',
    ]) {
      assert.equal(offlaneRootOfScripts(not), null, not);
    }
  });
});

describe('an Offlane folder no longer used', () => {
  test('what was learnt of a script under its place in the folder follows it', async () => {
    const { home, state, sync, idOf, approved } = setUp();
    const file = approved('tidy.sh', TIDY);
    await sync();
    const inFolderId = idOf('Tidy');
    assert.equal(
      inFolderId,
      scriptIdOfPlace(file, { home, folder: state.root }),
    );
    // Let go of, with script commands still using its scripts folder.
    state.root = null;
    await sync();
    const now = idOf('Tidy');
    assert.notEqual(now, inFolderId);
    assert.equal(state.renamed.get(`script:${inFolderId}`), `script:${now}`);
    assert.equal(
      state.renamed.get(`fallback:script:${inFolderId}`),
      `fallback:script:${now}`,
    );
  });

  test('its scripts copied back run from Offlane’s own folder, as what they were', async () => {
    const {
      own,
      inFolder,
      state,
      folderScripts,
      sync,
      idOf,
      runByHotkey,
      approved,
    } = setUp();
    approved('tidy.sh', TIDY);
    await sync();
    const inFolderId = idOf('Tidy');
    await folderScripts.copyBack();
    // Copied: the folder keeps its own, as it stays as it is.
    assert.deepEqual(readdirSync(inFolder), ['tidy.sh']);
    assert.deepEqual(readdirSync(own), ['tidy.sh']);
    assert.equal(state.folder, own);
    assert.deepEqual(
      [...state.approvals],
      [[path.join(own, 'tidy.sh'), sha(TIDY)]],
    );
    state.root = null;
    await sync();
    const now = idOf('Tidy');
    assert.equal(state.renamed.get(`script:${inFolderId}`), `script:${now}`);
    assert.equal(toastOf(await runByHotkey('Tidy')), 'tidy');
  });

  test('copied back while off, they stay off; with a folder of the person’s own, nothing is copied', async () => {
    const off = setUp();
    off.approved('tidy.sh', TIDY);
    off.state.folder = null;
    await off.folderScripts.copyBack();
    assert.equal(off.state.folder, null);
    assert.deepEqual(readdirSync(off.own), ['tidy.sh']);
    const mine = setUp();
    const bin = path.join(mine.home, 'bin');
    mkdirSync(bin, { mode: 0o700 });
    mine.state.folder = bin;
    await mine.folderScripts.copyBack();
    assert.equal(existsSync(mine.own), false);
  });

  test('a copy back that fails says so, without a path, and changes nothing', async () => {
    const { own, inFolder, state, folderScripts, approved } = setUp();
    approved('tidy.sh', TIDY);
    mkdirSync(own, { mode: 0o777 });
    chmodSync(own, 0o777);
    await assert.rejects(folderScripts.copyBack(), (error: Error) => {
      assert.ok(error instanceof ScriptsNotMoved);
      assert.match(error.message, /couldn’t be copied back/);
      assert.equal(error.message.includes(base), false);
      return true;
    });
    assert.equal(state.folder, inFolder);
    assert.deepEqual(readdirSync(own), []);
  });

  test('letting go of the folder copies its scripts back first', async () => {
    const { own, inFolder, state, folderScripts, sync, runByHotkey, approved } =
      setUp();
    approved('tidy.sh', TIDY);
    const inUse = new OfflaneFolderInUse();
    const stopped: string[] = [];
    await inUse.use(state.root as string, async () => {
      // Its scripts are already in Offlane's own folder as it stops.
      stopped.push(readdirSync(own).join(','));
      state.root = null;
    });
    inUse.beforeStopping(() => folderScripts.copyBack());
    await inUse.stopUsing();
    assert.deepEqual(stopped, ['tidy.sh']);
    assert.equal(inUse.now(), null);
    assert.equal(state.folder, own);
    assert.deepEqual(readdirSync(inFolder), ['tidy.sh']);
    await sync();
    assert.equal(toastOf(await runByHotkey('Tidy')), 'tidy');
  });

  test('if they can’t be copied back, the folder isn’t let go of', async () => {
    const { own, inFolder, state, folderScripts, approved } = setUp();
    approved('tidy.sh', TIDY);
    mkdirSync(own, { mode: 0o777 });
    chmodSync(own, 0o777);
    const inUse = new OfflaneFolderInUse();
    let stops = 0;
    await inUse.use(state.root as string, async () => {
      stops += 1;
    });
    inUse.beforeStopping(() => folderScripts.copyBack());
    await assert.rejects(inUse.stopUsing(), ScriptsNotMoved);
    assert.equal(stops, 0);
    assert.notEqual(inUse.now(), null);
    assert.equal(state.folder, inFolder);
  });
});
