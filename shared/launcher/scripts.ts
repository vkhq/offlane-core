// Script commands: the person's own scripts, in one folder, as launcher
// commands. What a script says of itself in its first lines, read by a pure
// function that never throws, and what its output becomes before it is shown.
// Everything a script says is untrusted: lengths are limited, control
// characters dropped, and an icon is only one of the launcher's own. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.
import { isQuicklinkIcon, type QuicklinkIcon } from './quicklinkIcons';
import type { ActionId } from './types';

/** How much of a file is read for what it says of itself. */
export const SCRIPT_HEAD_BYTES = 4096;
/** A bigger file isn't listed. */
export const MAX_SCRIPT_BYTES = 1024 * 1024;
/** The most listed. */
export const MAX_SCRIPTS = 200;
/** How long one may run before it is stopped. */
export const SCRIPT_TIMEOUT_MS = 30_000;
/** The most of its output that is kept; the rest is dropped. */
export const MAX_SCRIPT_OUTPUT = 1024 * 1024;
/** The most arguments one may ask for. */
export const MAX_SCRIPT_ARGUMENTS = 3;

const MAX_TITLE = 80;
const MAX_PLACEHOLDER = 40;
/** The longest argument's value that is passed. */
export const MAX_ARGUMENT = 1000;

/** How a script's output is shown: the last line said, or all of it. */
export type ScriptMode = 'silent' | 'compact' | 'full';

/** Something a script asks for before it runs, as its next argument. */
export interface ScriptArgument {
  placeholder: string;
  /** It may be left empty. */
  optional: boolean;
}

/** What a script says of itself. */
export interface ScriptMeta {
  title: string;
  mode: ScriptMode;
  arguments: ScriptArgument[];
  icon?: QuicklinkIcon;
}

/** What can be done to one, the first being what ↵ does. */
export const SCRIPT_ACTIONS = [
  'run-script',
  'set-alias',
  'set-hotkey',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** Text a script gave, made safe to show on one line: control characters
 *  and invisible formatting dropped, spaces run together, and cut short. */
function plain(text: string, max: number): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

const MODES: Record<string, ScriptMode> = {
  silent: 'silent',
  compact: 'compact',
  full: 'full',
  fulloutput: 'full',
};

/** One argument's description: JSON such as {"placeholder": "Name"}, with
 *  "optional": true for one that may be left empty. Null if it isn't. */
function readArgument(text: string): ScriptArgument | null {
  if (text.length > 500) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { placeholder, optional } = value as Record<string, unknown>;
  if (typeof placeholder !== 'string') return null;
  const shown = plain(placeholder, MAX_PLACEHOLDER);
  if (!shown) return null;
  return { placeholder: shown, optional: optional === true };
}

/**
 * What a script says of itself in its first lines (at most
 * SCRIPT_HEAD_BYTES of them, as text), each in a comment of its own:
 *
 *   # @offlane.title Say Hello
 *   # @offlane.mode compact
 *   # @offlane.argument1 {"placeholder": "Name"}
 *   # @offlane.icon sparkles
 *
 * Null for a file with no title, which isn't a command. Never throws.
 */
export function parseScriptMeta(head: string): ScriptMeta | null {
  try {
    const found: Record<string, string> = {};
    for (const line of head.slice(0, SCRIPT_HEAD_BYTES).split(/\r?\n/)) {
      const match = /@offlane\.([a-z0-9]{1,12})[ \t]+(.*)$/i.exec(line);
      if (!match) continue;
      const key = match[1].toLowerCase();
      // The first says it: one given again later doesn't change it.
      if (!Object.hasOwn(found, key)) found[key] = match[2].trim();
    }
    const title = plain(found.title ?? '', MAX_TITLE);
    if (!title) return null;
    const args: ScriptArgument[] = [];
    for (let index = 1; index <= MAX_SCRIPT_ARGUMENTS; index += 1) {
      const text = found[`argument${index}`];
      if (text === undefined) break;
      const argument = readArgument(text);
      // One that can't be read ends them: those after would be out of place.
      if (!argument) break;
      args.push(argument);
    }
    const icon = found.icon?.toLowerCase();
    return {
      title,
      mode: MODES[(found.mode ?? '').toLowerCase()] ?? 'compact',
      arguments: args,
      ...(isQuicklinkIcon(icon) && { icon }),
    };
  } catch {
    return null;
  }
}

/** The program a script's first line says it is run with, if it says. */
export function interpreterOf(head: string): string | null {
  const match = /^#![ \t]*(\S{1,200})/.exec(head);
  return match ? plain(match[1], 200) : null;
}

/**
 * A script's output as text to show: terminal escape codes (colours, cursor
 * moves, titles) taken out, a carriage return made a new line, and every
 * other control character dropped but the tab. It is never read as markup.
 */
export function cleanOutput(text: string): string {
  return (
    text
      // CSI: ESC [ … final byte; OSC: ESC ] … BEL or ESC \; the 8-bit forms.
      .replace(CSI, '')
      .replace(OSC, '')
      // DCS, SOS, PM and APC strings, up to their end.
      .replace(STRINGS, '')
      // Any other escape, and the character after it.
      .replace(ESCAPE, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[^\P{Cc}\n\t]/gu, '')
      // Invisible characters that change the order text is shown in.
      .replace(/\p{Bidi_Control}/gu, '')
  );
}

// Escape codes are made of control characters, so these patterns match them.
/* oxlint-disable no-control-regex */
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const OSC = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const STRINGS =
  /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;
const ESCAPE = /\x1b[\s\S]?/g;
/** An escape code at the end of some text that is whole: one cut in two
 *  isn't, and waits for the rest. */
export const WHOLE_ESCAPE =
  /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[^[\]PX^_])/;
/* oxlint-enable no-control-regex */

/** The last line with something on it, as one plain line. */
export function lastLine(text: string, max = 200): string {
  const lines = cleanOutput(text).split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = plain(lines[index], max);
    if (line) return line;
  }
  return '';
}

// A keyed hash of where it is: it gives nothing away, and stays the same
// from one launch to the next, so an alias or a hotkey can be kept for it.
const SCRIPT_ID = /^script:([0-9a-f]{32})$/;

export const scriptItemId = (id: string) => `script:${id}`;

/** The id behind a script's row, or null for any other item id. */
export function scriptIdOf(itemId: unknown): string | null {
  if (typeof itemId !== 'string') return null;
  return SCRIPT_ID.exec(itemId)?.[1] ?? null;
}

/** What a run's arguments are, from the page, which is untrusted: as many
 *  as the script asks for, each a string of sane length. Null otherwise. */
export function checkScriptArgs(
  values: readonly unknown[],
  wanted: readonly ScriptArgument[],
): string[] | null {
  if (values.length !== wanted.length) return null;
  const args: string[] = [];
  for (const [index, value] of values.entries()) {
    if (typeof value !== 'string' || value.length > MAX_ARGUMENT) return null;
    // A NUL ends an argument as the program sees it: refused, not cut.
    if (value.includes('\0')) return null;
    if (!value && !wanted[index].optional) return null;
    args.push(value);
  }
  return args;
}
