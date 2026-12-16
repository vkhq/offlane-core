// SPDX-License-Identifier: GPL-3.0-or-later
// The files an AI app may name, on real files: only inside the folders the
// person gave it, never through a link or a second name that leads out,
// never in the places Offlane never opens, and only the very file that was
// checked, even if something is swapped between the check and the open.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInput,
  closeAll,
  grantFolderName,
  grantOutputFolder,
  hidden,
  inputPath,
  type InputRules,
  mostInputs,
  openChecked,
  openGrantedInput,
  openGrantedInputs,
  PathError,
  type PathRefusal,
  within,
} from '../../../src/grants/paths';
import { canWrite } from '../../../src/tools/outputFolder';
import type { Scope } from '../../../shared/core/scopes';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'grant-paths-')));
after(() => rmSync(root, { recursive: true, force: true }));

const home = path.join(root, 'home');
const userData = path.join(home, 'Library', 'Application Support', 'Offlane');
const movies = path.join(home, 'Movies');
const documents = path.join(home, 'Documents');
const elsewhere = path.join(root, 'elsewhere');
for (const dir of [userData, movies, documents, elsewhere]) {
  mkdirSync(dir, { recursive: true });
}

const put = (file: string, body = 'some bytes') => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  return file;
};

const fileScopes: Scope[] = ['catalog.read', 'tools.run', 'files.granted'];

const rules = (more: Partial<InputRules> = {}): InputRules => ({
  grant: { scopes: fileScopes, folders: [movies] },
  home,
  userData,
  ...more,
});

async function refusedFor(
  work: Promise<unknown>,
  reason: PathRefusal,
): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof PathError, String(error));
    assert.equal(error.reason, reason);
    // Never the path, nor any part of where things are.
    assert.ok(!error.message.includes('/'), error.message);
    assert.ok(!error.message.includes(root), error.message);
    return true;
  });
}

describe('a path as sent', () => {
  test('must be absolute, printable and free of . and ..', () => {
    const bad = [
      undefined,
      null,
      42,
      {},
      ['/a'],
      '',
      'relative/file.mov',
      '~/Movies/a.mov',
      '/a/../b',
      '/a/./b',
      '/a/..',
      '/a\nb.mov',
      '/a\rb.mov',
      '/a\u0000b',
      '/a‮b.mov',
      '/a b',
      `/${'a'.repeat(1100)}`,
    ];
    for (const raw of bad) {
      assert.throws(
        () => inputPath(raw),
        (error: unknown) =>
          error instanceof PathError && error.reason === 'malformed',
        JSON.stringify(raw),
      );
    }
    assert.equal(inputPath('/a//b.mov'), '/a/b.mov');
    assert.equal(inputPath('/a/..b/c...mov'), '/a/..b/c...mov');
  });

  test('within compares whole names, not the start of one', () => {
    assert.ok(within('/a/b', '/a'));
    assert.ok(within('/a', '/a'));
    assert.ok(!within('/ab/c', '/a'));
    assert.ok(!within('/a', '/a/b'));
    assert.ok(hidden('/a/.b/c'));
    assert.ok(!hidden('/a/b.c'));
  });
});

describe('a file in a granted folder', () => {
  test('is opened, and the opened file is the one checked', async () => {
    const file = put(path.join(movies, 'Holiday', 'clip.mov'));
    const held = await openGrantedInput(file, rules());
    try {
      assert.equal(held.path, file);
      assert.equal(held.size, 10);
      const stats = statSync(file);
      assert.equal(held.ino, stats.ino);
      assert.equal(held.dev, stats.dev);
      assert.equal((await held.handle.stat()).ino, stats.ino);
      assert.equal(await held.stillSame(), true);
    } finally {
      await held.close();
      await held.close();
    }
  });

  test('a link inside the folder to a file inside it is followed', async () => {
    const file = put(path.join(movies, 'real.mov'));
    const link = path.join(movies, 'shortcut.mov');
    symlinkSync(file, link);
    const held = await openGrantedInput(link, rules());
    assert.equal(held.path, file);
    await held.close();
  });

  test('a granted folder reached through a link still grants', async () => {
    const linked = path.join(root, 'movies-link');
    symlinkSync(movies, linked);
    const file = put(path.join(movies, 'linked.mov'));
    const held = await openGrantedInput(
      path.join(linked, 'linked.mov'),
      rules({ grant: { scopes: fileScopes, folders: [linked] } }),
    );
    assert.equal(held.path, file);
    await held.close();
  });
});

describe('refused', () => {
  test('a grant without files.granted, or with no folders', async () => {
    const file = put(path.join(movies, 'a.mov'));
    await refusedFor(
      openGrantedInput(
        file,
        rules({
          grant: { scopes: ['catalog.read', 'tools.run'], folders: [movies] },
        }),
      ),
      'no-access',
    );
    await refusedFor(
      openGrantedInput(
        file,
        rules({ grant: { scopes: fileScopes, folders: [] } }),
      ),
      'no-access',
    );
    // A granted folder that has gone grants nothing.
    await refusedFor(
      openGrantedInput(
        file,
        rules({
          grant: { scopes: fileScopes, folders: [path.join(root, 'gone')] },
        }),
      ),
      'no-access',
    );
  });

  test('.. out of the folder', async () => {
    const secret = put(path.join(elsewhere, 'secret.txt'));
    await refusedFor(
      openGrantedInput(`${movies}/../../elsewhere/secret.txt`, rules()),
      'malformed',
    );
    // Written out in full, the same file is simply outside.
    await refusedFor(openGrantedInput(secret, rules()), 'outside');
  });

  test('a file in a folder whose name only starts like a granted one', async () => {
    const file = put(path.join(home, 'Movies-old', 'a.mov'));
    await refusedFor(openGrantedInput(file, rules()), 'outside');
  });

  test('a link out of the folder, to a file or a folder', async () => {
    const secret = put(path.join(elsewhere, 'key.pem'));
    const fileLink = path.join(movies, 'innocent.mov');
    symlinkSync(secret, fileLink);
    await refusedFor(openGrantedInput(fileLink, rules()), 'outside');
    const dirLink = path.join(movies, 'More');
    symlinkSync(elsewhere, dirLink);
    await refusedFor(
      openGrantedInput(path.join(dirLink, 'key.pem'), rules()),
      'outside',
    );
  });

  test('a link that leads nowhere, or round in a circle', async () => {
    const dangling = path.join(movies, 'dangling.mov');
    symlinkSync(path.join(movies, 'never-there.mov'), dangling);
    await refusedFor(openGrantedInput(dangling, rules()), 'missing');
    const a = path.join(movies, 'loop-a');
    const b = path.join(movies, 'loop-b');
    symlinkSync(b, a);
    symlinkSync(a, b);
    await refusedFor(openGrantedInput(a, rules()), 'changed');
    await refusedFor(
      openGrantedInput(path.join(movies, 'not-there.mov'), rules()),
      'missing',
    );
  });

  test('the places never opened, even inside a granted folder', async () => {
    const everything = rules({
      grant: { scopes: fileScopes, folders: [home] },
    });
    const places = [
      path.join(home, 'Library', 'Messages', 'chat.db'),
      path.join(home, 'Library', 'Keychains', 'login.keychain-db'),
      path.join(home, 'Library', 'Mobile Documents', 'notes.txt'),
      path.join(userData, 'core', 'grants.json'),
    ];
    for (const file of places) {
      put(file);
      await refusedFor(openGrantedInput(file, everything), 'never');
    }
    // Whatever the case of the name: most Macs' disks ignore it.
    const lower = put(path.join(home, 'library', 'thing.txt'));
    await refusedFor(openGrantedInput(lower, everything), 'never');
    // Places the core names on top.
    const socketDir = path.join(home, 'Sockets');
    const socketFile = put(path.join(socketDir, 'core.lock'));
    await refusedFor(
      openGrantedInput(socketFile, { ...everything, alsoRefused: [socketDir] }),
      'never',
    );
  });

  test('a link in a granted folder into the data folder', async () => {
    const grants = put(path.join(userData, 'core', 'grants2.json'));
    const link = path.join(movies, 'grants.mov');
    symlinkSync(grants, link);
    await refusedFor(
      openGrantedInput(
        link,
        rules({ grant: { scopes: fileScopes, folders: [movies, userData] } }),
      ),
      'never',
    );
  });

  test('hidden files and folders, and secrets folders', async () => {
    const everything = rules({
      grant: { scopes: fileScopes, folders: [home] },
    });
    for (const name of [
      '.ssh/id_ed25519',
      '.gnupg/key',
      '.aws/credentials',
      '.config/app.json',
    ]) {
      const file = put(path.join(home, name));
      await refusedFor(openGrantedInput(file, everything), 'never');
    }
    const dotFile = put(path.join(movies, '.env'));
    await refusedFor(openGrantedInput(dotFile, rules()), 'hidden');
    const inDotFolder = put(path.join(movies, '.cache', 'a.mov'));
    await refusedFor(openGrantedInput(inDotFolder, rules()), 'hidden');
    // A hidden name on the way, even to a plain file.
    const plain = put(path.join(movies, 'plain.mov'));
    const dotLink = path.join(movies, '.sneaky');
    symlinkSync(plain, dotLink);
    await refusedFor(openGrantedInput(dotLink, rules()), 'hidden');
  });

  test('a hard link to a file elsewhere', async () => {
    const secret = put(path.join(elsewhere, 'hard-secret.txt'));
    const link = path.join(movies, 'hard.mov');
    linkSync(secret, link);
    await refusedFor(openGrantedInput(link, rules()), 'linked');
    // And so the file inside the folder, since it has a second name.
    const inside = put(path.join(movies, 'twice.mov'));
    linkSync(inside, path.join(documents, 'twice.mov'));
    await refusedFor(openGrantedInput(inside, rules()), 'linked');
  });

  test('a folder, a FIFO, a socket or a device', async () => {
    const folder = path.join(movies, 'Folder');
    mkdirSync(folder);
    await refusedFor(openGrantedInput(folder, rules()), 'not-a-file');
    const fifo = path.join(movies, 'pipe.mov');
    execFileSync('mkfifo', [fifo]);
    await refusedFor(openGrantedInput(fifo, rules()), 'not-a-file');
    // A device: /dev/null granted as a folder of its own would be refused
    // by the folder; reached through a link it is outside.
    const device = path.join(movies, 'null.mov');
    symlinkSync('/dev/null', device);
    await refusedFor(openGrantedInput(device, rules()), 'outside');
    await refusedFor(
      openGrantedInput(
        '/dev/null',
        rules({ grant: { scopes: fileScopes, folders: ['/dev'] } }),
      ),
      'not-a-file',
    );
  });

  test('a 0-byte file, and one over the tool’s limit', async () => {
    const empty = put(path.join(movies, 'empty.mov'), '');
    await refusedFor(openGrantedInput(empty, rules()), 'empty');
    const big = put(path.join(movies, 'big.mov'), 'x'.repeat(2048));
    await refusedFor(
      openGrantedInput(big, rules({ maxBytes: 1024 })),
      'too-large',
    );
    const held = await openGrantedInput(big, rules({ maxBytes: 2048 }));
    await held.close();
  });

  test('a path with a new line in it, even if the file is there', async () => {
    const odd = put(path.join(movies, 'two\nlines.mov'));
    await refusedFor(openGrantedInput(odd, rules()), 'malformed');
  });
});

describe('a swap between the check and the open', () => {
  test('a link swapped to point out of the folder is caught', async () => {
    const real = put(path.join(movies, 'swap-target.mov'));
    const link = path.join(movies, 'swap.mov');
    symlinkSync(real, link);
    const checked = await checkInput(link, rules());
    assert.equal(checked.path, real);
    // Now the checked real path itself becomes a link out.
    const secret = put(path.join(elsewhere, 'swapped-secret.txt'));
    rmSync(real);
    symlinkSync(secret, real);
    await refusedFor(openChecked(checked), 'changed');
  });

  test('a file replaced by another file is caught', async () => {
    const file = put(path.join(movies, 'replace.mov'));
    const checked = await checkInput(file, rules());
    const other = put(path.join(movies, 'replacement.tmp'), 'other bytes');
    renameSync(other, file);
    await refusedFor(openChecked(checked), 'changed');
  });

  test('a folder on the way swapped for a link out is caught', async () => {
    const dir = path.join(movies, 'Swapped');
    const file = put(path.join(dir, 'clip.mov'));
    const checked = await checkInput(file, rules());
    const outside = path.join(elsewhere, 'Swapped');
    put(path.join(outside, 'clip.mov'), 'not the same');
    renameSync(dir, path.join(movies, 'Moved'));
    symlinkSync(outside, dir);
    await refusedFor(openChecked(checked), 'changed');
  });

  test('a file given a second name after the check is caught', async () => {
    const file = put(path.join(movies, 'later-linked.mov'));
    const checked = await checkInput(file, rules());
    linkSync(file, path.join(elsewhere, 'later-linked.mov'));
    await refusedFor(openChecked(checked), 'linked');
  });

  test('a swap after the open is seen before a program is given the path', async () => {
    const file = put(path.join(movies, 'after-open.mov'));
    const held = await openGrantedInput(file, rules());
    try {
      assert.equal(await held.stillSame(), true);
      rmSync(file);
      symlinkSync(put(path.join(elsewhere, 'after-open.txt')), file);
      assert.equal(await held.stillSame(), false);
    } finally {
      await held.close();
    }
  });
});

describe('several files', () => {
  test('all are opened, or none stay open', async () => {
    const a = put(path.join(movies, 'many-a.mov'));
    const b = put(path.join(movies, 'many-b.mov'));
    const held = await openGrantedInputs([a, b], rules());
    assert.deepEqual(
      held.map((one) => one.path),
      [a, b],
    );
    await closeAll(held);
    const secret = put(path.join(elsewhere, 'many-secret.txt'));
    await refusedFor(openGrantedInputs([a, secret], rules()), 'outside');
  });

  test('none, too many, or one file twice are refused', async () => {
    const a = put(path.join(movies, 'twice-a.mov'));
    await refusedFor(openGrantedInputs([], rules()), 'malformed');
    await refusedFor(openGrantedInputs('not a list', rules()), 'malformed');
    await refusedFor(
      openGrantedInputs(
        Array.from({ length: mostInputs + 1 }, () => a),
        rules(),
      ),
      'too-many',
    );
    const link = path.join(movies, 'twice-link.mov');
    symlinkSync(a, link);
    await refusedFor(openGrantedInputs([a, link], rules()), 'malformed');
  });
});

describe('where a grant’s results go', () => {
  const saveDir = path.join(home, 'Downloads');
  mkdirSync(saveDir, { recursive: true });
  const grant = {
    id: 'grt_0123456789abcdef',
    name: 'Claude',
    outputs: 'subfolder' as const,
  };

  test('its own folder inside the save folder, made if need be', async () => {
    const input = put(path.join(movies, 'out-a.mov'));
    const chosen = await grantOutputFolder({
      grant,
      saveDir,
      inputs: [{ path: input }],
      writable: canWrite,
    });
    assert.deepEqual(chosen, { dir: path.join(saveDir, 'Offlane', 'Claude') });
    assert.ok(statSync(chosen.dir).isDirectory());
  });

  test('beside its inputs only when the person allowed it', async () => {
    const input = put(path.join(documents, 'out-b.pdf'));
    const beside = await grantOutputFolder({
      grant: { ...grant, outputs: 'beside' },
      saveDir,
      inputs: [{ path: input }],
      writable: canWrite,
    });
    assert.deepEqual(beside, { dir: documents });
    // Inputs in two folders go to its own folder, saying why.
    const other = put(path.join(movies, 'out-c.mov'));
    const split = await grantOutputFolder({
      grant: { ...grant, outputs: 'beside' },
      saveDir,
      inputs: [{ path: input }, { path: other }],
      writable: canWrite,
    });
    assert.equal(split.dir, path.join(saveDir, 'Offlane', 'Claude'));
    assert.ok(split.note);
    // An input folder that can't be written does the same.
    const locked = await grantOutputFolder({
      grant: { ...grant, outputs: 'beside' },
      saveDir,
      inputs: [{ path: input }],
      writable: () => false,
    });
    assert.equal(locked.dir, path.join(saveDir, 'Offlane', 'Claude'));
    assert.ok(locked.note);
  });

  test('a results folder that is a link elsewhere is refused', async () => {
    const save = path.join(root, 'save-linked');
    mkdirSync(path.join(save, 'Offlane'), { recursive: true });
    symlinkSync(elsewhere, path.join(save, 'Offlane', 'Claude'));
    await refusedFor(
      grantOutputFolder({
        grant,
        saveDir: save,
        inputs: [],
        writable: canWrite,
      }),
      'not-allowed',
    );
  });

  test('a name that could be a path falls back to the grant’s id', () => {
    for (const name of [
      '',
      '  ',
      '.hidden',
      '..',
      'a/b',
      'a:b',
      'a\\b',
      'a\nb',
    ]) {
      assert.equal(grantFolderName({ id: grant.id, name }), grant.id, name);
    }
    assert.equal(
      grantFolderName({ id: grant.id, name: 'Claude Code' }),
      'Claude Code',
    );
  });
});

describe('the Offlane folder', () => {
  // A made-up Offlane folder inside a folder the app was given.
  const offlane = path.join(movies, 'Offlane');
  const support = path.join(offlane, 'support');
  const data = path.join(offlane, 'data');
  const inUse = rules({ offlaneFolder: { root: offlane } });
  const grant = {
    id: 'grt_0123456789abcdef',
    name: 'Helper',
    outputs: 'subfolder' as const,
  };

  test('its support folder is never opened, whatever was granted', async () => {
    const script = put(path.join(support, 'scripts', 'hello.sh'));
    const settings = put(path.join(support, 'settings.json'));
    await refusedFor(openGrantedInput(script, inUse), 'never');
    await refusedFor(openGrantedInput(settings, inUse), 'never');
    // Granted the Offlane folder itself, or its support folder, alike.
    const given = (folder: string) =>
      rules({
        grant: { scopes: fileScopes, folders: [folder] },
        offlaneFolder: { root: offlane },
      });
    await refusedFor(openGrantedInput(script, given(offlane)), 'never');
    await refusedFor(openGrantedInput(script, given(support)), 'never');
    // With no folder in use, the same file is opened as any other.
    const held = await openGrantedInput(settings, rules());
    await held.close();
  });

  test('nor reached through a link, a second name or another case', async () => {
    const file = put(path.join(support, 'shortcuts.json'));
    const link = path.join(movies, 'not-support');
    symlinkSync(support, link);
    await refusedFor(
      openGrantedInput(path.join(link, 'shortcuts.json'), inUse),
      'never',
    );
    // The folder known by a link of its own: where it really is counts.
    const offlaneLink = path.join(root, 'offlane-link');
    symlinkSync(offlane, offlaneLink);
    await refusedFor(
      openGrantedInput(
        file,
        rules({ offlaneFolder: { root: offlaneLink, real: offlane } }),
      ),
      'never',
    );
    // A path that differs only in case is the same place on a Mac.
    await refusedFor(
      checkInput(
        file,
        rules({ offlaneFolder: { root: path.join(movies, 'OFFLANE') } }),
      ),
      'never',
    );
  });

  test('its data folder is read when it was given', async () => {
    const result = put(path.join(data, 'clip.mp4'));
    const held = await openGrantedInput(result, inUse);
    assert.equal(held.path, result);
    await held.close();
  });

  test('no result is saved in its support folder', async () => {
    const input = put(path.join(movies, 'in-support-test.mov'));
    // The save folder itself in support: refused.
    mkdirSync(support, { recursive: true });
    await refusedFor(
      grantOutputFolder({
        grant,
        saveDir: support,
        inputs: [{ path: input }],
        writable: canWrite,
        offlaneFolder: { root: offlane },
      }),
      'not-allowed',
    );
    // A save folder in data: the app's own folder there.
    mkdirSync(data, { recursive: true });
    const chosen = await grantOutputFolder({
      grant,
      saveDir: data,
      inputs: [{ path: input }],
      writable: canWrite,
      offlaneFolder: { root: offlane },
    });
    assert.deepEqual(chosen, { dir: path.join(data, 'Offlane', 'Helper') });
  });
});
