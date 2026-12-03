import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  drawWithScript,
  SystemIcons,
} from '../../main/launcher/service/providers/systemIcons';
import type { AppEntry } from '../../main/launcher/service/providers/apps';
import {
  checkIconKeys,
  iconFileName,
  IconCache,
  iconKey,
  makeAppIcon,
  MAX_ICON_KEYS,
} from '../../main/launcher/service/providers/icons';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-icons-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let folder = 0;
const newDir = () => path.join(dir, `icons-${++folder}`);

const app = (name: string, mtime = 1): AppEntry => ({
  bundleId: `com.example.${name.toLowerCase()}`,
  path: `/Applications/${name}.app`,
  name,
  altNames: [],
  mtime,
});

const png = (text: string) => Buffer.from(`png:${text}`);
const url = (text: string) =>
  `data:image/png;base64,${png(text).toString('base64')}`;

/** A thumbnail maker that counts its calls. */
function counting(fail: string[] = []) {
  const made: string[] = [];
  const make = async ({ path: appPath }: AppEntry) => {
    made.push(appPath);
    if (fail.includes(appPath)) throw new Error('no icon');
    return png(appPath);
  };
  return { made, make };
}

describe('checkIconKeys', () => {
  const byKey = new Map(
    [app('Notes'), app('Mail')].map((a) => [iconKey(a), a]),
  );

  test('takes keys of apps in the index, once each', () => {
    const keys = [
      'com.example.notes-1',
      'com.example.mail-1',
      'com.example.notes-1',
    ];
    assert.deepEqual(
      checkIconKeys(keys, byKey).map((a) => a.name),
      ['Notes', 'Mail'],
    );
  });

  test('refuses anything else, whole', () => {
    for (const bad of [
      'com.example.notes-1',
      ['com.example.notes-1', '/etc/passwd'],
      ['com.example.notes-2'], // an older version
      [42],
      Array.from({ length: MAX_ICON_KEYS + 1 }, () => 'com.example.notes-1'),
      null,
    ]) {
      assert.throws(() => checkIconKeys(bad, byKey), String(bad));
    }
  });
});

describe('iconFileName', () => {
  test('bundle id and mtime; a hash for an id unsafe as a file name', () => {
    assert.equal(iconFileName(app('Notes', 7)), 'com.example.notes-7.v3.png');
    const odd = iconFileName({ bundleId: '/Users/me/Odd.app', mtime: 7 });
    assert.match(odd, /^[0-9a-f]{40}-7\.v3\.png$/);
    assert.match(
      iconFileName({ bundleId: '..', mtime: 1 }),
      /^[0-9a-f]{40}-1\.v3\.png$/,
    );
  });
});

describe('IconCache', () => {
  test('makes an icon once, saves it, and serves it from memory after', async () => {
    const icons = newDir();
    const apps = [app('Notes'), app('Mail')];
    const { made, make } = counting();
    const cache = new IconCache(icons, () => apps, make);

    const first = await cache.get([
      'com.example.notes-1',
      'com.example.mail-1',
    ]);
    assert.deepEqual(first, {
      'com.example.notes-1': url('/Applications/Notes.app'),
      'com.example.mail-1': url('/Applications/Mail.app'),
    });
    assert.deepEqual(readdirSync(icons).sort(), [
      'com.example.mail-1.v3.png',
      'com.example.notes-1.v3.png',
    ]);
    await cache.get(['com.example.notes-1']);
    assert.equal(made.length, 2);
  });

  test('a new session reads the saved icon instead of making it', async () => {
    const icons = newDir();
    const apps = [app('Notes')];
    await new IconCache(icons, () => apps, counting().make).get([
      'com.example.notes-1',
    ]);
    const { made, make } = counting();
    const again = await new IconCache(icons, () => apps, make).get([
      'com.example.notes-1',
    ]);
    assert.equal(made.length, 0);
    assert.equal(again['com.example.notes-1'], url('/Applications/Notes.app'));
  });

  test('cleared, its files go and icons are made again', async () => {
    const icons = newDir();
    const { made, make } = counting();
    const cache = new IconCache(icons, () => [app('Notes')], make);
    await cache.get(['com.example.notes-1']);
    await cache.clear();
    assert.ok(!existsSync(icons));
    await cache.get(['com.example.notes-1']);
    assert.equal(made.length, 2);
    assert.ok(existsSync(icons));
    // Nothing there to clear is no error.
    await cache.clear();
    await cache.clear();
  });

  test('two asks at once make one icon', async () => {
    const { made, make } = counting();
    const cache = new IconCache(newDir(), () => [app('Notes')], make);
    await Promise.all([
      cache.get(['com.example.notes-1']),
      cache.get(['com.example.notes-1']),
    ]);
    assert.equal(made.length, 1);
  });

  test('an updated app gets a new icon, and the old file goes', async () => {
    const icons = newDir();
    let apps = [app('Notes', 1)];
    const cache = new IconCache(icons, () => apps, counting().make);
    await cache.get(['com.example.notes-1']);
    apps = [app('Notes', 2)];
    await assert.rejects(cache.get(['com.example.notes-1']));
    await cache.get(['com.example.notes-2']);
    assert.deepEqual(readdirSync(icons), ['com.example.notes-2.v3.png']);
  });

  test("an icon that can't be made is left out; others still come", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { make } = counting(['/Applications/Broken.app']);
      const cache = new IconCache(
        newDir(),
        () => [app('Broken'), app('Mail')],
        make,
      );
      const icons = await cache.get([
        'com.example.broken-1',
        'com.example.mail-1',
      ]);
      assert.deepEqual(Object.keys(icons), ['com.example.mail-1']);
    } finally {
      console.warn = warn;
    }
  });

  test('an empty saved file is made again', async () => {
    const icons = newDir();
    const { made, make } = counting();
    const cache = new IconCache(icons, () => [app('Notes')], make);
    await cache.get(['com.example.notes-1']);
    writeFileSync(path.join(icons, 'com.example.notes-1.v3.png'), '');
    const fresh = new IconCache(icons, () => [app('Notes')], make);
    await fresh.get(['com.example.notes-1']);
    assert.equal(made.length, 2);
    assert.ok(existsSync(path.join(icons, 'com.example.notes-1.v3.png')));
  });
});

describe('makeAppIcon', () => {
  /** macOS drew none. */
  const none = async (): Promise<Buffer> => {
    throw new Error('none');
  };

  test('as macOS draws it comes before the .icns', async () => {
    const drawn = Buffer.from('drawn');
    assert.equal(
      await makeAppIcon(
        { ...app('Phone'), iconFile: '/nowhere.icns' },
        '/nowhere',
        async () => drawn,
        none,
      ),
      drawn,
    );
  });

  const fallback = async (appPath: string) => png(`fallback:${appPath}`);

  test("converts the app's .icns with sips to a 64px PNG", async (t) => {
    const icns =
      '/System/Applications/Calculator.app/Contents/Resources/AppIcon.icns';
    if (!existsSync(icns)) return t.skip('no Calculator .icns here');
    const work = newDir();
    const made = await makeAppIcon(
      { ...app('Calculator'), iconFile: icns },
      work,
      none,
      fallback,
    );
    // A PNG: its signature, then the IHDR width and height, 64 × 64.
    assert.equal(made.subarray(1, 4).toString(), 'PNG');
    assert.equal(made.readUInt32BE(16), 64);
    assert.equal(made.readUInt32BE(20), 64);
    assert.deepEqual(readdirSync(work), []); // its temp file is gone
  });

  test('no .icns, or one sips cannot read: the fallback', async () => {
    const work = newDir();
    assert.deepEqual(
      await makeAppIcon(app('Plain'), work, none, fallback),
      png('fallback:/Applications/Plain.app'),
    );
    const bogus = path.join(dir, 'bogus.icns');
    writeFileSync(bogus, 'not an icon');
    assert.deepEqual(
      await makeAppIcon(
        { ...app('Bogus'), iconFile: bogus },
        work,
        none,
        fallback,
      ),
      png('fallback:/Applications/Bogus.app'),
    );
  });
});

describe('SystemIcons', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'system-icons-'));
  after(() => rmSync(work, { recursive: true, force: true }));
  const dir = path.join(work, 'icons');

  test('those asked for together are drawn by one script, 30 at most', async () => {
    const calls: number[] = [];
    const icons = new SystemIcons(dir, async (pairs) => {
      calls.push(pairs.length);
      for (const { app: drawn, file } of pairs) writeFileSync(file, drawn);
    });
    const asked = Array.from({ length: 35 }, (_, n) => `/Apps/${n}.app`);
    const made = await Promise.all(asked.map((one) => icons.get(one)));
    assert.deepEqual(
      made.map((png) => png.toString()),
      asked,
    );
    // In either order: they run side by side.
    assert.deepEqual(calls.sort(), [30, 5]);
    // What they were drawn to is gone.
    assert.deepEqual(readdirSync(dir), []);
  });

  test('a link to an app is drawn as the app, with no arrow', async () => {
    const real = path.join(work, 'Real.app');
    const link = path.join(work, 'Link.app');
    writeFileSync(real, '');
    symlinkSync(real, link);
    const drawn: string[] = [];
    const icons = new SystemIcons(dir, async (pairs) => {
      for (const { app: one, file } of pairs) {
        drawn.push(one);
        writeFileSync(file, 'x');
      }
    });
    await icons.get(link);
    assert.deepEqual(drawn, [realpathSync(real)]);
  });

  test('one not drawn fails alone, even if the script fails after', async () => {
    const icons = new SystemIcons(dir, async (pairs) => {
      writeFileSync(pairs[0].file, 'good');
      writeFileSync(pairs[1].file, '');
      throw new Error('killed');
    });
    const [good, empty, missing] = await Promise.allSettled([
      icons.get('/a.app'),
      icons.get('/b.app'),
      icons.get('/c.app'),
    ]);
    assert.equal(good.status, 'fulfilled');
    assert.equal(empty.status, 'rejected');
    assert.equal(missing.status, 'rejected');
    assert.deepEqual(readdirSync(dir), []);
  });

  test(
    'macOS draws a real one',
    { skip: process.platform !== 'darwin' },
    async () => {
      const icons = new SystemIcons(dir, drawWithScript(64));
      const finder = '/System/Library/CoreServices/Finder.app';
      const png = await icons.get(finder);
      assert.equal(png.subarray(1, 4).toString(), 'PNG');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [64, 64]);
      await assert.rejects(icons.get('/nowhere.app'));
    },
  );
});
