// SPDX-License-Identifier: GPL-3.0-or-later
// Search File Contents: a view that finds files by the words inside them,
// through Spotlight's index, so no file is opened or read here. What is
// found is shown a page at a time, those changed last first, and each row is
// a file's row like any other: it is acted on by its id, which main looks
// up. No Electron import, so unit tests can load it.
import { homedir } from 'node:os';

import {
  contentArgs,
  contentWords,
  type FileFilters,
  isFilterKind,
  KIND_OPTIONS,
  keepsFile,
  newestFirst,
  pagesOf,
  parseFileFilters,
} from '../../../shared/launcher/fileFilters';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import type { Views } from '../views';
import {
  type FileSearch,
  type FileSearchOptions,
  fileItem,
  type FoundFile,
  ignoreOf,
  isListed,
  parseRecord,
  placeOf,
  readFound,
} from './files';

/** How many files a page holds. */
export const CONTENTS_PAGE = 50;
/** Looking inside files takes Spotlight longer than names do. */
const TIMEOUT_MS = 10_000;
/** How long typing must pause before a search starts. */
const DEBOUNCE_MS = 200;

/** The row under a page that isn't the last: ↵ shows the next. */
export const MORE_CONTENTS_ID = 'command:more-file-contents';

const moreRow = (left: number): LauncherItem => ({
  id: MORE_CONTENTS_ID,
  source: 'command',
  title: 'Show More Results',
  subtitle: `${left} more`,
  actions: ['run'],
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface FileContentsDeps {
  views: Pick<Views, 'push' | 'patch'>;
  /** The file search, which knows the files handed out this show. */
  files: Pick<FileSearch, 'admit'>;
  /** How files are found: `spawn` stands in for mdfind. */
  options?: FileSearchOptions;
}

export class FileContents {
  private running: AbortController | null = null;
  /** The view open now, with what its last search found. */
  private shown: { viewId: string; found: FoundFile[]; pages: number } | null =
    null;

  constructor(private readonly deps: FileContentsDeps) {}

  /** The view, for its command: empty until something is typed. */
  open(): RunResult {
    this.cancel();
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: 'Search File Contents',
        searchPlaceholder: 'Words Inside Files…',
        search: 'main',
        filter: { label: 'Kind', options: KIND_OPTIONS, value: 'all' },
        sections: [],
      },
      (query, filter) => this.search(pushed.viewId, query, filter),
    );
    this.shown = { viewId: pushed.viewId, found: [], pages: 1 };
    return pushed;
  }

  /** The first page of the files holding what is typed. The view's choice
   *  of kind narrows it, unless a kind is typed too. */
  private async search(
    viewId: string,
    query: string,
    filter?: string,
  ): Promise<ViewSection[]> {
    this.cancel();
    const running = new AbortController();
    this.running = running;
    const { signal } = running;
    const { options = {} } = this.deps;
    const { home = homedir(), now = Date.now } = options;
    const { text, filters: typed } = parseFileFilters(query, home);
    const filters: FileFilters = {
      ...(isFilterKind(filter) && { kind: filter }),
      ...typed,
    };
    const words = contentWords(text);
    const found: FoundFile[] = [];
    if (words) {
      await wait(options.debounceMs ?? DEBOUNCE_MS);
      const keeps = await ignoreOf(options);
      // A newer search has begun: this one's answer is of no use.
      if (signal.aborted) return [];
      // Home, or the folder a filter asks for, which may be in ~/Library.
      const place = placeOf({ dir: home, library: false }, home, filters);
      found.push(
        ...newestFirst(
          await readFound(
            contentArgs(words, place.dir, filters),
            signal,
            parseRecord,
            (file) =>
              isListed(file.path, home, place.library) &&
              keepsFile(file, filters, now()) &&
              keeps(file),
            { spawn: options.spawn, timeoutMs: TIMEOUT_MS },
          ),
        ),
      );
      if (signal.aborted) return [];
    }
    this.shown = { viewId, found, pages: 1 };
    return this.sections();
  }

  /** The pages shown so far, and a row for the next where there is one. */
  private sections(): ViewSection[] {
    if (!this.shown) return [];
    const { home = homedir() } = this.deps.options ?? {};
    const { found, pages } = this.shown;
    const { shown, more } = pagesOf(found, pages, CONTENTS_PAGE);
    const items = shown
      .filter((file) => this.deps.files.admit(file))
      .map((file) => fileItem(file, home));
    return [
      { title: 'Results', items },
      ...(more ? [{ items: [moreRow(found.length - shown.length)] }] : []),
    ];
  }

  /** Shows the next page, for the row under the last one. */
  more(): RunResult {
    if (this.shown) {
      this.shown.pages += 1;
      this.deps.views.patch(this.shown.viewId, {
        op: 'set-items',
        payload: this.sections(),
      });
    }
    return { kind: 'done', hide: false };
  }

  /** Stops the search under way. */
  cancel(): void {
    this.running?.abort();
    this.running = null;
  }

  /** Stops, and forgets what was found: the panel has hidden. */
  clear(): void {
    this.cancel();
    this.shown = null;
  }
}
