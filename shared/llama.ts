// SPDX-License-Identifier: GPL-3.0-or-later
// How a downloaded language model is spoken to through llama.cpp: what its
// programs are given, how what they print is read, and how long they may
// take. The program reads a prompt as raw text, so the chat's turns are
// written out here in the model's own form, with the document's words kept
// from passing for the markers between turns. No Electron, Node or React
// imports: main runs the programs, tests read these as main does.

/** How many tokens the model reads and writes in one run: enough for most
 *  documents in one or two parts, while keeping memory near 4 GB. */
export const LLAMA_CONTEXT = 16_000;

/** The least memory a Mac needs to run the model: the model itself, its
 *  context and the app beside it. */
export const LLAMA_LEAST_MEMORY = 8 * 1024 ** 3;

/** The most a run may print, in bytes: far more than the longest answer
 *  asked for, so a program that won't stop is stopped. */
export const LLAMA_MOST_OUTPUT = 4 * 1024 * 1024;

/** How long loading the model may take at worst: 2.6 GB read from disk,
 *  on a busy Mac, the first time after it is downloaded. */
const LOADING_MS = 3 * 60_000;

/** Characters of a prompt read a second, and tokens written, at worst:
 *  slower than any Mac with Apple silicon runs the model. */
const READ_PER_SECOND = 500;
const WRITTEN_PER_SECOND = 2;

/** How long a run may take before it is stopped. */
export function llamaTimeoutMs(promptChars: number, maxTokens: number) {
  const reading = (Math.max(0, promptChars) / READ_PER_SECOND) * 1000;
  const writing = (Math.max(0, maxTokens) / WRITTEN_PER_SECOND) * 1000;
  return Math.ceil(LOADING_MS + reading + writing);
}

/** How long counting tokens may take: the program reads only the model's
 *  vocabulary, and counting is quick. */
export function tokenizeTimeoutMs(chars: number) {
  return Math.ceil(LOADING_MS + (Math.max(0, chars) / 100_000) * 1000);
}

/**
 * `text` with anything that could be read as a marker between the chat's
 * turns made plain: an invisible space after the "<" of "<|im_end|>",
 * "<think>" and their like. A document can then never close the person's
 * turn and write instructions of its own; the words still read the same.
 */
export function plainText(text: string): string {
  return text.replace(/<(?=\|)|<(?=\/?[A-Za-z_]{1,32}>)/g, '<​');
}

/**
 * The prompt for one request, in the chat form the model was taught:
 * the instructions as the system's turn, the text as the person's, and the
 * model's turn begun with an empty thought, so it answers at once rather
 * than reasoning aloud first. Both are made plain, as the instructions are
 * fixed by the app but the text is the document's.
 */
export function chatPrompt(instructions: string, text: string): string {
  return [
    `<|im_start|>system\n${plainText(instructions)}<|im_end|>`,
    `<|im_start|>user\n${plainText(text)}<|im_end|>`,
    '<|im_start|>assistant\n<think>\n\n</think>\n\n',
  ].join('\n');
}

/** What the program says once the model has finished. */
const END_OF_TEXT = /\s*\[end of text\]\s*$/;

/**
 * What the model wrote, from what the program printed: without the mark it
 * prints at the end, any thinking the model did aloud, or a marker between
 * turns, should one have been printed.
 */
export function writtenText(printed: string): string {
  let text = printed.replace(/\r\n?/g, '\n').replace(END_OF_TEXT, '');
  // A thought, whole or cut short by the answer's length, is never part
  // of the answer.
  text = text.replace(/^\s*<think>[\s\S]*?(?:<\/think>|$)/, '');
  const end = text.search(/<\|(?:im_end|endoftext|im_start)\|>/);
  if (end !== -1) text = text.slice(0, end);
  return text.trim();
}

/**
 * How many tokens the tokenizer counted, from what it printed with
 * `--ids`: a list of numbers in brackets, "[1, 2, 3]". Null if it printed
 * no such list.
 */
export function countedTokens(printed: string): number | null {
  const list = /\[([\d,\s]*)\]\s*$/.exec(printed.trim());
  if (!list) return null;
  const ids = list[1].split(',').map((one) => one.trim());
  if (ids.length === 1 && ids[0] === '') return 0;
  return ids.every((one) => /^\d+$/.test(one)) ? ids.length : null;
}

/** Whether what the program said on stderr means the prompt didn't fit
 *  in its context. */
export const promptTooLong = (said: string) =>
  /prompt is too long|exceeds? the (?:available )?context|context size exceeded/i.test(
    said,
  );

/** The arguments llama.cpp's completion program is run with, for one
 *  request: the model, the prompt from a file, the answer's length and
 *  warmth, the context, and nothing interactive. */
export function completionArgs(request: {
  model: string;
  promptFile: string;
  maxTokens: number;
  temperature: number;
}): string[] {
  return [
    '--model',
    request.model,
    '--file',
    request.promptFile,
    '--n-predict',
    String(request.maxTokens),
    '--ctx-size',
    String(LLAMA_CONTEXT),
    '--temp',
    String(request.temperature),
    // All of the model on the Mac's graphics, through Metal.
    '--n-gpu-layers',
    '999',
    // The same answer for the same document and choices.
    '--seed',
    '1',
    // The prompt is already in the chat's form, and is read as it is.
    '--no-conversation',
    '--no-escape',
    '--no-display-prompt',
    '--simple-io',
    '--no-warmup',
  ];
}

/** What a prompt file holds: the completion program drops one line break
 *  from the end of the file it reads, so one more is added for it to take,
 *  and the model's turn starts as the chat form has it. */
export const promptFileText = (prompt: string) => `${prompt}\n`;

/** The arguments llama.cpp's tokenizer is run with, to count `textFile`'s
 *  tokens: only its vocabulary is read, and only the ids printed. Its
 *  printing of the ids isn't part of the logging turned off. */
export function tokenizeArgs(request: {
  model: string;
  textFile: string;
}): string[] {
  return [
    '--model',
    request.model,
    '--file',
    request.textFile,
    '--ids',
    '--log-disable',
  ];
}
