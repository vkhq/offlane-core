// SPDX-License-Identifier: GPL-3.0-or-later
// Kill by Name: which of the Mac's processes a name typed after "kill"
// names. A name is matched at the start of a word of a process's program,
// its app or the name it is shown by, in any case, so "chrome" finds Google
// Chrome and "node" finds node. An app is listed once, by its own program:
// its helpers go with it when it quits. Only listed here: nothing is ended
// by a name, even where it names only one. Pure, so tests pass the
// processes in.
import { type ProcessInfo, shownName } from './processes';

/** The most a list shows; a name that matches more is too vague. */
export const MAX_NAMED = 100;

/** What a name is matched in: its words, lowercased. */
const namesOf = (process: ProcessInfo): string[] =>
  [process.name, process.app, shownName(process)]
    .filter((one): one is string => typeof one === 'string' && one !== '')
    .map((one) => one.toLowerCase());

/** Whether `name` starts a word of `text`: after its start, a space, a
 *  dot, a dash or an underscore. */
function startsWord(text: string, name: string): boolean {
  let at = text.indexOf(name);
  while (at >= 0) {
    if (at === 0 || /[\s._-]/.test(text[at - 1])) return true;
    at = text.indexOf(name, at + 1);
  }
  return false;
}

/** Whether a process is named by what was typed. */
export function isNamed(process: ProcessInfo, name: string): boolean {
  const typed = name.trim().replace(/\s+/g, ' ').toLowerCase();
  if (typed === '') return false;
  return namesOf(process).some((one) => startsWord(one, typed));
}

/**
 * The processes a name names, apps first, then by name and number. A
 * helper whose app is listed by its own program is left out: quitting the
 * app ends it. At most MAX_NAMED.
 */
export function namedProcesses(
  all: readonly ProcessInfo[],
  name: string,
): ProcessInfo[] {
  const found = all.filter((one) => isNamed(one, name));
  const apps = new Set(
    found.filter((one) => one.isApp && one.app).map((one) => one.app),
  );
  return found
    .filter((one) => one.isApp || one.app === null || !apps.has(one.app))
    .sort(
      (a, b) =>
        Number(b.isApp) - Number(a.isApp) ||
        shownName(a).localeCompare(shownName(b)) ||
        a.pid - b.pid,
    )
    .slice(0, MAX_NAMED);
}
