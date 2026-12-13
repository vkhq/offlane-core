// Opening, closing and switching projects, against a fake Mac: no test
// here can reach a real app, as everything that starts, opens or quits is
// passed in.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appsToStart,
  closedLine,
  startedApps,
} from '../../../shared/projects/open';
import { readProject } from '../../../shared/projects/read';
import type { Project } from '../../../shared/projects/types';
import {
  ProjectOpener,
  type ProjectOpenerDeps,
} from '../../../src/projects/opener';

const project = (over: Record<string, unknown> = {}): Project => {
  const read = readProject({
    v: 1,
    id: 'a'.repeat(32),
    name: 'Book Launch',
    apps: [
      {
        bundleId: 'com.apple.Pages',
        name: 'Pages',
        path: '/Applications/Pages.app',
      },
      {
        bundleId: 'com.apple.Mail',
        name: 'Mail',
        path: '/Applications/Mail.app',
      },
    ],
    files: [
      {
        path: '/Users/a/Draft.pages',
        folder: false,
        dev: '1',
        ino: '2',
        app: 'com.apple.Pages',
      },
    ],
    links: [{ url: 'https://example.com/plan', title: 'Plan' }],
    windows: [
      {
        bundleId: 'com.apple.Pages',
        title: 'Draft',
        frame: { x: 100, y: 100, width: 800, height: 600 },
      },
    ],
    ...over,
  });
  assert.ok(read.ok);
  return read.project;
};

interface FakeApp {
  pid: number;
  bundleId: string;
  path: string;
  windows: {
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  /** Asked to quit, it asks to save and stays. */
  edited?: boolean;
}

/** A fake Mac: apps that run, their windows, and a clock. */
function fakeMac(options: {
  running?: FakeApp[];
  /** How an app shows up once started; null: it never does. */
  starts?: Record<string, FakeApp | null>;
  /** Started apps that fail to start. */
  failing?: string[];
  projects?: Project[];
  /** Held until let go, to close while opening. */
  holdOpen?: Promise<void>;
}) {
  let clock = 0;
  let pids = 100;
  const running = [...(options.running ?? [])];
  const log: string[] = [];
  const moved: { pid: number; title: string }[] = [];
  const told: string[] = [];
  const byPath = (where: string) =>
    Object.values(options.starts ?? {}).find((app) => app?.path === where);
  const deps: ProjectOpenerDeps = {
    native: () => ({
      runningApps: () =>
        running.map(({ pid, bundleId, path }) => ({
          pid,
          bundleId,
          path,
          hidden: false,
          front: false,
        })),
      appWindows: () =>
        running.map(({ pid, bundleId, windows }) => ({
          pid,
          bundleId,
          name: bundleId,
          windows: windows.map((w) => ({
            ...w,
            minimised: false,
            fullScreen: false,
          })),
        })),
      screens: () => [
        {
          id: 1,
          frame: { x: 0, y: 0, width: 1512, height: 982 },
          visible: { x: 0, y: 32, width: 1512, height: 950 },
        },
      ],
      setAppWindowFrame: (pid, _index, title, frame) => {
        moved.push({ pid, title });
        return frame;
      },
    }),
    openApp: async (where) => {
      log.push(`app ${where}`);
      await options.holdOpen;
      if (options.failing?.includes(where)) throw new Error('No');
      const app = byPath(where);
      if (!app) throw new Error('Unknown');
      running.push({ ...app, pid: (pids += 1) });
    },
    openFile: async (where, app) => {
      log.push(`file ${where} ${app ?? ''}`);
    },
    openUrl: async (url, browser) => {
      log.push(`url ${url} ${browser ?? ''}`);
    },
    quitApp: (pid) => {
      log.push(`quit ${pid}`);
      const at = running.findIndex((app) => app.pid === pid);
      if (at >= 0 && !running[at].edited) running.splice(at, 1);
    },
    pathOf: (bundleId) => {
      const app = Object.values(options.starts ?? {}).find(
        (one) => one?.bundleId === bundleId,
      );
      return (
        app?.path ??
        running.find((one) => one.bundleId === bundleId)?.path ??
        null
      );
    },
    store: {
      get: async (id) => {
        const found = (options.projects ?? [project()]).find(
          (one) => one.id === id,
        );
        if (!found) throw new Error('That project isn’t there any more');
        return found;
      },
      updateFiles: async () => {},
    },
    finder: { find: async (file) => file },
    tell: (_title, body) => told.push(body),
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  };
  return { deps, running, log, moved, told };
}

const pages: FakeApp = {
  pid: 0,
  bundleId: 'com.apple.Pages',
  path: '/Applications/Pages.app',
  windows: [{ title: 'Draft', x: 0, y: 0, width: 400, height: 300 }],
};
const mail: FakeApp = {
  pid: 7,
  bundleId: 'com.apple.Mail',
  path: '/Applications/Mail.app',
  windows: [],
};
const ID = 'a'.repeat(32);

describe('the rules', () => {
  test('apps that run already are used, never started twice', () => {
    assert.deepEqual(
      appsToStart(project(), new Set(['com.apple.Mail'])).map(
        ({ name }) => name,
      ),
      ['Pages'],
    );
  });

  test('only apps the project names, and that didn’t run before, count as started', () => {
    assert.deepEqual(
      startedApps(
        project(),
        new Set(['com.apple.Mail']),
        new Set(['com.apple.Mail', 'com.apple.Pages', 'com.other.App']),
      ),
      ['com.apple.Pages'],
    );
  });

  test('what closing says', () => {
    assert.equal(
      closedLine('X', 0, []),
      'X is closed. Nothing it opened needed putting away',
    );
    assert.equal(
      closedLine('X', 2, ['Pages']),
      'X is closed. Pages is still open, and may be asking to save',
    );
  });
});

describe('opening and closing', () => {
  test('opens what isn’t open, reuses what is, and puts windows in place', async () => {
    const mac = fakeMac({ running: [mail], starts: { pages } });
    const opener = new ProjectOpener(mac.deps);
    const line = await opener.open(ID);
    assert.equal(line, 'Book Launch is open');
    assert.deepEqual(mac.log, [
      'app /Applications/Pages.app',
      'file /Users/a/Draft.pages /Applications/Pages.app',
      'url https://example.com/plan ',
    ]);
    assert.deepEqual(
      mac.moved.map(({ title }) => title),
      ['Draft'],
    );
    assert.equal(opener.currentId(), ID);
  });

  test('close puts away only what opening started, asking, never forcing', async () => {
    const mac = fakeMac({ running: [mail], starts: { pages } });
    const opener = new ProjectOpener(mac.deps);
    await opener.open(ID);
    const pagesPid = mac.running.find(
      (app) => app.bundleId === 'com.apple.Pages',
    )?.pid;
    const line = await opener.close(ID);
    assert.equal(line, 'Book Launch is closed');
    assert.deepEqual(
      mac.log.filter((one) => one.startsWith('quit')),
      [`quit ${pagesPid}`],
    );
    // Mail ran before: it is left alone.
    assert.ok(mac.running.some((app) => app.bundleId === 'com.apple.Mail'));
    assert.equal(opener.currentId(), null);
    await assert.rejects(opener.close(ID), /isn’t open/);
  });

  test('an app with unsaved changes stays, and is named', async () => {
    const mac = fakeMac({
      starts: { pages: { ...pages, edited: true }, mail },
    });
    const opener = new ProjectOpener(mac.deps);
    await opener.open(ID);
    const line = await opener.close(ID);
    assert.equal(
      line,
      'Book Launch is closed. Pages is still open, and may be asking to save',
    );
    assert.ok(mac.running.some((app) => app.bundleId === 'com.apple.Pages'));
  });

  test('half-open: an app that can’t start is said, and the rest still open and close', async () => {
    const mac = fakeMac({
      starts: { pages, mail },
      failing: ['/Applications/Mail.app'],
    });
    const opener = new ProjectOpener(mac.deps);
    const line = await opener.open(ID);
    assert.equal(line, 'Book Launch is open. Mail couldn’t be opened');
    await opener.close(ID);
    assert.equal(mac.running.length, 0);
  });

  test('an app not installed is said plainly', async () => {
    const mac = fakeMac({ starts: { pages } });
    const line = await new ProjectOpener(mac.deps).open(ID);
    assert.equal(line, 'Book Launch is open. Mail isn’t installed');
  });

  test('an app that never shows a window is waited for, then named', async () => {
    const mac = fakeMac({ starts: { pages: { ...pages, windows: [] }, mail } });
    const line = await new ProjectOpener(mac.deps).open(ID);
    assert.equal(
      line,
      'Book Launch is open. Pages didn’t show its windows in time, so they weren’t put in place',
    );
    assert.deepEqual(mac.moved, []);
  });

  test('closing while opening stops the opening, then puts away what it started', async () => {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const mac = fakeMac({ starts: { pages, mail }, holdOpen: held });
    const opener = new ProjectOpener(mac.deps);
    const opening = opener.open(ID);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opener.busy(), 'A project is opening');
    await assert.rejects(opener.open(ID), /is opening/);
    const closing = opener.close(ID);
    letGo();
    assert.equal(
      await opening,
      'Book Launch was closed before it had finished opening',
    );
    assert.equal(await closing, 'Book Launch is closed');
    // Pages had started; Mail was never asked to start.
    assert.ok(!mac.log.includes('app /Applications/Mail.app'));
    assert.equal(mac.running.length, 0);
    assert.equal(opener.currentId(), null);
  });

  test('opened again, what is open is reused and links aren’t opened twice', async () => {
    const mac = fakeMac({ starts: { pages, mail } });
    const opener = new ProjectOpener(mac.deps);
    await opener.open(ID);
    mac.log.length = 0;
    await opener.open(ID);
    assert.deepEqual(mac.log, [
      'file /Users/a/Draft.pages /Applications/Pages.app',
    ]);
  });

  test('switch closes the project open, then opens the other', async () => {
    const other = project({
      id: 'b'.repeat(32),
      name: 'Taxes',
      apps: [],
      files: [],
      links: [],
      windows: [],
    });
    const mac = fakeMac({
      starts: { pages, mail },
      projects: [project(), other],
    });
    const opener = new ProjectOpener(mac.deps);
    await opener.open(ID);
    assert.equal(await opener.switchTo(other.id), 'Taxes is open');
    assert.equal(mac.running.length, 0);
    assert.equal(opener.currentId(), other.id);
    assert.equal(opener.isOpen(ID), false);
  });

  test('without the Mac’s native part nothing is opened', async () => {
    const mac = fakeMac({});
    const opener = new ProjectOpener({ ...mac.deps, native: () => null });
    await assert.rejects(opener.open(ID), /can’t be opened on this Mac/);
    assert.deepEqual(mac.log, []);
  });
});
