// SPDX-License-Identifier: GPL-3.0-or-later
// Updating the Offlane folder through its migrations, on a real temporary
// folder, with made-up support versions 2, 3 and 4, as there has been only
// version 1. An update from 1 to 4 in one go makes the same folder as one
// at a time; it is stopped between every two of its writes and finished at
// the next look; its disk fills; its folder is unplugged half-way; it waits
// for the password; it holds ten thousand items; and a failing migration
// leaves every byte as it was. The folder's path is always given, so no
// test can reach a real Offlane folder, and the clock and the Keychain are
// faked.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  ASIDE,
  BEFORE_KEPT_MS,
  GONE,
  STAGED,
  SWAP_LIST,
} from '../../../shared/folder/migrating';
import { USED_BY, USED_BY_NAME, KEY_LOCK } from '../../../shared/folder/saving';
import { readVersionFile } from '../../../shared/folder/version';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { lockFile, openLocked } from '../../../src/folder/lockedFile';
import {
  BEFORE_DIR,
  dropOldBefore,
  finishSwap,
  listBefore,
  type MigrateDeps,
  type MigrateOp,
  migrateFolder,
  putBack,
} from '../../../src/folder/migrate';
import type { Migration } from '../../../src/folder/migrations';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver, PUT_BACK_FILE } from '../../../src/folder/saver';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';

const NOW = Date.UTC(2027, 2, 2, 9, 14, 0);
const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const KEY = randomBytes(FOLDER_KEY_BYTES);

// ---- Made-up versions 2, 3 and 4

const exists = (at: string) =>
  lstat(at).then(
    () => true,
    () => false,
  );

/** Version 2: quicklinks split over folders by their id's first two
 *  characters. Only what has to move moves. Each made-up migration reads
 *  what to do from `from`, the folder as the step before left it, and
 *  changes only `into`. */
const toTwo: Migration = {
  to: 2,
  needs: 1,
  title: 'Quicklinks split by id',
  async run({ from, into }) {
    const dir = path.join(into, 'quicklinks');
    if (!(await exists(path.join(from, 'quicklinks')))) return;
    for (const name of await readdir(path.join(from, 'quicklinks'))) {
      if (!name.endsWith('.json')) continue;
      const split = path.join(dir, name.slice(0, 2));
      await mkdir(split, { recursive: true, mode: 0o700 });
      await rename(path.join(dir, name), path.join(split, name));
    }
  },
  async check({ from, into }) {
    const before = (await exists(path.join(from, 'quicklinks')))
      ? (await readdir(path.join(from, 'quicklinks'))).filter((name) =>
          name.endsWith('.json'),
        ).length
      : 0;
    let after = 0;
    const dir = path.join(into, 'quicklinks');
    if (await exists(dir)) {
      for (const split of await readdir(dir)) {
        const inner = path.join(dir, split);
        if ((await lstat(inner)).isDirectory()) {
          after += (await readdir(inner)).length;
        }
      }
    }
    return before === after;
  },
};

/** Version 3: colour schemes in a folder of a new name. Older Offlanes
 *  would write the old one, so it needs version 3. */
const toThree: Migration = {
  to: 3,
  needs: 3,
  title: 'Colour schemes renamed',
  async run({ from, into }) {
    if (await exists(path.join(from, 'schemes'))) {
      await rename(
        path.join(into, 'schemes'),
        path.join(into, 'colour-schemes'),
      );
    }
  },
};

/** Version 4: each signature sealed again as a kind of its own, which
 *  needs the folder's key. */
const toFour: Migration = {
  to: 4,
  needs: 3,
  title: 'Signatures sealed anew',
  opensLocked: true,
  async run({ from, into, key }) {
    if (!key) throw new Error('No key.');
    const dir = path.join(from, 'signatures');
    if (!(await exists(dir))) return;
    const out = path.join(into, 'signatures-4');
    await mkdir(out, { mode: 0o700 });
    for (const name of await readdir(dir)) {
      const id = name.replace(/\.locked$/, '');
      const opened = openLocked(await readFile(path.join(dir, name)), key, {
        kind: 'signature',
        id,
      });
      if (!opened.ok) throw new Error('A signature can’t be opened.');
      await writeFile(
        path.join(out, name),
        lockFile(
          opened.content,
          key,
          { kind: 'signature-4', id },
          {
            format: 1,
            needs: 1,
          },
        ),
        { mode: 0o600 },
      );
    }
    await rm(path.join(into, 'signatures'), { recursive: true });
  },
};

const MADE_UP: readonly Migration[] = [toTwo, toThree, toFour];

// ---- The folder

let work: string;
let root: string;
let notes: string;
let folderId: string;

beforeEach(async () => {
  work = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-migrate-')));
  root = path.join(work, 'Offlane');
  notes = path.join(work, 'notes');
  await mkdir(notes);
  folderId = (await makeFolder(root, { writtenBy: '1.0.0', now: () => NOW }))
    .id;
});

afterEach(async () => {
  // Put back what a test made unwritable, so it can be cleared away.
  await chmod(root, 0o700).catch(() => {});
  await rm(work, { recursive: true, force: true });
});

const support = (...names: string[]) => path.join(root, 'support', ...names);

/** Fills the folder as a version 1 folder of someone's: quicklinks,
 *  schemes, signatures, a script, a kind a later Offlane added, and a field
 *  of the version file this Offlane doesn't know. */
async function fill(quicklinks = 3) {
  await mkdir(support('quicklinks'), { recursive: true });
  for (let n = 0; n < quicklinks; n += 1) {
    const id = `q${String(n).padStart(5, '0')}`;
    await writeFile(
      support('quicklinks', `${id}.json`),
      JSON.stringify({ kind: 'quicklink', id, value: { n } }),
    );
  }
  await mkdir(support('schemes'));
  await writeFile(support('schemes', 'sea.json'), '{"name":"Sea"}');
  await mkdir(support('signatures'));
  for (const id of ['s1', 's2']) {
    await writeFile(
      support('signatures', `${id}.locked`),
      lockFile(
        Buffer.from(`signature ${id}`),
        KEY,
        { kind: 'signature', id },
        {
          format: 1,
          needs: 1,
        },
      ),
    );
  }
  await mkdir(support('scripts'), { recursive: true });
  await writeFile(support('scripts', 'hello.sh'), '#!/bin/sh\necho hello\n');
  await chmod(support('scripts', 'hello.sh'), 0o755);
  await mkdir(support('later-kind'));
  await writeFile(support('later-kind', 'x.json'), '{"later":true}');
  const version = JSON.parse(await readFile(support('version.json'), 'utf8'));
  await writeFile(
    support('version.json'),
    JSON.stringify({ ...version, later: { kept: true } }, null, 2),
  );
}

/** Every entry under `dir`: a file's SHA-256 and whether its owner may run
 *  it, a folder, or a link, by its path. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string, rel: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const inner = path.join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) out[name] = 'link';
      else if (entry.isDirectory()) {
        out[name] = 'folder';
        await walk(inner, name);
      } else {
        const info = await lstat(inner);
        // A locked file is sealed afresh each time, so what it holds is
        // compared, as the kind its folder names.
        let bytes: Uint8Array = await readFile(inner);
        if (entry.name.endsWith('.locked')) {
          const kind = path.basename(at).replace(/^signatures/, 'signature');
          const opened = openLocked(bytes, KEY, {
            kind,
            id: entry.name.replace(/\.locked$/, ''),
          });
          assert.ok(opened.ok, name);
          bytes = opened.content;
        }
        const sum = createHash('sha256').update(bytes).digest('hex');
        out[name] = `${sum} ${info.mode & 0o100 ? 'x' : '-'}`;
      }
    }
  };
  await walk(dir, '');
  return out;
}

/** Every byte, and every mode, of the whole folder. */
async function exactly(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string, rel: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const inner = path.join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      const info = await lstat(inner);
      if (info.isDirectory()) {
        out[name] = `folder ${info.mode} ${info.mtimeMs}`;
        await walk(inner, name);
      } else if (info.isFile()) {
        out[name] = `${createHash('sha256')
          .update(await readFile(inner))
          .digest('hex')} ${info.mode} ${info.mtimeMs}`;
      } else {
        out[name] = 'other';
      }
    }
  };
  await walk(dir, '');
  return out;
}

const sameJson = (a: unknown, b: unknown) => {
  try {
    assert.deepEqual(a, b);
    return true;
  } catch {
    return false;
  }
};

const versionOf = async () =>
  readVersionFile(JSON.parse(await readFile(support('version.json'), 'utf8')));

/** What updating the folder from what its version file says needs. */
async function deps(
  to: number,
  more: Partial<MigrateDeps> = {},
): Promise<MigrateDeps> {
  const raw = JSON.parse(await readFile(support('version.json'), 'utf8'));
  return {
    root,
    notes,
    folderId,
    from: raw.version,
    versionFile: raw,
    to,
    migrations: MADE_UP,
    appVersion: '2.4.0',
    now: () => NOW,
    key: KEY,
    stopped: () => false,
    ...more,
  };
}

/** Looks at the folder as its owner does: finishes a swap a stop left,
 *  then updates it if it is older. */
async function lookAgain(to = 4) {
  assert.notEqual(await finishSwap(root, { folderId }), 'stuck');
  const found = await versionOf();
  assert.ok(found);
  if (found.version >= to) return { ok: true as const, version: found.version };
  return migrateFolder(await deps(to));
}

/** The folder as an update from 1 to 4 left it, made in another folder
 *  the same way, to compare with. */
async function madeOnce(quicklinks = 3): Promise<Record<string, string>> {
  await fill(quicklinks);
  const result = await migrateFolder(await deps(4));
  assert.deepEqual(result, { ok: true, version: 4 });
  return tree(root);
}

describe('updating the folder', () => {
  test('1 to 4 in one go, and one at a time, make the same folder', async () => {
    await fill();
    const before = await tree(support());
    const once = await migrateFolder(await deps(4));
    assert.deepEqual(once, { ok: true, version: 4 });
    const inOneGo = await tree(root);

    // The same folder again, made one version at a time.
    await rm(root, { recursive: true });
    await rm(path.join(notes, BEFORE_DIR), { recursive: true });
    folderId = (
      await makeFolder(root, {
        writtenBy: '1.0.0',
        now: () => NOW,
        id: folderId,
      })
    ).id;
    await fill();
    assert.deepEqual(await tree(support()), before);
    for (const to of [2, 3, 4]) {
      assert.deepEqual(await migrateFolder(await deps(to)), {
        ok: true,
        version: to,
      });
    }
    assert.deepEqual(await tree(root), inOneGo);

    const version = await versionOf();
    assert.equal(version?.version, 4);
    assert.equal(version?.needs, 3);
    assert.equal(version?.writtenBy, '2.4.0');
    assert.deepEqual(
      version?.migrated.map(({ from, to }) => [from, to]),
      [
        [1, 2],
        [2, 3],
        [3, 4],
      ],
    );
    assert.equal(version?.migrated[0].at, new Date(NOW).toISOString());
  });

  test('what was moved is where it goes, and what no migration knows is kept', async () => {
    const after = await madeOnce();
    assert.ok(after['support/quicklinks/q0/q00000.json']);
    assert.equal(after['support/quicklinks/q00000.json'], undefined);
    assert.ok(after['support/colour-schemes/sea.json']);
    assert.equal(after['support/schemes'], undefined);
    assert.ok(after['support/signatures-4/s1.locked']);
    assert.equal(
      await readFile(support('later-kind', 'x.json'), 'utf8'),
      '{"later":true}',
    );
    // A key of the version file this Offlane doesn't know is kept.
    const raw = JSON.parse(await readFile(support('version.json'), 'utf8'));
    assert.deepEqual(raw.later, { kept: true });
    // A script still runs: its only copy is the folder's.
    assert.match(after['support/scripts/hello.sh'], / x$/);
    // Nothing of the update is left beside it.
    for (const name of [STAGED, ASIDE, SWAP_LIST]) {
      assert.equal(await exists(path.join(root, name)), false, name);
    }
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
    // The sealed files the update made open with the folder's key, under
    // their new kind.
    const opened = openLocked(
      await readFile(support('signatures-4', 's2.locked')),
      KEY,
      { kind: 'signature-4', id: 's2' },
    );
    assert.ok(opened.ok);
    assert.equal(Buffer.from(opened.content).toString(), 'signature s2');
  });

  test('a copy from before is kept on this Mac, and Put Back restores it', async () => {
    await fill();
    const before = await tree(support());
    assert.deepEqual(await migrateFolder(await deps(4)), {
      ok: true,
      version: 4,
    });
    const kept = await listBefore(notes);
    assert.equal(kept.length, 1);
    assert.deepEqual(kept[0].about, {
      v: 1,
      folderId,
      version: 1,
      at: NOW,
      why: 'update',
    });
    // Made in the folder since the update: kept by the put back too.
    await writeFile(support('scripts', 'new.sh'), 'echo new\n');
    const updated = await tree(support());

    const back = await putBack({
      root,
      notes,
      folderId,
      version: 4,
      now: () => NOW + 1000,
      stopped: () => false,
    });
    assert.deepEqual(back, { ok: true, version: 1 });
    assert.deepEqual(await tree(support()), before);
    // What the folder held is kept on this Mac, the new script with it.
    const all = await listBefore(notes);
    const atPutBack = all.find((each) => each.about?.why === 'put-back');
    assert.ok(atPutBack);
    assert.deepEqual(
      await tree(path.join(notes, BEFORE_DIR, atPutBack.name, 'support')),
      updated,
    );
  });

  test('a copy is kept for 30 days, then deleted', async () => {
    await fill();
    assert.deepEqual(await migrateFolder(await deps(2)), {
      ok: true,
      version: 2,
    });
    await dropOldBefore(notes, NOW + BEFORE_KEPT_MS);
    assert.equal((await listBefore(notes)).length, 1);
    await dropOldBefore(notes, NOW + BEFORE_KEPT_MS + 1);
    assert.equal((await listBefore(notes)).length, 0);
    const back = await putBack({
      root,
      notes,
      folderId,
      version: 2,
      now: () => NOW + BEFORE_KEPT_MS + 1,
      stopped: () => false,
    });
    assert.deepEqual(back, { ok: false, why: 'none' });
  });
});

describe('stopped or failing at the worst moment', () => {
  test('stopped before each step, the next look finishes it the same', async () => {
    const reference = await madeOnce();
    const ops: MigrateOp[] = [];
    // The steps of an update, as one takes them.
    await rm(root, { recursive: true });
    await rm(notes, { recursive: true });
    await mkdir(notes);
    await makeFolder(root, {
      writtenBy: '1.0.0',
      now: () => NOW,
      id: folderId,
    });
    await fill();
    await migrateFolder(await deps(4, { step: (op) => void ops.push(op) }));
    assert.ok(ops.length >= 8, ops.join());

    for (let stopAt = 0; stopAt < ops.length; stopAt += 1) {
      await rm(root, { recursive: true });
      await rm(notes, { recursive: true });
      await mkdir(notes);
      await makeFolder(root, {
        writtenBy: '1.0.0',
        now: () => NOW,
        id: folderId,
      });
      await fill();
      const original = await tree(support());
      let taken = 0;
      const stopped = await migrateFolder(
        await deps(4, {
          step: () => {
            if (taken++ === stopAt) throw new Error('Stopped here.');
          },
        }),
      );
      // Stopped as what was left is cleared away, the update is made, and
      // what was left is cleared at the next look.
      assert.equal(
        stopped.ok,
        ops[stopAt] === 'clear' || ops[stopAt] === 'empty',
        `at ${ops[stopAt]}`,
      );
      // Before the swap begins, the folder is as it was; once it is over,
      // it is the new one; in between, its list says how to finish.
      const listed = await exists(path.join(root, SWAP_LIST));
      if (!listed) {
        const now = await tree(support());
        const whole = Object.fromEntries(
          Object.entries(reference)
            .filter(([name]) => name.startsWith('support/'))
            .map(([name, sum]) => [name.slice('support/'.length), sum]),
        );
        assert.ok(
          sameJson(now, original) || sameJson(now, whole),
          `at ${ops[stopAt]}`,
        );
      }
      const again = await lookAgain();
      assert.deepEqual(again, { ok: true, version: 4 }, `at ${ops[stopAt]}`);
      assert.deepEqual(await tree(root), reference, `at ${ops[stopAt]}`);
    }
  });

  test('each step is checked right after it runs, and its copy goes once the next is checked', async () => {
    await fill();
    const said: string[] = [];
    const copies = async () =>
      (await readdir(root)).filter((name) => name.startsWith(STAGED)).sort();
    const told = (migration: Migration, name: string): Migration => ({
      ...migration,
      async run(folders) {
        said.push(`run ${name}: ${(await copies()).join(' ')}`);
        await migration.run(folders);
      },
      async check(folders) {
        said.push(`check ${name}`);
        return migration.check ? migration.check(folders) : true;
      },
    });
    const result = await migrateFolder(
      await deps(4, {
        migrations: [told(toTwo, '2'), told(toThree, '3'), told(toFour, '4')],
      }),
    );
    assert.deepEqual(result, { ok: true, version: 4 });
    assert.deepEqual(said, [
      `run 2: ${STAGED}-2`,
      'check 2',
      `run 3: ${STAGED}-2 ${STAGED}-3`,
      'check 3',
      `run 4: ${STAGED} ${STAGED}-3`,
      'check 4',
    ]);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
  });

  test('two runs finishing the same written swap at once come to the same folder', async () => {
    const reference = await madeOnce();
    for (const at of ['move-aside', 'move-in', 'write-version'] as const) {
      await rm(root, { recursive: true });
      await rm(notes, { recursive: true });
      await mkdir(notes);
      await makeFolder(root, {
        writtenBy: '1.0.0',
        now: () => NOW,
        id: folderId,
      });
      await fill();
      // Stopped with the list written, just before `at`.
      const stopped = await migrateFolder(
        await deps(4, {
          step: (op) => {
            if (op === at) throw new Error('Stopped here.');
          },
        }),
      );
      assert.equal(stopped.ok, false, at);
      assert.equal(await exists(path.join(root, SWAP_LIST)), true, at);
      // Both take each step together.
      const together = async () => {
        await new Promise((resolve) => setImmediate(resolve));
      };
      const both = await Promise.all([
        finishSwap(root, { folderId, step: together }),
        finishSwap(root, { folderId, step: together }),
      ]);
      for (const each of both) assert.notEqual(each, 'stuck', at);
      // The next look clears what is left, and the folder is the same.
      assert.notEqual(await finishSwap(root, { folderId }), 'stuck', at);
      assert.deepEqual(await tree(root), reference, at);
    }
  });

  test('a Mac that read the swap just before another finished it leaves support in place', async () => {
    await fill();
    const stopped = await migrateFolder(
      await deps(2, {
        step: (op) => {
          if (op === 'move-aside') throw new Error('Stopped here.');
        },
      }),
    );
    assert.equal(stopped.ok, false);
    let once = true;
    await finishSwap(root, {
      folderId,
      step: async (op) => {
        if (op === 'move-aside' && once) {
          once = false;
          assert.equal(await finishSwap(root, { folderId }), 'finished');
        }
      },
    });
    assert.notEqual(await finishSwap(root, { folderId }), 'stuck');
    assert.equal((await versionOf())?.version, 2);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
  });

  test('what is cleared away is renamed first, and one left half cleared goes at the next look', async () => {
    await fill();
    // A stop as the old support was being emptied, under its leftover
    // name.
    const gone = path.join(root, `${GONE}-0123456789ab`);
    await mkdir(path.join(gone, 'quicklinks'), { recursive: true });
    await writeFile(path.join(gone, 'quicklinks', 'q.json'), '{}');
    // Names like it that aren't ours are left alone.
    await mkdir(path.join(root, `${GONE}-not-ours`));
    assert.equal(await finishSwap(root, { folderId }), 'nothing');
    assert.equal(await exists(gone), false);
    assert.equal(await exists(path.join(root, `${GONE}-not-ours`)), true);
    await rm(path.join(root, `${GONE}-not-ours`), { recursive: true });

    // An update clears the old support through a leftover name: the old
    // place is gone before it is emptied.
    const seen: string[][] = [];
    assert.deepEqual(
      await migrateFolder(
        await deps(2, {
          step: async (op) => {
            if (op === 'empty') seen.push((await readdir(root)).sort());
          },
        }),
      ),
      { ok: true, version: 2 },
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, 3);
    assert.deepEqual(seen[0].slice(1), ['data', 'support']);
    assert.match(seen[0][0], /^\.offlane-support-gone-[0-9a-f]{12}$/);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
  });

  test('a half-made copy, and a list half written, are cleared away', async () => {
    await fill();
    const original = await exactly(root);
    await mkdir(path.join(root, STAGED));
    await writeFile(path.join(root, STAGED, 'part'), 'half');
    await mkdir(path.join(root, `${STAGED}-2`));
    await writeFile(path.join(root, `${STAGED}-2`, 'part'), 'whole');
    await mkdir(path.join(root, '.offlane-moving-0123456789ab'));
    await writeFile(path.join(root, `${SWAP_LIST}.a1b2c3.tmp`), '{"v":');
    assert.equal(await finishSwap(root, { folderId }), 'nothing');
    assert.deepEqual(
      Object.keys(await exactly(root)).sort(),
      Object.keys(original).sort(),
    );
  });

  test('a swap whose list can’t be read, or whose places were changed by hand, touches nothing', async () => {
    await fill();
    await writeFile(path.join(root, SWAP_LIST), 'not a list');
    await mkdir(path.join(root, STAGED));
    const before = await exactly(root);
    assert.equal(await finishSwap(root, { folderId }), 'stuck');
    assert.deepEqual(await exactly(root), before);

    // A sound list, for another folder.
    await writeFile(
      path.join(root, SWAP_LIST),
      JSON.stringify({
        v: 1,
        folderId: '00000000-0000-4000-8000-000000000000',
        why: 'update',
        from: 1,
        to: 2,
        versionFile: null,
      }),
    );
    const then = await exactly(root);
    assert.equal(await finishSwap(root, { folderId }), 'stuck');
    assert.deepEqual(await exactly(root), then);
    // Refused too by an update, which changes nothing.
    assert.equal((await migrateFolder(await deps(4))).ok, false);
    assert.deepEqual(await exactly(root), then);
  });

  test('a list that is there but can’t be read now is never taken as no list', async () => {
    await fill();
    // Stopped once the new folder is in, before its version file is.
    const stopped = await migrateFolder(
      await deps(4, {
        step: (op) => {
          if (op === 'write-version') throw new Error('Stopped here.');
        },
      }),
    );
    assert.equal(stopped.ok, false);
    assert.ok(await exists(path.join(root, ASIDE)));
    const list = await readFile(path.join(root, SWAP_LIST), 'utf8');
    // The list can't be read for now: here, too long to be read, as a disk
    // that fails to read it would have it.
    await writeFile(
      path.join(root, SWAP_LIST),
      list.trimEnd() + ' '.repeat(100 * 1024),
    );
    const before = await exactly(root);
    assert.equal(await finishSwap(root, { folderId }), 'stuck');
    assert.deepEqual(await exactly(root), before);

    // Once it can be read again, the swap is finished as ever.
    await writeFile(path.join(root, SWAP_LIST), list);
    assert.equal(await finishSwap(root, { folderId }), 'finished');
    assert.equal((await versionOf())?.version, 4);
    assert.equal(await exists(path.join(root, ASIDE)), false);
  });

  test('a failing migration leaves every byte as it was', async () => {
    await fill();
    const before = await exactly(root);
    const failing: Migration = {
      to: 3,
      needs: 3,
      title: 'Fails half-way',
      async run({ into }) {
        await writeFile(path.join(into, 'half.json'), '{}');
        await rm(path.join(into, 'schemes'), { recursive: true });
        throw new Error('A migration failed.');
      },
    };
    const result = await migrateFolder(
      await deps(4, { migrations: [toTwo, failing, toFour] }),
    );
    assert.deepEqual(result, { ok: false, why: 'failed' });
    assert.deepEqual(await exactly(root), before);
    // No copy is kept of a folder that didn't change.
    assert.deepEqual(await listBefore(notes), []);
  });

  test('a migration whose count is short is never swapped in', async () => {
    await fill();
    const before = await exactly(root);
    const losing: Migration = {
      ...toTwo,
      async run(folders) {
        await toTwo.run(folders);
        const split = path.join(folders.into, 'quicklinks', 'q0');
        await rm(path.join(split, (await readdir(split))[0]));
      },
    };
    const result = await migrateFolder(await deps(2, { migrations: [losing] }));
    assert.deepEqual(result, { ok: false, why: 'failed' });
    assert.deepEqual(await exactly(root), before);
  });

  test('a migration that leaves a link is never swapped in', async () => {
    await fill();
    const before = await exactly(root);
    const linking: Migration = {
      to: 2,
      needs: 1,
      title: 'Leaves a link',
      async run({ into }) {
        await symlink('/etc/hosts', path.join(into, 'hosts'));
      },
    };
    const result = await migrateFolder(
      await deps(2, { migrations: [linking] }),
    );
    assert.deepEqual(result, { ok: false, why: 'failed' });
    assert.deepEqual(await exactly(root), before);
  });

  test('a link in the folder is never followed, and nothing is changed for it', async () => {
    await fill();
    await symlink('/etc', support('a-link'));
    const before = await exactly(root);
    const result = await migrateFolder(await deps(4));
    assert.equal(result.ok, false);
    assert.deepEqual(await exactly(root), before);
  });

  test('the disk full: nothing changes, and the fault is said', async () => {
    await fill();
    const before = await exactly(root);
    const full = Object.assign(new Error('No space left on device'), {
      code: 'ENOSPC',
    });
    for (const at of ['copy-before', 'copy-staged', 'check'] as MigrateOp[]) {
      const result = await migrateFolder(
        await deps(4, {
          step: (op) => {
            if (op === at) throw full;
          },
        }),
      );
      // The copy from before is the only thing written on this Mac's own
      // disk, not the folder's, and is said so.
      assert.deepEqual(
        result,
        {
          ok: false,
          why: 'failed',
          fault: 'full',
          ...(at === 'copy-before' && { onThisMac: true }),
        },
        at,
      );
      assert.deepEqual(await exactly(root), before, at);
      assert.deepEqual(await listBefore(notes), [], at);
    }
  });

  test('unplugged half-way through the swap: finished when it’s back', async () => {
    const reference = await madeOnce();
    await rm(root, { recursive: true });
    await rm(notes, { recursive: true });
    await mkdir(notes);
    await makeFolder(root, {
      writtenBy: '1.0.0',
      now: () => NOW,
      id: folderId,
    });
    await fill();
    const away = `${root}-unplugged`;
    const result = await migrateFolder(
      await deps(4, {
        step: async (op) => {
          // The disk goes just as the new support is moved in.
          if (op === 'move-in') await rename(root, away);
        },
      }),
    );
    assert.deepEqual(result, {
      ok: false,
      why: 'failed',
      fault: 'away',
    });
    // While away, a look at it finds nothing to do, and makes nothing.
    assert.equal(await finishSwap(root, { folderId }), 'nothing');
    assert.equal(await exists(root), false);
    // Back again: the swap is finished from its list.
    await rename(away, root);
    assert.equal(await finishSwap(root, { folderId }), 'finished');
    assert.deepEqual(await tree(root), reference);
  });

  test('a stop asked for before the swap gives the update up, leaving the folder as it was', async () => {
    await fill();
    const before = await exactly(root);
    let stop = false;
    const result = await migrateFolder(
      await deps(4, {
        stopped: () => stop,
        step: (op) => {
          if (op === 'run') stop = true;
        },
      }),
    );
    assert.deepEqual(result, { ok: false, why: 'stopped' });
    assert.deepEqual(await exactly(root), before);
  });
});

describe('what is locked', () => {
  test('a migration that opens locked files waits for the password, changing nothing', async () => {
    await fill();
    const before = await exactly(root);
    const waiting = await migrateFolder(await deps(4, { key: null }));
    assert.deepEqual(waiting, { ok: false, why: 'password' });
    assert.deepEqual(await exactly(root), before);
    assert.deepEqual(await listBefore(notes), []);
    // One that doesn't open them goes on without it.
    assert.deepEqual(await migrateFolder(await deps(3, { key: null })), {
      ok: true,
      version: 3,
    });
    assert.deepEqual(await migrateFolder(await deps(4)), {
      ok: true,
      version: 4,
    });
  });

  test('with another key, what it can’t open fails it, and nothing changes', async () => {
    await fill();
    const before = await exactly(root);
    const result = await migrateFolder(
      await deps(4, { key: randomBytes(FOLDER_KEY_BYTES) }),
    );
    assert.deepEqual(result, { ok: false, why: 'failed' });
    assert.deepEqual(await exactly(root), before);
  });
});

test('ten thousand items are updated, every one of them', async () => {
  await fill(10_000);
  assert.deepEqual(await migrateFolder(await deps(4)), {
    ok: true,
    version: 4,
  });
  let count = 0;
  for (const split of await readdir(support('quicklinks'))) {
    count += (await readdir(support('quicklinks', split))).length;
  }
  assert.equal(count, 10_000);
});

// ---- The folder's owner

class FakeClock implements Clock {
  at = NOW;
  now = () => this.at;
  wait = () => () => {};
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

describe('the folder’s owner updates it as it opens it', () => {
  async function owner(
    migrations: readonly Migration[],
    key: Buffer | null = KEY,
  ) {
    return new FolderSaver({
      root,
      folderId,
      notes,
      writer: folderOps(root),
      macId: async () => MAC,
      macKey: { read: async () => key },
      sealer,
      writtenBy: '2.4.0',
      migrations,
      supportVersion: 4,
      clock: new FakeClock(),
    });
  }

  /** Gives the folder a password, so its key is the one this Mac keeps. */
  async function lockWithKey() {
    const lock = await lockFolderKey(
      KEY,
      'correct horse battery',
      folderId,
      10,
    );
    const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    await writeFile(
      support('folder.json'),
      JSON.stringify({ ...own, [KEY_LOCK]: lock, [USED_BY]: MAC }),
    );
  }

  test('an older folder is updated, then saved to as ever', async () => {
    await fill();
    await lockWithKey();
    const saver = await owner(MADE_UP);
    await saver.start();
    const status = saver.status();
    assert.equal(status.state, 'ready');
    assert.equal(status.version, 4);
    assert.equal(status.migration, undefined);
    assert.deepEqual(status.before, { at: NOW, version: 1 });
    assert.equal((await versionOf())?.version, 4);
    await saver.stop();
  });

  test('without the password it waits, and writes nothing to the folder', async () => {
    await fill();
    await lockWithKey();
    const before = await exactly(root);
    const saver = await owner(MADE_UP, null);
    await saver.start();
    assert.equal(saver.status().state, 'migrating');
    assert.deepEqual(saver.status().migration, {
      state: 'password',
      from: 1,
      to: 4,
    });
    assert.deepEqual(await exactly(root), before);
    await saver.stop();
  });

  test('one that fails says so, and Try Again makes it once it can', async () => {
    await fill();
    await lockWithKey();
    const before = await exactly(root);
    let fail = true;
    const flaky: Migration = {
      ...toThree,
      async run(folders) {
        if (fail) throw new Error('Not this time.');
        await toThree.run(folders);
      },
    };
    const saver = await owner([toTwo, flaky, toFour]);
    await saver.start();
    assert.equal(saver.status().state, 'migrating');
    assert.equal(saver.status().migration?.state, 'failed');
    assert.deepEqual(await exactly(root), before);
    // Looked at again, it isn't made again by itself.
    await saver.start();
    assert.equal(saver.status().migration?.state, 'failed');
    fail = false;
    await saver.updateAgain();
    assert.equal(saver.status().state, 'ready');
    assert.equal(saver.status().version, 4);
    await saver.stop();
  });

  test('this Mac’s disk full as the copy from before is kept says so, and waits for Try Again', async () => {
    await fill();
    await lockWithKey();
    const before = await exactly(root);
    let full = true;
    let tries = 0;
    const saver = new FolderSaver({
      root,
      folderId,
      notes,
      writer: folderOps(root),
      macId: async () => MAC,
      macKey: { read: async () => KEY },
      sealer,
      writtenBy: '2.4.0',
      migrations: MADE_UP,
      supportVersion: 4,
      clock: new FakeClock(),
      migrateStep: (op) => {
        if (op !== 'copy-before') return;
        tries += 1;
        if (full) {
          throw Object.assign(new Error('No space left on device'), {
            code: 'ENOSPC',
          });
        }
      },
    });
    await saver.start();
    // The folder itself is fine: its state isn't full, only the update
    // waits.
    assert.equal(saver.status().state, 'migrating');
    assert.equal(saver.status().migration?.state, 'mac-full');
    assert.deepEqual(await exactly(root), before);
    // Looked at again, it isn't tried again by itself.
    await saver.start();
    assert.equal(saver.status().migration?.state, 'mac-full');
    assert.equal(tries, 1);
    full = false;
    await saver.updateAgain();
    assert.equal(tries, 2);
    assert.equal(saver.status().state, 'ready');
    assert.equal(saver.status().version, 4);
    await saver.stop();
  });

  test('given up because Offlane is stopping, it isn’t said to have failed', async () => {
    await fill();
    await lockWithKey();
    const before = await exactly(root);
    // Offlane stops in the middle of the update, and its time to finish
    // is up at once.
    let quitting = false;
    const clock: Clock = {
      now: () => NOW,
      wait: (_ms, then) => {
        if (quitting) setImmediate(then);
        return () => {};
      },
    };
    let stopping: Promise<void> | null = null;
    const saver: FolderSaver = new FolderSaver({
      root,
      folderId,
      notes,
      writer: folderOps(root),
      macId: async () => MAC,
      macKey: { read: async () => KEY },
      sealer,
      writtenBy: '2.4.0',
      migrations: MADE_UP,
      supportVersion: 4,
      clock,
      migrateStep: async (op) => {
        if (op !== 'run' || quitting) return;
        quitting = true;
        stopping = saver.stop();
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    });
    await saver.start();
    await stopping;
    assert.ok(quitting);
    assert.equal(saver.status().migration?.state, 'waiting');
    assert.deepEqual(await exactly(root), before);
    assert.deepEqual(await listBefore(notes), []);
  });

  test('an update another Mac is making is never cleared away from this one', async () => {
    await fill();
    const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    await writeFile(
      support('folder.json'),
      JSON.stringify({
        ...own,
        [USED_BY]: '16fd2706-8baf-433b-82eb-8c7fada847da',
      }),
    );
    // The other Mac is part of the way through copying `support` for its
    // update, with no list written yet.
    await mkdir(path.join(root, STAGED, 'quicklinks'), { recursive: true });
    await writeFile(path.join(root, STAGED, 'quicklinks', 'q.json'), '{}');
    await mkdir(path.join(root, `${STAGED}-2`));
    const before = await exactly(root);
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.equal(saver.status().state, 'elsewhere');
    assert.deepEqual(await exactly(root), before);
    await saver.stop();
  });

  test('a half-done swap in a folder another Mac uses is left as it is', async () => {
    for (const at of ['move-aside', 'move-in', 'write-version'] as const) {
      await rm(root, { recursive: true });
      await rm(notes, { recursive: true });
      await mkdir(notes);
      await makeFolder(root, {
        writtenBy: '1.0.0',
        now: () => NOW,
        id: folderId,
      });
      await fill();
      const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
      await writeFile(
        support('folder.json'),
        JSON.stringify({
          ...own,
          [USED_BY]: '16fd2706-8baf-433b-82eb-8c7fada847da',
        }),
      );
      // The other Mac stopped part of the way through its swap.
      const stopped = await migrateFolder(
        await deps(4, {
          step: (op) => {
            if (op === at) throw new Error('Stopped here.');
          },
        }),
      );
      assert.equal(stopped.ok, false, at);
      const before = await exactly(root);
      const saver = await owner(MADE_UP);
      await saver.start();
      assert.equal(saver.status().state, 'elsewhere', at);
      assert.deepEqual(await exactly(root), before, at);
      // Taken on here, this Mac finishes the swap, then names itself.
      await saver.useHere();
      assert.equal(saver.status().state, 'ready', at);
      assert.equal(saver.status().version, 4, at);
      const now = JSON.parse(await readFile(support('folder.json'), 'utf8'));
      assert.equal(now[USED_BY], MAC, at);
      assert.deepEqual((await readdir(root)).sort(), ['data', 'support'], at);
      await saver.stop();
    }
  });

  test('a folder left mid-swap by another Mac, chosen to be used here, is finished, then named as this Mac’s', async () => {
    for (const at of ['move-aside', 'move-in', 'write-version'] as const) {
      await rm(root, { recursive: true });
      await rm(notes, { recursive: true });
      await mkdir(notes);
      await makeFolder(root, {
        writtenBy: '1.0.0',
        now: () => NOW,
        id: folderId,
      });
      await fill();
      const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
      await writeFile(
        support('folder.json'),
        JSON.stringify({
          ...own,
          [USED_BY]: '16fd2706-8baf-433b-82eb-8c7fada847da',
        }),
      );
      const stopped = await migrateFolder(
        await deps(4, {
          step: (op) => {
            if (op === at) throw new Error('Stopped here.');
          },
        }),
      );
      assert.equal(stopped.ok, false, at);
      const saver = await owner(MADE_UP);
      await saver.beginOpening({ clash: 'both', setUpLike: false });
      await saver.start();
      assert.notEqual(saver.status().state, 'elsewhere', at);
      assert.notEqual(saver.status().state, 'damaged', at);
      assert.equal(saver.status().version, 4, at);
      const now = JSON.parse(await readFile(support('folder.json'), 'utf8'));
      assert.equal(now[USED_BY], MAC, at);
      assert.deepEqual((await readdir(root)).sort(), ['data', 'support'], at);
      await saver.stop();
    }
  });

  test('a choice to use the folder here, noted before another Mac’s swap stopped, finishes that swap at the next start', async () => {
    await fill();
    const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    await writeFile(
      support('folder.json'),
      JSON.stringify({
        ...own,
        [USED_BY]: '16fd2706-8baf-433b-82eb-8c7fada847da',
      }),
    );
    // Chosen here, and Offlane stopped before it looked at the folder.
    const first = await owner(MADE_UP);
    await first.beginOpening({ clash: 'both', setUpLike: false });
    // The other Mac then stopped part of the way through its swap.
    const stopped = await migrateFolder(
      await deps(4, {
        step: (op) => {
          if (op === 'move-in') throw new Error('Stopped here.');
        },
      }),
    );
    assert.equal(stopped.ok, false);
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.notEqual(saver.status().state, 'elsewhere');
    assert.equal(saver.status().version, 4);
    const now = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    assert.equal(now[USED_BY], MAC);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'support']);
    await saver.stop();
  });

  test('put back keeps which Mac uses the folder, its name, and a password set since', async () => {
    await fill();
    const first = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    assert.equal(first[KEY_LOCK], undefined);
    assert.deepEqual(await migrateFolder(await deps(4)), {
      ok: true,
      version: 4,
    });
    // Since the update, another Mac took the folder on, and a password
    // was set.
    const other = '16fd2706-8baf-433b-82eb-8c7fada847da';
    const named = { mac: other, name: 'Studio' };
    const lock = await lockFolderKey(KEY, 'a later password', folderId, 10);
    const now = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    await writeFile(
      support('folder.json'),
      JSON.stringify({
        ...now,
        [USED_BY]: other,
        [USED_BY_NAME]: named,
        [KEY_LOCK]: lock,
      }),
    );
    const put = await putBack({
      root,
      notes,
      folderId,
      version: 4,
      now: () => NOW + 1000,
      stopped: () => false,
    });
    assert.deepEqual(put, { ok: true, version: 1 });
    assert.equal((await versionOf())?.version, 1);
    const after = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    assert.equal(after.id, folderId);
    assert.equal(after[USED_BY], other);
    assert.deepEqual(after[USED_BY_NAME], named);
    assert.deepEqual(after[KEY_LOCK], lock);

    // And a password taken away since isn't put back either.
    await migrateFolder(await deps(4));
    const locked = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    delete locked[KEY_LOCK];
    await writeFile(support('folder.json'), JSON.stringify(locked));
    await putBack({
      root,
      notes,
      folderId,
      version: 4,
      now: () => NOW + 2000,
      stopped: () => false,
    });
    const last = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    assert.equal(last[KEY_LOCK], undefined);
    assert.equal(last[USED_BY], other);
  });

  test('put back, it isn’t updated again until Try Again', async () => {
    await fill();
    await lockWithKey();
    const original = await tree(support());
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.equal(saver.status().version, 4);
    assert.equal(await saver.putBack(), true);
    assert.equal(saver.status().state, 'migrating');
    assert.equal(saver.status().migration?.state, 'put-back');
    const put = await tree(support());
    // As it was, but for this Mac's claim on it, made once it was opened.
    assert.deepEqual(Object.keys(put).sort(), Object.keys(original).sort());
    assert.equal(
      put['support/quicklinks/q00000.json'],
      original['support/quicklinks/q00000.json'],
    );
    // A new start leaves it as it is.
    await saver.start();
    assert.equal(saver.status().migration?.state, 'put-back');
    assert.equal((await versionOf())?.version, 1);
    assert.equal(await exists(path.join(notes, PUT_BACK_FILE)), true);
    await saver.updateAgain();
    assert.equal(saver.status().state, 'ready');
    assert.equal((await versionOf())?.version, 4);
    assert.equal(await exists(path.join(notes, PUT_BACK_FILE)), false);
    await saver.stop();
  });

  test('a swap a stop left is finished before anything reads the folder', async () => {
    await fill();
    await lockWithKey();
    let taken = 0;
    const stopped = await migrateFolder(
      await deps(4, {
        step: (op) => {
          taken += 1;
          if (op === 'move-in') throw new Error('Stopped here.');
        },
      }),
    );
    assert.equal(stopped.ok, false);
    assert.ok(taken > 0);
    // support is aside: the folder can't be read until the swap is done.
    assert.equal(await exists(support()), false);
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.equal(saver.status().state, 'ready');
    assert.equal(saver.status().version, 4);
    await saver.stop();
  });

  test('a folder another Mac uses is never updated from this one', async () => {
    await fill();
    const own = JSON.parse(await readFile(support('folder.json'), 'utf8'));
    await writeFile(
      support('folder.json'),
      JSON.stringify({
        ...own,
        [USED_BY]: '16fd2706-8baf-433b-82eb-8c7fada847da',
      }),
    );
    const before = await exactly(root);
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.equal(saver.status().state, 'elsewhere');
    assert.deepEqual(await exactly(root), before);
    await saver.stop();
  });

  test('a copy from before that is too old isn’t offered', async () => {
    await fill();
    await lockWithKey();
    const saver = await owner(MADE_UP);
    await saver.start();
    assert.ok(saver.status().before);
    // Its date moved back past 30 days.
    const [kept] = await listBefore(notes);
    const about = path.join(notes, BEFORE_DIR, kept.name, 'about.json');
    const note = JSON.parse(await readFile(about, 'utf8'));
    await writeFile(
      about,
      JSON.stringify({ ...note, at: NOW - BEFORE_KEPT_MS - 1 }),
    );
    await utimes(about, new Date(), new Date());
    await saver.start();
    assert.equal(saver.status().before, undefined);
    assert.deepEqual(await listBefore(notes), []);
    await saver.stop();
  });
});
