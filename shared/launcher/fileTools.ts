// Which tools a file can be opened in, and in what order. No Electron, Node
// or React imports, so the unit tests can load it.
import type { ExternalToolId } from '../externalTools';
import type { FileKind } from '../fileKinds';
import { FRECENCY_HALF_LIFE, type FrecencyTable, valueAt } from './frecency';

/** What main knows of a tool, from its manifest. */
export interface ToolInfo {
  id: string;
  name: string;
  /** The kinds of file it takes; "file" is any. */
  accepts: readonly FileKind[];
  /** It works on one file at a time. */
  oneFile?: boolean;
  /** A program it is hidden without, until that is turned on. */
  enabledBy?: ExternalToolId;
}

/** What is needed of a tool to know whether it is ready. */
export interface ToolReadiness {
  id: string;
  enabledBy?: ExternalToolId;
}

/**
 * The tools that can do their work, by id: those with a back end
 * (`connected`), and those that run through a program the person installs,
 * which brings its own (Download Video, through the download manager).
 * Every place the launcher offers a tool (its rows, the ⌘K panel, Finder's
 * selection and quick conversions) goes by this, so nothing it offers ends
 * in "isn't connected yet". Whether that program is turned on is asked
 * apart (`enabledExternal`), as it can change while the app runs.
 */
export function readyToolIds(
  tools: Iterable<ToolReadiness>,
  connected: Iterable<string>,
): string[] {
  const handled = new Set(connected);
  return [...tools]
    .filter(({ id, enabledBy }) => handled.has(id) || enabledBy !== undefined)
    .map(({ id }) => id);
}

/**
 * Whether the launcher lists a tool: it is ready, and the program it waits
 * for, if any, is turned on. One that isn't ready is still listed while its
 * alias is typed whole (`named`), so the alias opens its page as before.
 */
export function listsTool(
  { id, enabledBy }: ToolReadiness,
  ready: ReadonlySet<string>,
  enabledExternal: readonly ExternalToolId[],
  named = false,
): boolean {
  return (
    (ready.has(id) || named) &&
    (!enabledBy || enabledExternal.includes(enabledBy))
  );
}

/**
 * The tools that take all these files at once, by their kinds; those used
 * most for that kind first (`used`: tool id → its entry), then by name. A
 * tool waiting for a program that isn't turned on is left out, as is one
 * for one file at a time when there are several.
 */
export function toolsForKinds(
  kinds: readonly FileKind[],
  tools: Iterable<ToolInfo>,
  enabledExternal: readonly ExternalToolId[],
  used: FrecencyTable,
  now: number,
): ToolInfo[] {
  const value = ({ id }: ToolInfo) =>
    used[id] ? valueAt(used[id], now, FRECENCY_HALF_LIFE) : 0;
  return [...tools]
    .filter(
      ({ accepts, oneFile, enabledBy }) =>
        (accepts.includes('file') ||
          kinds.every((kind) => accepts.includes(kind))) &&
        !(oneFile && kinds.length > 1) &&
        (!enabledBy || enabledExternal.includes(enabledBy)),
    )
    .sort((a, b) => value(b) - value(a) || a.name.localeCompare(b.name));
}
