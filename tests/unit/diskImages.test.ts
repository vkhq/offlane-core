// SPDX-License-Identifier: GPL-3.0-or-later
// Installing an app from a disk image: which images and apps are offered,
// how versions compare, and the install itself. The disk, hdiutil, the
// running apps, notifications and the clock are fakes: nothing on this
// machine is mounted, copied or quit.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  compareBundles,
  compareVersions,
  installedText,
  isDiskImageFile,
  offerText,
  pickVolumeApp,
  planInstall,
  readAttachedImages,
  readBundleFacts,
  readHasLicence,
  samePlan,
  type VolumeEntry,
} from '../../shared/launcher/diskImages';
import { parsePlist } from '../../shared/launcher/plist';
import {
  type DiskImageSystem,
  DiskImageInstaller,
  QUIT_WAIT_MS,
  VOLUMES_SETTLE_MS,
} from '../../src/launcher/features/diskImages';
import type { NoteWindow } from '../../src/launcher/notify';

const OWN = 'com.offlane.app';

const facts = (
  bundleId: string | null,
  version: string | null,
  build: string | null = null,
) => ({ bundleId, version, build });

describe('the images attached', () => {
  test('each image’s path and its volumes’ mount points, from hdiutil', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>framework</key><string>670</string>
  <key>images</key><array>
    <dict>
      <key>image-path</key><string>/Users/me/Downloads/Thing &amp; Co.dmg</string>
      <key>system-entities</key><array>
        <dict><key>content-hint</key><string>GUID_partition_scheme</string><key>dev-entry</key><string>/dev/disk4</string></dict>
        <dict><key>content-hint</key><string>Apple_HFS</string><key>dev-entry</key><string>/dev/disk4s1</string><key>mount-point</key><string>/Volumes/Thing</string></dict>
      </array>
    </dict>
    <dict><key>image-path</key><string>/Users/me/disk.sparsebundle</string><key>system-entities</key><array/></dict>
    <dict><key>no-path</key><true/></dict>
  </array>
</dict></plist>`;
    assert.deepEqual(readAttachedImages(parsePlist(xml)), [
      {
        image: '/Users/me/Downloads/Thing & Co.dmg',
        mounts: ['/Volumes/Thing'],
      },
      { image: '/Users/me/disk.sparsebundle', mounts: [] },
    ]);
  });

  test('anything else is none, never a throw', () => {
    for (const bad of [null, 'text', [], { images: 'no' }, { images: [1] }]) {
      assert.deepEqual(readAttachedImages(bad), []);
    }
    assert.deepEqual(
      readAttachedImages({
        images: [
          {
            'image-path': '/a.dmg',
            'system-entities': [{ 'mount-point': 'relative' }, 'x'],
          },
        ],
      }),
      [{ image: '/a.dmg', mounts: [] }],
    );
  });

  test('only .dmg files are offered from', () => {
    assert.ok(isDiskImageFile('/Users/me/Downloads/App.dmg'));
    assert.ok(isDiskImageFile('/Users/me/Downloads/App.DMG'));
    assert.ok(!isDiskImageFile('/Users/me/disk.sparsebundle'));
    assert.ok(!isDiskImageFile('/Users/me/disc.iso'));
    assert.ok(!isDiskImageFile('App.dmg'));
  });

  test('a licence agreement is read from imageinfo, and unknown is null', () => {
    assert.equal(
      readHasLicence({ Properties: { 'Software License Agreement': true } }),
      true,
    );
    assert.equal(
      readHasLicence({ Properties: { 'Software License Agreement': false } }),
      false,
    );
    assert.equal(readHasLicence({ Properties: {} }), null);
    assert.equal(readHasLicence(null), null);
  });
});

describe('the app on a volume', () => {
  const folder = (name: string): VolumeEntry => ({ name, kind: 'folder' });

  test('the one app is chosen, past the link to Applications and hidden files', () => {
    assert.deepEqual(
      pickVolumeApp([
        folder('Thing.app'),
        { name: 'Applications', kind: 'link' },
        folder('.background'),
        { name: '.DS_Store', kind: 'file' },
        { name: '.VolumeIcon.icns', kind: 'file' },
        { name: 'Read Me.txt', kind: 'file' },
      ]),
      { app: 'Thing.app' },
    );
  });

  test('several apps are left to the person', () => {
    assert.deepEqual(
      pickVolumeApp([folder('Thing.app'), folder('Thing Helper.app')]),
      { refused: 'several-apps' },
    );
  });

  test('an installer package is left to the system, even beside an app', () => {
    assert.deepEqual(
      pickVolumeApp([
        folder('Thing.app'),
        { name: 'Install.pkg', kind: 'file' },
      ]),
      { refused: 'installer' },
    );
    assert.deepEqual(pickVolumeApp([folder('Install Thing.mpkg')]), {
      refused: 'installer',
    });
  });

  test('no app, a link to one, a file named like one, or a hidden one, is none', () => {
    assert.deepEqual(pickVolumeApp([]), { refused: 'no-app' });
    assert.deepEqual(pickVolumeApp([{ name: 'Thing.app', kind: 'link' }]), {
      refused: 'no-app',
    });
    assert.deepEqual(pickVolumeApp([{ name: 'Thing.app', kind: 'file' }]), {
      refused: 'no-app',
    });
    assert.deepEqual(pickVolumeApp([folder('.Hidden.app')]), {
      refused: 'no-app',
    });
  });
});

describe('versions', () => {
  test('compare by their numbers, part by part', () => {
    const older: Array<[string, string]> = [
      ['1.9', '1.10'],
      ['1.2.3', '1.2.4'],
      ['2', '2.0.1'],
      ['1.0b2', '1.0'],
      ['1.0b2', '1.0b3'],
      ['1.0a9', '1.0b1'],
      ['1.0b', '1.0.1'],
      ['9.9', '10.0'],
      ['2024.1', '2024.12'],
    ];
    for (const [a, b] of older) {
      assert.equal(compareVersions(a, b), -1, `${a} < ${b}`);
      assert.equal(compareVersions(b, a), 1, `${b} > ${a}`);
    }
    for (const [a, b] of [
      ['2', '2.0'],
      ['2.0.0', '2'],
      ['1.2', '1.2'],
      ['v1.2', 'V1.2'],
    ]) {
      assert.equal(compareVersions(a, b), 0, `${a} = ${b}`);
    }
  });

  test('a bundle’s facts are read from its Info.plist, and odd values are none', () => {
    assert.deepEqual(
      readBundleFacts({
        CFBundleIdentifier: 'com.example.thing',
        CFBundleShortVersionString: ' 2.1 ',
        CFBundleVersion: '210',
      }),
      facts('com.example.thing', '2.1', '210'),
    );
    assert.deepEqual(
      readBundleFacts({
        CFBundleIdentifier: 7,
        CFBundleShortVersionString: '',
        CFBundleVersion: 'x'.repeat(200),
      }),
      facts(null, null, null),
    );
    assert.deepEqual(readBundleFacts(null), facts(null, null, null));
  });

  test('two bundles compare by version, then build, and can’t be told without either', () => {
    assert.equal(compareBundles(facts('a', '2.0'), facts('a', '1.9')), 1);
    assert.equal(
      compareBundles(facts('a', '2.0', '5'), facts('a', '2.0', '4')),
      1,
    );
    assert.equal(
      compareBundles(facts('a', '2.0', '4'), facts('a', '2.0', '4')),
      0,
    );
    assert.equal(compareBundles(facts('a', '2.0'), facts('a', '2.0', '4')), 0);
    assert.equal(
      compareBundles(facts('a', null, '9'), facts('a', '2.0', '4')),
      1,
    );
    assert.equal(compareBundles(facts('a', null), facts('a', '2.0')), null);
  });
});

describe('what installing would do', () => {
  const thing = (version: string | null, build: string | null = null) =>
    facts('com.example.thing', version, build);

  test('copied in where none is installed', () => {
    assert.deepEqual(planInstall(thing('2.0'), null, OWN), { kind: 'install' });
  });

  test('an older copy is replaced, once asked', () => {
    assert.deepEqual(planInstall(thing('2.0'), thing('1.4'), OWN), {
      kind: 'replace',
      installed: '1.4',
    });
    // One whose order can't be told is asked about too.
    assert.deepEqual(planInstall(thing(null), thing(null), OWN), {
      kind: 'replace',
      installed: null,
    });
  });

  test('refused: a newer or the same version installed, another app of that name, Offlane, no bundle id', () => {
    assert.deepEqual(planInstall(thing('2.0'), thing('2.1'), OWN), {
      kind: 'refused',
      why: 'newer',
    });
    assert.deepEqual(planInstall(thing('2.0', '5'), thing('2.0', '6'), OWN), {
      kind: 'refused',
      why: 'newer',
    });
    assert.deepEqual(planInstall(thing('2.0'), thing('2.0'), OWN), {
      kind: 'refused',
      why: 'same',
    });
    assert.deepEqual(
      planInstall(thing('2.0'), facts('com.other.thing', '1.0'), OWN),
      { kind: 'refused', why: 'other-app' },
    );
    // What's there that isn't an app says no bundle id: it isn't replaced.
    assert.deepEqual(planInstall(thing('2.0'), facts(null, null), OWN), {
      kind: 'refused',
      why: 'other-app',
    });
    assert.deepEqual(planInstall(facts(OWN, '9.0'), facts(OWN, '1.0'), OWN), {
      kind: 'refused',
      why: 'own',
    });
    assert.deepEqual(planInstall(facts(null, '1.0'), null, OWN), {
      kind: 'refused',
      why: 'no-bundle-id',
    });
  });

  test('two plans are the same only if they ask the same', () => {
    assert.ok(samePlan({ kind: 'install' }, { kind: 'install' }));
    assert.ok(
      !samePlan({ kind: 'install' }, { kind: 'replace', installed: '1.0' }),
    );
    assert.ok(
      !samePlan(
        { kind: 'replace', installed: '1.0' },
        { kind: 'replace', installed: '1.1' },
      ),
    );
  });

  test('what the notifications say', () => {
    assert.deepEqual(
      offerText('Thing.app', thing('2.0'), { kind: 'install' }, false),
      {
        title: 'Install Thing?',
        body: 'Copies Thing 2.0 to Applications. The disk image is then ejected and moved to the Trash.',
        button: 'Install',
      },
    );
    assert.deepEqual(
      offerText(
        'Thing.app',
        thing('2.0'),
        { kind: 'replace', installed: '1.4' },
        true,
      ),
      {
        title: 'Replace Thing?',
        body: 'Replaces Thing 1.4 in Applications with 2.0. Thing quits first. The disk image is then ejected and moved to the Trash.',
        button: 'Replace',
      },
    );
    assert.equal(
      offerText(
        'Thing.app',
        thing(null),
        { kind: 'replace', installed: null },
        false,
      ).body,
      'Replaces Thing in Applications with this copy. The disk image is then ejected and moved to the Trash.',
    );
    assert.deepEqual(installedText('Thing.app', true, true), {
      title: 'Thing Installed',
      body: 'It’s in Applications.',
    });
    assert.match(installedText('Thing.app', false, false).body, /ejected/);
    assert.match(installedText('Thing.app', true, false).body, /Trash/);
  });
});

/** A disk with apps on it, hdiutil and the running apps, all in memory. */
class FakeMac {
  /** Every path there is, with an app's Info.plist where it is one. */
  readonly paths = new Map<string, { plist?: Record<string, string> }>();
  images: Array<{ image: string; mounts: string[] }> = [];
  licence: Record<string, boolean | null> = {};
  running: Array<{ pid: number; bundleId: string; path: string }> = [];
  /** Pids that ignore being asked to quit. */
  stubborn = new Set<number>();
  quitAsked: number[] = [];
  trashed: string[] = [];
  detached: string[] = [];
  watching = 0;
  changed: (() => void) | null = null;
  failCopy = false;
  failDetach = false;
  copies = 0;

  app(at: string, bundleId: string, version: string) {
    this.paths.set(at, {
      plist: {
        CFBundleIdentifier: bundleId,
        CFBundleShortVersionString: version,
      },
    });
    this.paths.set(`${at}/Contents/Info.plist`, {});
  }

  /** A .dmg opened, with these at the top of its volume. */
  mount(image: string, mount: string, entries: VolumeEntry[]) {
    this.paths.set(image, {});
    this.paths.set(mount, {});
    for (const entry of entries) {
      if (!this.paths.has(`${mount}/${entry.name}`)) {
        this.paths.set(`${mount}/${entry.name}`, {});
      }
    }
    this.entries.set(mount, entries);
    this.images.push({ image, mounts: [mount] });
    this.licence[image] ??= false;
  }

  readonly entries = new Map<string, VolumeEntry[]>();

  system(): DiskImageSystem {
    return {
      watchVolumes: (changed) => {
        this.watching += 1;
        this.changed = changed;
        return () => {
          this.watching -= 1;
          this.changed = null;
        };
      },
      attached: async () => this.images.map((one) => ({ ...one })),
      hasLicence: async (image) => this.licence[image] ?? null,
      listVolume: async (mount) => this.entries.get(mount) ?? [],
      readPlist: async (file) => {
        const bundle = file.replace(/\/Contents\/Info\.plist$/, '');
        const plist = this.paths.get(bundle)?.plist;
        if (!plist) throw new Error('no plist');
        return plist;
      },
      exists: async (file) => this.paths.has(file),
      copy: async (from, to) => {
        this.copies += 1;
        if (this.failCopy) {
          // Cut short, with part of it written.
          this.paths.set(to, {});
          throw new Error('disk full');
        }
        this.move(from, to, true);
      },
      rename: async (from, to) => {
        if (!this.paths.has(from)) throw new Error('nothing there');
        this.move(from, to, false);
      },
      remove: async (file) => this.drop(file),
      detach: async (mount) => {
        if (this.failDetach) throw new Error('busy');
        this.detached.push(mount);
        this.images = this.images.filter(
          ({ mounts }) => !mounts.includes(mount),
        );
      },
    };
  }

  trash = async (file: string) => {
    this.trashed.push(file);
    this.drop(file);
  };

  native = () => ({
    runningApps: () =>
      this.running.map((one) => ({ ...one, hidden: false, front: false })),
    quitApp: (pid: number) => {
      this.quitAsked.push(pid);
      if (!this.stubborn.has(pid)) {
        this.running = this.running.filter((one) => one.pid !== pid);
      }
      return true;
    },
  });

  private move(from: string, to: string, keep: boolean) {
    // A copy of the entries: those added are not gone through again.
    for (const [at, value] of Array.from(this.paths)) {
      if (at === from || at.startsWith(`${from}/`)) {
        this.paths.set(to + at.slice(from.length), value);
        if (!keep) this.paths.delete(at);
      }
    }
  }

  private drop(file: string) {
    for (const at of this.paths.keys()) {
      if (at === file || at.startsWith(`${file}/`)) this.paths.delete(at);
    }
  }

  /** What is in Applications, past hidden part copies' insides. */
  applications() {
    return [...this.paths.keys()]
      .filter((at) => /^\/Applications\/[^/]+$/.test(at))
      .sort();
  }
}

/** A notification as Electron's would be, pressed by hand. */
class FakeNote implements NoteWindow {
  readonly listeners = new Map<string, Array<(...args: never[]) => void>>();
  shown = false;
  constructor(
    readonly options: {
      title: string;
      body: string;
      buttons: readonly string[];
    },
  ) {}
  on(event: string, listener: (...args: never[]) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  show() {
    this.shown = true;
  }
  fire(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  }
}

function setUp(options: { on?: boolean; hidden?: boolean } = {}) {
  const mac = new FakeMac();
  const notes: FakeNote[] = [];
  const told: Array<{ title: string; body: string; file?: string }> = [];
  let on = options.on ?? true;
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const installer = new DiskImageInstaller({
    system: mac.system(),
    on: () => on,
    hidden: options.hidden ?? false,
    applications: '/Applications',
    ownBundleId: OWN,
    native: mac.native,
    trash: mac.trash,
    offer: (note) => {
      const made = new FakeNote(note);
      notes.push(made);
      return made;
    },
    tell: (title, body, file) =>
      told.push({ title, body, ...(file && { file }) }),
    later: (fn, ms) => {
      const timer = { at: clock + ms, fn, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  /** /Volumes changed, and it settled. */
  const volumesChanged = async () => {
    mac.changed?.();
    clock += VOLUMES_SETTLE_MS;
    for (const timer of timers.splice(0)) {
      if (timer.live && timer.at <= clock) timer.fn();
    }
    await installer.settled();
  };
  /** The offer's button, pressed, and the install awaited. */
  const press = async (note: FakeNote) => {
    note.fire('action', { actionIndex: 0 });
    // The install runs on its own; its fakes answer at once.
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const turn = (value: boolean) => {
    on = value;
    installer.sync();
  };
  return { mac, notes, told, installer, volumesChanged, press, turn };
}

const THING_DMG = '/Users/me/Downloads/Thing-2.0.dmg';
const THING_VOLUME = '/Volumes/Thing';
const thingVolume: VolumeEntry[] = [
  { name: 'Thing.app', kind: 'folder' },
  { name: 'Applications', kind: 'link' },
  { name: '.background', kind: 'folder' },
];

/** Thing 2.0 on a disk image, opened. */
function openThing(mac: FakeMac, version = '2.0') {
  mac.app(`${THING_VOLUME}/Thing.app`, 'com.example.thing', version);
  mac.mount(THING_DMG, THING_VOLUME, thingVolume);
}

describe('installing from a disk image', () => {
  test('a new image with one app is offered, and its button installs, ejects and trashes it', async () => {
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    installer.sync();
    await installer.settled();
    assert.equal(mac.watching, 1);
    openThing(mac);
    await volumesChanged();
    assert.equal(notes.length, 1);
    assert.deepEqual(notes[0].options, {
      title: 'Install Thing?',
      body: 'Copies Thing 2.0 to Applications. The disk image is then ejected and moved to the Trash.',
      buttons: ['Install'],
    });
    assert.ok(notes[0].shown);
    await press(notes[0]);
    assert.deepEqual(mac.applications(), ['/Applications/Thing.app']);
    assert.deepEqual(mac.detached, [THING_VOLUME]);
    assert.deepEqual(mac.trashed, [THING_DMG]);
    assert.deepEqual(told, [
      {
        title: 'Thing Installed',
        body: 'It’s in Applications.',
        file: '/Applications/Thing.app',
      },
    ]);
    // Pressed again, nothing more is done.
    await press(notes[0]);
    assert.equal(mac.copies, 1);
    assert.equal(told.length, 1);
  });

  test('an image opened before it was turned on is never offered', async () => {
    const { mac, notes, installer, volumesChanged } = setUp();
    openThing(mac);
    installer.sync();
    await new Promise((resolve) => setImmediate(resolve));
    await volumesChanged();
    assert.equal(notes.length, 0);
  });

  test('refused: a licence agreement, one that can’t be told, not a .dmg, several apps, a package, no app', async () => {
    const cases: Array<(mac: FakeMac) => void> = [
      (mac) => {
        openThing(mac);
        mac.licence[THING_DMG] = true;
      },
      (mac) => {
        openThing(mac);
        mac.licence[THING_DMG] = null;
      },
      (mac) => {
        mac.app(`${THING_VOLUME}/Thing.app`, 'com.example.thing', '2.0');
        mac.mount('/Users/me/thing.iso', THING_VOLUME, thingVolume);
      },
      (mac) => {
        mac.app(`${THING_VOLUME}/Thing.app`, 'com.example.thing', '2.0');
        mac.app(`${THING_VOLUME}/Other.app`, 'com.example.other', '1.0');
        mac.mount(THING_DMG, THING_VOLUME, [
          ...thingVolume,
          { name: 'Other.app', kind: 'folder' },
        ]);
      },
      (mac) => {
        mac.app(`${THING_VOLUME}/Thing.app`, 'com.example.thing', '2.0');
        mac.mount(THING_DMG, THING_VOLUME, [
          ...thingVolume,
          { name: 'Thing.pkg', kind: 'file' },
        ]);
      },
      (mac) => mac.mount(THING_DMG, THING_VOLUME, []),
    ];
    for (const [index, make] of cases.entries()) {
      const { mac, notes, installer, volumesChanged } = setUp();
      installer.sync();
      await installer.settled();
      make(mac);
      await volumesChanged();
      assert.equal(notes.length, 0, `case ${index}`);
      assert.equal(mac.copies, 0, `case ${index}`);
    }
  });

  test('a newer or the same version installed, or another app of the name, is left alone', async () => {
    for (const [bundleId, version] of [
      ['com.example.thing', '2.1'],
      ['com.example.thing', '2.0'],
      ['com.someone.else', '1.0'],
    ]) {
      const { mac, notes, installer, volumesChanged } = setUp();
      mac.app('/Applications/Thing.app', bundleId, version);
      installer.sync();
      await installer.settled();
      openThing(mac);
      await volumesChanged();
      assert.equal(notes.length, 0, `${bundleId} ${version}`);
    }
  });

  test('an older copy is replaced once asked: it is quit first and goes to the Trash', async () => {
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    mac.app('/Applications/Thing.app', 'com.example.thing', '1.4');
    mac.running = [
      {
        pid: 42,
        bundleId: 'com.example.thing',
        path: '/Applications/Thing.app',
      },
      // Another app is never quit.
      {
        pid: 7,
        bundleId: 'com.example.other',
        path: '/Applications/Other.app',
      },
    ];
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    assert.deepEqual(notes[0].options, {
      title: 'Replace Thing?',
      body: 'Replaces Thing 1.4 in Applications with 2.0. Thing quits first. The disk image is then ejected and moved to the Trash.',
      buttons: ['Replace'],
    });
    await press(notes[0]);
    assert.deepEqual(mac.quitAsked, [42]);
    assert.deepEqual(mac.applications(), ['/Applications/Thing.app']);
    assert.equal(
      mac.paths.get('/Applications/Thing.app')?.plist
        ?.CFBundleShortVersionString,
      '2.0',
    );
    // The older copy went to the Trash from beside it, then the image.
    assert.equal(mac.trashed.length, 2);
    assert.match(mac.trashed[0], /^\/Applications\/\.Thing\.app\.\d+\.old$/);
    assert.equal(mac.trashed[1], THING_DMG);
    assert.equal(told.at(-1)?.title, 'Thing Installed');
  });

  test('an app that won’t quit is not replaced, and nothing changes', async () => {
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    mac.app('/Applications/Thing.app', 'com.example.thing', '1.4');
    mac.running = [
      {
        pid: 42,
        bundleId: 'com.example.thing',
        path: '/Applications/Thing.app',
      },
    ];
    mac.stubborn.add(42);
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    await press(notes[0]);
    assert.equal(mac.copies, 0);
    assert.equal(
      mac.paths.get('/Applications/Thing.app')?.plist
        ?.CFBundleShortVersionString,
      '1.4',
    );
    assert.deepEqual(mac.detached, []);
    assert.deepEqual(mac.trashed, []);
    assert.deepEqual(told, [
      {
        title: 'Thing Wasn’t Replaced',
        body: 'Thing hasn’t quit. It may be asking about unsaved changes.',
      },
    ]);
    assert.ok(QUIT_WAIT_MS > 0);
  });

  test('a copy that fails leaves no part copy, the image open, and says so plainly', async () => {
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    mac.app('/Applications/Thing.app', 'com.example.thing', '1.4');
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    mac.failCopy = true;
    await press(notes[0]);
    assert.deepEqual(mac.applications(), ['/Applications/Thing.app']);
    assert.equal(
      mac.paths.get('/Applications/Thing.app')?.plist
        ?.CFBundleShortVersionString,
      '1.4',
    );
    assert.deepEqual(mac.detached, []);
    assert.deepEqual(mac.trashed, []);
    assert.deepEqual(told, [
      {
        title: 'Thing Wasn’t Installed',
        body: 'It couldn’t be copied to Applications.',
      },
    ]);
    assert.doesNotMatch(told[0].body, /\//);
  });

  test('an image that won’t eject is kept, and that is said', async () => {
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    mac.failDetach = true;
    await press(notes[0]);
    assert.deepEqual(mac.applications(), ['/Applications/Thing.app']);
    assert.deepEqual(mac.trashed, []);
    assert.equal(
      told[0].body,
      'It’s in Applications. The disk image couldn’t be ejected, so it was kept.',
    );
  });

  test('what changed between offer and press is said, or asked again', async () => {
    {
      // The same version was installed meanwhile.
      const { mac, notes, told, installer, volumesChanged, press } = setUp();
      installer.sync();
      await installer.settled();
      openThing(mac);
      await volumesChanged();
      mac.app('/Applications/Thing.app', 'com.example.thing', '2.0');
      await press(notes[0]);
      assert.equal(mac.copies, 0);
      assert.deepEqual(told, [
        {
          title: 'Thing Wasn’t Installed',
          body: 'This version is already in Applications.',
        },
      ]);
    }
    {
      // An older one appeared: replacing it is asked, not done.
      const { mac, notes, installer, volumesChanged, press } = setUp();
      installer.sync();
      await installer.settled();
      openThing(mac);
      await volumesChanged();
      mac.app('/Applications/Thing.app', 'com.example.thing', '1.0');
      await press(notes[0]);
      assert.equal(mac.copies, 0);
      assert.equal(notes.length, 2);
      assert.equal(notes[1].options.title, 'Replace Thing?');
    }
    {
      // The image was ejected.
      const { mac, notes, told, installer, volumesChanged, press } = setUp();
      installer.sync();
      await installer.settled();
      openThing(mac);
      await volumesChanged();
      mac.images = [];
      await press(notes[0]);
      assert.equal(mac.copies, 0);
      assert.equal(told[0].body, 'The disk image is no longer open.');
    }
  });

  test('turned off, nothing is watched and an offer shown no longer installs', async () => {
    const { mac, notes, told, installer, volumesChanged, press, turn } =
      setUp();
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    turn(false);
    assert.equal(mac.watching, 0);
    await press(notes[0]);
    assert.equal(mac.copies, 0);
    assert.deepEqual(told, []);
    // On again, the image already open isn't offered.
    turn(true);
    await new Promise((resolve) => setImmediate(resolve));
    await volumesChanged();
    assert.equal(notes.length, 1);
  });

  test('an offer closed can still be pressed, and one whose volume was ejected can’t', async () => {
    {
      const { mac, notes, installer, volumesChanged, press } = setUp();
      installer.sync();
      await installer.settled();
      openThing(mac);
      await volumesChanged();
      notes[0].fire('close');
      await press(notes[0]);
      assert.deepEqual(mac.applications(), ['/Applications/Thing.app']);
    }
    const { mac, notes, told, installer, volumesChanged, press } = setUp();
    installer.sync();
    await installer.settled();
    openThing(mac);
    await volumesChanged();
    // Ejected: its offer is forgotten, and pressing it does nothing.
    mac.images = [];
    await volumesChanged();
    await press(notes[0]);
    assert.equal(mac.copies, 0);
    assert.deepEqual(told, []);
    // Opened again, it is offered again.
    mac.images = [{ image: THING_DMG, mounts: [THING_VOLUME] }];
    await volumesChanged();
    assert.equal(notes.length, 2);
  });

  test('off, or hidden, nothing is ever watched', () => {
    const off = setUp({ on: false });
    off.installer.sync();
    assert.equal(off.mac.watching, 0);
    const hidden = setUp({ hidden: true });
    hidden.installer.sync();
    assert.equal(hidden.mac.watching, 0);
  });

  test('Offlane itself is never installed from here', async () => {
    const { mac, notes, installer, volumesChanged } = setUp();
    installer.sync();
    await installer.settled();
    mac.app('/Volumes/Offlane/Offlane.app', OWN, '9.0');
    mac.mount('/Users/me/Offlane.dmg', '/Volumes/Offlane', [
      { name: 'Offlane.app', kind: 'folder' },
    ]);
    await volumesChanged();
    assert.equal(notes.length, 0);
  });
});
