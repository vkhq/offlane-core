// Which files are selected in Finder, asked of Finder itself: by an Apple
// event from the core where macOS already allows it, which costs no program
// started, and through AppleScript otherwise. macOS asks the person first,
// once, whether Offlane may; so it's only done when they turned it on in
// Settings › Launcher, and only AppleScript lets that question be shown. No
// Electron import, so unit tests can load it.
import path from 'node:path';

import { type FileKind, fileKindOf } from '../../../shared/fileKinds';
import type { ToolInfo } from '../../../shared/launcher/fileTools';
import { FINDER_REFUSED_ID } from '../../../shared/launcher/finder';
import type { LauncherNative } from '../../native/launcher';
import { isRefusal, runOsascript, type RunScript } from '../applescript';

/** More than this isn't offered: opening them would be slow, and is hardly
 *  meant. */
export const MAX_SELECTED = 500;

/** How long Finder may take. It answers in a fifth of a second. */
const TIMEOUT_MS = 1500;

/** How long the person may take over macOS's question. */
const ASK_TIMEOUT_MS = 5 * 60_000;

// Only with Finder in front (the launcher never takes that from it):
// something is nearly always selected there, perhaps since long ago.
// Each path ends in a NUL, the one character a path can't hold.
const SCRIPT = `tell application "Finder"
  if not frontmost then return ""
  set chosen to selection as alias list
end tell
set out to ""
repeat with one in chosen
  set out to out & POSIX path of one & (character id 0)
end repeat
return out`;

/**
 * The selected files' paths, none unless Finder is in front; 'refused' if macOS won't let Offlane ask
 * Finder; null if Finder didn't answer. A selection with a folder or an app
 * in it (their paths end in "/") gives none: no tool takes those.
 */
export async function finderSelection(
  run: RunScript = runOsascript,
  timeout = TIMEOUT_MS,
): Promise<string[] | 'refused' | null> {
  const { stdout, failure } = await run(SCRIPT, timeout);
  if (failure) return isRefusal(failure) ? 'refused' : null;
  return keptSelection(stdout.replace(/\n$/, '').split('\0'));
}

// The one thing selected in Finder, or else the folder its front window
// shows (the Desktop where none is open), as a whole path: a folder's ends
// in "/". Only with Finder in front, as above.
const FOLDER_SCRIPT = `tell application "Finder"
  if not frontmost then return ""
  set chosen to selection as alias list
  if (count of chosen) is 1 then
    set here to item 1 of chosen
  else
    set here to insertion location as alias
  end if
end tell
return POSIX path of here`;

/**
 * The folder Finder shows, or the one thing selected in it, as Finder
 * gives it: its whole path, ending in "/" for a folder. Empty where Finder
 * isn't in front; null where it didn't answer or may not be asked.
 */
export async function finderFolder(
  run: RunScript = runOsascript,
  timeout = TIMEOUT_MS,
): Promise<string | null> {
  const { stdout, failure } = await run(FOLDER_SCRIPT, timeout);
  return failure ? null : stdout;
}

/** What of a selection is offered: none if there are too many, or a folder
 *  or an app among them (their paths end in "/"), as no tool takes those. */
export function keptSelection(found: readonly string[]): string[] {
  const paths = found.filter((one) => one.startsWith('/'));
  if (paths.length > MAX_SELECTED) return [];
  return paths.some((one) => one.endsWith('/')) ? [] : paths;
}

export const FINDER_BUNDLE_ID = 'com.apple.finder';

/** What of the native part Finder is asked through. */
export type FinderNative = Pick<
  LauncherNative,
  'automation' | 'finderSelection'
>;

/**
 * How Finder is asked, by what macOS says now of Offlane controlling it:
 * by an Apple event from the core where it may; not at all where it may
 * not; and through AppleScript where macOS would ask the person first, or
 * can't say, as only that lets its question be shown.
 */
export function finderWay(
  permission: ReturnType<LauncherNative['automation']>,
  native: boolean,
): 'native' | 'refused' | 'script' {
  if (permission === 'denied') return 'refused';
  return permission === 'granted' && native ? 'native' : 'script';
}

/** What the native question answered, as finderSelection gives it; 'script'
 *  to ask through AppleScript instead, for any failure but a refusal or a
 *  timeout. A question still under way, held up by Finder, isn't waited
 *  for nor asked again. */
export function readNativeAnswer(
  answer: unknown,
): string[] | 'refused' | null | 'script' {
  if (Array.isArray(answer) && answer.every((one) => typeof one === 'string')) {
    return keptSelection(answer);
  }
  if (answer === 'refused') return 'refused';
  return answer === 'timeout' || answer === 'busy' ? null : 'script';
}

/** Which permission macOS gives Offlane over Finder; 'unknown' where the
 *  native part can't say. */
const finderPermission = (native: FinderNative | null) => {
  try {
    return native?.automation(FINDER_BUNDLE_ID) ?? 'unknown';
  } catch {
    return 'unknown';
  }
};

/**
 * Finder's selection, asked without starting a program where macOS already
 * lets Offlane, and through AppleScript otherwise, as before: the same
 * answers as finderSelection.
 */
export function selectFinder(
  native: () => FinderNative | null,
  run: RunScript = runOsascript,
  timeout = TIMEOUT_MS,
): () => Promise<string[] | 'refused' | null> {
  return async () => {
    const mac = native();
    const ask = mac?.finderSelection?.bind(mac);
    const way = finderWay(finderPermission(mac), ask !== undefined);
    if (way === 'refused') return 'refused';
    if (way === 'native' && ask) {
      // One that throws rather than answer is a failure like any other.
      const answer = readNativeAnswer(
        await (async () => ask(MAX_SELECTED + 1, timeout))().catch(
          () => 'failed',
        ),
      );
      if (answer !== 'script') return answer;
    }
    return finderSelection(run, timeout);
  };
}

/** How long after the launcher is turned on Finder is first asked. */
export const WARM_AFTER_MS = 5000;

/**
 * Finder answers its first question slowest: asked once, quietly, a little
 * after the launcher is turned on, so that the person's first show doesn't
 * pay for it. Only while asking Finder is turned on, macOS already allows
 * it, and Finder runs (it is never started); the answer is for nothing.
 */
export class FinderWarmUp {
  private timer: unknown = null;
  private done = false;

  constructor(
    private readonly wanted: () => boolean,
    private readonly native: () => FinderNative | null,
    private readonly setTimer: (fn: () => void, ms: number) => unknown = (
      fn,
      ms,
    ) => setTimeout(fn, ms).unref(),
    private readonly clearTimer: (timer: unknown) => void = (timer) =>
      clearTimeout(timer as ReturnType<typeof setTimeout>),
  ) {}

  start(): void {
    if (this.done || this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.warm();
    }, WARM_AFTER_MS);
  }

  stop(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private warm(): void {
    if (!this.wanted()) return;
    const mac = this.native();
    if (!mac?.finderSelection || finderPermission(mac) !== 'granted') return;
    this.done = true;
    const ask = mac.finderSelection.bind(mac);
    void (async () => ask(1, TIMEOUT_MS, true))().catch(() => undefined);
  }
}

/** Has macOS ask the person now, as they turn the setting on, rather than
 *  when they next open the launcher. */
export const askForFinder = (run: RunScript = runOsascript) =>
  finderSelection(run, ASK_TIMEOUT_MS);

/**
 * Finder's selection, looked up each time the launcher shows. It only looks
 * and reports: what it finds is held (held.ts), which is where the paths are
 * kept and what the page is told.
 */
export class FinderSelection {
  private refused = false;
  /** Which show a look is for: one that ends after its show is dropped. */
  private show = 0;

  constructor(
    private readonly wanted: () => boolean,
    /** What is selected: the files to hold, and the kind of each. */
    private readonly found: (paths: string[], kinds?: FileKind[]) => void,
    /** macOS won't let Offlane ask. */
    private readonly refusedNow: () => void,
    private readonly select: typeof finderSelection = finderSelection,
    /** Each file's kind, looked inside where its name can't tell. */
    private readonly kindsOf?: (paths: string[]) => Promise<FileKind[]>,
  ) {}

  async look(): Promise<void> {
    this.clear();
    const show = this.show;
    if (!this.wanted()) return;
    const selection = await this.select().catch(() => null);
    if (show !== this.show || selection === null) return;
    if (selection === 'refused') {
      this.refused = true;
      this.refusedNow();
      return;
    }
    if (selection.length === 0) return;
    const kinds = await this.kindsOf?.(selection).catch(() => undefined);
    // Let go, or hidden, while they were looked inside.
    if (show !== this.show) return;
    this.found(selection, kinds);
  }

  /** The panel has hidden: a look under way is dropped, and the row that
   *  helps when macOS refused is forgotten. */
  clear(): void {
    this.drop();
    this.refused = false;
  }

  /** What was held has been let go: a look under way, answering late,
   *  doesn't hold it again. */
  drop(): void {
    this.show += 1;
  }

  /** Whether a row is the one that lets Offlane ask, while it is offered. */
  lookup(itemId: string): 'refused' | null {
    return itemId === FINDER_REFUSED_ID && this.refused ? 'refused' : null;
  }
}

/**
 * What a tool's hotkey opens it with: the files selected in Finder, if it
 * takes them all. Asked of Finder only when the hotkey is pressed.
 */
export async function selectionForTool(
  toolId: string,
  toolsFor: (kinds: FileKind[], names: readonly string[]) => ToolInfo[],
  select: () => Promise<string[] | 'refused' | null> = finderSelection,
): Promise<{ tool: ToolInfo; paths: string[] } | null> {
  const paths = await select().catch(() => null);
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const names = paths.map((found) => path.basename(found));
  const tool = toolsFor(kindsOf(paths), names).find(({ id }) => id === toolId);
  return tool ? { tool, paths } : null;
}

export const kindsOf = (paths: readonly string[]): FileKind[] =>
  paths.map((found) => fileKindOf(path.basename(found)));
