// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFile } from 'node:fs/promises';

import { engineDefinition } from '../../../shared/engines';
import {
  type PartAnswer,
  PART_GAP,
  RoundsError,
  estimateTokens,
  paragraphsOf,
  summarizeInRounds,
  textBudget,
  tokensPerChar,
} from '../../../shared/text/chunks';
import {
  DocumentError,
  HelperError,
  defineHandler,
  readDocument,
  runEngine,
} from '../../backend';
import {
  FINAL_ANSWER_TOKENS,
  PART_ANSWER_TOKENS,
  TEMPERATURE,
  answerTokens,
  instructionsFor,
  lengthOf,
  styleOf,
  tidySummary,
} from './instructions';
import { options } from './options';
import {
  DECLINED,
  NO_WORDS,
  TOO_LONG,
  declinedNote,
  summarizeProblem,
} from './problems';

/** The part of the bar reading the document fills, in percent: a long
 *  PDF takes a while. */
const READ = 5;

/** How many tokens a model reads and writes in one request, for an engine
 *  that doesn't say: the smallest any has. */
const DEFAULT_WINDOW = 4096;

/** How much of the document is counted in tokens, to know how many
 *  tokens a character is: enough to stand for the whole, and quick. */
const SAMPLE_CHARS = 100_000;

/** Tokens a character of the instructions is taken to be: they are
 *  English, which no tokenizer cuts finer than this. */
const INSTRUCTION_PER_CHAR = 1 / 3;

/** The fewest tokens of text a request is sent: a smaller budget would be
 *  an engine too small to summarize with. */
const LEAST_BUDGET = 256;

/** `text` cut to at most `most` characters, never between the two halves
 *  of one character. */
function sampleOf(text: string, most: number): string {
  if (text.length <= most) return text;
  const code = text.charCodeAt(most - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? most - 1 : most);
}

/**
 * Summarizes a document, on the engine chosen (macOS's own on-device model,
 * or Qwen3.5 4B downloaded), and saves the summary beside it as a new
 * Markdown file. Short documents take one request; long ones are
 * summarized in parts and the summaries summarized, as the model reads
 * only so much at once (Qwen far more than macOS's). A part
 * the model declines is left out and said in the note. What the model is
 * told is fixed here, by Length and Style, never sent by the page.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values, signal } = context;
    const engine = values.engine;
    const length = lengthOf(values.length);
    const style = styleOf(values.style);

    const engineSaid = (error: unknown) =>
      error instanceof HelperError && !signal.aborted
        ? new Error(summarizeProblem(error.code))
        : error;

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

    const paragraphs = paragraphsOf(document.text, document.kind);
    if (paragraphs.length === 0) throw new Error(NO_WORDS);

    // How many tokens a character of this document is, from a count of
    // its start: one request, where counting each part would be hundreds.
    const sample = sampleOf(paragraphs.join(PART_GAP), SAMPLE_CHARS);
    let counted;
    try {
      counted = await runEngine(
        'model',
        engine,
        { command: 'count-tokens', input: { text: sample } },
        { signal },
      );
    } catch (error) {
      throw engineSaid(error);
    }
    if (signal.aborted) return;
    const perChar = tokensPerChar(counted.tokens, sample.length);

    // What each kind of request may carry, once the longest of its
    // instructions and answer are in.
    const window = engineDefinition('model', engine)?.window ?? DEFAULT_WINDOW;
    const told = (final: boolean) =>
      estimateTokens(
        instructionsFor(length, style, { final, notes: true }),
        INSTRUCTION_PER_CHAR,
      );
    const finalBudget = Math.max(
      LEAST_BUDGET,
      textBudget(window, told(true), FINAL_ANSWER_TOKENS[length]),
    );
    const partBudget = Math.max(
      LEAST_BUDGET,
      textBudget(window, told(false), PART_ANSWER_TOKENS),
    );

    const summarize = async (
      text: string,
      kind: { final: boolean; notes: boolean },
    ): Promise<PartAnswer> => {
      if (signal.aborted) throw new Error('Cancelled.');
      try {
        const { text: written } = await runEngine(
          'model',
          engine,
          {
            command: 'generate',
            input: {
              instructions: instructionsFor(length, style, kind),
              prompt: text,
              maxTokens: answerTokens(length, kind.final),
              temperature: TEMPERATURE,
            },
          },
          { signal },
        );
        return { text: written };
      } catch (error) {
        if (error instanceof HelperError && !signal.aborted) {
          if (error.code === 'refused-by-model') return 'declined';
          if (error.code === 'too-long') return 'too-long';
        }
        throw engineSaid(error);
      }
    };

    // Requests can be added as parts turn out too long, so the bar holds
    // where it is rather than going back.
    let shown = READ;
    let summary;
    try {
      summary = await summarizeInRounds(paragraphs, {
        perChar,
        finalBudget,
        partBudget,
        partAnswer: PART_ANSWER_TOKENS,
        summarize,
        progress: (done, total) => {
          shown = Math.max(shown, READ + (done / total) * (100 - READ));
          context.progress(shown);
        },
      });
    } catch (error) {
      if (error instanceof RoundsError) {
        throw new Error(
          error.code === 'too-long' ? TOO_LONG : summarizeProblem('failed'),
        );
      }
      throw error;
    }
    if (signal.aborted) return;
    const text = summary ? tidySummary(summary.text, style) : '';
    if (!summary || !text) throw new Error(DECLINED);

    const notes = [
      document.note,
      declinedNote(summary.declined, summary.parts),
    ].filter((note): note is string => Boolean(note));
    if (notes.length > 0) context.note(notes.join(' '));
    const out = context.outputPath('-summary', 'md');
    // A new file only: never one that is there.
    await writeFile(out, text, { flag: 'wx' });
  },
});
