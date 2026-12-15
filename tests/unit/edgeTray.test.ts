import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  addedNote,
  addToTray,
  chosenItems,
  EDGE_TRAY_VERSION,
  type EdgeTrayItem,
  type EdgeTrayState,
  edgeTrayZone,
  edgeTrayZones,
  isTrayPath,
  MAX_TRAY_ITEMS,
  readEdgeTray,
  readTrayDisplays,
  removeFromTray,
  settleItem,
  settleTray,
  TRAY_HEIGHT,
  TRAY_WIDTH,
  type TrayDisplay,
  trayState,
  writeEdgeTray,
  ZONE_SLOP,
  ZONE_WIDTH,
  zoneAt,
} from '../../shared/launcher/edgeTray';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import { LauncherDatabase } from '../../src/launcher/database';
import { EDGE_TRAY_FILE, type KeySealer } from '../../src/launcher/db';
import { EdgeTrayFile } from '../../src/launcher/edgeTrayFile';
import { checkTrayIds, EdgeTray } from '../../src/launcher/features/edgeTray';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'edge-tray-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => {
  const dir = path.join(root, String((dirs += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

// A 14-inch MacBook Pro's built-in display: a notch 200 points wide in the
// middle, 32 points down, with a menu bar as tall.
const notched: TrayDisplay = {
  id: 1,
  frame: { x: 0, y: 0, width: 1512, height: 982 },
  menuBar: 32,
  notch: { left: 656, right: 856, height: 32 },
};

// An external display to its right, a little lower, with no notch.
const plain: TrayDisplay = {
  id: 2,
  frame: { x: 1512, y: 100, width: 2560, height: 1440 },
  menuBar: 24,
  notch: null,
};

const item = (
  id: string,
  where: string,
  ino = id.length.toString(),
  extra: Partial<EdgeTrayItem> = {},
): EdgeTrayItem => ({
  id,
  path: where,
  folder: false,
  added: 1_700_000_000_000,
  dev: '16777230',
  ino,
  ...extra,
});

describe('where the tray opens', () => {
  test('with a notch, the zone is the notch and a little around it', () => {
    const zone = edgeTrayZone(notched);
    assert.deepEqual(zone.zone, {
      x: 656 - ZONE_SLOP,
      y: 0,
      width: 200 + 2 * ZONE_SLOP,
      height: 32 + ZONE_SLOP,
    });
    assert.equal(zone.notch, true);
    assert.equal(zone.display, 1);
    // The tray shows under the notch, centred on it.
    assert.deepEqual(zone.tray, {
      x: 756 - TRAY_WIDTH / 2,
      y: 32,
      width: TRAY_WIDTH,
      height: TRAY_HEIGHT,
    });
  });

  test('without one, it is the centre of the menu bar, as wide as a notch', () => {
    const zone = edgeTrayZone(plain);
    assert.deepEqual(zone.zone, {
      x: 1512 + (2560 - ZONE_WIDTH) / 2,
      y: 100,
      width: ZONE_WIDTH,
      height: 24 + ZONE_SLOP,
    });
    assert.equal(zone.notch, false);
    assert.deepEqual(zone.tray, {
      x: 1512 + 1280 - TRAY_WIDTH / 2,
      y: 124,
      width: TRAY_WIDTH,
      height: TRAY_HEIGHT,
    });
  });

  test('a menu bar that hides itself still leaves a zone to find', () => {
    const zone = edgeTrayZone({ ...plain, menuBar: 0 });
    assert.equal(zone.zone.height, 24 + ZONE_SLOP);
    assert.equal(zone.tray.y, 124);
  });

  test('a narrow display keeps the zone and the tray on it', () => {
    const narrow: TrayDisplay = {
      id: 3,
      frame: { x: -300, y: 0, width: 300, height: 120 },
      menuBar: 24,
      notch: null,
    };
    const zone = edgeTrayZone(narrow);
    assert.deepEqual(zone.zone, { x: -250, y: 0, width: 200, height: 44 });
    assert.deepEqual(zone.tray, { x: -300, y: 24, width: 300, height: 96 });
  });

  test('a point is in one zone at most, its right and bottom edges outside', () => {
    const zones = edgeTrayZones([notched, plain]);
    assert.equal(zoneAt(zones, { x: 756, y: 5 })?.display, 1);
    assert.equal(zoneAt(zones, { x: 636, y: 0 })?.display, 1);
    assert.equal(zoneAt(zones, { x: 876, y: 0 }), null);
    assert.equal(zoneAt(zones, { x: 756, y: 52 }), null);
    assert.equal(zoneAt(zones, { x: 756, y: 51 })?.display, 1);
    assert.equal(zoneAt(zones, { x: 1512 + 1280, y: 110 })?.display, 2);
    // The other display's top, outside its zone.
    assert.equal(zoneAt(zones, { x: 1600, y: 110 }), null);
    assert.equal(zoneAt(zones, { x: Number.NaN, y: 0 }), null);
    assert.equal(zoneAt([], { x: 756, y: 5 }), null);
  });

  test('the displays are read as sound, or left out', () => {
    const read = readTrayDisplays([
      notched,
      plain,
      // The same display again.
      { ...plain, frame: { ...plain.frame, x: 0 } },
      // A notch past the display's edge is no notch.
      {
        id: 4,
        frame: { x: 0, y: 1000, width: 800, height: 600 },
        menuBar: 24,
        notch: { left: 700, right: 900, height: 32 },
      },
      // A menu bar taller than a quarter of the display is none.
      {
        id: 5,
        frame: { x: 0, y: 2000, width: 800, height: 600 },
        menuBar: 400,
        notch: null,
      },
      { id: -1, frame: plain.frame, menuBar: 24, notch: null },
      { id: 6, frame: { x: 0, y: 0, width: 0, height: 10 } },
      { id: 7, frame: { x: Infinity, y: 0, width: 10, height: 10 } },
      'display',
      null,
    ]);
    assert.deepEqual(
      read.map(({ id, menuBar, notch }) => [id, menuBar, notch]),
      [
        [1, 32, notched.notch],
        [2, 24, null],
        [4, 24, null],
        [5, 0, null],
      ],
    );
    assert.deepEqual(readTrayDisplays('displays'), []);
    assert.deepEqual(readTrayDisplays(undefined), []);
  });
});

describe('what the tray keeps', () => {
  test('it is kept and read back whole', () => {
    const items = [
      item('a1', '/Users/someone/Report.pdf', '11', { bookmark: 'Ym9vaw==' }),
      item('b2', '/Users/someone/Photos', '12', { folder: true }),
    ];
    assert.deepEqual(readEdgeTray(JSON.parse(writeEdgeTray(items))), items);
  });

  test('what isn’t sound is left out, and each file kept once', () => {
    const good = item('a1', '/Users/someone/Report.pdf', '11');
    const read = readEdgeTray({
      v: EDGE_TRAY_VERSION,
      items: [
        good,
        { ...good, id: 'a2' },
        { ...good, id: 'a3', path: '/Users/someone/Copy.pdf' },
        item('b1', 'Report.pdf', '13'),
        item('b2', '/Users/someone/../../etc/passwd', '14'),
        item('b3', '/Users/someone/a\nb', '15'),
        item('../x', '/Users/someone/b.pdf', '16'),
        { ...item('b4', '/Users/someone/c.pdf'), ino: 17 },
        { ...item('b5', '/Users/someone/d.pdf'), added: -1 },
        {
          ...item('b6', '/Users/someone/e.pdf', '18'),
          bookmark: 'not base64!',
        },
        'file',
      ],
    });
    assert.deepEqual(
      read.map(({ id, bookmark }) => [id, bookmark]),
      [
        ['a1', undefined],
        ['b6', undefined],
      ],
    );
    assert.deepEqual(readEdgeTray({ v: 2, items: [good] }), []);
    assert.deepEqual(readEdgeTray({ v: EDGE_TRAY_VERSION }), []);
    assert.deepEqual(readEdgeTray(null), []);
  });

  test('a path is whole, on one line, and goes nowhere through ..', () => {
    assert.equal(isTrayPath('/Users/someone/a.pdf'), true);
    assert.equal(isTrayPath('/'), false);
    assert.equal(isTrayPath('a.pdf'), false);
    assert.equal(isTrayPath('/a/../b'), false);
    assert.equal(isTrayPath('/a\u0000b'), false);
    assert.equal(isTrayPath(`/${'a'.repeat(1024)}`), false);
    assert.equal(isTrayPath(7), false);
  });

  test('a file is added once, by its path or by who it is', () => {
    const one = item('a1', '/Users/someone/a.pdf', '11');
    const { items, added, left } = addToTray(
      [one],
      [
        item('a2', '/Users/someone/a.pdf', '99'),
        item('a3', '/Volumes/Link/a.pdf', '11'),
        item('a4', '/Users/someone/b.pdf', '12'),
        item('a4', '/Users/someone/c.pdf', '13'),
      ],
    );
    assert.deepEqual(
      items.map(({ id }) => id),
      ['a1', 'a4'],
    );
    assert.equal(added, 1);
    assert.equal(left, 0);
  });

  test('it holds at most so many, and says so', () => {
    const many = Array.from({ length: MAX_TRAY_ITEMS + 3 }, (_, n) =>
      item(`i${n}`, `/Users/someone/${n}.pdf`, String(n + 100)),
    );
    const { items, added, left } = addToTray([], many);
    assert.equal(items.length, MAX_TRAY_ITEMS);
    assert.equal(added, MAX_TRAY_ITEMS);
    assert.equal(left, 3);
    assert.equal(addedNote(added, left), 'The tray holds at most 100 files');
    assert.equal(trayState(items).full, true);
    assert.equal(addedNote(1, 0), 'Added 1 file');
    assert.equal(addedNote(4, 0), 'Added 4 files');
    assert.equal(addedNote(0, 0), null);
  });

  test('taking out and choosing are by id, in the tray’s order', () => {
    const items = [
      item('a1', '/a.pdf', '1'),
      item('b2', '/b.pdf', '2'),
      item('c3', '/c.pdf', '3'),
    ];
    assert.deepEqual(
      removeFromTray(items, ['b2', 'zz']).map(({ id }) => id),
      ['a1', 'c3'],
    );
    assert.deepEqual(
      chosenItems(items, ['c3', 'a1', 'zz']).map(({ id }) => id),
      ['a1', 'c3'],
    );
    assert.equal(chosenItems(items).length, 3);
    assert.deepEqual(chosenItems(items, []), []);
  });

  test('a face is told names and kinds, never paths', () => {
    const state = trayState([
      item('a1', '/Users/someone/Clips/Holiday.mp4', '1'),
      item('b2', '/Users/someone/Photos', '2', { folder: true }),
    ]);
    assert.deepEqual(state, {
      items: [
        {
          id: 'a1',
          name: 'Holiday.mp4',
          kind: 'video',
          folder: false,
          added: 1_700_000_000_000,
        },
        {
          id: 'b2',
          name: 'Photos',
          kind: 'file',
          folder: true,
          added: 1_700_000_000_000,
        },
      ],
      full: false,
    });
    assert.equal(JSON.stringify(state).includes('/Users'), false);
  });

  test('its two commands are listed, and clearing is asked for twice', () => {
    const ids = APP_COMMANDS.map(({ id }) => id as string);
    assert.ok(ids.includes('command:edge-tray'));
    assert.ok(ids.includes('command:clear-edge-tray'));
    const clear = APP_COMMANDS.find(
      ({ id }) => id === 'command:clear-edge-tray',
    );
    assert.ok(clear && 'confirm' in clear && clear.confirm);
  });
});

describe('finding a file again', () => {
  const kept = item('a1', '/Users/someone/a.pdf', '11');
  const at = (where: string, ino: string, folder = false) => ({
    path: where,
    dev: '16777230',
    ino,
    folder,
  });

  test('one still where it was is kept as it is', () => {
    assert.equal(
      settleItem(kept, {
        at: at(kept.path, '11'),
        followed: null,
        renamed: null,
      }),
      kept,
    );
  });

  test('one moved is kept where its bookmark leads, or where it was renamed', () => {
    assert.equal(
      settleItem(kept, {
        at: null,
        followed: at('/Users/someone/Done/a.pdf', '11'),
        renamed: null,
      })?.path,
      '/Users/someone/Done/a.pdf',
    );
    assert.equal(
      settleItem(kept, {
        at: null,
        followed: null,
        renamed: at('/Users/someone/b.pdf', '11'),
      })?.path,
      '/Users/someone/b.pdf',
    );
  });

  test('moved, with another file in its place, it follows the file', () => {
    assert.equal(
      settleItem(kept, {
        at: at(kept.path, '99'),
        followed: at('/Users/someone/Done/a.pdf', '11'),
        renamed: null,
      })?.path,
      '/Users/someone/Done/a.pdf',
    );
  });

  test('saved anew in its place, it is kept as the new file', () => {
    assert.deepEqual(
      settleItem(kept, {
        at: at(kept.path, '99'),
        followed: null,
        renamed: null,
      }),
      { ...kept, ino: '99' },
    );
  });

  test('moved to another disk, its bookmark is trusted', () => {
    const moved = settleItem(kept, {
      at: null,
      followed: { ...at('/Volumes/Backup/a.pdf', '5'), dev: '9' },
      renamed: null,
    });
    assert.deepEqual(moved && [moved.path, moved.dev, moved.ino], [
      '/Volumes/Backup/a.pdf',
      '9',
      '5',
    ]);
  });

  test('gone everywhere, it is taken out', () => {
    assert.equal(
      settleItem(kept, { at: null, followed: null, renamed: null }),
      null,
    );
  });

  test('two that came to be one file are one, and a change is noticed', () => {
    const items = [
      item('a1', '/a.pdf', '1'),
      item('b2', '/b.pdf', '2'),
      item('c3', '/c.pdf', '3'),
    ];
    const same = settleTray(items, items);
    assert.equal(same.changed, false);
    const merged = settleTray(items, [
      items[0],
      { ...items[1], path: '/a.pdf', ino: '1' },
      null,
    ]);
    assert.deepEqual(
      merged.items.map(({ id }) => id),
      ['a1'],
    );
    assert.equal(merged.changed, true);
    assert.equal(
      settleTray(items, [items[0], { ...items[1], path: '/d.pdf' }, items[2]])
        .changed,
      true,
    );
  });
});

/** A tray on a real folder, with the launcher's database beside it, and
 *  a native part that makes bookmarks only of what `marks` names. */
function setUp(
  options: {
    dir?: string;
    native?: boolean;
    marks?: Map<string, string>;
  } = {},
) {
  const dir = options.dir ?? newDir();
  const files = path.join(dir, 'files');
  mkdirSync(files, { recursive: true });
  const database = new LauncherDatabase({ dir, sealer });
  const file = new EdgeTrayFile({ dir, database });
  const told: EdgeTrayState[] = [];
  const held: string[][] = [];
  const pushed: unknown[] = [];
  // A bookmark names a file by a word; following it finds where that file
  // is now, by whatever path `marks` gives that word.
  const marks = options.marks ?? new Map<string, string>();
  let ids = 0;
  const tray = new EdgeTray({
    file,
    native: () =>
      options.native === false
        ? null
        : {
            fileBookmark: (where: string) => {
              const word = [...marks].find(([, at]) => at === where)?.[0];
              return word ? Buffer.from(word).toString('base64') : null;
            },
            followBookmark: (mark: string) =>
              marks.get(Buffer.from(mark, 'base64').toString()) ?? null,
          },
    publish: (state) => told.push(state),
    hold: async (paths) => {
      held.push(paths);
    },
    views: {
      push: (view) => {
        pushed.push(view);
        return { kind: 'push', viewId: 'v1', view };
      },
    },
    now: () => 1_700_000_000_000,
    newId: () => `id${(ids += 1)}`,
  });
  const make = (name: string, text = name) => {
    const where = path.join(files, name);
    mkdirSync(path.dirname(where), { recursive: true });
    writeFileSync(where, text);
    return where;
  };
  return { dir, files, database, file, tray, told, held, pushed, marks, make };
}

describe('the tray, as the launcher keeps it', () => {
  test('dropped files are added; those not there are left out', async () => {
    const { tray, told, make, files } = setUp();
    const a = make('Report.pdf');
    const folder = path.join(files, 'Photos');
    mkdirSync(folder);
    const state = await tray.add([
      a,
      `${folder}/`,
      path.join(files, 'gone.mp4'),
    ]);
    assert.deepEqual(
      state.items.map(({ id, name, folder: isFolder }) => [id, name, isFolder]),
      [
        ['id1', 'Report.pdf', false],
        ['id2', 'Photos', true],
      ],
    );
    assert.equal(state.note, 'Added 2 files');
    assert.deepEqual(told.at(-1), {
      items: state.items,
      full: false,
    });
    // Added again, nothing changes.
    const again = await tray.add([a]);
    assert.equal(again.items.length, 2);
    assert.equal(again.note, undefined);
  });

  test('a drop of nothing that is there, or of what isn’t a path, is refused', async () => {
    const { tray, files } = setUp();
    await assert.rejects(
      tray.add([path.join(files, 'gone.pdf')]),
      /Couldn’t find those files/,
    );
    assert.throws(() => tray.add(['Report.pdf']), /Not files to hold/);
    assert.throws(() => tray.add('/Users'), /Not files to hold/);
    assert.throws(() => tray.add([]), /Not files to hold/);
  });

  test('what it holds is sealed, and survives a restart', async () => {
    const { tray, make, dir } = setUp();
    await tray.add([make('Secret Plans.pdf')]);
    const sealed = readFileSync(path.join(dir, EDGE_TRAY_FILE));
    assert.equal(sealed.includes('Secret Plans'), false);
    // A new core, with a new database reading the same folder.
    const later = setUp({ dir });
    const state = await later.tray.state();
    assert.deepEqual(
      state.items.map(({ name }) => name),
      ['Secret Plans.pdf'],
    );
  });

  test('a file renamed in its folder is found again', async () => {
    const { tray, make, files, told } = setUp({ native: false });
    const a = make('draft.txt');
    await tray.add([a]);
    renameSync(a, path.join(files, 'final.txt'));
    const state = await tray.state();
    assert.deepEqual(
      state.items.map(({ id, name }) => [id, name]),
      [['id1', 'final.txt']],
    );
    // The faces were told, and the new place was kept.
    assert.equal(told.at(-1)?.items[0].name, 'final.txt');
    const effects = await tray.act('reveal');
    assert.deepEqual(effects.effects, [
      { kind: 'reveal', paths: [path.join(files, 'final.txt')] },
    ]);
  });

  test('a file moved to another folder is found by its bookmark', async () => {
    const marks = new Map<string, string>();
    const { tray, make, files } = setUp({ marks });
    const a = make('clip.mov');
    marks.set('clip', a);
    await tray.add([a]);
    const moved = path.join(files, 'Done', 'clip.mov');
    mkdirSync(path.dirname(moved));
    renameSync(a, moved);
    marks.set('clip', moved);
    const { effects } = await tray.act('drag');
    assert.deepEqual(effects, [{ kind: 'dragOut', files: [moved] }]);
  });

  test('without a bookmark, a file moved away is taken out', async () => {
    const { tray, make, files, told } = setUp({ native: false });
    const a = make('clip.mov');
    const b = make('notes.txt');
    await tray.add([a, b]);
    mkdirSync(path.join(files, 'Done'));
    renameSync(a, path.join(files, 'Done', 'clip.mov'));
    const state = await tray.state();
    assert.deepEqual(
      state.items.map(({ name }) => name),
      ['notes.txt'],
    );
    assert.deepEqual(
      told.at(-1)?.items.map(({ name }) => name),
      ['notes.txt'],
    );
  });

  test('a file deleted is taken out, and the last leaves nothing kept', async () => {
    const { tray, make, dir } = setUp();
    const a = make('a.txt');
    await tray.add([a]);
    assert.ok(existsSync(path.join(dir, EDGE_TRAY_FILE)));
    rmSync(a);
    assert.deepEqual((await tray.state()).items, []);
    assert.equal(existsSync(path.join(dir, EDGE_TRAY_FILE)), false);
    await assert.rejects(tray.act('drag'), /Those files aren’t in the tray/);
  });

  test('a file saved anew in its place is kept', async () => {
    const { tray, make } = setUp({ native: false });
    const a = make('a.txt', 'one');
    await tray.add([a]);
    rmSync(a);
    make('a.txt', 'two');
    assert.deepEqual(
      (await tray.state()).items.map(({ name }) => name),
      ['a.txt'],
    );
  });

  test('what can be done with its files, all or some', async () => {
    const { tray, make, held } = setUp();
    const a = make('a.mp4');
    const b = make('b.pdf');
    await tray.add([a, b]);
    assert.deepEqual((await tray.act('airdrop')).effects, [
      { kind: 'airDrop', files: [a, b] },
    ]);
    assert.deepEqual((await tray.act('open', ['id2'])).effects, [
      { kind: 'open', path: b },
    ]);
    assert.deepEqual((await tray.act('reveal', ['id2', 'id1'])).effects, [
      { kind: 'reveal', paths: [a, b] },
    ]);
    assert.deepEqual((await tray.act('tool', ['id1'])).effects, [
      { kind: 'show' },
    ]);
    assert.deepEqual(held, [[a]]);
    // The tray keeps them all the same.
    assert.equal((await tray.state()).items.length, 2);
  });

  test('anything else is refused, and nothing is done', async () => {
    const { tray, make, held } = setUp();
    await tray.add([make('a.mp4')]);
    assert.throws(() => tray.act('delete'), /Not something the tray does/);
    assert.throws(() => tray.act('drag', ['../a']), /Not files in the tray/);
    assert.throws(() => tray.act('drag', 'id1'), /Not files in the tray/);
    await assert.rejects(tray.act('tool', ['id9']), /aren’t in the tray/);
    assert.deepEqual(held, []);
    assert.throws(() => checkTrayIds(Array(101).fill('a')));
    assert.deepEqual(checkTrayIds(['a', 'b_2']), ['a', 'b_2']);
  });

  test('taking out and clearing leave the files alone, and clearing leaves nothing kept', async () => {
    const { tray, make, dir, told } = setUp();
    const a = make('a.txt');
    const b = make('b.txt');
    await tray.add([a, b]);
    const left = await tray.remove(['id1', 'id7']);
    assert.deepEqual(
      left.items.map(({ id }) => id),
      ['id2'],
    );
    assert.ok(existsSync(a));
    assert.deepEqual(await tray.clear(), { items: [], full: false });
    assert.deepEqual(told.at(-1), { items: [], full: false });
    assert.ok(existsSync(b));
    assert.equal(existsSync(path.join(dir, EDGE_TRAY_FILE)), false);
    assert.equal(existsSync(path.join(dir, `${EDGE_TRAY_FILE}.tmp`)), false);
    assert.throws(() => tray.remove('id2'), /Not files in the tray/);
  });

  test('erasing the launcher’s database takes the tray with it', async () => {
    const { tray, make, dir, database, told } = setUp();
    await tray.add([make('a.txt')]);
    await database.erase();
    tray.forgotten();
    assert.equal(existsSync(path.join(dir, EDGE_TRAY_FILE)), false);
    assert.deepEqual(told.at(-1), { items: [], full: false });
    assert.deepEqual((await tray.state()).items, []);
  });

  test('a kept tray that can’t be read with the key there is now is set aside', async () => {
    const { tray, make, dir } = setUp();
    await tray.add([make('a.txt')]);
    writeFileSync(path.join(dir, EDGE_TRAY_FILE), Buffer.from('not sealed'));
    assert.deepEqual((await tray.state()).items, []);
    assert.equal(existsSync(path.join(dir, EDGE_TRAY_FILE)), false);
    const aside = readdirSync(dir).filter((name) =>
      name.startsWith(`${EDGE_TRAY_FILE}.unreadable-`),
    );
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(path.join(dir, aside[0]), 'utf8'), 'not sealed');
  });

  test('changes made at once are made in turn, none lost', async () => {
    const { tray, make } = setUp();
    const names = ['a', 'b', 'c', 'd', 'e'].map((name) => make(`${name}.txt`));
    await Promise.all(names.map((one) => tray.add([one])));
    assert.equal((await tray.state()).items.length, 5);
  });

  test('in the panel, its files are rows like any file’s, for this show', async () => {
    const { tray, make, pushed } = setUp();
    const a = make('Holiday.mp4');
    await tray.add([a]);
    const result = await tray.view();
    assert.equal(result.kind, 'push');
    const view = pushed[0] as {
      title: string;
      sections: { items: { id: string; title: string; kind?: string }[] }[];
    };
    assert.equal(view.title, 'Top-Edge Tray');
    const row = view.sections[0].items[0];
    assert.equal(row.title, 'Holiday.mp4');
    assert.equal(row.kind, 'video');
    assert.ok(row.id.startsWith('file:tray-'));
    assert.equal(tray.has(row.id), true);
    assert.equal(tray.lookup(row.id)?.path, a);
    tray.hidden();
    assert.equal(tray.has(row.id), false);
    assert.equal(tray.lookup(row.id), undefined);
  });

  test('clearing from the panel is asked for twice', async () => {
    const { tray, make } = setUp();
    assert.deepEqual(await tray.clearCommand(), {
      kind: 'done',
      hide: false,
      toast: 'The tray is empty',
    });
    await tray.add([make('a.txt')]);
    const first = await tray.clearCommand();
    assert.equal(first.confirm, true);
    assert.equal((await tray.state()).items.length, 1);
    assert.deepEqual(await tray.clearCommand(), {
      kind: 'done',
      hide: false,
      toast: 'Tray cleared',
    });
    assert.deepEqual((await tray.state()).items, []);
  });

  test('its zones come from the notches, or from the displays alone', () => {
    const { tray } = setUp({ native: false });
    assert.deepEqual(tray.zones(), []);
    const told: EdgeTrayState[] = [];
    const base = {
      file: {
        read: async () => [],
        write: async () => {},
        remove: async () => {},
      },
      publish: (state: EdgeTrayState) => told.push(state),
      hold: async () => {},
      views: {
        push: () => ({
          kind: 'push' as const,
          viewId: 'v',
          view: { type: 'detail' as const, title: '', markdown: '' },
        }),
      },
    };
    const withNotches = new EdgeTray({
      ...base,
      native: () => ({ trayDisplays: () => [notched, plain] }),
    });
    assert.deepEqual(withNotches.zones(), edgeTrayZones([notched, plain]));
    const withScreens = new EdgeTray({
      ...base,
      native: () => ({
        screens: () => [
          {
            id: 1,
            frame: notched.frame,
            visible: { x: 0, y: 32, width: 1512, height: 900 },
          },
        ],
      }),
    });
    const [zone] = withScreens.zones();
    assert.equal(zone.notch, false);
    assert.equal(zone.zone.width, ZONE_WIDTH);
    assert.equal(zone.tray.y, 32);
    const broken = new EdgeTray({
      ...base,
      native: () => ({
        trayDisplays: () => {
          throw new Error('gone');
        },
      }),
    });
    assert.deepEqual(broken.zones(), []);
  });
});
