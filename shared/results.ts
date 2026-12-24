// Getting what a run or a download made out of the app: copied, dragged to
// another app, or moved to the Trash. Pages name it by the job's id, never by
// path. No Electron, Node or React imports, so every side loads it.

/** A result: a tool's run, or a download; with `index`, only that one of
 *  the files a run made. */
export interface ResultRef {
  source: 'tool' | 'download';
  id: string;
  index?: number;
}

export const RESULTS_IPC = {
  copy: 'results:copy',
  drag: 'results:drag',
  trash: 'results:trash',
} as const;

/** The API the preload exposes as `window.results`. */
export interface ResultsApi {
  /** Copies its files, to paste in another app. */
  copy(result: ResultRef): Promise<void>;
  /** Drags them out; called as a drag begins. */
  drag(result: ResultRef): Promise<void>;
  /** Moves them to the Trash, once the person says so; whether they did. */
  trash(result: ResultRef): Promise<boolean>;
}

/** A result named by a page, which is untrusted. */
export function checkResult(value: unknown): ResultRef {
  const { source, id, index } = (value ?? {}) as Record<string, unknown>;
  if (
    (source !== 'tool' && source !== 'download') ||
    typeof id !== 'string' ||
    !/^[0-9a-f-]{36}$/i.test(id) ||
    (index !== undefined &&
      !(Number.isSafeInteger(index) && (index as number) >= 0))
  ) {
    throw new Error('Not a result');
  }
  return {
    source,
    id,
    ...(index !== undefined && { index: index as number }),
  };
}

/** Of the files a result has, those `index` names: that one, or all. */
export const resultFiles = (files: readonly string[], index?: number) =>
  index === undefined ? [...files] : files.slice(index, index + 1);

/** What became of the files asked to go to the Trash. */
export interface Trashed {
  moved: number;
  /** Left, as they aren't as Offlane saved them: edited since, or another
   *  file under the same name. */
  changed: number;
  /** Left, as nothing tells whether they are the ones Offlane saved. */
  unknown: number;
}

/** Said when none of a result's files is there. */
export const RESULT_GONE = 'The file is no longer where it was saved.';

/**
 * What is said of files left where they are when they were to go to the
 * Trash, and of those that went with them; null if none was left.
 */
export function leftNote({ moved, changed, unknown }: Trashed): string | null {
  if (changed + unknown === 0) return null;
  if (moved === 0 && changed + unknown === 1) {
    return changed === 1
      ? 'This file has changed since Offlane saved it, so it was left where it is.'
      : 'Offlane can’t tell whether this is the file it saved, so it was left where it is. You can move it to the Trash in Finder.';
  }
  const count = (files: number) => files.toLocaleString('en-GB');
  const asIs = (files: number) => (files === 1 ? 'it is' : 'they are');
  return [
    moved > 0 && `${count(moved)} moved to the Trash.`,
    changed > 0 &&
      `${count(changed)} changed since, so left as ${asIs(changed)}.`,
    unknown > 0 &&
      `${count(unknown)} can’t be told from your own files, so left as ${asIs(unknown)}. You can move ${unknown === 1 ? 'it' : 'them'} to the Trash in Finder.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** What is asked before they go to the Trash. */
export const trashQuestion = (names: readonly string[]) =>
  names.length === 1
    ? `Move “${names[0]}” to the Trash?`
    : `Move ${names.length} files to the Trash?`;
