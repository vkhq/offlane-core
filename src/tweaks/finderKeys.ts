// SPDX-License-Identifier: GPL-3.0-or-later
// Finder Keys, as a tweak: while it runs, the input monitor keeps ⌘X, ⌘V
// and F2 from Finder, and from no other app, and says when one goes down.
// What each becomes is decided in shared/tweaks/finderKeys.ts: ⌘X copies,
// so that the next ⌘V moves the files; F2 renames; ⌘V with only a picture
// on the clipboard saves it in the folder Finder shows. While a name is
// being typed, each key is pressed again as it was, so Finder has it.
//
// Keys are handled one at a time, in the order pressed, so a ⌘V never
// overtakes the ⌘X before it. Stopped, its rules go, a cut is forgotten,
// and the keys are Finder's own again.
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { InputMatch } from '../../shared/input/rules';
import { FINDER_KEYS } from '../../shared/tweaks/catalog';
import {
  type ClipboardNow,
  editingText,
  FINDER_BUNDLE_ID,
  FINDER_IDLE,
  type FinderAction,
  type FinderEvent,
  finderKeyOf,
  finderKeysPart,
  finderKeyStep,
  type FinderKeysSettings,
  type FinderState,
  pastedPictureName,
  readFinderKeys,
  readFolderPath,
  type Stroke,
  STROKES,
} from '../../shared/tweaks/finderKeys';
import {
  runAppleScript,
  runOsascript,
  type RunScript,
} from '../launcher/applescript';
import type { PasteClipboard } from '../launcher/pasted';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const FINDER_KEYS_OWNER = 'finder-keys';

/** The largest picture saved: one bigger is pasted as Finder would. */
export const MAX_PICTURE_BYTES = 100 * 1024 * 1024;

/** How long Finder may take to say where it is, and how long the person
 *  may take over macOS's question the first time Finder is asked. */
const FOLDER_TIMEOUT_MS = 3000;
const ASK_TIMEOUT_MS = 5 * 60_000;

// The folder a new item would go in, as Finder's own New Folder puts it:
// the front window's, or the desktop's when that has the keyboard. Only
// with Finder in front. A window that shows no one folder (Recents, a
// search) has none, and the script fails.
const FOLDER_SCRIPT = `tell application "Finder"
  if not frontmost then return ""
  return POSIX path of (insertion location as alias)
end tell`;

export type FinderKeysNative = Pick<
  LauncherNative,
  | 'frontmostApp'
  | 'pressShortcut'
  | 'focusedRole'
  | 'activationCount'
  | 'automation'
>;

export interface FinderKeysDeps {
  /** The core's native part; null where it didn't load. */
  native: () => FinderKeysNative | null;
  /** The clipboard, which is only read. */
  clipboard: Pick<PasteClipboard, 'changeCount' | 'filePaths' | 'readPng'>;
  /** Runs AppleScript: osascript but in the tests. */
  run?: RunScript;
  now?: () => number;
  log?: (message: string) => void;
}

/** Finder Keys, with where it is and its work under way, for the tests. */
export interface FinderKeys extends OwnTweak {
  state(): FinderState;
  /** Settles once every key pressed so far has been handled. */
  idle(): Promise<void>;
}

/** Finder Keys while it runs. */
interface Running {
  input: NonNullable<TweakContext['input']>;
  native: Required<FinderKeysNative>;
  settings: FinderKeysSettings;
  state: FinderState;
  /** Each key waits for the one before. */
  queue: Promise<void>;
}

export function finderKeysTweak(deps: FinderKeysDeps): FinderKeys {
  const now = deps.now ?? Date.now;
  const run = deps.run ?? runOsascript;
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[finder-keys] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: Running | null = null;
  let last: Promise<void> = Promise.resolve();

  /** Whether text is being edited in Finder; null where it can't be told,
   *  as when another app is in front after all. */
  const editing = (state: Running): boolean | null => {
    try {
      const front = state.native.frontmostApp();
      if (!front || front.bundleId !== FINDER_BUNDLE_ID) return null;
      return editingText(state.native.focusedRole(front.pid));
    } catch (error) {
      log(`What has the keyboard couldn’t be read: ${describe(error)}`);
      return null;
    }
  };

  const clipboardNow = (): ClipboardNow => {
    let count: number | null = null;
    let files = false;
    try {
      const read = deps.clipboard.changeCount();
      count = Number.isSafeInteger(read) ? read : null;
    } catch {
      count = null;
    }
    try {
      files = deps.clipboard.filePaths().length > 0;
    } catch {
      // Files that can't be read may still be there: a picture isn't
      // saved over them.
      files = true;
    }
    return { count, files };
  };

  const switches = (state: Running): number | null => {
    try {
      const count = state.native.activationCount();
      return Number.isFinite(count) ? count : null;
    } catch {
      return null;
    }
  };

  const press = (state: Running, stroke: Stroke): void => {
    if (running !== state) return;
    let posted = false;
    try {
      posted = state.native.pressShortcut(stroke.key, [...stroke.mods]);
    } catch (error) {
      log(`A key couldn’t be pressed: ${describe(error)}`);
      return;
    }
    if (!posted) log('A key couldn’t be pressed');
  };

  /** The folder Finder shows, to save in; null if it can't be had. */
  const folder = async (state: Running): Promise<string | null> => {
    let access: string = 'unknown';
    try {
      access = state.native.automation(FINDER_BUNDLE_ID);
    } catch {
      access = 'unknown';
    }
    if (access === 'denied') {
      log('macOS won’t let Offlane ask Finder where it is');
      return null;
    }
    // The first time, macOS asks the person, and the paste waits for them.
    const timeout = access === 'unasked' ? ASK_TIMEOUT_MS : FOLDER_TIMEOUT_MS;
    const answer = await runAppleScript(FOLDER_SCRIPT, timeout, run);
    if (answer.kind === 'refused') {
      log('macOS won’t let Offlane ask Finder where it is');
      return null;
    }
    if (answer.kind === 'failed') {
      // A window with no one folder, say: not worth more than a line.
      log('Finder didn’t say which folder it shows');
      return null;
    }
    return readFolderPath(answer.output);
  };

  /** Saves the clipboard's picture in Finder's folder; whether it did. */
  const savePicture = async (state: Running): Promise<boolean> => {
    let png: Uint8Array | 'too-big' | null = null;
    try {
      png = await deps.clipboard.readPng(MAX_PICTURE_BYTES);
    } catch (error) {
      log(`The picture couldn’t be read: ${describe(error)}`);
      return false;
    }
    if (!(png instanceof Uint8Array) || png.length === 0) return false;
    if (running !== state) return false;
    const dir = await folder(state);
    if (!dir || running !== state) return false;
    try {
      if (!(await stat(dir)).isDirectory()) return false;
      // A name can be taken between looking and writing: then the next.
      for (let tries = 0; tries < 3; tries += 1) {
        const there = new Set(
          (await readdir(dir)).map((name) => name.toLowerCase()),
        );
        const name = pastedPictureName(now(), (one) =>
          there.has(one.toLowerCase()),
        );
        if (!name) return false;
        try {
          await writeFile(path.join(dir, name), png, { flag: 'wx' });
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
    } catch (error) {
      log(`The picture couldn’t be saved: ${describe(error)}`);
    }
    return false;
  };

  const act = async (state: Running, action: FinderAction): Promise<void> => {
    if (action.type === 'press') {
      press(state, action.stroke);
      return;
    }
    // Nothing saved: ⌘V goes to Finder as the person pressed it.
    if (!(await savePicture(state))) press(state, STROKES.paste);
  };

  const step = async (state: Running, event: FinderEvent): Promise<void> => {
    const next = finderKeyStep(state.state, event, state.settings);
    state.state = next.state;
    for (const action of next.actions) await act(state, action);
  };

  const handle = async (state: Running, match: InputMatch): Promise<void> => {
    // A kept key is said going up too; it is done as it goes down.
    if (match.kind !== 'down' || running !== state) return;
    const key = finderKeyOf(match.id);
    if (!key) return;
    await step(state, {
      type: 'key',
      key,
      // ⌘C is only watched: what has the keyboard doesn't matter to it.
      editing: key === 'copy' ? null : editing(state),
      clipboard: clipboardNow(),
      switches: switches(state),
    });
  };

  const later = (state: Running, work: () => Promise<void>): void => {
    state.queue = state.queue.then(work).catch((error: unknown) => {
      log(`A key couldn’t be handled: ${describe(error)}`);
    });
    last = state.queue;
  };

  return {
    spec: FINDER_KEYS,
    state: () => running?.state ?? FINDER_IDLE,
    idle: () => last,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch keys.');
      const native = deps.native();
      if (
        !native?.frontmostApp ||
        !native.pressShortcut ||
        !native.focusedRole ||
        !native.activationCount ||
        !native.automation
      ) {
        throw new Error('This Mac can’t change Finder’s keys.');
      }
      const settings = readFinderKeys(ctx.options());
      const state: Running = {
        input: ctx.input,
        native: native as Required<FinderKeysNative>,
        settings,
        state: FINDER_IDLE,
        queue: Promise.resolve(),
      };
      // Counting starts now, so that a switch after a cut is seen.
      switches(state);
      running = state;
      const given = ctx.input.set(FINDER_KEYS_OWNER, {
        rules: finderKeysPart(settings),
        match: (match) => {
          if (running === state) later(state, () => handle(state, match));
        },
        // A password being typed: a cut under way is forgotten.
        secureInput: (on) => {
          if (on && running === state) {
            later(state, () => step(state, { type: 'cancel' }));
          }
        },
      });
      if (!given.ok) {
        running = null;
        throw new Error(given.error);
      }
    },
    stop() {
      const state = running;
      running = null;
      if (!state) return;
      // A cut under way is forgotten, and nothing more is pressed.
      state.state = FINDER_IDLE;
      // Taken away whether or not it was given: nothing is left kept.
      state.input.remove(FINDER_KEYS_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
