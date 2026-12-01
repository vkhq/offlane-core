// A tool picked first, then its file: ⇥ on "Compress Video" asks which
// file, and lists only those it takes. What is listed, and what ↵ and ⌘↵
// then do once the file is held, as decisions apart from the page. No
// Electron, Node or React imports, so main, the page and the unit tests
// load it.
import type { FileKind } from '../fileKinds';
import { heldChoiceOf, type HeldRow, type HeldState, heldToolOf } from './held';
import type { LauncherItem } from './types';

/** Every kind of file there is. */
const FILE_KINDS: readonly FileKind[] = [
  'video',
  'audio',
  'image',
  'pdf',
  'file',
];

/** A tool picked first: the search it was found by comes back with Esc. */
export interface ToolFirst {
  /** Its row, as it was found. */
  item: LauncherItem;
  toolId: string;
  /** The kinds of file it takes. */
  kinds: readonly FileKind[];
  /** What was typed to find it. */
  before: string;
}

/**
 * The kinds of file a search is for, from the page, which is untrusted:
 * none (every kind), or a few known kinds, each once. Anything else is
 * refused.
 */
export function checkKinds(value: unknown): FileKind[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > FILE_KINDS.length ||
    new Set(value).size !== value.length ||
    !value.every((kind) => (FILE_KINDS as readonly unknown[]).includes(kind))
  ) {
    throw new Error('Not kinds of file');
  }
  return value as FileKind[];
}

/** Whether a row found is a file a tool takes: never a folder, and of one
 *  of its kinds. */
export const fitsTool = (
  item: Pick<LauncherItem, 'source' | 'kind' | 'folder'>,
  kinds: readonly FileKind[],
) =>
  (item.source === 'file' || item.source === 'output') &&
  !item.folder &&
  item.kind !== undefined &&
  kinds.includes(item.kind);

/** What comes of ↵ (`do`) or ⌘↵ (`adjust`) on the file, once it is held:
 *  its tool's own row done or opened to adjust, or, for a tool of choices,
 *  those choices listed to pick from, as nothing was said of which. */
export type ToolFirstStep =
  | { step: 'do' | 'adjust'; row: HeldRow }
  | { step: 'choose'; query: string }
  | { step: 'refused' };

/**
 * What ↵ or ⌘↵ does with the file picked for a tool, from the rows main
 * offers for it now that it is held: its tool's own row, never one of the
 * tool's choices the person didn't name. ↵ runs a tool that runs as it is,
 * and opens one that must be seen; for one of choices it lists them. ⌘↵
 * opens the tool to adjust.
 */
export function toolFirstStep(
  state: HeldState | null,
  toolId: string,
  title: string,
  adjust: boolean,
): ToolFirstStep {
  const rows = (state?.rows ?? []).filter((row) => row.toolId === toolId);
  const own = rows.find((row) => !row.choice);
  if (!own) return { step: 'refused' };
  if (adjust) return { step: 'adjust', row: own };
  const choices = rows.filter((row) => row.choice);
  if (own.does !== 'run' && choices.length > 0) {
    return { step: 'choose', query: title };
  }
  return { step: 'do', row: own };
}

/** Of the rows listed to choose from for a tool, the one selected to begin
 *  with: its first choice that can be done, or -1 for none. What is learnt
 *  of the file may dim one, which then gives way to the next. */
export const firstChoice = (items: readonly LauncherItem[], toolId: string) =>
  items.findIndex(
    ({ id, dimmed }) =>
      !dimmed && heldToolOf(id) === toolId && heldChoiceOf(id) !== null,
  );

/** The verb ↵ shows in the footer for a file, with a tool picked first:
 *  its action ("Compress"), or what will be done. */
export function toolFirstVerb(action: string | undefined, choices: boolean) {
  if (choices) return 'Choose';
  return action ?? 'Open';
}
