// SPDX-License-Identifier: GPL-3.0-or-later
// The person's ignore file for file search: lines in gitignore's syntax,
// read against paths from their home folder. What it names is left out of
// every list of files the launcher finds. No Electron, Node or React
// imports, so main, the launcher page and the unit tests all load it.

/** One line of the file that says something. */
export interface IgnoreRule {
  /** What a path, from the home folder and with no leading slash, must
   *  match. */
  pattern: RegExp;
  /** A line starting with "!": what matches is listed after all. */
  negated: boolean;
  /** A line ending in "/": only a folder matches. */
  folderOnly: boolean;
}

/** The most lines read: a longer file's later lines are left out, so no
 *  file can make every search slow. */
export const MAX_IGNORE_RULES = 1000;

const escape = (char: string) => char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** One part of a pattern, between slashes, as a regular expression: * and
 *  ? never cross a slash, [a-z] is a set, and \ makes the next character
 *  plain. */
function segment(glob: string): string {
  let out = '';
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at];
    if (char === '\\' && at + 1 < glob.length) {
      out += escape(glob[++at]);
    } else if (char === '*') {
      out += '[^/]*';
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[') {
      // A set runs to the next "]" that isn't its first character; one
      // never closed is a plain "[".
      const from =
        glob[at + 1] === '!' || glob[at + 1] === '^' ? at + 2 : at + 1;
      const end = glob.indexOf(']', from + 1);
      if (end < 0) {
        out += '\\[';
        continue;
      }
      const set = glob.slice(from, end).replace(/[\\\]^]/g, '\\$&');
      out += `[${from > at + 1 ? '^' : ''}${set}]`;
      at = end;
    } else {
      out += escape(char);
    }
  }
  return out;
}

/** One line as a rule; null for a blank line, a comment or one that can't
 *  be read. */
function parseLine(raw: string): IgnoreRule | null {
  // Spaces at the end count only when a backslash comes before them.
  let line = raw.replace(/(?<!\\) +$/, '');
  if (!line || line.startsWith('#')) return null;
  const negated = line.startsWith('!');
  if (negated) line = line.slice(1);
  const folderOnly = line.endsWith('/');
  if (folderOnly) line = line.replace(/\/+$/, '');
  // A slash at the start or in the middle ties it to the home folder;
  // without one it matches at any depth.
  const anchored = line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;
  const parts = line.split('/');
  let body = '';
  parts.forEach((part, index) => {
    const last = index === parts.length - 1;
    if (part === '**') {
      // At the end, everything inside; elsewhere, any folders or none.
      body += last ? '.*' : '(?:.*/)?';
    } else {
      body += segment(part) + (last ? '' : '/');
    }
  });
  try {
    return {
      pattern: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}$`, 'u'),
      negated,
      folderOnly,
    };
  } catch {
    return null;
  }
}

/** The rules a file's text holds, in its order. */
export function parseIgnore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/).slice(0, MAX_IGNORE_RULES)) {
    const rule = parseLine(line);
    if (rule) rules.push(rule);
  }
  return rules;
}

/**
 * Whether the rules leave a path out: `relative` is from the home folder,
 * with no leading slash. As in gitignore, the last rule that matches
 * decides, and nothing inside an ignored folder can be brought back.
 */
export function isIgnored(
  rules: readonly IgnoreRule[],
  relative: string,
  folder: boolean,
): boolean {
  if (rules.length === 0) return false;
  const parts = relative.split('/').filter(Boolean);
  for (let depth = 1; depth <= parts.length; depth++) {
    const candidate = parts.slice(0, depth).join('/');
    const isFolder = depth < parts.length || folder;
    let ignored = false;
    for (const rule of rules) {
      if (rule.folderOnly && !isFolder) continue;
      if (rule.pattern.test(candidate)) ignored = !rule.negated;
    }
    if (ignored) return true;
  }
  return false;
}
