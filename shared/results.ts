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

/** What is asked before they go to the Trash. */
export const trashQuestion = (names: readonly string[]) =>
  names.length === 1
    ? `Move “${names[0]}” to the Trash?`
    : `Move ${names.length} files to the Trash?`;
