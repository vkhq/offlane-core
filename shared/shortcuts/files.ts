// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's actions in Shortcuts, as the core sees them: how much each may
// hand over and take back, what a file handed over is called, and the
// one-step recipe Run Tool and Get Text from File run. Shortcuts gives an
// action its files as data, not as paths, so every file crosses the socket
// as bytes, in pieces small enough for one message each. Nothing here
// imports Node, so the limits are the same for the core and its tests.
import { type Recipe, RECIPE_VERSION, type Values } from '../recipes/types';

/** The most files one action hands over. */
export const MAX_SHORTCUT_FILES = 100;

/** The largest file one action hands over: a long video, but not a disk. */
export const MAX_SHORTCUT_FILE_BYTES = 16 * 1024 ** 3;

/** The most bytes in one piece handed over. Sent as base64 in a message of
 *  at most 1 MiB, so a third of that is spare for the rest. */
export const WRITE_PIECE_BYTES = 512 * 1024;

/** The most bytes in one piece read back, in a binary frame of its own. */
export const READ_PIECE_BYTES = 8 * 1024 * 1024;

/** Actions under way at once. Shortcuts runs one at a time per shortcut,
 *  so this is room for several shortcuts, not a queue. */
export const MAX_SHORTCUT_TASKS = 16;

/** How long an action nothing has asked about is kept once its run has
 *  ended, or before it starts: its files go with it. */
export const SHORTCUT_IDLE_MS = 60 * 60 * 1000;

/** The longest one wait for a run is held before it is answered as still
 *  running, so a run of an hour is followed by asking again, and nothing
 *  between the extension and the core gives up on a silent call. */
export const SHORTCUT_WAIT_MS = 25_000;

/** The most text Get Text from File gives back in its answer; all of it
 *  is in the files it also gives back. */
export const MAX_SHORTCUT_TEXT_BYTES = 512 * 1024;

/** The tool Get Text from File runs, and how. */
export const TEXT_TOOL = 'extract-text';
export const TEXT_VALUES: Values = { format: 'Plain Text' };

/** The name a run of one tool from Shortcuts is shown under. */
export const SHORTCUT_RUN_NAME = 'From Shortcuts';

/** A task's id: 32 lowercase hex digits, made by the core. */
export const isTaskId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/** The longest name a file handed over keeps, in characters. */
const MAX_NAME = 200;

/**
 * What a file handed over is called on disk: its own name, so a tool
 * knows its kind by its extension and names its results after it, but
 * never a path. Slashes, colons and control characters become dashes,
 * leading dots go (nothing hidden, nothing that climbs), and a long name
 * keeps its extension. A name with nothing left is "File".
 */
export function shortcutFileName(name: string): string {
  let safe = [...name.normalize('NFC')]
    .map((char) => (/[/:\\\p{Cc}\p{Cf}]/u.test(char) ? '-' : char))
    .join('')
    .trim()
    .replace(/^[.\s]+/, '');
  if ([...safe].length > MAX_NAME) {
    const dot = safe.lastIndexOf('.');
    const extension = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : '';
    safe =
      Array.from(safe.slice(0, safe.length - extension.length))
        .slice(0, MAX_NAME - extension.length)
        .join('')
        .trimEnd() + extension;
  }
  return safe || 'File';
}

/**
 * A one-step recipe that runs a tool with these values, its results kept
 * in `folder` (the action's own) for Shortcuts to take, never in the
 * person's folders: Shortcuts decides where they go.
 */
export function toolRecipe(
  toolId: string,
  values: Values,
  folder: string,
): Recipe {
  // What it takes is worked out from the tool as the run is checked.
  return {
    v: RECIPE_VERSION,
    id: '',
    name: SHORTCUT_RUN_NAME,
    accepts: [],
    steps: [{ toolId, values }],
    end: { save: { folder } },
  };
}

/**
 * The texts read, one after another with a blank line between, cut at
 * `max` bytes of UTF-8 without breaking a character: what it gives back,
 * and whether it was cut.
 */
export function joinTexts(
  texts: readonly string[],
  max = MAX_SHORTCUT_TEXT_BYTES,
): { text: string; cut: boolean } {
  const whole = texts.map((text) => text.trimEnd()).join('\n\n');
  const encoder = new TextEncoder();
  if (encoder.encode(whole).byteLength <= max)
    return { text: whole, cut: false };
  let bytes = 0;
  let end = 0;
  for (const char of whole) {
    const size = encoder.encode(char).byteLength;
    if (bytes + size > max) break;
    bytes += size;
    end += char.length;
  }
  return { text: whole.slice(0, end), cut: true };
}
