// What copied text stands for, as ⌘V in the launcher reads it. No Electron,
// Node or React imports, so unit tests load it.

/** The longest path: macOS's own limit, with room for quotes and escapes. */
const MAX_TEXT = 3000;

/**
 * The paths a copied text may be, most likely first; none if it isn't one.
 * As Terminal, Finder and people write them: whole or from ~, in quotes, with
 * spaces escaped, or as a file: address. Whether there is such a file is
 * looked up after.
 */
export function pathsInText(text: string, home: string): string[] {
  if (text.length > MAX_TEXT) return [];
  let path = text.trim();
  // One path and nothing else.
  if (!path || /[\r\n\0]/.test(path)) return [];
  const quoted = /^(['"])(.+)\1$/.exec(path);
  if (quoted) path = quoted[2];
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.host && url.host !== 'localhost') return [];
      const decoded = decodeURIComponent(url.pathname);
      return decoded.includes('\0') ? [] : [decoded];
    } catch {
      return [];
    }
  }
  if (path === '~' || path.startsWith('~/')) path = home + path.slice(1);
  // Just "/" is the whole disk, and "//" the start of a remark.
  if (!/^\/[^/]/.test(path)) return [];
  const plain = quoted ? path : path.replace(/\\(.)/g, '$1');
  return plain === path ? [path] : [path, plain];
}
