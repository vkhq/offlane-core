import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type AppEntry,
  AppIndex,
  isExcluded,
  isStray,
  parseSpotlightBundles,
  type ScanOptions,
  scanApps,
  topLevelPlistValues,
} from '../../src/launcher/providers/apps';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-apps-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Makes a fake .app with an Info.plist written as JSON. */
function fakeApp(bundle: string, plist: Record<string, unknown>): string {
  mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  writeFileSync(
    path.join(bundle, 'Contents', 'Info.plist'),
    JSON.stringify(plist),
  );
  return bundle;
}

/** Stands in for plutil: the fake plists are JSON already. */
const jsonPlist: ScanOptions['readPlist'] = async (plistPath) =>
  JSON.parse(await readFile(plistPath, 'utf8'));

const noSpotlight = async () => [];

let tree = 0;
/** A fresh folder for one test's apps. */
const newTree = () => {
  const root = path.join(dir, `tree-${++tree}`);
  mkdirSync(root, { recursive: true });
  return root;
};

describe('scanApps', () => {
  test('lists apps in a root and one folder down, named from Info.plist', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'Safari.app'), {
      CFBundleIdentifier: 'com.apple.Safari',
      CFBundleName: 'Safari',
    });
    fakeApp(path.join(root, 'Python 3.12', 'IDLE.app'), {
      CFBundleIdentifier: 'org.python.IDLE',
      CFBundleDisplayName: 'IDLE',
      CFBundleName: 'Python IDLE',
    });
    fakeApp(path.join(root, 'deep', 'er', 'Hidden.app'), {
      CFBundleIdentifier: 'too.deep',
    });

    const apps = await scanApps([{ dir: root, depth: 1 }], {
      readPlist: jsonPlist,
      findBundles: noSpotlight,
    });
    assert.deepEqual(
      apps.map(({ bundleId, name, altNames }) => ({
        bundleId,
        name,
        altNames,
      })),
      [
        {
          bundleId: 'org.python.IDLE',
          name: 'IDLE',
          altNames: ['Python IDLE'],
        },
        { bundleId: 'com.apple.Safari', name: 'Safari', altNames: [] },
      ],
    );
    assert.equal(apps[1]?.path, path.join(root, 'Safari.app'));
    assert.equal(apps[1]?.iconFile, undefined);
    assert.ok((apps[1]?.mtime ?? 0) > 0);
  });

  test('with depth 0, folders inside a root are not looked in', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'Folder', 'Inner.app'), {
      CFBundleIdentifier: 'x',
    });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: jsonPlist,
      findBundles: noSpotlight,
    });
    assert.deepEqual(apps, []);
  });

  test('names its icon file, inside the bundle whatever the plist says', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'One.app'), {
      CFBundleIdentifier: 'one',
      CFBundleIconFile: 'AppIcon',
    });
    fakeApp(path.join(root, 'Two.app'), {
      CFBundleIdentifier: 'two',
      CFBundleIconFile: '../../../../etc/Icon.icns',
    });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: jsonPlist,
      findBundles: noSpotlight,
    });
    assert.deepEqual(
      apps.map((app) => app.iconFile),
      [
        path.join(root, 'One.app', 'Contents', 'Resources', 'AppIcon.icns'),
        path.join(root, 'Two.app', 'Contents', 'Resources', 'Icon.icns'),
      ],
    );
  });

  test('falls back to the file name, and keeps it as another name', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'Visual Studio Code.app'), {
      CFBundleIdentifier: 'com.microsoft.VSCode',
      CFBundleName: 'Code',
    });
    fakeApp(path.join(root, 'Nameless.app'), { CFBundleIdentifier: 'n' });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: jsonPlist,
      findBundles: noSpotlight,
    });
    assert.deepEqual(
      apps.map((app) => [app.name, app.altNames]),
      [
        ['Code', ['Visual Studio Code']],
        ['Nameless', []],
      ],
    );
  });

  test('merges Spotlight, one per bundle id, a scanned folder winning', async () => {
    const root = newTree();
    const elsewhere = newTree();
    fakeApp(path.join(root, 'Slack.app'), {
      CFBundleIdentifier: 'com.tinyspeck.slackmacgap',
      CFBundleName: 'Slack',
    });
    const copy = fakeApp(path.join(elsewhere, 'Slack.app'), {
      CFBundleIdentifier: 'com.tinyspeck.slackmacgap',
      CFBundleName: 'Slack copy',
    });
    const other = fakeApp(path.join(elsewhere, 'Downloaded.app'), {
      CFBundleIdentifier: 'com.example.downloaded',
    });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: jsonPlist,
      findBundles: async () => [{ path: copy }, { path: other }],
    });
    assert.deepEqual(
      apps.map((app) => [app.name, app.path]),
      [
        ['Downloaded', other],
        ['Slack', path.join(root, 'Slack.app')],
      ],
    );
  });

  test('drops helpers, nested apps, background agents, non-apps and Offlane', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'Host.app'), { CFBundleIdentifier: 'host' });
    const nested = fakeApp(
      path.join(
        root,
        'Host.app',
        'Contents',
        'Library',
        'LoginItems',
        'Login.app',
      ),
      { CFBundleIdentifier: 'host.login' },
    );
    const helper = fakeApp(path.join(root, 'Helpers', 'Helper.app'), {
      CFBundleIdentifier: 'helper',
    });
    fakeApp(path.join(root, 'Agent.app'), {
      CFBundleIdentifier: 'agent',
      LSUIElement: '1',
    });
    fakeApp(path.join(root, 'MenuBar.app'), {
      CFBundleIdentifier: 'menubar',
      LSUIElement: true,
      CFBundleIconFile: 'AppIcon',
    });
    fakeApp(path.join(root, 'Plugin.app'), {
      CFBundleIdentifier: 'plugin',
      CFBundlePackageType: 'BNDL',
    });
    fakeApp(path.join(root, 'Finder.app'), {
      CFBundleIdentifier: 'com.apple.finder',
      CFBundlePackageType: 'FNDR',
    });
    fakeApp(path.join(root, 'Offlane.app'), {
      CFBundleIdentifier: 'app.offlane.desktop',
    });
    const stray = fakeApp(path.join(root, 'Library', 'Caches', 'Stray.app'), {
      CFBundleIdentifier: 'stray',
    });
    mkdirSync(path.join(root, 'Broken.app')); // no Info.plist

    const apps = await scanApps([{ dir: root, depth: 1 }], {
      readPlist: jsonPlist,
      findBundles: async () =>
        [nested, helper, stray].map((p) => ({ path: p })),
      excludeBundleIds: ['app.offlane.desktop'],
    });
    assert.deepEqual(
      apps.map((app) => app.bundleId),
      ['com.apple.finder', 'host', 'menubar'],
    );
  });

  test('never reads an app Spotlight found in a folder macOS asks about', async () => {
    const home = newTree();
    const installed = fakeApp(path.join(home, 'Applications', 'Mine.app'), {
      CFBundleIdentifier: 'mine',
    });
    const asked = [
      path.join(home, 'Downloads', 'Tool.app'),
      path.join(home, 'Desktop', 'Tool.app'),
      path.join(home, 'Documents', 'Work', 'Tool.app'),
      '/Volumes/Stick/Tool.app',
    ];
    for (const bundle of asked.filter((one) => one.startsWith(home))) {
      fakeApp(bundle, { CFBundleIdentifier: 'tool' });
    }
    const read: string[] = [];
    const apps = await scanApps([], {
      readPlist: async (plistPath) => {
        read.push(plistPath);
        return jsonPlist(plistPath);
      },
      findBundles: async () =>
        [...asked, installed].map((bundle) => ({ path: bundle })),
      home,
    });
    assert.deepEqual(
      apps.map((app) => app.bundleId),
      ['mine'],
    );
    assert.deepEqual(read, [path.join(installed, 'Contents', 'Info.plist')]);
  });

  test('extra apps are listed; a missing root or failing Spotlight is no error', async () => {
    const elsewhere = newTree();
    const finder = fakeApp(path.join(elsewhere, 'Finder.app'), {
      CFBundleIdentifier: 'com.apple.finder',
      CFBundleName: 'Finder',
    });
    const apps = await scanApps(
      [{ dir: path.join(elsewhere, 'missing'), depth: 1 }],
      {
        readPlist: jsonPlist,
        findBundles: () => Promise.reject(new Error('mdfind gone')),
        extraApps: [finder],
      },
    );
    assert.deepEqual(
      apps.map((app) => app.name),
      ['Finder'],
    );
  });

  test('prefers the name Finder shows, and drops invisible marks', async () => {
    const root = newTree();
    const findMy = fakeApp(path.join(root, 'FindMy.app'), {
      CFBundleIdentifier: 'com.apple.findmy',
      CFBundleDisplayName: 'FindMy',
    });
    fakeApp(path.join(root, 'WhatsApp.app'), {
      CFBundleIdentifier: 'net.whatsapp.WhatsApp',
      CFBundleDisplayName: '\u200eWhatsApp',
      CFBundleName: 'WhatsApp',
    });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: jsonPlist,
      findBundles: async () => [{ path: findMy, displayName: 'Find My' }],
    });
    assert.deepEqual(
      apps.map((app) => [app.name, app.altNames]),
      [
        ['Find My', ['FindMy']],
        ['WhatsApp', []],
      ],
    );
  });

  test('a plist that cannot be read skips only that app', async () => {
    const root = newTree();
    fakeApp(path.join(root, 'Good.app'), { CFBundleIdentifier: 'good' });
    fakeApp(path.join(root, 'Bad.app'), { CFBundleIdentifier: 'bad' });
    const apps = await scanApps([{ dir: root, depth: 0 }], {
      readPlist: async (plistPath) => {
        if (plistPath.includes('Bad.app')) throw new Error('unreadable');
        return jsonPlist(plistPath);
      },
      findBundles: noSpotlight,
    });
    assert.deepEqual(
      apps.map((app) => app.bundleId),
      ['good'],
    );
  });
});

describe('path filters', () => {
  test('isExcluded', () => {
    for (const bad of [
      '/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app',
      '/System/Library/Services/Summary Service.app',
      '/System/Library/PrivateFrameworks/X.framework/Versions/A/Y.app',
      '/Applications/Foo/Helpers/Bar.app',
      '/Users/me/.Trash/Old.app',
      '/Applications/NotAnApp',
    ]) {
      assert.ok(isExcluded(bad), bad);
    }
    for (const ok of [
      '/Applications/Safari.app',
      '/Applications/Python 3.12/IDLE.app',
      '/Users/me/Downloads/Tool.app',
    ]) {
      assert.ok(!isExcluded(ok), ok);
    }
  });

  test('isStray: Spotlight finds in Library folders and node_modules', () => {
    assert.ok(isStray('/Users/me/Library/Application Support/zoom.us/X.app'));
    assert.ok(isStray('/System/Library/CoreServices/liquiddetectiond.app'));
    assert.ok(
      isStray('/Users/me/projects/app/node_modules/electron/dist/Electron.app'),
    );
    assert.ok(!isStray('/Applications/Slack.app'));
    assert.ok(!isStray('/Users/me/Downloads/Tool.app'));
  });
});

describe('parseSpotlightBundles', () => {
  test('paths with the names Finder shows', () => {
    const out = [
      '/System/Applications/FindMy.app   kMDItemDisplayName = Find My',
      '/Applications/Odd   Spaces.app   kMDItemDisplayName = Odd   Spaces.app',
      '/Applications/Nameless.app   kMDItemDisplayName = (null)',
      '/Applications/Plain.app',
      '',
    ].join('\n');
    assert.deepEqual(parseSpotlightBundles(out), [
      { path: '/System/Applications/FindMy.app', displayName: 'Find My' },
      { path: '/Applications/Odd   Spaces.app', displayName: 'Odd   Spaces' },
      { path: '/Applications/Nameless.app' },
      { path: '/Applications/Plain.app' },
    ]);
  });
});

describe('topLevelPlistValues', () => {
  test('reads top-level strings and booleans, skipping nested values', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDocumentTypes</key>
	<array>
		<dict>
			<key>CFBundleName</key>
			<string>Not this one</string>
		</dict>
	</array>
	<key>CFBundleIdentifier</key>
	<string>com.apple.stocks</string>
	<key>Built</key>
	<date>2026-01-01T00:00:00Z</date>
	<key>Blob</key>
	<data>AAAA</data>
	<key>Empty</key>
	<string/>
	<key>Nothing</key>
	<dict/>
	<key>CFBundleName</key>
	<string>Stocks &amp; Shares</string>
	<key>LSUIElement</key>
	<true/>
	<key>Count</key>
	<integer>3</integer>
</dict>
</plist>`;
    assert.deepEqual(topLevelPlistValues(xml), {
      CFBundleIdentifier: 'com.apple.stocks',
      Empty: '',
      CFBundleName: 'Stocks & Shares',
      LSUIElement: true,
    });
  });
});

describe('AppIndex', () => {
  const entry = (name: string): AppEntry => ({
    bundleId: `com.example.${name.toLowerCase()}`,
    path: `/Applications/${name}.app`,
    name,
    altNames: [],
    mtime: 1,
  });

  test('starts from the cache, and saves what a refresh finds', async () => {
    const file = path.join(newTree(), 'launcher', 'apps-index.json');
    const changes: number[] = [];
    const first = new AppIndex(file, {
      roots: [],
      scan: async () => [entry('Notes')],
      onChange: (apps) => changes.push(apps.length),
    });
    assert.deepEqual(first.list(), []);
    await first.refresh();
    assert.deepEqual(first.list(), [entry('Notes')]);
    await first.refresh(); // same list: no change reported
    assert.deepEqual(changes, [1]);
    first.close();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      v: 1,
      apps: [entry('Notes')],
    });

    const second = new AppIndex(file, {
      roots: [],
      scan: () => new Promise(() => {}), // never finishes
    });
    assert.deepEqual(second.list(), [entry('Notes')]);
    second.close();
  });

  test('rebuild makes the cache again, though the apps are the same', async () => {
    const file = path.join(newTree(), 'apps-index.json');
    const index = new AppIndex(file, {
      roots: [],
      scan: async () => [entry('Notes')],
    });
    await index.refresh();
    const rebuilding = index.rebuild();
    // Still there to search meanwhile.
    assert.deepEqual(index.list(), [entry('Notes')]);
    await rebuilding;
    index.close();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      v: 1,
      apps: [entry('Notes')],
    });
  });

  test('a damaged cache, or damaged entries, are dropped', () => {
    const file = path.join(newTree(), 'apps-index.json');
    writeFileSync(
      file,
      JSON.stringify({ v: 1, apps: [entry('Maps'), { name: 3 }, null] }),
    );
    const index = new AppIndex(file, { roots: [], scan: async () => [] });
    assert.deepEqual(index.list(), [entry('Maps')]);
    index.close();
    writeFileSync(file, '{not json');
    const again = new AppIndex(file, { roots: [], scan: async () => [] });
    assert.deepEqual(again.list(), []);
    again.close();
  });

  test('a refresh asked for during a scan runs once more after it', async () => {
    const file = path.join(newTree(), 'apps-index.json');
    let scans = 0;
    const index = new AppIndex(file, {
      roots: [],
      scan: async () => {
        scans += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [entry(`App${scans}`)];
      },
    });
    const a = index.refresh();
    const b = index.refresh();
    const c = index.refresh();
    await Promise.all([a, b, c]);
    assert.equal(scans, 2);
    assert.deepEqual(index.list(), [entry('App2')]);
    index.close();
  });

  test('a failing scan keeps the list it had', async () => {
    const file = path.join(newTree(), 'apps-index.json');
    let fail = false;
    const index = new AppIndex(file, {
      roots: [],
      scan: async () => {
        if (fail) throw new Error('scan failed');
        return [entry('Mail')];
      },
    });
    await index.refresh();
    fail = true;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await index.refresh();
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(index.list(), [entry('Mail')]);
    index.close();
  });

  test('watching a root re-scans after a change settles', async (t) => {
    const root = newTree();
    const file = path.join(newTree(), 'apps-index.json');
    let scans = 0;
    const index = new AppIndex(file, {
      roots: [{ dir: root, depth: 0 }],
      scan: async () => {
        scans += 1;
        return [];
      },
    });
    // Left open by a failure, it would keep the tests from ending.
    t.after(() => index.close());
    index.watch();
    // fs.watch may not report at once; give it a moment, then change.
    await new Promise((resolve) => setTimeout(resolve, 100));
    mkdirSync(path.join(root, 'New.app'));
    await new Promise((resolve) => setTimeout(resolve, 2600));
    assert.equal(scans, 1);
  });
});
