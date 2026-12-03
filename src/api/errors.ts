// Turns whatever a method threw into an error a client may see. A message is
// read from the error alone, never its stack, and any path in it under the
// person's home or temporary folder is cut down to the file's name, so a
// failure can't tell a caller where things are kept or who the person is.
import os from 'node:os';

import {
  type CoreError,
  errorCodes,
  errorData,
} from '../../shared/core/errors';
import { ProbeError } from '../engine/probe';
import { ToolkitMissingError } from '../toolkits/store';

/** The longest message a caller gets; longer ones are cut. */
const maxMessage = 500;

const fallback = 'Something went wrong.';

/** Quotes a path may sit between, each with the one that closes it. */
const quotes: Record<string, string> = {
  "'": "'",
  '"': '"',
  '“': '”',
  '‘': '’',
  '`': '`',
};

/** Where an unquoted path ends. */
const pathEnd = /[\s'"“”‘’`,;)\]>]/;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The folders whose paths are hidden: the home and temporary folders as
 *  given, as macOS also names them under /private, any user's home and any
 *  other disk. */
function rootPattern(roots: readonly string[]): RegExp {
  const named = roots
    .map((root) => root.replace(/\/+$/, ''))
    .filter((root) => root.length > 1)
    .flatMap((root) =>
      root.startsWith('/private/')
        ? [root, root.slice('/private'.length)]
        : [root, `/private${root}`],
    )
    .sort((a, b) => b.length - a.length)
    .map(escape);
  const any = ['/Users', '/home', '/Volumes'].map(
    (folder) => `${folder}/[^/\\s'"“”‘’\`]+`,
  );
  return new RegExp(
    `(?:${[...named, ...any].join('|')})(?=$|[/\\s'"”’\`])`,
    'g',
  );
}

/** What a hidden path is shown as: its last part, or nothing that names a
 *  folder when it is a home or temporary folder itself. */
function shownAs(full: string, root: string): string {
  const rest = full.slice(root.length).replace(/\/+$/, '');
  if (rest === '') return '…';
  const name = rest.slice(rest.lastIndexOf('/') + 1);
  return name === '' ? '…' : name;
}

/** `text` with every path under `roots` cut to its file's name. */
export function hidePaths(text: string, roots: readonly string[]): string {
  const pattern = rootPattern(roots);
  let out = '';
  let from = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    if (start < from) continue;
    const before = text[start - 1];
    const close = before === undefined ? undefined : quotes[before];
    let end = start + match[0].length;
    if (close) {
      // A quoted path may hold spaces: it runs to its closing quote.
      const shut = text.indexOf(close, end);
      const line = text.indexOf('\n', end);
      end = shut === -1 ? (line === -1 ? text.length : line) : shut;
      if (line !== -1 && line < end) end = line;
    } else {
      while (end < text.length && !pathEnd.test(text[end])) end += 1;
      // A sentence's full stop or colon after a path is not part of it.
      while (end > start + match[0].length && /[.:]/.test(text[end - 1])) {
        end -= 1;
      }
    }
    out += text.slice(from, start) + shownAs(text.slice(start, end), match[0]);
    from = end;
    pattern.lastIndex = end;
  }
  return out + text.slice(from);
}

/** The folders hidden by default: the person's home and temporary folder. */
export const defaultHidden = (): string[] => [os.homedir(), os.tmpdir()];

/**
 * A message fit for a caller: the error's own words without stack lines or
 * paths, cut to a few hundred characters. Something thrown that isn't an
 * error or a string gets a plain sentence.
 */
export function safeMessage(
  error: unknown,
  hidden: readonly string[] = defaultHidden(),
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  // Only the start of a huge message is read, as only a little is shown.
  const lines = String(raw ?? '')
    .slice(0, maxMessage * 16)
    .split('\n')
    .filter((line) => !/^\s*at\s/.test(line));
  const text = hidePaths(lines.join('\n'), hidden).trim();
  if (text === '') return fallback;
  return text.length > maxMessage ? `${text.slice(0, maxMessage - 1)}…` : text;
}

/** A method's params were refused. */
export function badParams(
  error: unknown,
  hidden: readonly string[] = defaultHidden(),
): CoreError {
  const message = safeMessage(error, hidden);
  return {
    code: errorCodes.badParams,
    message: message === fallback ? 'Invalid request.' : message,
  };
}

/**
 * A method failed while it ran. A failed lookup and a missing toolkit carry
 * what the page needs to offer the right button, as do errors that carry a
 * category, an action or a toolkit of their own.
 */
export function failed(
  error: unknown,
  hidden: readonly string[] = defaultHidden(),
): CoreError {
  let data = errorData(error);
  if (error instanceof ProbeError) {
    data = errorData(error.jobError);
  } else if (error instanceof ToolkitMissingError) {
    data = {
      category: 'toolkit_missing',
      action: 'install_toolkit',
      toolkit: error.toolkit,
    };
  }
  const message =
    error instanceof ProbeError
      ? safeMessage(error.jobError.message, hidden)
      : safeMessage(error, hidden);
  return { code: errorCodes.failed, message, ...(data ? { data } : {}) };
}
