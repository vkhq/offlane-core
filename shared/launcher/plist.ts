// SPDX-License-Identifier: GPL-3.0-or-later
// An XML property list read into plain values: dictionaries, arrays, text,
// numbers and yes or no. Dates and data are kept as their text, as nothing
// here reads them. No Electron, Node or React imports, so main and the unit
// tests load it.

export type PlistValue =
  | string
  | number
  | boolean
  | PlistValue[]
  | { [key: string]: PlistValue };

/** The longest list read: one a person's settings could hold many times
 *  over, and no more. */
const MAX_BYTES = 4 * 1024 * 1024;

/** How deep values may nest; a list made to go deeper is refused. */
const MAX_DEPTH = 32;

const TAG = /<(\/?)([A-Za-z0-9]+)\s*(\/?)>/y;

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Text between tags, with what XML escapes put back. */
const unescape = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name.startsWith('#x')
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });

/**
 * The value an XML property list holds, or null if it isn't one: cut short,
 * wrongly nested, too deep or too long. Never throws.
 */
export function parsePlist(xml: unknown): PlistValue | null {
  if (typeof xml !== 'string' || xml.length > MAX_BYTES) return null;
  const start = xml.search(/<plist[\s>]/);
  if (start < 0) return null;
  let at = xml.indexOf('>', start) + 1;
  if (at === 0) return null;

  /** The next tag, past any space and comments before it. */
  const next = (): { close: boolean; name: string; empty: boolean } | null => {
    for (;;) {
      while (at < xml.length && /\s/.test(xml[at])) at += 1;
      if (!xml.startsWith('<!--', at)) break;
      const end = xml.indexOf('-->', at);
      if (end < 0) return null;
      at = end + 3;
    }
    TAG.lastIndex = at;
    const found = TAG.exec(xml);
    if (!found) return null;
    at = TAG.lastIndex;
    return { close: found[1] === '/', name: found[2], empty: found[3] === '/' };
  };

  /** What is written up to a tag's end, which is passed over. */
  const textOf = (name: string): string | null => {
    const end = xml.indexOf(`</${name}>`, at);
    if (end < 0) return null;
    const text = xml.slice(at, end);
    at = end + name.length + 3;
    return text.includes('<') ? null : unescape(text);
  };

  const value = (
    tag: { name: string; empty: boolean },
    depth: number,
  ): PlistValue | null => {
    if (depth > MAX_DEPTH) return null;
    switch (tag.name) {
      case 'true':
        return tag.empty ? true : null;
      case 'false':
        return tag.empty ? false : null;
      case 'string':
      case 'date':
      case 'data':
        return tag.empty ? '' : textOf(tag.name);
      case 'integer':
      case 'real': {
        const text = tag.empty ? null : textOf(tag.name);
        const number = text === null ? Number.NaN : Number(text.trim());
        return Number.isFinite(number) && text?.trim() ? number : null;
      }
      case 'array': {
        const all: PlistValue[] = [];
        if (tag.empty) return all;
        for (;;) {
          const one = next();
          if (!one) return null;
          if (one.close) return one.name === 'array' ? all : null;
          const item = value(one, depth + 1);
          if (item === null) return null;
          all.push(item);
        }
      }
      case 'dict': {
        // No prototype, so a key named as one of an object's own parts
        // ("__proto__") is only ever a key.
        const all: { [key: string]: PlistValue } = Object.create(null);
        if (tag.empty) return all;
        for (;;) {
          const key = next();
          if (!key) return null;
          if (key.close) return key.name === 'dict' ? all : null;
          if (key.name !== 'key') return null;
          const name = key.empty ? '' : textOf('key');
          const one = next();
          if (name === null || !one || one.close) return null;
          const item = value(one, depth + 1);
          if (item === null) return null;
          all[name] = item;
        }
      }
      default:
        return null;
    }
  };

  const root = next();
  if (!root || root.close) return null;
  const read = value(root, 0);
  const end = next();
  return read !== null && end?.close && end.name === 'plist' ? read : null;
}
