// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's test server: the core, put together as its own process puts
// it, with the launcher's service on, served on a real socket in development
// mode, over a small world of fixtures (apps, files, quicklinks, snippets
// and a timer) instead of this Mac's own. A launcher written in another
// language runs it to test itself against the real core end to end, with
// plain Node and nothing of Electron.
//
//   OFFLANE_DEV_SECRET=<64 hex digits> node launcher-test-server.js --socket <path>
//
// It answers only clients that give the development secret: the launcher, or
// a test acting as the app. That secret is its only proof, whatever signs the
// runtime it is started with: a `node` signed by its publisher would otherwise
// have a development core hold its peers to that publisher's requirements,
// and turn a development launcher away. The fixtures are put in place
// through the core itself before the socket listens, and the socket is made
// only once everything is ready, so a script can wait for it to appear. It
// goes on SIGTERM or SIGINT, with everything the server kept. Nothing of the
// person's own is read or written: the data folder and the home folder are
// new, temporary ones.
//
// On a Mac, the clipboard is the real one, read through the launcher's own
// native part when it is beside the server, so text copied during a test is
// seen; what is kept of it stays in the server's temporary folder, which goes
// when it stops. Elsewhere the clipboard is a fixture nothing is copied to.

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { version } from '../../package.json';
import {
  connectionOf,
  LOCAL_CONNECTION,
  ownerKey,
} from '../../shared/core/owner';
import { scopesFor } from '../../shared/core/principal';
import type { Acted } from '../../shared/launcher/effects';
import { NOTHING_YET } from '../../shared/launcher/fileIndex';
import {
  checkToIndexProcess,
  type FromIndexProcess,
} from '../../shared/launcher/fileIndexMessages';
import {
  type FileCandidate,
  foldName,
  newestFiles,
} from '../../shared/launcher/fileRank';
import type { RunResult } from '../../shared/launcher/types';
import type { FormResult, FormValues } from '../../shared/launcher/views';
import type { CallContext } from '../api/method';
import { composeCore, type Core, type ToolModules } from '../compose';
import type { CoreElectron } from '../electron/types';
import { launcherNative, type LauncherNative } from '../native/launcher';
import { loadPeerAddon, type PeerAddon, peerAddonPath } from '../native/peer';
import { developmentVerifyPeer, serveCore, type Serving } from '../serve';
import { MAX_SOCKET_PATH_BYTES } from '../transport/folder';
import { DEV_SECRET_ENV, devSecretFrom } from '../transport/handshake';
import type { VerifyPeer } from '../transport/peer';
import type { LauncherFinders, LauncherPasteboard } from '.';
import type { IndexProcessHandle } from './fileIndex/client';
import type { AppEntry } from './providers/apps';
import type { FileIndexSource } from './providers/files';
import { statCapture } from './screenshots/find';
import type { AppUse } from './providers/usage';
import type { ScreenNative } from './screen';
import type { LauncherUsageDeps } from './usage';

// --- The world it serves -----------------------------------------------------

/** An app the launcher finds. Its path is where macOS keeps it, so a face
 *  on a Mac draws its real icon; nothing is ever opened by the server. */
export type FixtureApp = { name: string; bundleId: string; path: string };

/** A file in the fixture home folder, by its path there, with when it last
 *  changed; a folder ends in "/". */
export type FixtureFile = { path: string; changed: string };

/** A quicklink, as Create Quicklink's form is filled in: its link (with any
 *  {placeholders}) and its alias, which is also its name. */
export type FixtureQuicklink = { template: string; alias: string };

/** A snippet, as Create Snippet's form is filled in. */
export type FixtureSnippet = { name: string; keyword: string; text: string };

/** Everything the server holds when it starts. */
export type LauncherWorld = {
  apps: FixtureApp[];
  files: FixtureFile[];
  quicklinks: FixtureQuicklink[];
  snippets: FixtureSnippet[];
  /** The screenshots and screen recordings Screenshot Finder lists once it
   *  is turned on, by their paths in the fixture home folder, with when
   *  each was taken. No search for files by name finds them. */
  captures: FixtureFile[];
  /** A timer running from the start, as typed in the launcher: long enough
   *  never to end during a test. */
  timer: { typed: string; name: string };
  /** What the server says is selected in the app in front, for a snippet
   *  that uses the selected text on a native launcher's screen. */
  selection: string;
};

/**
 * The fixtures. A launcher's tests may rely on these, and they are written
 * out as `tests/fixtures/launcher/world.json` in the package for that: no
 * file name matches an app's name, so typing an app's first letters finds
 * only the app.
 */
export const LAUNCHER_WORLD: LauncherWorld = {
  apps: [
    {
      name: 'Safari',
      bundleId: 'com.apple.Safari',
      path: '/Applications/Safari.app',
    },
    {
      name: 'Calendar',
      bundleId: 'com.apple.iCal',
      path: '/System/Applications/Calendar.app',
    },
    {
      name: 'Notes',
      bundleId: 'com.apple.Notes',
      path: '/System/Applications/Notes.app',
    },
    {
      name: 'Preview',
      bundleId: 'com.apple.Preview',
      path: '/System/Applications/Preview.app',
    },
    {
      name: 'Terminal',
      bundleId: 'com.apple.Terminal',
      path: '/System/Applications/Utilities/Terminal.app',
    },
  ],
  files: [
    { path: 'Documents/Budget Report.pdf', changed: '2026-11-30 09:00:00' },
    { path: 'Documents/Holiday Plans.txt', changed: '2026-11-28 18:30:00' },
    { path: 'Documents/Projects/', changed: '2026-11-20 12:00:00' },
    { path: 'Downloads/Invoice 2026.pdf', changed: '2026-11-25 08:15:00' },
    { path: 'Pictures/Beach.jpg', changed: '2026-08-14 16:45:00' },
    { path: 'Movies/Holiday.mov', changed: '2026-08-15 10:20:00' },
  ],
  quicklinks: [
    {
      template: 'https://en.wikipedia.org/w/index.php?search={query}',
      alias: 'wiki',
    },
    { template: 'https://example.com/docs', alias: 'docs' },
  ],
  snippets: [
    {
      name: 'Greeting',
      keyword: 'hi!',
      text: 'Hello, and thank you for writing.',
    },
    { name: 'Address', keyword: 'addr!', text: '1 Example Street, London' },
  ],
  captures: [
    {
      path: 'Desktop/Screenshot 2026-12-07 at 09.41.00.png',
      changed: '2026-12-07 09:41:00',
    },
    {
      path: 'Desktop/Screenshot 2026-11-02 at 14.05.12.png',
      changed: '2026-11-02 14:05:12',
    },
    {
      path: 'Desktop/Screen Recording 2026-12-01 at 10.00.00.mov',
      changed: '2026-12-01 10:00:00',
    },
  ],
  timer: { typed: 'timer 12h bread', name: 'bread' },
  selection: 'Fixture selection',
};

/** When the fixture files changed, as mdfind writes dates. */
const mdfindDate = (changed: string) => `${changed} +0000`;

/** What Spotlight would say of a file's kind; only a folder matters. */
const kindOf = (file: FixtureFile) =>
  file.path.endsWith('/') ? 'public.folder' : 'public.data';

/**
 * mdfind, over the fixture files: what `mdfind -0 -attr … -name <name>
 * -onlyin <dir>` would print for them, each a record ending in NUL, then
 * the end. Names match anywhere in a file's name, whatever the case, as
 * mdfind's -name does.
 */
export function fixtureMdfind(
  home: string,
  files: readonly FixtureFile[],
): (args: string[]) => ChildProcess {
  return (args) => {
    const name = args[args.indexOf('-name') + 1]?.toLowerCase() ?? '';
    const dir = args[args.indexOf('-onlyin') + 1] ?? home;
    const records = files
      .map((file) => ({ file, full: path.join(home, file.path) }))
      .filter(
        ({ full }) =>
          full.startsWith(dir + path.sep) &&
          path.basename(full).toLowerCase().includes(name),
      )
      .map(
        ({ file, full }) =>
          `${full}   kMDItemFSContentChangeDate = ${mdfindDate(file.changed)}   kMDItemContentType = ${kindOf(file)}\0`,
      )
      .join('');
    const stdout = new PassThrough();
    // Never started, as far as stopping it goes: it has no process.
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr: null,
      stdin: null,
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: () => false,
    });
    stdout.once('end', () => child.emit('close', 0, null));
    // After the caller has started listening, as with a real program.
    setImmediate(() => stdout.end(records));
    return child as unknown as ChildProcess;
  };
}

/**
 * Offlane's file index, over the fixture files: every one is a candidate,
 * as the index's own search may find more than every word asks, and the
 * files view ranks and narrows them as it does the index's. Nothing is
 * listed as being under way.
 */
export function fixtureIndex(
  home: string,
  files: readonly FixtureFile[],
): FileIndexSource {
  const listed: FileCandidate[] = files.map((file) => {
    const full = path.join(home, file.path.replace(/\/$/, ''));
    const name = path.basename(full);
    return {
      path: full,
      name,
      key: foldName(name),
      dir: path.dirname(full),
      folder: file.path.endsWith('/'),
      mtime: Date.parse(`${file.changed.replace(' ', 'T')}Z`),
    };
  });
  const inside = (within: string | null) =>
    listed.filter(
      (file) =>
        within === null ||
        file.dir === within ||
        file.dir.startsWith(`${within}/`),
    );
  return {
    search: (_text, within) => ({ found: inside(within), capped: false }),
    newest: (limit, within) => newestFiles(inside(within), limit),
    note: () => undefined,
  };
}

/**
 * What keeps the index, in place of its own process: the fixture index is
 * whole already, so it says so at once, and nothing walks the home folder.
 * It answers as the process does, a turn later, and ends once it is told to
 * stop or delete.
 */
export function fixtureIndexKeeper(files: number): IndexProcessHandle {
  const events = new EventEmitter();
  let ended = false;
  const say = (message: FromIndexProcess) =>
    setImmediate(() => {
      if (!ended) events.emit('message', message);
    });
  const end = () =>
    setImmediate(() => {
      if (ended) return;
      ended = true;
      events.emit('exit', 0);
    });
  return {
    postMessage: (raw) => {
      const message = checkToIndexProcess(raw);
      switch (message?.type) {
        case 'start':
          say({
            type: 'progress',
            progress: { ...NOTHING_YET, state: 'ready', files, answers: null },
          });
          say({ type: 'ready', ok: true });
          return;
        case 'ping':
          say({ type: 'pong' });
          return;
        case 'stop':
          say({ type: 'stopped' });
          end();
          return;
        case 'delete':
          say({ type: 'deleted' });
          end();
          return;
      }
    },
    kill: () => {
      end();
    },
    on: (event: string, listener: (value: never) => void) =>
      events.on(event, listener as (value: unknown) => void),
  };
}

/** Where apps and files are found: the fixtures, with no app used more than
 *  another, so every machine ranks them alike. */
export function fixtureFinders(
  home: string,
  world: LauncherWorld = LAUNCHER_WORLD,
): LauncherFinders {
  const apps: AppEntry[] = world.apps.map((app) => ({
    bundleId: app.bundleId,
    path: app.path,
    name: app.name,
    altNames: [],
    mtime: 0,
  }));
  // The fixture captures: each as its file is, but taken when the fixture
  // says, since a file made just now can't be given an older birth.
  const taken = new Map(
    world.captures.map((file) => [
      path.join(home, file.path),
      Date.parse(`${file.changed.replace(' ', 'T')}Z`),
    ]),
  );
  return {
    apps: async () => apps,
    appUses: async () => new Map<string, AppUse>(),
    files: {
      home,
      spawn: fixtureMdfind(home, world.files),
      index: fixtureIndex(home, world.files),
    },
    fileIndex: { fork: () => fixtureIndexKeeper(world.files.length) },
    captures: {
      find: async () => [...taken.keys()],
      stat: async (file) => {
        const at = taken.get(file);
        const found = at === undefined ? null : await statCapture(file);
        return found && at !== undefined
          ? { ...found, created: at, modified: at }
          : null;
      },
      folder: async () => path.join(home, 'Desktop'),
      // Nothing is saved there while the server runs.
      watch: () => () => {},
    },
  };
}

// --- The clipboard -------------------------------------------------------------

/** A clipboard of text alone, which a test copies to. */
export class FixturePasteboard implements LauncherPasteboard {
  #text = '';
  #count = 0;

  /** Puts `text` on it, as a copy in another app would. */
  copy(text: string): void {
    this.#text = text;
    this.#count += 1;
  }

  has = async () => false;
  filePaths = () => [];
  readPng = async () => null;
  readText = async () => this.#text;
  changeCount = () => this.#count;
  readImage = async () => null;
}

/** The most of the clipboard read at once: as much as clipboard history
 *  keeps of a picture, and more than of any text. */
const MAX_READ_BYTES = 16 * 1024 * 1024;

/** macOS's type for the text that a type, as Electron names it, means: the
 *  markers password managers put beside a password are named that way. */
const typeOf = (format: string) =>
  /format="([^"]+)"/.exec(format)?.[1] ?? format;

/**
 * This Mac's clipboard, read through the launcher's native part: what a
 * launcher's test copies is seen as it would be by the core in the app.
 * Nothing is written to it.
 */
export function nativePasteboard(native: LauncherNative): LauncherPasteboard {
  const items = () => native.readItems(MAX_READ_BYTES);
  const first = (type: string): Buffer | 'too-big' | null => {
    const all = items();
    if (all === null) return 'too-big';
    for (const item of all) {
      for (const [kind, data] of item) if (kind === type) return data;
    }
    return null;
  };
  const png = async (max: number) => {
    const found = first('public.png');
    if (found === 'too-big' || (found && found.length > max)) return 'too-big';
    return found;
  };
  return {
    has: async (format) => {
      const all = items();
      const wanted = typeOf(format);
      return !!all?.some((item) => item.some(([kind]) => kind === wanted));
    },
    filePaths: () => native.filePaths(),
    readPng: png,
    readImage: png,
    readText: async () => {
      const found = first('public.utf8-plain-text');
      return found && found !== 'too-big' ? found.toString('utf8') : '';
    },
    changeCount: () => native.changeCount(),
  };
}

// --- Electron's part ---------------------------------------------------------

/** A 1×1 PNG, for every icon and thumbnail: the server draws nothing. */
const DOT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'base64',
);
const DOT_URL = `data:image/png;base64,${DOT.toString('base64')}`;

const notHere = (what: string) => () => {
  throw new Error(`${what} isn’t part of the test server.`);
};

/** What the server's core is given in place of Electron. */
export function testElectron(options: {
  folder: string;
  home: string;
  pasteboard: LauncherPasteboard;
  log: (line: string) => void;
  quit: () => void;
}): CoreElectron {
  const { folder, home, log } = options;
  const safari = LAUNCHER_WORLD.apps[0];
  return {
    app: {
      version: () => version,
      home,
      downloads: path.join(home, 'Downloads'),
      logs: path.join(folder, 'logs'),
      appPath: folder,
      resourcesPath: folder,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.0.0',
      // Every link opens in the fixture browser.
      appForLink: async () => ({
        name: safari.name,
        path: safari.path,
        icon: () => DOT_URL,
      }),
      quit: options.quit,
    },
    // A sealing that opens what it seals: nothing here is the person's, and
    // there is no Keychain to ask.
    keychain: {
      available: async () => true,
      encrypt: async (text: string) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data: Buffer) =>
        Buffer.from(data).reverse().toString('utf8'),
    },
    fork: notHere('A worker'),
    shell: { trashItem: notHere('The Trash') },
    notifier: {
      show: (note) => log(`Notification: ${note.title}: ${note.body}`),
      make: (note) => {
        const window = new EventEmitter();
        return Object.assign(window, {
          show: () => log(`Notification: ${note.title}: ${note.body}`),
        });
      },
    },
    clipboard: options.pasteboard,
    images: {
      thumbnail: async () => DOT_URL,
      appIcon: async () => DOT,
      clipThumbnail: async () => ({ width: 1, height: 1, thumbnail: DOT }),
      aspectOf: () => 1,
    },
    onWake: () => {},
  };
}

/** No tools: the launcher's own commands are what is tested. */
const NO_TOOLS: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

// --- The command line ---------------------------------------------------------

/** What it was asked to do, or why it can't. */
export type TestServerArgs = { socket: string } | { problem: string };

const USAGE = 'Usage: launcher-test-server --socket <path>';

/** Reads the command line: exactly `--socket <path>`, an absolute path that
 *  fits a Unix socket. */
export function readArgs(argv: readonly string[]): TestServerArgs {
  if (argv.length !== 2 || argv[0] !== '--socket') return { problem: USAGE };
  const socket = argv[1];
  if (!path.isAbsolute(socket) || socket.includes('\0')) {
    return { problem: 'The socket’s path must be absolute.' };
  }
  if (Buffer.byteLength(socket, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    return { problem: 'The socket’s path is too long for a Unix socket.' };
  }
  return { socket: path.normalize(socket) };
}

// --- Running it ---------------------------------------------------------------

export type TestServerOptions = {
  /** Where the socket is to appear. Nothing may be there already. */
  socket: string;
  /** The environment: the development secret is taken from it. */
  env: Readonly<Record<string, string | undefined>>;
  /** The clipboard; this Mac's own where the native part loads, else an
   *  empty fixture. */
  pasteboard?: LauncherPasteboard;
  log?: (line: string) => void;
  /** Where its temporary folders go; the system's by default. */
  tmpdir?: string;
  /** For tests: where the launcher's use is counted, to see what would
   *  be. The server itself shares nothing and has nowhere to send to. */
  usage?: Pick<LauncherUsageDeps, 'record' | 'panel'>;
  /** For tests: the peer addon as it loads (a signed Mac's, faked), in
   *  place of the one beside the server, and the person's user id. */
  peerAddon?: PeerAddon | null;
  uid?: number;
  /** For tests: what the core says of pasting for a native launcher's
   *  screen. By default it may paste (see standInAccess). */
  access?: ScreenNative | null;
};

/**
 * What the server's core says of pasting for a native launcher's screen,
 * which it would otherwise ask this Mac: that Offlane is allowed
 * Accessibility, that no password field has the keys, and that the world's
 * selection is selected in a fixture app in front. Every run is the same,
 * on any Mac or none; whether a paste is then made is still the launcher's
 * to say, as it carries the paste out.
 */
export const STAND_IN_ACCESS: ScreenNative = {
  probeStatus: (permission) =>
    permission === 'accessibility' ? 'granted' : 'unknown',
  secureInput: () => false,
  frontmostApp: () => ({ pid: 1, bundleId: 'app.fixture', name: 'Fixture' }),
  selectedText: () => LAUNCHER_WORLD.selection,
};

/** The server, running. */
export interface TestServer {
  /** Where clients connect: the path it was asked for. */
  readonly socket: string;
  /** The core it serves, for a test in the same process. */
  readonly core: Core;
  readonly serving: Serving;
  /** The fixture home folder, where the files are. */
  readonly home: string;
  /** Stops serving and the core, and removes the socket and every file the
   *  server made. Once; later calls wait for the first. */
  stop(): Promise<void>;
  /** Settles once it has stopped, however that came about: asked to, or
   *  the core quitting (a launcher may run Quit). */
  readonly stopped: Promise<void>;
}

/** Why putting the fixtures in place failed: what was asked, and the kind
 *  of answer that came instead of the one wanted. */
const fixtureFailed = (what: string, answer: { kind: string }) =>
  new Error(`The fixtures couldn’t be made: ${what} answered ${answer.kind}.`);

/** Makes the fixture files, empty, with folders for those that are. */
async function makeFiles(home: string, files: readonly FixtureFile[]) {
  for (const file of files) {
    const full = path.join(home, file.path);
    if (file.path.endsWith('/')) {
      await mkdir(full, { recursive: true });
    } else {
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, '');
    }
  }
}

/**
 * The peer check the server's socket uses: a peer's user and process, read
 * through the addon where it loads, and never its code. Whatever signs the
 * runtime, no peer is placed as one of Offlane's programs, so the
 * development secret alone decides who is let in, as a launcher's tests
 * expect on any Mac.
 */
export function testServerVerifyPeer(
  addon: PeerAddon | null,
  uid: number,
): VerifyPeer {
  return developmentVerifyPeer(addon, uid);
}

/** The connection name the fixtures are put in place under. Never one a
 *  socket's connection is given: those are random and longer. */
const SETUP_CONNECTION = 'setup';

/** Calls the core's method table as a launcher would, on no connection. */
type Caller = <R>(method: string, params: unknown) => Promise<R>;

/** A caller of the core's own method table, as a `launcher` principal holds
 *  it: the same checks of scope and params as a call from the socket. */
function setupCaller(core: Core): Caller {
  const principal = { kind: 'launcher' } as const;
  const ctx: CallContext = {
    principal,
    scopes: scopesFor(principal),
    owner: ownerKey(SETUP_CONNECTION, 0),
    signal: new AbortController().signal,
    audit: () => {},
  };
  return async <R>(method: string, params: unknown): Promise<R> => {
    const outcome = await core.registry.call(method, ctx, params);
    if ('error' in outcome) {
      throw new Error(
        `The fixtures couldn’t be made: ${method} failed: ${outcome.error.message}`,
      );
    }
    return outcome.result as R;
  };
}

/** Fills in a form the item `itemId` opens, as a person would. */
async function fillForm(
  call: Caller,
  itemId: string,
  values: Record<string, string>,
): Promise<void> {
  const { value: opened } = await call<Acted<RunResult>>('launcher.run', {
    itemId,
    action: 'run',
    query: '',
  });
  if (opened.kind !== 'push' || opened.view.type !== 'form') {
    throw fixtureFailed(itemId, opened);
  }
  // Every field as the form gives it, but for those filled in.
  const given: FormValues = Object.fromEntries(
    opened.view.fields.map((field) => [field.id, field.value]),
  );
  const done = await call<FormResult>('launcher.submitForm', {
    viewId: opened.viewId,
    values: { ...given, ...values },
  });
  if (done.kind === 'errors') throw fixtureFailed(itemId, done);
}

/**
 * Puts the world in place through the core's own methods, as a launcher
 * would: clipboard history on, the quicklinks and snippets made with their
 * forms, and the timer started as typed. So what a test finds is what the
 * core itself made, not something written beside it. It is done before the
 * socket listens, through the method table, so starting the server needs
 * no connection at all; the views it opened go with its name after.
 */
async function putInPlace(core: Core, world: LauncherWorld): Promise<void> {
  const call = setupCaller(core);
  try {
    await call('launcher.settings.set', {
      clipboardHistory: { enabled: true },
    });
    // Files are searched: the person said Offlane may list those in their
    // home folder, as the files view asks the first time it opens.
    await call('launcher.fileAccess', { choice: 'homeOnly' });
    for (const link of world.quicklinks) {
      await fillForm(call, 'command:create-quicklink', {
        template: link.template,
        alias: link.alias,
      });
    }
    for (const snippet of world.snippets) {
      await fillForm(call, 'command:create-snippet', { ...snippet });
    }
    const { value: started } = await call<Acted<RunResult>>('launcher.run', {
      itemId: 'timer:new',
      action: 'start-timer',
      query: world.timer.typed,
    });
    if (started.kind !== 'done') throw fixtureFailed('timer', started);
  } finally {
    core.forgetConnection(SETUP_CONNECTION);
  }
}

/** Removes the link at `link` if it is still the one to `target`. */
async function removeLink(link: string, target: string): Promise<void> {
  try {
    if (!(await lstat(link)).isSymbolicLink()) return;
    if ((await readlink(link)) !== target) return;
    await unlink(link);
  } catch {
    // Gone already.
  }
}

/**
 * Starts the server. The core's own socket is made in a new folder of its
 * own, mode 0700 as every core's is, and the path asked for is made a link
 * to it once the fixtures are in place: a client connects through it as to
 * the socket itself, and a script waiting for the socket sees it appear only
 * then. Rejects, leaving nothing behind, without the development secret or
 * when something is already at that path.
 */
export async function startLauncherTestServer(
  options: TestServerOptions,
): Promise<TestServer> {
  const log = options.log ?? (() => {});
  const secret = devSecretFrom(options.env);
  if (!secret) {
    throw new Error(
      `The test server needs the development secret in ${DEV_SECRET_ENV}.`,
    );
  }
  // Short, so the socket's own path fits beneath it on a Mac, whose
  // temporary folder is long.
  const folder = await realpath(
    await mkdtemp(path.join(options.tmpdir ?? os.tmpdir(), 'olt-')),
  );
  const home = path.join(folder, 'home');
  const userData = path.join(folder, 'data');
  let core: Core | null = null;
  let serving: Serving | null = null;
  let linked: string | null = null;

  const end = async () => {
    if (linked) await removeLink(options.socket, linked);
    await serving?.close().catch(() => {});
    await core?.shutdown().catch(() => {});
    // Retried: work the core let go of may still be finishing a write
    // there, and a stop that fails would leave the caller's other servers
    // running, keeping its process from ending.
    await rm(folder, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  };

  let ended = () => {};
  const stopped = new Promise<void>((resolve) => (ended = resolve));
  let stopping: Promise<void> | null = null;
  const stop = () => {
    if (!stopping) {
      stopping = end();
      stopping.then(ended, ended);
    }
    return stopping;
  };

  try {
    await mkdir(userData, { recursive: true });
    await mkdir(path.join(folder, 'tmp'));
    await makeFiles(home, LAUNCHER_WORLD.files);
    await makeFiles(home, LAUNCHER_WORLD.captures);
    const native = launcherNative();
    const pasteboard =
      options.pasteboard ??
      (native ? nativePasteboard(native) : new FixturePasteboard());
    core = composeCore({
      dataRoot: userData,
      isPackaged: false,
      target: `${process.platform}-${process.arch}`,
      electron: testElectron({
        folder,
        home,
        pasteboard,
        log,
        quit: () => void stop(),
      }),
      tools: NO_TOOLS,
      launcher: true,
      launcherAlone: true,
      // As in the core's own process: no page lives here.
      pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
      tempDir: path.join(folder, 'tmp'),
      feed: null,
      // None of the development switches: the server is the same each run.
      env: {},
      launcherFinders: fixtureFinders(home),
      ...(options.usage && { launcherUsage: options.usage }),
      launcherAccess: () =>
        options.access === undefined ? STAND_IN_ACCESS : options.access,
    });
    core.start();
    // Ready to answer at once: the apps found, the database open, and the
    // fixtures made.
    await core.launcher?.service.warm();
    await putInPlace(core, LAUNCHER_WORLD);
    const addon =
      options.peerAddon !== undefined
        ? options.peerAddon
        : loadPeerAddon(peerAddonPath(__dirname));
    const uid = options.uid ?? process.getuid?.() ?? 0;
    serving = await serveCore({
      core,
      userData,
      packaged: false,
      version,
      keychain: { encrypt: notHere('Sealing'), decrypt: notHere('Opening') },
      log,
      onLost: () => void stop(),
      env: { [DEV_SECRET_ENV]: secret.toString('hex') },
      uid,
      // Only ever the development secret, never a signature (see above).
      verifyPeer: testServerVerifyPeer(addon, uid),
      // Its fallback, should the socket's usual path be too long, is inside
      // the server's own folder too.
      tmpdir: folder,
    });
    try {
      await symlink(serving.file, options.socket);
    } catch {
      throw new Error('Something is already where the socket was to go.');
    }
    linked = serving.file;
  } catch (error) {
    await stop();
    throw error;
  }
  log(`Serving the launcher's fixtures (core ${version}).`);
  return { socket: options.socket, core, serving, home, stop, stopped };
}

/**
 * Runs it as a program: started by its bin, and ended by SIGTERM or SIGINT,
 * or by the core quitting, once what it made is removed. A signal while it
 * starts ends it as soon as it has started, so nothing is left behind.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const args = readArgs(argv);
  if ('problem' in args) {
    console.error(args.problem);
    process.exitCode = 2;
    return;
  }
  // As the core's own process does: what nothing caught is written down,
  // and the server carries on.
  process.on('uncaughtException', (error) => console.error('Uncaught:', error));
  process.on('unhandledRejection', (reason) =>
    console.error('Unhandled rejection:', reason),
  );
  let server: TestServer | null = null;
  let wanted = false;
  const stop = () => {
    wanted = true;
    void server?.stop();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  server = await startLauncherTestServer({
    socket: args.socket,
    env,
    log: (line) => console.log(line),
  });
  server.stopped.then(
    () => process.exit(0),
    () => process.exit(1),
  );
  if (wanted) void server.stop();
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
