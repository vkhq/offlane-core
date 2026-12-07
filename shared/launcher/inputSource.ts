// SPDX-License-Identifier: GPL-3.0-or-later
// The keyboard layout the launcher switches to as it opens, if the person
// chose one in Settings › Launcher, and the one it goes back to as it
// closes. Which to switch to, and whether to switch back, is decided here;
// only the core's native part can do it. No Electron, Node or React
// imports, so the launcher page, the core and the unit tests all load it.

/** An input source macOS has turned on: a keyboard layout, or an input
 *  method. */
export interface InputSource {
  /** macOS's own id for it: "com.apple.keylayout.ABC". */
  id: string;
  /** Its name, as the menu bar's input menu has it. */
  name: string;
}

/** An input source's id as macOS writes them. */
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export const isInputSourceId = (value: unknown): value is string =>
  typeof value === 'string' && SOURCE_ID.test(value);

/** The longest name of one that is shown. */
const MAX_NAME = 100;

/** The input sources the native part listed, made safe to show: each with
 *  an id and a name, once, and no control characters. */
export function readInputSources(listed: unknown): InputSource[] {
  if (!Array.isArray(listed)) return [];
  const seen = new Set<string>();
  const sources: InputSource[] = [];
  for (const one of listed as unknown[]) {
    if (!one || typeof one !== 'object') continue;
    const { id, name } = one as Record<string, unknown>;
    if (!isInputSourceId(id) || seen.has(id) || typeof name !== 'string') {
      continue;
    }
    const shown = name.replace(/\p{C}/gu, '').trim().slice(0, MAX_NAME);
    seen.add(id);
    sources.push({ id, name: shown || id });
  }
  return sources;
}

/**
 * The input source to switch to as the panel shows, or null to leave the
 * keyboard as it is: none is chosen, it is the one in use already, or it
 * is no longer turned on in System Settings.
 */
export function sourceToSelect(
  wanted: string | null,
  current: string | null,
  there: readonly InputSource[],
): string | null {
  if (wanted === null || wanted === current) return null;
  return there.some(({ id }) => id === wanted) ? wanted : null;
}

/** A switch made as the panel showed: from one input source to another. */
export interface SourceSwitch {
  from: string;
  to: string;
}

/**
 * The input source to go back to as the panel hides, or null to leave the
 * keyboard as it is: nothing was switched, or the person has chosen
 * another one since, which is then theirs to keep.
 */
export function sourceToRestore(
  switched: SourceSwitch | null,
  current: string | null,
): string | null {
  if (!switched || current !== switched.to) return null;
  return switched.from === switched.to ? null : switched.from;
}
