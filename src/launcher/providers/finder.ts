// Which files are selected in Finder, asked of Finder itself through
// AppleScript. macOS asks the person first, once, whether Offlane may; so
// it's only done when they turned it on in Settings › Launcher. No Electron
// import, so unit tests can load it.
import path from 'node:path';

import { type FileKind, fileKindOf } from '../../../../shared/fileKinds';
import type { ToolInfo } from '../../../../shared/launcher/fileTools';
import { FINDER_REFUSED_ID } from '../../../../shared/launcher/finder';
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
  const paths = stdout
    .replace(/\n$/, '')
    .split('\0')
    .filter((found) => found.startsWith('/'));
  if (paths.length > MAX_SELECTED) return [];
  return paths.some((found) => found.endsWith('/')) ? [] : paths;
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
  toolsFor: (kinds: FileKind[]) => ToolInfo[],
  select: () => Promise<string[] | 'refused' | null> = finderSelection,
): Promise<{ tool: ToolInfo; paths: string[] } | null> {
  const paths = await select().catch(() => null);
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const tool = toolsFor(kindsOf(paths)).find(({ id }) => id === toolId);
  return tool ? { tool, paths } : null;
}

export const kindsOf = (paths: readonly string[]): FileKind[] =>
  paths.map((found) => fileKindOf(path.basename(found)));
