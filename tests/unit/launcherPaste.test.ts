import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { Held } from '../../main/launcher/service/held';
import { checkPaths, Intake } from '../../main/launcher/service/intake';
import {
  COPIED_FILES,
  CopiedThings,
  type PasteClipboard,
  readPasted,
} from '../../main/launcher/service/pasted';
import { PastedImages } from '../../main/pageFiles';
import { SECRET_MARKERS } from '../../shared/launcher/clipboard';
import { pathsInText } from '../../shared/launcher/clipboardForms';
import { EMPTY_FOLDER_NOTE, type HeldState } from '../../shared/launcher/held';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-paste-'));
after(() => rmSync(root, { recursive: true, force: true }));
const images = new PastedImages(path.join(root, 'pasted'));

describe('paths in text', () => {
  const of = (text: string) => pathsInText(text, '/Users/me');

  test('whole, from home, quoted, escaped, or as an address', () => {
    assert.deepEqual(of(' /a/b.mov\n'), ['/a/b.mov']);
    assert.deepEqual(of('~/Movies/a b.mov'), ['/Users/me/Movies/a b.mov']);
    assert.deepEqual(of("'/a/it’s 100%.mov'"), ['/a/it’s 100%.mov']);
    assert.deepEqual(of('"/a/b c.mov"'), ['/a/b c.mov']);
    assert.deepEqual(of('/a/b\\ c\\(1\\).mov'), [
      '/a/b\\ c\\(1\\).mov',
      '/a/b c(1).mov',
    ]);
    assert.deepEqual(of('file:///a/caf%C3%A9%20%25.mov'), ['/a/café %.mov']);
  });

  test('nothing else', () => {
    for (const text of [
      '',
      '/',
      '// a remark',
      'a/b.mov',
      '/a\n/b',
      'file://server/a',
      'file:///a%00b',
      'file:///%E0%A4%A',
      '~other/a',
      `/${'x'.repeat(4000)}`,
    ]) {
      assert.deepEqual(of(text), [], text.slice(0, 30));
    }
  });
});

function clip(
  given: {
    files?: string[];
    png?: Uint8Array | 'too-big';
    text?: string;
    types?: string[];
    count?: number;
  } = {},
): PasteClipboard {
  return {
    has: async (type) => given.types?.includes(type) ?? false,
    filePaths: () => given.files ?? [],
    readPng: async () => given.png ?? null,
    readText: async () => given.text ?? '',
    changeCount: () => given.count ?? 1,
  };
}

const read = (from: PasteClipboard, there: string[] = []) =>
  readPasted(from, images, {
    home: '/Users/me',
    exists: async (file) => there.includes(file),
  });

describe('⌘V in the launcher', () => {
  test('files, never the names that come with them; those gone left out', async () => {
    const odd = '/a/it’s 100% ü\nodd.mov';
    assert.deepEqual(
      await read(clip({ files: [odd, '/a/gone.mov'], text: '/a/other.mov' }), [
        odd,
        '/a/other.mov',
      ]),
      { kind: 'files', paths: [odd] },
    );
    assert.equal((await read(clip({ files: ['/a/gone'] }))).kind, 'none');
  });

  test('a picture, written for the person only; or why not', async () => {
    const png = new Uint8Array([1, 2, 3]);
    const pasted = await read(clip({ png }));
    assert.ok(pasted.kind === 'files');
    assert.deepEqual(new Uint8Array(readFileSync(pasted.paths[0])), png);
    // A picture copied from a page, with its address.
    assert.equal(
      (await read(clip({ png, text: 'https://example.com/a.png' }))).kind,
      'files',
    );
    // Cells of a spreadsheet: text, with a picture of them.
    assert.equal((await read(clip({ png, text: '1\t2' }))).kind, 'text');
    assert.equal((await read(clip({ png: 'too-big' }))).kind, 'none');
  });

  test('a path that is there, a link, or else text', async () => {
    assert.deepEqual(await read(clip({ text: '~/a\\ b' }), ['/Users/me/a b']), {
      kind: 'files',
      paths: ['/Users/me/a b'],
    });
    assert.deepEqual(await read(clip({ text: '/a/gone' })), { kind: 'text' });
    assert.deepEqual(await read(clip({ text: 'https://example.com' })), {
      kind: 'link',
      url: 'https://example.com/',
    });
    assert.deepEqual(await read(clip({ text: 'hello' })), { kind: 'text' });
  });

  test('what is marked private is never read', async () => {
    const never = () => {
      throw new Error('read');
    };
    for (const marker of SECRET_MARKERS) {
      const secret: PasteClipboard = {
        has: async (type) => type === marker,
        filePaths: never,
        readPng: never,
        readText: never,
        changeCount: () => 1,
      };
      assert.deepEqual(await read(secret), { kind: 'text' });
    }
    assert.deepEqual(
      await read({ ...clip({ files: ['/a'] }), has: () => Promise.reject() }, [
        '/a',
      ]),
      { kind: 'text' },
    );
  });
});

describe('what the empty launcher offers to paste', () => {
  const offers = async (
    types: string[],
    { count = 1, things }: { count?: number; things?: CopiedThings } = {},
  ) => {
    const found: string[] = [];
    const made =
      things ??
      new CopiedThings(
        { has: async (type) => types.includes(type), changeCount: () => count },
        (thing) => found.push(thing),
      );
    await made.look();
    return { found, made };
  };

  test('by what types there are, and nothing is read', async () => {
    // There is nothing to read with: only `has`.
    assert.deepEqual((await offers([COPIED_FILES, 'text/plain'])).found, [
      'files',
    ]);
    assert.deepEqual((await offers(['image/png'])).found, ['image']);
    assert.deepEqual((await offers(['image/png', 'text/plain'])).found, []);
    assert.deepEqual((await offers(['text/plain'])).found, []);
    assert.deepEqual(
      (await offers([COPIED_FILES, SECRET_MARKERS[0]])).found,
      [],
    );
  });

  test('not once it was pasted, until something else is copied', async () => {
    const found: string[] = [];
    let count = 1;
    const things = new CopiedThings(
      { has: async (type) => type === 'image/png', changeCount: () => count },
      (thing) => found.push(thing),
    );
    await things.look();
    things.pasted();
    await things.look();
    assert.equal(found.length, 1);
    count = 2;
    await things.look();
    assert.equal(found.length, 2);
  });

  test('not for a show that has ended', async () => {
    const found: string[] = [];
    const things = new CopiedThings(
      {
        has: async (type) => {
          things.clear();
          return type === 'image/png';
        },
        changeCount: () => 1,
      },
      (thing) => found.push(thing),
    );
    await things.look();
    assert.deepEqual(found, []);
  });
});

describe('what is given to hold', () => {
  function make({ visible = true, linkTool = true } = {}) {
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor: (kinds) =>
        kinds.every((kind) => kind === 'video')
          ? [{ id: 'mute-video', name: 'Mute Video', accepts: ['video'] }]
          : [],
      linkTool: () =>
        linkTool ? { id: 'download-video', name: 'Download Video' } : null,
      push: (state) => pushed.push(state),
      setTimer: () => 1,
      clearTimer: () => {},
    });
    let taken = 0;
    const intake = new Intake({
      held,
      visible: () => visible,
      taken: () => (taken += 1),
      stat: async (file) => {
        if (file.includes('gone')) throw new Error('ENOENT');
        return { isDirectory: () => file.includes('folder') };
      },
    });
    return { held, intake, pushed, taken: () => taken };
  }

  test('files that are there; none is refused', async () => {
    const { held, intake, taken } = make();
    const state = await intake.files(
      ['/a/one.mov', '/a/gone.mov'],
      'drop',
      false,
    );
    assert.equal(state?.label, 'one.mov');
    assert.equal(state?.origin, 'drop');
    assert.ok(!JSON.stringify(state).includes('/a'));
    assert.equal(taken(), 1);
    await assert.rejects(intake.files(['/a/gone.mov'], 'drop', false), /find/);
    assert.deepEqual(held.paths(), ['/a/one.mov']);
  });

  test('added to files held; nothing held, or a link, is replaced', async () => {
    const { held, intake } = make();
    await intake.files(['/a/one.mov'], 'paste', true);
    await intake.files(['/a/two.mov'], 'paste', true);
    assert.equal(held.paths().length, 2);
    await intake.files(['/a/three.mov'], 'drop', false);
    assert.deepEqual(held.paths(), ['/a/three.mov']);
    intake.link('https://example.com/v', 'drop');
    await intake.files(['/a/one.mov'], 'drop', true);
    assert.deepEqual(held.paths(), ['/a/one.mov']);
    assert.equal(held.heldLink(), null);
  });

  test('a folder is held as it is, whatever its name, and that is said', async () => {
    const { intake } = make();
    // Nothing looked inside it here: there is nothing in it to use.
    const state = await intake.files(['/a/folder.mov/'], 'drop', false);
    assert.equal(state?.note, EMPTY_FOLDER_NOTE);
    assert.equal(state?.kind, 'file');
    assert.equal(state?.label, 'folder.mov');
    assert.ok(state?.rows.every(({ toolId }) => !toolId));
  });

  test('forged requests are refused', async () => {
    for (const bad of [
      null,
      [],
      ['relative.mov'],
      [7],
      ['/a\0b'],
      [`/${'x'.repeat(2000)}`],
      Array.from({ length: 1001 }, (_, n) => `/a/${n}`),
    ]) {
      assert.throws(() => checkPaths(bad));
    }
    const { intake, held } = make();
    for (const bad of [7, 'file:///etc/passwd', 'javascript:1', 'two words']) {
      assert.throws(() => intake.link(bad, 'drop'));
    }
    assert.equal(held.state(), null);
  });

  test('a link: what can be done with it, its address kept in main', () => {
    const { held, intake, pushed } = make();
    intake.link('https://www.example.com/secret?x=1', 'paste');
    const state = pushed.at(-1);
    assert.equal(state?.label, 'example.com');
    assert.ok(!JSON.stringify(state).includes('secret'));
    assert.deepEqual(
      state?.rows.map(({ title }) => title),
      ['Download Video', 'Open in Browser', 'Copy Link'],
    );
    assert.equal(held.heldLink(), 'https://www.example.com/secret?x=1');
    const off = make({ linkTool: false });
    off.intake.link('https://example.com', 'paste');
    assert.equal(off.held.state()?.rows.length, 2);
  });

  test('given as the panel hid, it is there when it next shows', async () => {
    const { held, intake, pushed } = make({ visible: false });
    await intake.files(['/a/one.mov'], 'drop', false);
    // Nothing can be run meanwhile.
    assert.deepEqual(held.state()?.rows, []);
    held.resume();
    assert.ok((pushed.at(-1)?.rows.length ?? 0) > 0);
  });

  test('the last given is held, not the slowest', async () => {
    const { held } = make();
    let release = () => {};
    const intake = new Intake({
      held,
      visible: () => true,
      taken: () => {},
      stat: async () => ({ isDirectory: () => false }),
      kindsOf: async (paths) => {
        if (paths[0] === '/a/slow.mov') {
          await new Promise<void>((resolve) => (release = resolve));
        }
        return paths.map(() => 'video');
      },
    });
    const slow = intake.files(['/a/slow.mov'], 'drop', false);
    await new Promise((resolve) => setImmediate(resolve));
    await intake.files(['/a/quick.mov'], 'drop', false);
    release();
    await slow;
    assert.deepEqual(held.paths(), ['/a/quick.mov']);
  });
});
