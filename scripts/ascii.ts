// SPDX-License-Identifier: GPL-3.0-or-later
// Makes each bundle all ASCII. V8 keeps the text of a script for as long as
// it runs, at one byte a character when every character is ASCII and at two
// when even one isn't, so a single curly quote doubles what the core's own
// code holds. esbuild's `charset: 'ascii'` escapes strings, templates and
// names, but leaves regular expressions as they were written; this writes
// each character there as `\uXXXX` too, which means the same with and
// without the `u` flag, and moves the source map's columns to match.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Plugin } from 'esbuild';
import ts from 'typescript';

/** Any UTF-16 unit outside ASCII, half of a pair included. */
const OUTSIDE_ASCII = /[\u0080-\uFFFF]/;

/** Whether `text` is all ASCII. */
export const isAscii = (text: string): boolean => !OUTSIDE_ASCII.test(text);

/** One UTF-16 unit as a JavaScript escape. A character beyond the first
 *  plane is two units, so two escapes: inside a regular expression the pair
 *  is the one character, with the `u` flag or without it. */
const escapeUnit = (unit: number): string =>
  `\\u${unit.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * A regular expression literal, `/body/flags`, with every character outside
 * ASCII written as an escape. A character that was itself escaped (`\’`,
 * which only means the character) loses its backslash, as `\\u2019` would
 * be a backslash followed by letters.
 */
export function asciiRegExp(literal: string): string {
  let out = '';
  let escaped = false;
  for (let at = 0; at < literal.length; at += 1) {
    const unit = literal.charCodeAt(at);
    if (unit > 0x7f) {
      if (escaped) out = out.slice(0, -1);
      out += escapeUnit(unit);
      escaped = false;
      continue;
    }
    out += literal[at];
    escaped = !escaped && literal[at] === '\\';
  }
  return out;
}

/** One change to a line of the bundle: at `column` (in UTF-16 units, as
 *  source maps count), the line grows by `grows`. */
type Shift = { column: number; grows: number };

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Reads one base64 VLQ number from `text` at `at`: the number, and where
 *  the next one starts. */
export function readVlq(text: string, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    const digit = BASE64.indexOf(text[at]);
    if (digit < 0) throw new Error('The source map could not be read.');
    at += 1;
    value += (digit & 31) * 2 ** shift;
    shift += 5;
    if ((digit & 32) === 0) break;
  }
  const negative = value % 2 === 1;
  const magnitude = Math.floor(value / 2);
  return [negative ? -magnitude : magnitude, at];
}

/** Writes one number as base64 VLQ. */
export function writeVlq(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let out = '';
  do {
    let digit = rest % 32;
    rest = Math.floor(rest / 32);
    if (rest > 0) digit += 32;
    out += BASE64[digit];
  } while (rest > 0);
  return out;
}

/**
 * A source map's `mappings` with the generated columns of each changed line
 * moved by what was added before them. Only the first number of a segment
 * is its generated column, counted from the one before it on the same line;
 * the others count across the whole map and don't change, so they are kept
 * as they were written.
 */
export function shiftMappings(
  mappings: string,
  shifts: ReadonlyMap<number, readonly Shift[]>,
): string {
  const lines = mappings.split(';');
  for (const [line, changes] of shifts) {
    if (line >= lines.length || lines[line] === '') continue;
    let was = 0;
    let now = 0;
    lines[line] = lines[line]
      .split(',')
      .map((segment) => {
        const [relative, rest] = readVlq(segment, 0);
        const column = was + relative;
        was = column;
        let moved = column;
        for (const change of changes) {
          if (change.column < column) moved += change.grows;
        }
        const written = writeVlq(moved - now) + segment.slice(rest);
        now = moved;
        return written;
      })
      .join(',');
  }
  return lines.join(';');
}

/** Where a character outside ASCII was left: line and column from 1. */
export class NotAscii extends Error {
  constructor(
    readonly line: number,
    readonly column: number,
    readonly near: string,
  ) {
    super(
      `A character outside ASCII is left at ${line}:${column}, outside a regular expression: ${near}`,
    );
  }
}

/**
 * A bundle, and its source map's JSON if it has one, with every regular
 * expression written in ASCII. The bundle is parsed, so only a regular
 * expression is ever changed; anything outside ASCII left after that (in a
 * string esbuild didn't escape, a `String.raw` template or a comment) is a
 * NotAscii, as escaping it there would change what it says.
 */
export function asciiBundle(
  code: string,
  map: string | null,
): { code: string; map: string | null } {
  if (isAscii(code)) return { code, map };
  const file = ts.createSourceFile(
    'bundle.js',
    code,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const literals: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      if (!isAscii(node.getText(file))) literals.push(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  const lineStarts = file.getLineStarts();
  const shifts = new Map<number, Shift[]>();
  let out = '';
  let from = 0;
  for (const literal of literals) {
    const start = literal.getStart(file);
    const text = code.slice(start, literal.end);
    out += code.slice(from, start) + asciiRegExp(text);
    from = literal.end;
    // Each character changed moves what comes after it on its line. A
    // literal never spans lines, so all its changes are on the one.
    const { line } = file.getLineAndCharacterOfPosition(start);
    const changes = shifts.get(line) ?? [];
    let escaped = false;
    for (let at = 0; at < text.length; at += 1) {
      if (text.charCodeAt(at) > 0x7f) {
        changes.push({
          column: start - lineStarts[line] + at,
          grows: escaped ? 4 : 5,
        });
        escaped = false;
      } else {
        escaped = !escaped && text[at] === '\\';
      }
    }
    shifts.set(line, changes);
  }
  out += code.slice(from);

  const left = OUTSIDE_ASCII.exec(out);
  if (left) {
    const before = out.lastIndexOf('\n', left.index) + 1;
    const line = out.slice(0, before).split('\n').length;
    throw new NotAscii(
      line,
      left.index - before + 1,
      out.slice(Math.max(before, left.index - 30), left.index + 10),
    );
  }

  if (map === null) return { code: out, map };
  const parsed = JSON.parse(map) as { mappings: string };
  parsed.mappings = shiftMappings(parsed.mappings, shifts);
  return { code: out, map: JSON.stringify(parsed) };
}

/** The bundles a build writes, by their ends. */
const BUNDLE = /\.(c|m)?js$/;

/**
 * Writes each bundle all ASCII, with its source map moved to match. The
 * build is made with `write: false`, so what is on disk is only ever the
 * finished file; a bundle that can't be made ASCII fails the build and
 * nothing of it is written.
 */
export function asciiPlugin(): Plugin {
  return {
    name: 'ascii',
    setup(build) {
      build.onEnd(async (result) => {
        if (result.errors.length > 0 || !result.outputFiles) return;
        const files = new Map(
          result.outputFiles.map((output) => [output.path, output.text]),
        );
        for (const [file, text] of files) {
          if (!BUNDLE.test(file)) continue;
          try {
            const made = asciiBundle(text, files.get(`${file}.map`) ?? null);
            files.set(file, made.code);
            if (made.map !== null) files.set(`${file}.map`, made.map);
          } catch (error) {
            return {
              errors: [
                {
                  text: `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
            };
          }
        }
        for (const [file, text] of files) {
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, text);
        }
        return undefined;
      });
    },
  };
}
