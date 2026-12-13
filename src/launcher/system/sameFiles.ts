// SPDX-License-Identifier: GPL-3.0-or-later
// Are These the Same: compares two files held in the launcher, or one held
// and one chosen, or two chosen. Nothing is read until its row is run; then
// a page says it is comparing, and whether they are the same, and for two
// texts, which lines differ.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  diffCounts,
  diffLines,
  diffText,
  MAX_TEXT_BYTES,
  textOf,
} from '../../../shared/system/sameFiles';
import type { Views } from '../views';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { type PageRead, readPage, sentence } from './readList';

export const SAME_FILES = card({
  id: 'same-files',
  title: 'Are These the Same?',
  phrases: [
    'are these the same',
    'are these the same?',
    'are they the same',
    'are these files the same',
    'are these two files the same',
    'same file',
    'same files',
    'compare files',
    'compare two files',
    'compare these files',
    'diff',
    'diff files',
    'cmp',
    'what is different',
    "what's different",
  ],
  program: { file: '/usr/bin/cmp', args: [] },
  screen: 'list',
});

const COMPARE_ROW = phraseItemId(SAME_FILES.id, 'compare');

export interface SameFilesDeps {
  /** The files held in the launcher, by path. */
  held: () => readonly string[];
  /** Asks for a file; null if none was chosen. */
  choose: () => Promise<string | null>;
  /** Whether two files hold the same bytes. */
  same: (first: string, second: string) => Promise<boolean>;
  /** A file's bytes, where it is small enough to be read as text. */
  bytes: (file: string, max: number) => Promise<Uint8Array | null>;
  views: Pick<Views, 'push' | 'patch'>;
  /** Told of each page as it is shown or dropped, for tests. */
  shown?: (done: Promise<void>) => void;
}

const nameOf = (path: string) =>
  path.replace(/\/+$/, '').split('/').at(-1) || 'The file';

/** What the row says, for the files held now. */
function titleOf(held: readonly string[]): string {
  if (held.length >= 2) {
    const [a, b] = [nameOf(held[0]), nameOf(held[1])];
    return a === b
      ? `Are the Two ${a} the Same?`
      : `Are ${a} and ${b} the Same?`;
  }
  if (held.length === 1) return `Compare ${nameOf(held[0])} with…`;
  return 'Compare Two Files…';
}

export const sameFilesFeature = (deps: SameFilesDeps): PhraseFeature => {
  const compare = async (first: string, second: string): Promise<PageRead> => {
    if (await deps.same(first, second)) {
      return {
        title: 'They’re the Same',
        ...sentence(
          `${nameOf(first)} and ${nameOf(second)} hold exactly the same bytes.`,
        ),
      };
    }
    const [a, b] = await Promise.all([
      deps.bytes(first, MAX_TEXT_BYTES),
      deps.bytes(second, MAX_TEXT_BYTES),
    ]);
    const texts = a && b ? [textOf(a), textOf(b)] : [null, null];
    const lines =
      texts[0] !== null && texts[1] !== null
        ? diffLines(texts[0], texts[1])
        : null;
    if (!lines) {
      return {
        title: 'They Differ',
        ...sentence(`${nameOf(first)} and ${nameOf(second)} aren’t the same.`),
      };
    }
    const counts = diffCounts(lines);
    if (counts.first + counts.second === 0) {
      return {
        title: 'They Differ',
        ...sentence(
          'They have the same lines, but differ in how the lines end or in their spaces.',
        ),
      };
    }
    return {
      title: 'They Differ',
      markdown: '',
      text: diffText(lines),
      metadata: [
        { label: `Only in ${nameOf(first)} (−)`, value: String(counts.first) },
        {
          label: `Only in ${nameOf(second)} (+)`,
          value: String(counts.second),
        },
      ],
    };
  };

  return {
    rows: () => [
      {
        id: COMPARE_ROW,
        source: 'phrase',
        title: titleOf(deps.held()),
        subtitle: 'Whether they’re the same, and what differs in text',
        command: 'cmp',
        enter: deps.held().length >= 2 ? 'Compare' : 'Choose a File',
        actions: ['run'],
      } satisfies LauncherItem,
    ],
    run: async (): Promise<RunResult> => {
      const files = deps.held().slice(0, 2);
      while (files.length < 2) {
        const chosen = await deps.choose();
        if (chosen === null) return { kind: 'done', hide: false };
        files.push(chosen);
      }
      const [first, second] = files;
      return readPage(
        deps.views,
        {
          title: titleOf(files),
          reading: 'Comparing…',
          failed: 'They couldn’t both be read.',
        },
        () => compare(first, second),
        deps.shown,
      );
    },
  };
};
