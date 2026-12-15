// Which tools a file can be opened in, and in what order. No Electron, Node
// or React imports, so the unit tests can load it.
import type { ExternalToolId } from '../externalTools';
import type { FileKind } from '../fileKinds';
import { documentKindOf } from '../text/detect';
import { FRECENCY_HALF_LIFE, type FrecencyTable, valueAt } from './frecency';

/** What main knows of a tool, from its manifest. */
export interface ToolInfo {
  id: string;
  name: string;
  /** The kinds of file it takes; "file" is any. */
  accepts: readonly FileKind[];
  /** It works on one file at a time. */
  oneFile?: boolean;
  /** It reads documents as text (Summarize, Translate): of documents, it
   *  takes only those it can read. */
  readsText?: boolean;
  /** The files it takes, by extension: of its kinds, only these, and a
   *  file of another kind named as one of these (Convert Spreadsheet
   *  takes sheets of the documents, and JSON). */
  extensions?: readonly string[];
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
 * Whether a tool that reads documents as text can read every document of
 * these files, by their names (`names`, in the order of `kinds`): a sheet,
 * slides or a book is a document it can't read. One whose name isn't
 * given can't be told to be readable, so it isn't.
 */
export const readsDocuments = (
  kinds: readonly FileKind[],
  names: readonly string[],
): boolean =>
  kinds.every(
    (kind, at) =>
      kind !== 'document' ||
      (names[at] !== undefined && documentKindOf(names[at]) !== null),
  );

/**
 * Whether every one of these files (`names`, in the order of `kinds`) has
 * one of `extensions`. One whose name isn't given can't be told to, so it
 * hasn't.
 */
export const takesExtensions = (
  kinds: readonly FileKind[],
  names: readonly string[],
  extensions: readonly string[],
): boolean =>
  kinds.every((_, at) => {
    const ext = /\.([^./]+)$/.exec(names[at] ?? '')?.[1]?.toLowerCase();
    return ext !== undefined && extensions.includes(ext);
  });

/**
 * The tools that take all these files at once, by their kinds; those used
 * most for that kind first (`used`: tool id → its entry), then by name. A
 * tool waiting for a program that isn't turned on is left out, as is one
 * for one file at a time when there are several. With the files' `names`
 * (in the order of `kinds`), a tool that reads documents as text is left
 * out for a document it can't read, and one that takes only some
 * extensions for a file of another. Without `names`, a tool that lists
 * `extensions` is always left out: it can't be told whether the files are
 * ones it takes, and a .docx offered Convert Spreadsheet would only fail.
 */
export function toolsForKinds(
  kinds: readonly FileKind[],
  tools: Iterable<ToolInfo>,
  enabledExternal: readonly ExternalToolId[],
  used: FrecencyTable,
  now: number,
  names?: readonly string[],
): ToolInfo[] {
  const value = ({ id }: ToolInfo) =>
    used[id] ? valueAt(used[id], now, FRECENCY_HALF_LIFE) : 0;
  return [...tools]
    .filter(
      ({ accepts, oneFile, enabledBy, extensions }) =>
        (accepts.includes('file') ||
          kinds.every((kind) => accepts.includes(kind)) ||
          // A file named as one it takes, whatever its kind (JSON, to
          // Convert Spreadsheet, which is listed with documents).
          (extensions !== undefined &&
            names !== undefined &&
            takesExtensions(kinds, names, extensions))) &&
        !(oneFile && kinds.length > 1) &&
        (!enabledBy || enabledExternal.includes(enabledBy)),
    )
    .filter(
      ({ readsText }) => !readsText || !names || readsDocuments(kinds, names),
    )
    .filter(
      ({ extensions }) =>
        !extensions ||
        (names !== undefined && takesExtensions(kinds, names, extensions)),
    )
    .sort((a, b) => value(b) - value(a) || a.name.localeCompare(b.name));
}
