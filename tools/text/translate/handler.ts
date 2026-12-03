// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFile } from 'node:fs/promises';

import { MACOS, engineDefinition } from '../../../shared/engines';
import {
  type TranslatedKind,
  batchesOf,
  translateDocument,
} from '../../../shared/text/translateJoin';
import {
  DocumentError,
  EngineError,
  HelperError,
  defineHandler,
  readDocument,
  runEngine,
} from '../../backend';
import { options } from './options';
import {
  LAYOUT_NOTE,
  NO_WORDS,
  alreadyIn,
  baseLanguage,
  pairProblem,
  sameLanguage,
  translateProblem,
} from './problems';

/** The part of the bar reading the document fills, in percent: a long
 *  PDF takes a while. */
const READ = 5;

/** The extension a translation is saved with, by the kind of text it is:
 *  Markdown and subtitles keep theirs; everything else is plain text. */
const extensions: Record<TranslatedKind, string> = {
  plain: 'txt',
  markdown: 'md',
  srt: 'srt',
  vtt: 'vtt',
};

/** The kinds of document whose own extension is kept: what they are
 *  written in is what the translation is written in. */
const keptAsIs = /\.(?:txt|text|md|markdown|srt|vtt)$/i;

/**
 * Translates a document into the language under To, on the engine chosen
 * (macOS's own Translation, or Mozilla's models where downloaded), and
 * saves it beside as a new file named with the language's code. Only the
 * words are translated: a Markdown file keeps its markup, code and links'
 * targets, a subtitle file its times. Word, RTF, HTML, OpenDocument and
 * PDF files are saved as plain text, which is said. A pair of languages
 * not on this Mac stops it before any work, saying where its engine adds
 * them.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values, signal } = context;
    const to = values.to;
    if (!to) throw new Error('Choose a language under To first.');
    // Empty for Detect Language: the engine says what it found.
    const chosen = values.from || null;
    if (chosen && chosen === to) throw new Error(sameLanguage(to));
    const engine = values.engine;
    // A downloaded engine's name, for its own words; null for macOS's.
    const downloaded =
      engine === MACOS
        ? null
        : (engineDefinition('translation', engine)?.name ?? null);

    const engineSaid = (error: unknown, from: string | null) => {
      if (error instanceof HelperError && !signal.aborted) {
        return new Error(translateProblem(error.code, from, to, downloaded));
      }
      return error;
    };

    // Asked first, so a pair still to be added costs nothing.
    if (chosen) {
      let status;
      try {
        ({ status } = await runEngine(
          'translation',
          engine,
          {
            command: 'translation-language',
            input: { from: chosen, to, install: false },
          },
          { signal },
        ));
      } catch (error) {
        if (error instanceof EngineError) throw error;
        throw engineSaid(error, chosen);
      }
      const missing = pairProblem(chosen, to, status, downloaded);
      if (missing) throw new Error(missing);
    }

    context.progress(0);
    let document;
    try {
      document = await readDocument(input, {
        signal,
        progress: (fraction) => context.progress(fraction * READ),
      });
    } catch (error) {
      if (error instanceof DocumentError) throw new Error(error.message);
      throw error;
    }
    if (signal.aborted) return;

    // The language the text is in: chosen, or found in the first batch
    // and kept for the rest, so the whole document is read as one.
    let from = chosen;
    // Parts sent again (see translateDocument) add to the work after the
    // bar has filled, so it holds where it is rather than going back.
    let total = 0;
    let done = 0;
    let shown = READ;
    const translate = async (texts: string[]) => {
      total += texts.reduce((sum, text) => sum + text.length, 0);
      const translated: string[] = [];
      for (const [start, end] of batchesOf(texts)) {
        if (signal.aborted) throw new Error('Cancelled.');
        const batch = texts.slice(start, end);
        let result;
        try {
          result = await runEngine(
            'translation',
            engine,
            { command: 'translate', input: { from, to, texts: batch } },
            { signal },
          );
        } catch (error) {
          throw engineSaid(error, from);
        }
        if (!from) {
          from = result.from;
          if (baseLanguage(from) === baseLanguage(to)) {
            throw new Error(alreadyIn(to));
          }
        }
        translated.push(...result.texts);
        done += batch.reduce((sum, text) => sum + text.length, 0);
        shown = Math.max(shown, READ + (done / total) * (100 - READ));
        context.progress(shown);
      }
      return translated;
    };

    const text = await translateDocument(
      document.text,
      document.kind,
      translate,
    );
    if (signal.aborted) return;
    if (text === null) throw new Error(NO_WORDS);

    const notes = [
      ...(keptAsIs.test(input) ? [] : [LAYOUT_NOTE]),
      ...(document.note ? [document.note] : []),
    ];
    if (notes.length > 0) context.note(notes.join(' '));
    const out = context.outputPath(`-${to}`, extensions[document.kind]);
    // A new file only: never one that is there.
    await writeFile(out, text, { flag: 'wx' });
  },
});
