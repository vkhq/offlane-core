// SPDX-License-Identifier: GPL-3.0-or-later
// The name of the Mac that uses an Offlane folder: written beside its id as
// a Mac starts using the folder or takes it over, given to another Mac that
// looks inside, and always read as untrusted text. Two Macs are two notes
// folders with their own ids and names, on a real temporary folder; the
// clock and the Keychain are faked.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import {
  claimFolderFile,
  cleanMacName,
  MAX_MAC_NAME,
  QUIT_SAVE_MS,
  readFolderFile,
  USED_BY,
  USED_BY_NAME,
} from '../../../shared/folder/saving';
import { keptForms } from '../../../scripts/folder-forms';
import { lookInside } from '../../../src/folder/look';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver } from '../../../src/folder/saver';
import { openSession } from '../../../src/folder/session';
import { thisMacName } from '../../../src/folder/thisMac';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import { formMisfits } from './formSamples';

const FOLDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const MAC_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const MAC_B = '16fd2706-8baf-433b-82eb-8c7fada847da';

describe('a Mac’s name, made safe', () => {
  test('control characters are taken out, and the ends trimmed', () => {
    assert.equal(cleanMacName('  Office\u0000 iMac\n\t'), 'Office iMac');
    assert.equal(cleanMacName('A\u001b[31mB\u007f\u0085C'), 'A[31mBC');
    // Marks that turn text around, and lines split, are taken out too.
    assert.equal(
      cleanMacName('\u202eCam\u2066ille\u2028’s Mac'),
      'Camille’s Mac',
    );
  });

  test('a long one is cut to the most kept, never inside a character', () => {
    assert.equal(cleanMacName('x'.repeat(200)), 'x'.repeat(MAX_MAC_NAME));
    const faces = cleanMacName('😀'.repeat(100))!;
    assert.equal(Array.from(faces).length, MAX_MAC_NAME);
    assert.equal(faces, '😀'.repeat(MAX_MAC_NAME));
    // Cut where a space falls, the space isn't kept at the end.
    assert.equal(
      cleanMacName(`${'a'.repeat(MAX_MAC_NAME - 1)} b`),
      'a'.repeat(MAX_MAC_NAME - 1),
    );
    // Half a character, left alone, is taken out.
    assert.equal(cleanMacName('Mac\ud83d'), 'Mac');
    // Control characters don't count towards the length.
    assert.equal(
      cleanMacName(`${'\u0001'.repeat(50)}${'y'.repeat(100)}`),
      'y'.repeat(MAX_MAC_NAME),
    );
  });

  test('nothing left, or not text, gives no name', () => {
    for (const value of ['', '   ', '\u0000\n\u0007', null, 42, {}, ['a']]) {
      assert.equal(cleanMacName(value), null, JSON.stringify(value));
    }
  });

  test('this Mac’s is its computer name, else its host name', async () => {
    const host = () => 'Office-iMac.local';
    assert.equal(
      await thisMacName(async () => 'Office iMac\n', host),
      'Office iMac',
    );
    assert.equal(await thisMacName(async () => null, host), 'Office-iMac');
    assert.equal(await thisMacName(async () => ' \n', host), 'Office-iMac');
    assert.equal(
      await thisMacName(
        () => Promise.reject(new Error('No.')),
        () => 'Studio',
      ),
      'Studio',
    );
    assert.equal(
      await thisMacName(
        async () => null,
        () => {
          throw new Error('No.');
        },
      ),
      null,
    );
    assert.equal(
      await thisMacName(
        async () => null,
        () => '',
      ),
      null,
    );
  });
});

describe('the folder’s own file', () => {
  test('names the Mac beside its id, every other key kept in its place', () => {
    const before = { id: FOLDER_ID, made: 'x', later: { a: 1 } };
    const after = claimFolderFile(before, MAC_A, ' Office\u0000 iMac ');
    assert.deepEqual(Object.keys(after), [
      'id',
      'made',
      'later',
      USED_BY,
      USED_BY_NAME,
    ]);
    assert.deepEqual(after[USED_BY_NAME], { mac: MAC_A, name: 'Office iMac' });
    assert.equal(readFolderFile(after)?.macName, 'Office iMac');

    // Taken over by another Mac: its name takes the place of the first's.
    const again = claimFolderFile({ ...after, last: 1 }, MAC_B, 'Studio');
    assert.deepEqual(Object.keys(again), [
      'id',
      'made',
      'later',
      USED_BY,
      USED_BY_NAME,
      'last',
    ]);
    assert.deepEqual(again[USED_BY_NAME], { mac: MAC_B, name: 'Studio' });
  });

  test('a Mac whose name isn’t known takes the one before away', () => {
    const named = claimFolderFile({ id: FOLDER_ID }, MAC_A, 'Office iMac');
    for (const name of [null, '', '\u0000']) {
      const after = claimFolderFile(named, MAC_B, name);
      assert.equal(Object.hasOwn(after, USED_BY_NAME), false);
      assert.equal(readFolderFile(after)?.macName, null);
    }
  });

  test('a name counts only while it is of the Mac the folder names', () => {
    const read = (usedBy: unknown, named: unknown) =>
      readFolderFile({
        id: FOLDER_ID,
        [USED_BY]: usedBy,
        [USED_BY_NAME]: named,
      })?.macName;
    assert.equal(
      read(MAC_A, { mac: MAC_A, name: 'Office iMac' }),
      'Office iMac',
    );
    // Left by an Offlane that took the folder over without knowing of it.
    assert.equal(read(MAC_B, { mac: MAC_A, name: 'Office iMac' }), null);
    assert.equal(read(undefined, { mac: MAC_A, name: 'Office iMac' }), null);
    assert.equal(read('NOT A MAC', { mac: 'NOT A MAC', name: 'X' }), null);
    for (const named of [
      'Office iMac',
      null,
      [],
      { name: 'Office iMac' },
      { mac: MAC_A },
      { mac: MAC_A, name: 42 },
      { mac: MAC_A, name: ' \n ' },
    ]) {
      assert.equal(read(MAC_A, named), null, JSON.stringify(named));
    }
    assert.equal(
      read(MAC_A, { mac: MAC_A, name: `\u0007${'n'.repeat(500)}` }),
      'n'.repeat(MAX_MAC_NAME),
    );
  });

  test('as written now, it fits the folder’s own file as each kept release knew it', () => {
    // An older Offlane reads it by the form it knew, which allows fields
    // it doesn't know of and keeps them as they are.
    const written = claimFolderFile(
      { id: FOLDER_ID, made: '2026-12-13T09:00:00.000Z' },
      MAC_A,
      'Office iMac',
    );
    const kept = keptForms(path.resolve(__dirname, '..', '..', '..'));
    assert.ok(kept.length > 0);
    for (const each of kept) {
      assert.deepEqual(
        formMisfits(each.description, 'folder', written),
        [],
        `kept forms ${each.number}`,
      );
    }
  });
});

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 17, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
  advance(ms: number) {
    this.at += ms;
    for (const timer of Array.from(this.timers)) {
      if (timer.due > this.at) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }
}

/** The Keychain, faked. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => Buffer.from(data).toString('utf8').slice(7),
};

describe('a folder used on two Macs', () => {
  let base: string;
  let root: string;
  let folderId: string;
  let clock: FakeClock;
  let owners: FolderSaver[];

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-name-')));
    root = path.join(base, 'Offlane');
    folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
    clock = new FakeClock();
    owners = [];
  });

  afterEach(async () => {
    const stopping = owners.map((saver) => saver.stop());
    clock.advance(QUIT_SAVE_MS);
    await Promise.all(stopping);
    await rm(base, { recursive: true, force: true });
  });

  function saverOf(
    macId: string,
    macName?: () => Promise<string | null>,
  ): FolderSaver {
    const saver = new FolderSaver({
      root,
      folderId,
      notes: path.join(base, `notes-${macId}`),
      writer: folderOps(root),
      macId: async () => macId,
      ...(macName && { macName }),
      macKey: { read: async () => null },
      sealer,
      clock,
    });
    owners.push(saver);
    return saver;
  }

  async function quit(saver: FolderSaver) {
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
  }

  const ownFile = async () =>
    JSON.parse(
      await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
    ) as Fields;

  const lookAs = (macId: string) =>
    lookInside(root, { appVersion: '1.0.0', macId: async () => macId });

  test('the first Mac to use it writes its name, which another Mac is given', async () => {
    const a = saverOf(MAC_A, async () => 'Office iMac');
    await a.start();
    assert.equal(a.status().state, 'ready');
    await quit(a);
    const own = await ownFile();
    assert.equal(own[USED_BY], MAC_A);
    assert.deepEqual(own[USED_BY_NAME], { mac: MAC_A, name: 'Office iMac' });

    const inside = await lookAs(MAC_B);
    assert.equal(inside?.usedBy, 'other');
    assert.equal(inside?.macName, 'Office iMac');
    // The Mac itself is given its own name too.
    assert.equal((await lookAs(MAC_A))?.macName, 'Office iMac');
  });

  test('a session hands the name on to the folder’s owner', async () => {
    const session = openSession({
      root,
      folderId,
      notes: path.join(base, 'notes-session'),
      writer: folderOps(root),
      macId: async () => MAC_A,
      macName: async () => 'Office iMac',
      macKey: { read: async () => null },
      sealer,
      parts: [],
      clock,
    });
    await session.start();
    const stopping = session.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    assert.deepEqual((await ownFile())[USED_BY_NAME], {
      mac: MAC_A,
      name: 'Office iMac',
    });
  });

  test('a Mac that takes the folder over writes its own name', async () => {
    const a = saverOf(MAC_A, async () => 'Office iMac');
    await a.start();
    await quit(a);

    const b = saverOf(MAC_B, async () => 'Studio');
    await b.start();
    assert.equal(b.status().state, 'elsewhere');
    // Not taken over yet: the folder still names the first Mac.
    assert.deepEqual((await ownFile())[USED_BY_NAME], {
      mac: MAC_A,
      name: 'Office iMac',
    });
    await b.useHere();
    assert.equal(b.status().state, 'ready');
    await quit(b);
    const own = await ownFile();
    assert.equal(own[USED_BY], MAC_B);
    assert.deepEqual(own[USED_BY_NAME], { mac: MAC_B, name: 'Studio' });
    assert.equal((await lookAs(MAC_A))?.macName, 'Studio');
  });

  test('a Mac that opens it as in use already writes its own name', async () => {
    const a = saverOf(MAC_A, async () => 'Office iMac');
    await a.start();
    await quit(a);

    const b = saverOf(MAC_B, async () => 'Studio');
    await b.beginOpening({ clash: 'both', setUpLike: false });
    await b.start();
    assert.equal(b.status().state, 'ready');
    await quit(b);
    assert.deepEqual((await ownFile())[USED_BY_NAME], {
      mac: MAC_B,
      name: 'Studio',
    });
  });

  test('a name that can’t be read never stops the folder being used', async () => {
    const a = saverOf(MAC_A, () => Promise.reject(new Error('No.')));
    await a.start();
    assert.equal(a.status().state, 'ready');
    await quit(a);
    const own = await ownFile();
    assert.equal(own[USED_BY], MAC_A);
    assert.equal(Object.hasOwn(own, USED_BY_NAME), false);
    const inside = await lookAs(MAC_B);
    assert.equal(inside?.usedBy, 'other');
    assert.equal(Object.hasOwn(inside!, 'macName'), false);
  });

  test('a folder without a name gives none', async () => {
    // As an Offlane from before the name was written leaves it.
    const a = saverOf(MAC_A);
    await a.start();
    await quit(a);
    assert.equal(Object.hasOwn(await ownFile(), USED_BY_NAME), false);
    const inside = await lookAs(MAC_B);
    assert.equal(inside?.usedBy, 'other');
    assert.equal(Object.hasOwn(inside!, 'macName'), false);
    // Nor does a folder no Mac uses yet, whatever it says.
    const own = await ownFile();
    delete own[USED_BY];
    own[USED_BY_NAME] = { mac: MAC_A, name: 'Office iMac' };
    await writeFile(
      path.join(root, 'support', 'folder.json'),
      JSON.stringify(own),
    );
    const unused = await lookAs(MAC_B);
    assert.equal(unused?.usedBy, 'none');
    assert.equal(Object.hasOwn(unused!, 'macName'), false);
  });

  test('a name an older Offlane left behind as it took over isn’t given', async () => {
    const a = saverOf(MAC_A, async () => 'Office iMac');
    await a.start();
    await quit(a);
    // An older Offlane on the second Mac names itself, and keeps the key
    // it doesn't know of as it was.
    const own = await ownFile();
    await writeFile(
      path.join(root, 'support', 'folder.json'),
      JSON.stringify({ ...own, [USED_BY]: MAC_B }),
    );
    const inside = await lookAs(MAC_A);
    assert.equal(inside?.usedBy, 'other');
    assert.equal(Object.hasOwn(inside!, 'macName'), false);
  });

  test('a name written in the folder by hand is made safe before it is given', async () => {
    const a = saverOf(MAC_A, async () => 'Office iMac');
    await a.start();
    await quit(a);
    const own = await ownFile();
    await writeFile(
      path.join(root, 'support', 'folder.json'),
      JSON.stringify({
        ...own,
        [USED_BY_NAME]: {
          mac: MAC_A,
          name: `\u001b]8;;\u0007Off\u0000ice\n${'i'.repeat(300)}`,
        },
      }),
    );
    const name = (await lookAs(MAC_B))?.macName;
    assert.equal(name, `]8;;Office${'i'.repeat(MAX_MAC_NAME - 10)}`);
    assert.equal(name?.length, MAX_MAC_NAME);
  });
});
