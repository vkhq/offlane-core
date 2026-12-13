// SPDX-License-Identifier: GPL-3.0-or-later
// Tidy the Clipboard, and Encode and Decode: "pretty json", "sort lines",
// "remove duplicates", "count words", "base64", "url decode". All of these
// are already in Reshape Text, so a phrase only opens it, on the text
// selected or else copied, with the one asked for first. Nothing is read
// until its row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { RESHAPES, type ReshapeId } from '../../../shared/text/reshape';
import { card } from './card';
import type { PhraseFeature } from './phrases';

/** The reshape each phrase asks for. */
const ASKED: Readonly<Record<string, ReshapeId>> = {
  'pretty json': 'json-tidy',
  'prettify json': 'json-tidy',
  'tidy json': 'json-tidy',
  'format json': 'json-tidy',
  'json pretty': 'json-tidy',
  'minify json': 'json-compact',
  'compact json': 'json-compact',
  'sort lines': 'sort-lines',
  'sort the lines': 'sort-lines',
  'remove duplicates': 'unique-lines',
  'remove duplicate lines': 'unique-lines',
  'remove repeated lines': 'unique-lines',
  'unique lines': 'unique-lines',
  'count words': 'count-words',
  'word count': 'count-words',
  'count characters': 'count-words',
  'character count': 'count-words',
  base64: 'base64-encode',
  'base64 encode': 'base64-encode',
  'encode base64': 'base64-encode',
  'base64 decode': 'base64-decode',
  'decode base64': 'base64-decode',
  'base64 -d': 'base64-decode',
  'url encode': 'url-encode',
  urlencode: 'url-encode',
  'encode url': 'url-encode',
  'url decode': 'url-decode',
  urldecode: 'url-decode',
  'decode url': 'url-decode',
  'remove blank lines': 'remove-blank-lines',
  'join lines': 'join-lines',
};

export const RESHAPE = card({
  id: 'reshape',
  title: 'Reshape Text',
  phrases: [...Object.keys(ASKED), 'tidy the clipboard', 'tidy clipboard'],
  screen: 'list',
});

/** The reshape a phrase asks for, if it names one. */
export const reshapeAsked = (phrase: string): ReshapeId | undefined =>
  Object.hasOwn(ASKED, phrase) ? ASKED[phrase] : undefined;

export const reshapeFeature = (
  open: (first?: ReshapeId) => Promise<RunResult>,
): PhraseFeature => ({
  rows: ({ phrase }) => {
    const asked = reshapeAsked(phrase);
    const title = RESHAPES.find(({ id }) => id === asked)?.title;
    return [
      {
        id: phraseItemId(RESHAPE.id, 'open'),
        source: 'phrase',
        title: title ?? 'Reshape Text',
        subtitle: 'What you selected, or else copied',
        ...(title && { enter: title }),
        actions: ['run'],
      },
    ];
  },
  run: (_run, { phrase }) => open(reshapeAsked(phrase)),
});
