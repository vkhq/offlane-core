// SPDX-License-Identifier: GPL-3.0-or-later
// Snippets, Pad's pages and pictures, recipes, folder rules and saved
// signatures in the Offlane folder, through their real stores, the folder's
// one owner and the mechanism that keeps it in step, on a real temporary
// folder with a password. Each "Mac" here has a working copy, notes and a
// clock of its own; a second one opening the folder takes everything in.
// The folder's path is always given, so no test can reach a real one.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { localOwner } from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';
import type { Fields } from '../../../shared/folder/envelope';
import type { Kind } from '../../../shared/folder/kinds';
import {
  bytesOf,
  checkPadPage,
  checkPadPicture,
  checkRecipeItem,
  checkRuleItem,
  checkSignatureItem,
  checkSnippet,
  MAX_FOLDER_PICTURE_BYTES,
  recipeFields,
  ruleFields,
} from '../../../shared/folder/lockedItems';
import { KEY_LOCK, QUIT_SAVE_MS } from '../../../shared/folder/saving';
import { padPictureRef } from '../../../shared/launcher/pad';
import type { Recipe } from '../../../shared/recipes/types';
import type { FolderRule } from '../../../shared/rules/types';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { FolderCatalogue } from '../../../src/folder/catalogue';
import { FolderInStep, REMOVING_FILE } from '../../../src/folder/inStep';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { lockFile } from '../../../src/folder/lockedFile';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver, filePath } from '../../../src/folder/saver';
import { type FolderWriter, folderOps } from '../../../src/folder/writer';
import { LauncherDatabase } from '../../../src/launcher/database';
import type { KeySealer } from '../../../src/launcher/db';
import { Snippets } from '../../../src/launcher/features/snippets';
import { joinSnippets } from '../../../src/launcher/features/snippetsFolder';
import type { Clock } from '../../../src/launcher/scheduler';
import { Views } from '../../../src/launcher/views';
import { addPadMethods } from '../../../src/methods/pad';
import { addRecipeMethods } from '../../../src/methods/recipes';
import { addRuleMethods } from '../../../src/methods/rules';
import { addSignatureMethods } from '../../../src/methods/signatures';
import { joinPad } from '../../../src/pad/folder';
import { Pad } from '../../../src/pad/pages';
import { reencodePng, SignatureStore } from '../../../src/pdf/signatures';
import { joinSignatures } from '../../../src/pdf/signaturesFolder';
import { joinRecipes } from '../../../src/recipes/folder';
import { RecipeStore } from '../../../src/recipes/store';
import { emptyState, type RulesState } from '../../../src/rules/file';
import { joinRules } from '../../../src/rules/folder';
import { FolderRules } from '../../../src/rules/watcher';
import { realTools, toolsWithout } from '../recipes/tools';

const PASSWORD = 'correct horse battery';
const MAC_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const MAC_B = '16fd2706-8baf-433b-82eb-8c7fada847da';

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 15, 9, 0, 0);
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

/** A Keychain that works, by reversing the bytes. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

let base: string;
let root: string;
let home: string;
let folderId: string;
let folderKey: Buffer | null;
let macs: { quit(): Promise<void> }[] = [];

beforeEach(async () => {
  base = await realpath(
    mkdtempSync(path.join(tmpdir(), 'offlane-locked-kinds-')),
  );
  root = path.join(base, 'Offlane');
  home = path.join(base, 'home');
  await mkdir(path.join(home, 'Downloads'), { recursive: true });
  await mkdir(path.join(home, 'Out'), { recursive: true });
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
  folderKey = null;
});

afterEach(async () => {
  for (const mac of macs) await mac.quit();
  macs = [];
  await rm(base, { recursive: true, force: true });
});

/** Sets the folder's password; each Mac keeps its key once typed. */
async function setPassword(): Promise<void> {
  const key = randomBytes(FOLDER_KEY_BYTES);
  const lock = await lockFolderKey(key, PASSWORD, folderId, 10);
  const file = path.join(root, 'support', 'folder.json');
  const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
  await writeFile(file, JSON.stringify({ ...own, [KEY_LOCK]: lock }));
  folderKey = key;
}

const roots = () => ({ home, folder: root });

/** A recipe every Mac here can run, saving in a folder of its own. */
const recipe = (id: string): Recipe => ({
  v: 1,
  id,
  name: 'Smaller Videos',
  accepts: ['video'],
  steps: [{ toolId: 'compress-video', values: {} }],
  end: { save: { folder: path.join(home, 'Out') } },
});

type Mac = Awaited<ReturnType<typeof aMac>>;

/** One Mac: its own working copy, notes, clock and owner of the folder. */
async function aMac(
  name: string,
  more: {
    macId?: string;
    tools?: typeof realTools;
    wrap?: (writer: FolderWriter) => FolderWriter;
  } = {},
) {
  const dir = path.join(base, name);
  const launcher = path.join(dir, 'launcher');
  const notes = path.join(dir, 'notes');
  await mkdir(launcher, { recursive: true });
  const clock = new FakeClock();
  const database = new LauncherDatabase({ dir: launcher, sealer });
  const forgotten: string[] = [];
  // What the launcher's other things hold, which a test may change.
  const hooks = {
    aliasOwner: (alias: string): string | null =>
      alias === 'taken' ? 'Something' : null,
  };
  const snippets = new Snippets({
    database,
    views: new Views(() => {}),
    use: {} as never,
    learnt: () => ({}) as never,
    recordUse: () => {},
    forget: (itemId) => forgotten.push(itemId),
    aliasOwner: (alias) => hooks.aliasOwner(alias),
    locale: () => 'en-GB',
    now: clock.now,
  });
  const pad = new Pad({ database, dir: launcher, now: clock.now });
  const tools = more.tools ?? realTools;
  const recipes = new RecipeStore({ database, tools, now: clock.now });
  const kept = { state: emptyState() as RulesState };
  const rules = new FolderRules({
    file: {
      read: async () => structuredClone(kept.state),
      write: async (state) => {
        kept.state = structuredClone(state);
      },
    },
    recipes: { runnable: (id) => recipes.runnable(id) },
    runs: { start: () => 'run', on: () => {} },
    tools,
    home,
    saveDir: () => path.join(home, 'Out'),
    watch: () => () => {},
    trash: async () => {},
    now: clock.now,
    timer: () => () => {},
  });
  const signatures = new SignatureStore({
    dir: path.join(dir, 'signatures'),
    sealer: { ...sealer, available: async () => true },
    reencode: reencodePng,
    now: clock.now,
  });
  const catalogue = new FolderCatalogue(notes);
  const reads: string[] = [];
  const ops = folderOps(root);
  const writer = more.wrap ? more.wrap(ops) : ops;
  const saver = new FolderSaver({
    root,
    notes,
    writer: {
      ...writer,
      async load(relative, sealing) {
        reads.push(relative);
        return writer.load(relative, sealing);
      },
    },
    macId: async () => more.macId ?? MAC_A,
    macKey: { read: async (id) => (id === folderId ? folderKey : null) },
    sealer,
    clock,
    inStep: catalogue,
  });
  const inStep = new FolderInStep({ saver, catalogue, notes });
  joinSnippets(inStep, snippets);
  joinPad(inStep, pad);
  joinRecipes(inStep, recipes, { tools, roots });
  joinRules(inStep, rules, { roots });
  joinSignatures(inStep, signatures);
  let quit = false;
  const mac = {
    clock,
    database,
    snippets,
    pad,
    recipes,
    rules,
    kept,
    signatures,
    saver,
    inStep,
    reads,
    notes,
    forgotten,
    hooks,
    /** Waits for the owner and the lists to settle. */
    async settle() {
      for (let round = 0; round < 4; round += 1) {
        await inStep.idle();
        await saver.idle();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    /** Moves the clock on, so what waits is written. */
    async pass(ms = 2_000) {
      await mac.settle();
      clock.advance(ms);
      await mac.settle();
    },
    /** Starts as the core does, the launcher on. */
    async start() {
      await snippets.start();
      await pad.start();
      await inStep.start();
      await mac.settle();
    },
    /** Quits as Offlane does, writing what it can in its time. */
    async quit() {
      if (quit) return;
      quit = true;
      const stopping = inStep.stop();
      clock.advance(QUIT_SAVE_MS);
      await stopping;
      snippets.stop();
      pad.stop();
      recipes.stop();
    },
  };
  macs.push(mac);
  return mac;
}

/** Where an item's file is. */
const fileOf = (kind: Kind, id: string) =>
  path.join(root, ...filePath(kind, id)!.split('/'));

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Every file in `support`, with its bytes. */
async function supportFiles(): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else found.set(path.relative(root, full), await readFile(full));
    }
  };
  await walk(path.join(root, 'support'));
  return found;
}

/** Makes one snippet as the person does; its id. */
async function makeSnippet(
  mac: Mac,
  name: string,
  text: string,
  keyword?: string,
): Promise<string> {
  await mac.snippets.add(
    [{ name, text, ...(keyword && { keyword }), at: 1 }],
    [],
  );
  for (const each of mac.snippets.folderListed()) {
    if ((await mac.snippets.folderRead(each))?.item.name === name) return each;
  }
  assert.fail(`No snippet called ${name}`);
}

/** Deletes a snippet as the person does: asked twice. */
async function deleteSnippet(mac: Mac, id: string) {
  const run = {
    kind: 'snippet',
    action: 'delete-snippet',
    id,
    itemId: `snippet:${id}`,
  } as never;
  await mac.snippets.run(run);
  return mac.snippets.run(run);
}

/** The start of a PNG, and some bytes: what Pad keeps. */
const picture = (size = 2_000) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    randomBytes(size),
  ]);

/** Adds a picture to a page, as the editor sends it. */
async function addPicture(mac: Mac, page: string, bytes: Buffer) {
  const upload = await mac.pad.startPicture('me', {
    page,
    type: 'image/png',
    size: bytes.length,
  });
  for (let at = 0; at < bytes.length; at += 512 * 1024) {
    mac.pad.addPicturePart('me', upload, bytes.subarray(at, at + 512 * 1024));
  }
  return mac.pad.finishPicture('me', upload);
}

/** A signature's picture: a dark stroke on a clear sheet. */
const signaturePng = () =>
  sharp({
    create: {
      width: 300,
      height: 100,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: Buffer.from(
          '<svg width="300" height="100"><path d="M10 50 C 80 0, 160 100, 290 50" stroke="black" stroke-width="6" fill="none"/></svg>',
        ),
      },
    ])
    .png()
    .toBuffer();

describe('nothing private without a password', () => {
  test('no locked file is written, and nothing here is lost', async () => {
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Address', 'One Street');
    await a.pad.create({ text: '# Plans\nSecret plans' });
    await a.pass(15_000);
    assert.equal(a.saver.status().private, 'no-password');
    const files = [...(await supportFiles()).keys()];
    assert.equal(
      files.some((file) => file.endsWith('.locked')),
      false,
    );
    // Kept here as ever.
    assert.equal((await a.snippets.folderRead(id))?.item.name, 'Address');
  });
});

describe('snippets', () => {
  test('saved locked, found nowhere as text, and taken in on another Mac', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Home Address', 'One Long Street', 'addr');
    // Searched at once, before the folder is written.
    assert.ok(a.snippets.folderListed().has(id));
    await a.pass(1_000);
    assert.equal(await exists(fileOf('snippet', id)), false);
    await a.pass(1_000);
    const bytes = await readFile(fileOf('snippet', id));
    for (const text of ['Home Address', 'One Long Street', 'addr']) {
      assert.equal(bytes.includes(Buffer.from(text)), false, text);
    }
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    const read = await b.snippets.folderRead(id);
    assert.equal(read?.item.name, 'Home Address');
    assert.equal(read?.item.text, 'One Long Street');
    assert.equal(read?.item.keyword, 'addr');
    // In the launcher's list, once it was all taken in.
    assert.ok(b.snippets.folderListed().has(id));
    assert.deepEqual(b.snippets.keywordEntries(), [{ id, keyword: 'addr' }]);
  });

  test('a keyword something here has already is left out as it is taken in', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const first = await makeSnippet(a, 'First', 'one', 'sig');
    await a.pass();
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.start();
    await makeSnippet(b, 'Mine', 'two', 'sig');
    await b.saver.useHere();
    await b.inStep.start();
    await b.settle();
    const read = await b.snippets.folderRead(first);
    assert.equal(read?.item.name, 'First');
    assert.equal(read?.item.keyword, null);
  });

  test('deleted here, its file goes; a stop between brings nothing back', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Gone Soon', 'text');
    await a.pass();
    assert.ok(await exists(fileOf('snippet', id)));
    const done = (await deleteSnippet(a, id)) as { toast?: string };
    assert.equal(done.toast, 'Snippet deleted');
    assert.equal(a.snippets.folderListed().has(id), false);
    assert.deepEqual(a.forgotten, [`snippet:${id}`]);
    // Stopped before the folder was written: its clock never moves again.
    await a.settle();
    assert.ok(await exists(fileOf('snippet', id)));
    macs = macs.filter((mac) => mac !== a);

    const again = await aMac('a');
    await again.start();
    assert.equal(await exists(fileOf('snippet', id)), false);
    assert.equal(await again.snippets.folderRead(id), null);
  });

  test('one a restore replaced is noted first, so a stop after brings nothing back', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Mine', 'mine', 'sig');
    await a.pass();
    assert.ok(await exists(fileOf('snippet', id)));
    // Each deletion is never finished: Offlane stops right after the
    // restore's transaction.
    a.snippets.tellFolder({
      changed: (kind, changed) => a.inStep.changed(kind, changed),
      deleted: () => new Promise<void>(() => {}),
      deleting: (kind, ids) => a.inStep.deleting(kind, ids),
      notDeleted: (kind, ids) => a.inStep.notDeleted(kind, ids),
    });
    const plan = await a.snippets.restore(
      [
        {
          name: 'Theirs',
          text: 'theirs',
          keyword: 'sig',
          created: 1,
          updated: 1,
          used: 0,
        },
      ],
      'replace',
    );
    assert.deepEqual(plan.remove, [id]);
    await a.settle();
    macs = macs.filter((mac) => mac !== a);

    const again = await aMac('a');
    await again.start();
    assert.equal(
      await again.snippets.folderRead(id),
      null,
      'replaced snippet came back',
    );
    assert.equal(await exists(fileOf('snippet', id)), false);
    const names = [];
    for (const each of again.snippets.folderListed()) {
      names.push((await again.snippets.folderRead(each))?.item.name);
    }
    assert.deepEqual(names, ['Theirs']);
  });

  test('a restore that fails lets go of what it noted', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Mine', 'mine', 'sig');
    await a.pass();
    const notDeleted: string[][] = [];
    a.snippets.tellFolder({
      changed: (kind, changed) => a.inStep.changed(kind, changed),
      deleted: (kind, deleted) => a.inStep.deleted(kind, deleted),
      deleting: (kind, ids) => a.inStep.deleting(kind, ids),
      notDeleted: (kind, ids) => {
        notDeleted.push([...ids]);
        return a.inStep.notDeleted(kind, ids);
      },
    });
    // The restore's transaction fails, after its deletions were noted.
    let plans = 0;
    a.hooks.aliasOwner = () => {
      plans += 1;
      if (plans > 1) throw new Error('No aliases now');
      return null;
    };
    await assert.rejects(
      a.snippets.restore(
        [
          {
            name: 'Theirs',
            text: 'theirs',
            keyword: 'sig',
            created: 1,
            updated: 1,
            used: 0,
          },
        ],
        'replace',
      ),
    );
    assert.deepEqual(notDeleted, [[id]]);
    await a.settle();
    macs = macs.filter((mac) => mac !== a);

    const again = await aMac('a');
    await again.start();
    assert.equal((await again.snippets.folderRead(id))?.item.name, 'Mine');
    assert.ok(await exists(fileOf('snippet', id)));
  });

  test('a file damaged, cut short or from a later Offlane is left as it is', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const good = await makeSnippet(a, 'Good', 'kept');
    await a.pass();
    await a.quit();
    const cut = 'a'.repeat(32);
    const later = 'b'.repeat(32);
    const odd = 'c'.repeat(32);
    const whole = await readFile(fileOf('snippet', good));
    await mkdir(path.dirname(fileOf('snippet', cut)), { recursive: true });
    await writeFile(fileOf('snippet', cut), whole.subarray(0, -10));
    await mkdir(path.dirname(fileOf('snippet', later)), { recursive: true });
    await writeFile(
      fileOf('snippet', later),
      lockFile(
        Buffer.from(
          JSON.stringify({
            kind: 'snippet',
            id: later,
            format: 2,
            needs: 2,
            changed: 1,
            value: { name: 'Later', text: 'later' },
          }),
        ),
        folderKey!,
        { kind: 'snippet', id: later },
        { format: 2, needs: 2 },
      ),
    );
    // Sealed rightly, but not a snippet: no text.
    await mkdir(path.dirname(fileOf('snippet', odd)), { recursive: true });
    await writeFile(
      fileOf('snippet', odd),
      lockFile(
        Buffer.from(
          JSON.stringify({
            kind: 'snippet',
            id: odd,
            format: 1,
            needs: 1,
            changed: 1,
            value: { name: 'No Text' },
          }),
        ),
        folderKey!,
        { kind: 'snippet', id: odd },
        { format: 1, needs: 1 },
      ),
    );
    const before = await supportFiles();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    assert.equal((await b.snippets.folderRead(good))?.item.name, 'Good');
    for (const id of [cut, later, odd]) {
      assert.equal(await b.snippets.folderRead(id), null, id);
    }
    const status = b.saver.status();
    assert.equal(status.newer, 1);
    assert.equal(status.damaged, 2);
    const after = await supportFiles();
    for (const id of [cut, later, odd]) {
      const relative = path.relative(root, fileOf('snippet', id));
      assert.deepEqual(after.get(relative), before.get(relative), id);
    }
  });

  test('a file moved to another snippet’s place is refused', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Real', 'text');
    await a.pass();
    await a.quit();
    const other = 'd'.repeat(32);
    await mkdir(path.dirname(fileOf('snippet', other)), { recursive: true });
    await writeFile(
      fileOf('snippet', other),
      await readFile(fileOf('snippet', id)),
    );
    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    assert.equal(await b.snippets.folderRead(other), null);
    assert.equal(b.saver.status().damaged, 1);
  });

  test('their counts of changes let a start with nothing changed pass them by', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    await makeSnippet(a, 'One', 'text');
    await a.pad.create({ text: 'A page' });
    await a.pass(15_000);
    await a.quit();
    const ofItems = (mac: Mac) =>
      mac.reads.filter(
        (file) => file.includes('/snippets/') || file.includes('/pad/'),
      );
    // Changed since the last comparison: compared.
    const again = await aMac('a');
    await again.start();
    assert.equal(ofItems(again).length, 2);
    await again.quit();
    // Nothing changed since: no item's file is opened.
    const third = await aMac('a');
    await third.start();
    assert.deepEqual(ofItems(third), []);
    assert.equal(third.snippets.folderListed().size, 1);
  });
});

describe('Pad', () => {
  test('pages and their pictures go, and come back on another Mac', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const page = await a.pad.create({ text: '# Trip\nThe plan' });
    const bytes = picture();
    const { id: pictureId, ref } = await addPicture(a, page.id, bytes);
    await a.pad.update(page.id, {
      text: `# Trip\nThe plan ![](${ref})`,
    });
    // A page waits ten seconds after typing stops.
    await a.pass(2_000);
    assert.equal(await exists(fileOf('pad', page.id)), false);
    await a.pass(10_000);
    assert.ok(await exists(fileOf('pad', page.id)));
    assert.ok(await exists(fileOf('padPicture', pictureId)));
    const sealed = await readFile(fileOf('pad', page.id));
    assert.equal(sealed.includes(Buffer.from('The plan')), false);
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    const got = await b.pad.get(page.id);
    assert.equal(got.title, 'Trip');
    assert.match(got.text, /The plan/);
    const shown = await b.pad.picture(pictureId);
    assert.deepEqual(shown.bytes, bytes);
    // Found by its text in the list made once it was all taken in.
    assert.deepEqual(
      b.pad.foundInText('plan').map(({ id }) => id),
      [page.id],
    );
  });

  test('a page deleted for good takes its pictures from the folder', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const page = await a.pad.create({ text: 'Soon gone' });
    const { id: pictureId } = await addPicture(a, page.id, picture());
    await a.pass(12_000);
    assert.ok(await exists(fileOf('padPicture', pictureId)));
    await a.pad.remove(page.id);
    await a.pass(12_000);
    // In the bin, it is still saved, and says so.
    assert.ok(await exists(fileOf('pad', page.id)));
    await a.pad.purge(page.id);
    await a.pass(12_000);
    assert.equal(await exists(fileOf('pad', page.id)), false);
    assert.equal(await exists(fileOf('padPicture', pictureId)), false);
  });

  test('a picture too large for the folder stays on this Mac', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const page = await a.pad.create({ text: 'Large' });
    const { id } = await addPicture(
      a,
      page.id,
      picture(MAX_FOLDER_PICTURE_BYTES + 1),
    );
    await a.pass(12_000);
    assert.equal(await exists(fileOf('padPicture', id)), false);
    assert.ok(await exists(fileOf('pad', page.id)));
    assert.equal(a.saver.status().damaged, 0);
  });
});

describe('recipes', () => {
  test('saved with their folder as a place; taken in saving where Settings says', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const saved = await a.recipes.save({ ...recipe(''), id: undefined });
    await a.pass();
    assert.ok(await exists(fileOf('recipe', saved.id)));
    // What would be written: the folder as a place, never the full path.
    const value = recipeFields(saved, 0, roots());
    assert.deepEqual((value.recipe as Recipe).end.save, {
      folder: 'home:/Out',
    });
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    const { recipe: got } = await b.recipes.get(saved.id);
    assert.equal(got.name, 'Smaller Videos');
    assert.equal(got.end.save, 'settings');
  });

  test('one that no longer fits the tools here is left in the folder', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const saved = await a.recipes.save({ ...recipe(''), id: undefined });
    await a.pass();
    await a.quit();
    const before = await readFile(fileOf('recipe', saved.id));

    const b = await aMac('b', {
      macId: MAC_B,
      tools: toolsWithout('compress-video'),
    });
    await b.saver.useHere();
    await b.start();
    assert.deepEqual(await b.recipes.list(), []);
    assert.equal(b.saver.status().damaged, 1);
    assert.deepEqual(await readFile(fileOf('recipe', saved.id)), before);
  });

  test('deleted here, its file goes', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const saved = await a.recipes.save({ ...recipe(''), id: undefined });
    await a.pass();
    assert.ok(await exists(fileOf('recipe', saved.id)));
    assert.equal(await a.recipes.remove(saved.id), null);
    await a.pass();
    assert.equal(await exists(fileOf('recipe', saved.id)), false);
  });
});

describe('folder rules', () => {
  test('a rule arrives off, and what it saw and did stays on its Mac', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const kept = await a.recipes.save({ ...recipe(''), id: undefined });
    await writeFile(path.join(home, 'Downloads', 'there.mov'), 'x');
    const saved = await a.rules.save({
      v: 1,
      on: true,
      folder: path.join(home, 'Downloads'),
      match: {},
      recipeId: kept.id,
      original: 'keep',
    });
    assert.ok(saved.ok);
    const rule = (saved as { rule: FolderRule }).rule;
    await a.pass();
    assert.ok(await exists(fileOf('rule', rule.id)));
    // What would be written: the rule alone, its folder as a place.
    assert.deepEqual(ruleFields(rule, roots()), {
      rule: { ...rule, folder: 'home:/Downloads' },
    });
    await a.rules.flush();
    assert.ok(a.kept.state.rules[0]!.seen.length > 0);
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    const { rules } = await b.rules.list();
    assert.equal(rules.length, 1);
    assert.equal(rules[0]!.rule.on, false);
    assert.equal(rules[0]!.rule.folder, path.join(home, 'Downloads'));
    await b.rules.flush();
    assert.deepEqual(b.kept.state.rules[0]!.seen, []);
    // Taken in, it is not written back as changed here.
    const before = await readFile(fileOf('rule', rule.id));
    await b.pass();
    assert.deepEqual(await readFile(fileOf('rule', rule.id)), before);
    assert.equal(b.saver.status().damaged, 0);
  });

  test('deleted here, its file goes', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const kept = await a.recipes.save({ ...recipe(''), id: undefined });
    const saved = await a.rules.save({
      v: 1,
      on: false,
      folder: path.join(home, 'Downloads'),
      match: {},
      recipeId: kept.id,
      original: 'keep',
    });
    const rule = (saved as { rule: FolderRule }).rule;
    await a.pass();
    assert.ok(await exists(fileOf('rule', rule.id)));
    await a.rules.remove(rule.id);
    await a.pass();
    assert.equal(await exists(fileOf('rule', rule.id)), false);
  });
});

describe('saved signatures', () => {
  test('one kept on this Mac goes, one kept until quitting never does', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const png = await signaturePng();
    const kept = await a.signatures.add({
      label: 'Me',
      kind: 'drawn',
      png,
      keep: true,
    });
    const passing = await a.signatures.add({
      label: 'Once',
      kind: 'drawn',
      png,
      keep: false,
    });
    await a.pass();
    assert.ok(await exists(fileOf('signature', kept.id)));
    assert.equal(await exists(fileOf('signature', passing.id)), false);
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    await b.saver.useHere();
    await b.start();
    const list = await b.signatures.list();
    assert.deepEqual(
      list.items.map(({ id, label, kept: here }) => [id, label, here]),
      [[kept.id, 'Me', true]],
    );
    await b.signatures.remove(kept.id);
    await b.pass();
    assert.equal(await exists(fileOf('signature', kept.id)), false);
    assert.deepEqual((await b.signatures.list()).items, []);
  });
});

describe('checking what is read from the folder', () => {
  test('a snippet: name and text needed, a bad keyword dropped, a later format kept as plain', () => {
    assert.equal(checkSnippet({ text: 'x' }), null);
    assert.equal(checkSnippet({ name: 'x', text: '   ' }), null);
    const read = checkSnippet({
      name: ' A‮Name ',
      text: 'Text',
      keyword: 'x'.repeat(200),
      tags: ['One', 'one', 7, 'x'.repeat(40)],
      format: 'later-format',
      created: -1,
    });
    assert.deepEqual(read, {
      name: 'A Name',
      text: 'Text',
      keyword: null,
      tags: ['One'],
      format: 'plain',
      created: 0,
    });
  });

  test('a page: its text checked, its title from its text when it has none', () => {
    assert.equal(checkPadPage({ text: 7 }), null);
    assert.equal(checkPadPage({ text: 'x'.repeat(600 * 1024) }), null);
    assert.deepEqual(checkPadPage({ text: '# Hello\nworld', pinned: 'yes' }), {
      title: 'Hello',
      text: '# Hello\nworld',
      created: 0,
      pinned: false,
      binned: null,
    });
  });

  test('a picture: its bytes must be the kind it says, and small enough', () => {
    const png = picture(100).toString('base64');
    const page = 'e'.repeat(32);
    assert.ok(checkPadPicture({ page, type: 'image/png', bytes: png }));
    assert.equal(
      checkPadPicture({ page, type: 'image/jpeg', bytes: png }),
      null,
    );
    assert.equal(
      checkPadPicture({ page: '../x', type: 'image/png', bytes: png }),
      null,
    );
    assert.equal(
      checkPadPicture({ page, type: 'image/png', bytes: `${png}!` }),
      null,
    );
    const large = picture(MAX_FOLDER_PICTURE_BYTES).toString('base64');
    assert.equal(
      checkPadPicture({ page, type: 'image/png', bytes: large }),
      null,
    );
    assert.equal(padPictureRef(page).startsWith('pad-picture:'), true);
  });

  test('bytes as base64: only canonical text, and never more than asked', () => {
    assert.deepEqual(bytesOf('AAEC', 3), Uint8Array.from([0, 1, 2]));
    assert.equal(bytesOf('AAEC', 2), null);
    assert.equal(bytesOf('AA=C', 3), null);
    assert.equal(bytesOf('AAE', 3), null);
    assert.equal(bytesOf('', 3), null);
    assert.equal(bytesOf(7, 3), null);
  });

  test('a recipe: its id must be its place’s, and its folder is dropped', () => {
    const id = 'f'.repeat(32);
    const fields = recipeFields(recipe(id), 5, roots());
    const read = checkRecipeItem(id, fields, realTools);
    assert.equal(read?.recipe.end.save, 'settings');
    assert.equal(read?.created, 5);
    assert.equal(checkRecipeItem('0'.repeat(32), fields, realTools), null);
    assert.equal(
      checkRecipeItem(id, fields, toolsWithout('compress-video')),
      null,
    );
    assert.equal(checkRecipeItem(id, { recipe: 'x' }, realTools), null);
  });

  test('a rule: off, its folders places here, and never one it may not watch', () => {
    const id = '1'.repeat(32);
    const rule: FolderRule = {
      v: 1,
      id,
      on: true,
      folder: path.join(home, 'Downloads'),
      match: {},
      recipeId: '2'.repeat(32),
      original: { moveTo: path.join(home, 'Out') },
    };
    const fields = ruleFields(rule, roots())!;
    assert.deepEqual(fields.rule, {
      ...rule,
      folder: 'home:/Downloads',
      original: { moveTo: 'home:/Out' },
    });
    const read = checkRuleItem(
      id,
      { rule: { ...(fields.rule as Fields), later: 'kept apart' } },
      roots(),
    );
    assert.equal(read?.rule.on, false);
    assert.equal(read?.rule.folder, path.join(home, 'Downloads'));
    for (const folder of [
      'home:/../../etc',
      'home:/.ssh',
      'home:/',
      'offlane:/support',
      '/etc',
    ]) {
      assert.equal(
        checkRuleItem(
          id,
          { rule: { ...(fields.rule as Fields), folder } },
          roots(),
        ),
        null,
        folder,
      );
    }
    assert.equal(checkRuleItem('3'.repeat(32), fields, roots()), null);
  });

  test('a signature: its picture a PNG of the size it says', async () => {
    const png = await signaturePng();
    const id = '4'.repeat(32);
    const value = {
      label: 'Me',
      kind: 'drawn',
      made: 5,
      width: 300,
      height: 100,
      png: png.toString('base64'),
    };
    assert.ok(checkSignatureItem(id, value));
    assert.equal(checkSignatureItem(id, { ...value, width: 301 }), null);
    assert.equal(checkSignatureItem(id, { ...value, kind: 'later' }), null);
    assert.equal(
      checkSignatureItem(id, { ...value, png: picture(10).toString('base64') }),
      null,
    );
  });
});

describe('what the person sees', () => {
  /** The core's methods on one Mac's stores, called as the app calls them. */
  function methodsOf(mac: Mac) {
    const registry = new Registry({ hidden: [] });
    addRecipeMethods(registry, {
      store: mac.recipes,
      fileOfToken: () => null,
      saveFolder: () => path.join(home, 'Out'),
    });
    addRuleMethods(registry, { rules: mac.rules });
    addSignatureMethods(registry, { store: mac.signatures });
    addPadMethods(registry, { pad: mac.pad });
    const principal = { kind: 'app' } as const;
    const app: CallContext = {
      principal,
      scopes: scopesFor(principal),
      owner: localOwner(1),
      signal: new AbortController().signal,
      audit: () => {},
      binary: () => {},
    };
    return async <T>(name: string, params?: unknown): Promise<T> => {
      const outcome = await registry.call(name, app, params);
      assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
      return outcome.result as T;
    };
  }

  test('a restore that fails, its deletions not noted, leaves nothing to delete later', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const id = await makeSnippet(a, 'Mine', 'mine', 'sig');
    await a.pass();
    // The note of deletions can't be written, and the restore's
    // transaction fails, as both do when the disk is full.
    const inTheWay = path.join(a.notes, REMOVING_FILE, 'in-the-way');
    await mkdir(inTheWay, { recursive: true });
    let plans = 0;
    a.hooks.aliasOwner = () => {
      plans += 1;
      if (plans > 1) throw new Error('No aliases now');
      return null;
    };
    await assert.rejects(
      a.snippets.restore(
        [
          {
            name: 'Theirs',
            text: 'theirs',
            keyword: 'sig',
            created: 1,
            updated: 1,
            used: 0,
          },
        ],
        'replace',
      ),
    );
    a.hooks.aliasOwner = () => null;
    await rm(path.join(a.notes, REMOVING_FILE), {
      recursive: true,
      force: true,
    });
    await a.settle();

    // The snippet the restore didn't replace is kept through Check Folder.
    await a.inStep.check();
    await a.settle();
    assert.equal((await a.snippets.folderRead(id))?.item.name, 'Mine');
    assert.ok(await exists(fileOf('snippet', id)));
  });

  test('a deletion that couldn’t be noted is made, and said where it was made', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const call = methodsOf(a);
    const kept = await a.recipes.save({ ...recipe(''), id: undefined });
    const other = await a.recipes.save({ ...recipe(''), id: undefined });
    const saved = await a.rules.save({
      v: 1,
      on: false,
      folder: path.join(home, 'Downloads'),
      match: {},
      recipeId: kept.id,
      original: 'keep',
    });
    const rule = (saved as { rule: FolderRule }).rule;
    const signature = await a.signatures.add({
      label: 'Me',
      kind: 'drawn',
      png: await signaturePng(),
      keep: true,
    });
    const pages = [];
    for (const text of ['One', 'Two', 'Three']) {
      const page = await a.pad.create({ text });
      await a.pad.remove(page.id);
      pages.push(page.id);
    }
    await a.pass(12_000);
    // Noted as ever: nothing more is said.
    assert.deepEqual(await call('recipes.remove', { id: other.id }), {});
    assert.deepEqual(await call('pad.purge', { id: pages[0] }), {});

    // The note of deletions can't be written now.
    await mkdir(path.join(a.notes, REMOVING_FILE, 'in-the-way'), {
      recursive: true,
    });
    const said = /couldn’t be noted on this Mac/;
    const ofRule = await call<{ folderNote?: string }>('rules.remove', {
      id: rule.id,
    });
    assert.match(ofRule.folderNote ?? '', said);
    const ofRecipe = await call<{ folderNote?: string }>('recipes.remove', {
      id: kept.id,
    });
    assert.match(ofRecipe.folderNote ?? '', said);
    const ofSignature = await call<{ folderNote?: string; items: unknown[] }>(
      'signatures.remove',
      { id: signature.id },
    );
    assert.match(ofSignature.folderNote ?? '', said);
    assert.deepEqual(ofSignature.items, []);
    const ofPage = await call<{ folderNote?: string }>('pad.purge', {
      id: pages[1],
    });
    assert.match(ofPage.folderNote ?? '', said);
    const ofBin = await call<{ deleted: number; folderNote?: string }>(
      'pad.emptyBin',
    );
    assert.equal(ofBin.deleted, 1);
    assert.match(ofBin.folderNote ?? '', said);

    // Each is deleted all the same, here and from the folder.
    await a.pass(12_000);
    assert.deepEqual(await a.recipes.list(), []);
    assert.deepEqual((await a.rules.list()).rules, []);
    for (const [kind, id] of [
      ['recipe', kept.id],
      ['recipe', other.id],
      ['rule', rule.id],
      ['signature', signature.id],
      ...pages.map((id) => ['pad', id]),
    ] as [Kind, string][]) {
      assert.equal(await exists(fileOf(kind, id)), false, `${kind} ${id}`);
    }
  });

  test('pinning or binning a page is a change, with its own time', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const page = await a.pad.create({ text: 'A page' });
    a.clock.advance(60_000);
    const pinned = await a.pad.pin(page.id, true);
    assert.equal(pinned.updated, a.clock.now());
    assert.equal((await a.pad.folderPage(page.id))?.changed, a.clock.now());
    a.clock.advance(60_000);
    const binned = await a.pad.remove(page.id);
    assert.equal(binned.updated, a.clock.now());
    assert.equal((await a.pad.folderPage(page.id))?.changed, a.clock.now());
    a.clock.advance(60_000);
    const back = await a.pad.restore(page.id);
    assert.equal(back.updated, a.clock.now());
  });

  test('Check Folder finds nothing to put right while the launcher is off', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    for (const name of ['One', 'Two', 'Three']) {
      await makeSnippet(a, name, 'text');
    }
    await a.pad.create({ text: 'A page' });
    await a.pass(12_000);
    assert.equal((await a.inStep.check()).listsPutRight, 0);
    // Off, its lists hold nothing, as they are meant to.
    a.snippets.stop();
    a.pad.stop();
    assert.equal((await a.inStep.check()).listsPutRight, 0);
  });

  test('recipes, rules and signatures taken in show only once all are in place', async () => {
    await setPassword();
    const a = await aMac('a');
    await a.start();
    const kept = await a.recipes.save({ ...recipe(''), id: undefined });
    await a.recipes.save({ ...recipe(''), id: undefined });
    await a.rules.save({
      v: 1,
      on: false,
      folder: path.join(home, 'Downloads'),
      match: {},
      recipeId: kept.id,
      original: 'keep',
    });
    const png = await signaturePng();
    for (const label of ['Me', 'Also Me']) {
      await a.signatures.add({ label, kind: 'drawn', png, keep: true });
    }
    await a.pass();
    await a.quit();

    const b = await aMac('b', { macId: MAC_B });
    // What is shown just after each is taken in.
    const seen: string[] = [];
    const takeRecipe = b.recipes.folderTakeIn.bind(b.recipes);
    b.recipes.folderTakeIn = async (...args) => {
      await takeRecipe(...args);
      seen.push(`recipes ${(await b.recipes.list()).length}`);
    };
    const takeRule = b.rules.folderTakeIn.bind(b.rules);
    b.rules.folderTakeIn = async (...args) => {
      await takeRule(...args);
      seen.push(`rules ${(await b.rules.list()).rules.length}`);
    };
    const takeSignature = b.signatures.folderTakeIn.bind(b.signatures);
    b.signatures.folderTakeIn = async (...args) => {
      await takeSignature(...args);
      seen.push(`signatures ${(await b.signatures.list()).items.length}`);
    };
    await b.saver.useHere();
    await b.start();
    assert.deepEqual(seen.toSorted(), [
      'recipes 0',
      'recipes 0',
      'rules 0',
      'signatures 0',
      'signatures 0',
    ]);
    assert.equal((await b.recipes.list()).length, 2);
    assert.equal((await b.rules.list()).rules.length, 1);
    assert.equal((await b.signatures.list()).items.length, 2);
  });
});
