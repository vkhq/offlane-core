// SPDX-License-Identifier: GPL-3.0-or-later
// What is taken out of a log before it leaves this Mac in a diagnostics
// file: where things are kept, what files are called, who the person is,
// what they wrote to and anything that lets a program in. A log is read by
// someone else, so when in doubt more is taken out rather than less: a line
// that loses a harmless word is still a line of the log, and one that keeps
// a file's name is a leak. Pure: no Electron, Node or React.

/** What stands where something was taken out. */
export const HIDDEN = {
  path: '<path>',
  file: '<file>',
  email: '<email>',
  token: '<token>',
  text: '<text>',
  name: '<name>',
} as const;

/** What the filter is told of this Mac's person, to hide wherever it shows. */
export interface RedactOptions {
  /** The account's short name, the computer's name and the like. */
  names?: readonly string[];
}

/**
 * The endings a file's name is known by. A name is only hidden when it ends
 * in one of these, so that a method's name ("tools.run") or a version
 * ("1.7.0") stays readable.
 */
const EXTENSIONS = [
  // Video and audio.
  '3gp|aac|aif|aiff|alac|amr|avi|caf|flac|flv|m2ts|m4a|m4b|m4v|mid|midi|mka',
  'mkv|mov|mp3|mp4|mpeg|mpg|mts|mxf|oga|ogg|ogv|opus|ts|vob|wav|weba|webm|wma',
  'wmv|srt|vtt|ass|ssa|sub',
  // Pictures.
  'ai|arw|avif|bmp|cr2|cr3|dng|eps|gif|heic|heif|icns|ico|jfif|jpeg|jpg|jxl',
  'nef|orf|png|psd|raf|raw|sketch|svg|tga|tif|tiff|webp|xcf',
  // Documents.
  'azw3|csv|djvu|doc|docm|docx|dot|dotx|epub|key|md|mobi|numbers|odp|ods|odt',
  'pages|pdf|pps|ppsx|ppt|pptx|rtf|rtfd|tex|tsv|txt|xls|xlsm|xlsx|xps',
  // Archives and disk images.
  '7z|bz2|dmg|gz|iso|jar|pkg|rar|tar|tbz|tgz|xz|zip|zst',
  // Code, data and what programs keep.
  'app|bak|bin|c|cc|cfg|cjs|conf|cpp|crt|css|dat|db|dylib|env|gguf|go|h|htm',
  'html|ini|ipynb|java|js|json|jsonl|jsx|kt|lock|log|lua|m|map|mjs|mm|node',
  'onnx|pem|php|pl|plist|py|rb|rs|scpt|sh|sql|sqlite|sqlite3|swift|tmp|toml',
  'tsx|wasm|webloc|xml|yaml|yml|zsh',
].join('|');

/** A link: its scheme, then everything up to a space, quote or bracket. */
const LINK = /\b([a-z][a-z0-9+.-]*):\/\/[^\s'"`“”‘’<>()[\]{}]+/gi;

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** Keys by their shape: an access key of ours, a sign-in header, a signed
 *  token, and anything long enough to be one. */
const ACCESS_KEY = /\bolk_[A-Za-z0-9_…-]+/g;
const HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SIGNED = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const LONG = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;

/** A value named as a secret: `token=…`, `"password": "…"`. */
const NAMED =
  /\b([\w-]*(?:token|secret|password|passwd|passphrase|api[_-]?key|authorization|cookie)[\w-]*)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi;

/** Each quote a text may sit between, with the one that closes it. */
const QUOTES: Record<string, string> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '“': '”',
  '‘': '’',
};

/** A quoted text longer than this is taken to be somebody's words. */
const LONGEST_QUOTED = 40;

/** What may be part of an unquoted path. */
const PATH = /[^\s'"`“”‘’<>(),;[\]{}]*[/\\][^\s'"`“”‘’<>(),;[\]{}]*/g;

/** Words with a slash in them that are no path. */
const NOT_A_PATH = /^(?:i\/o|n\/a|and\/or|either\/or|\d+\/\d+)[.:]?$/i;

/** A file's name by its ending, as one word. */
const FILE = new RegExp(
  `[^\\s/\\\\:=,;'"\`“”‘’<>[\\]{}]*\\.(?:${EXTENSIONS})(?![\\w-])`,
  'gi',
);

/** Where the words of a file's name can't reach back past. */
const NAME_STOP = /[:=,;'"`“”‘’<>[\]{}]/;

/** A link kept apart while the rest is looked at, so its slashes aren't
 *  read as a path: private-use characters no log holds. */
const HELD_OPEN = '\uE000';
const HELD_CLOSE = '\uE001';
const HELD = /\uE000(\d+)\uE001/g;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A link as it may be shown: whose it is, never what was asked of it. */
function shownLink(link: string, scheme: string): string {
  if (/^file$/i.test(scheme)) return HIDDEN.path;
  const rest = link.slice(scheme.length + 3);
  const end = rest.search(/[/?#]/);
  const host = (end === -1 ? rest : rest.slice(0, end)).replace(/^.*@/, '');
  const more = end !== -1 && rest.length > end + 1;
  return `${scheme}://${host}${more ? '/…' : ''}`;
}

/** What is inside a pair of quotes, hidden if it could be the person's. */
function shownQuoted(inner: string): string {
  if (/[/\\]/.test(inner) && !NOT_A_PATH.test(inner)) return HIDDEN.path;
  if (new RegExp(`\\.(?:${EXTENSIONS})$`, 'i').test(inner)) return HIDDEN.file;
  if (/\s/.test(inner) || inner.length > LONGEST_QUOTED) return HIDDEN.text;
  return inner;
}

/** Hides what is quoted in `text`, pair by pair. An apostrophe inside a
 *  word ("can't") opens nothing. */
function hideQuoted(text: string): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    const close = QUOTES[char];
    const opens =
      close !== undefined && (at === 0 || !/[A-Za-z0-9]/.test(text[at - 1]!));
    const end = opens ? text.indexOf(close, at + 1) : -1;
    if (end === -1) {
      out += char;
      at += 1;
      continue;
    }
    out += char + shownQuoted(text.slice(at + 1, end)) + close;
    at = end + 1;
  }
  return out;
}

/**
 * Hides file names in `text`. A name may have spaces in it and nothing
 * marks where it starts, so the words before it go too, back to the nearest
 * mark a name can't hold (a colon, a comma, a quote, a bracket).
 */
function hideFiles(text: string): string {
  let out = '';
  let done = 0;
  for (const match of text.matchAll(FILE)) {
    const end = match.index + match[0].length;
    if (match.index < done) continue;
    let start = match.index;
    while (start > done && !NAME_STOP.test(text[start - 1]!)) start -= 1;
    // The space after the mark stays where it was.
    while (start < match.index && /\s/.test(text[start]!)) start += 1;
    out += text.slice(done, start) + HIDDEN.file;
    done = end;
  }
  return out + text.slice(done);
}

/** The start of a log's line that says when and how bad: kept as it is. */
const PREFIX =
  /^\s*\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s*(?:\[?(?:info|warn|warning|error|debug|verbose|silly)\]?\s*)?/i;

/**
 * One line of a log with everything personal taken out: links cut down to
 * whose they are, email addresses, keys and secrets, quoted text that could
 * be somebody's words, paths, file names, and the names given.
 */
export function redactLine(line: string, options: RedactOptions = {}): string {
  const prefix = PREFIX.exec(line)?.[0] ?? '';
  let text = line.slice(prefix.length).replace(/[\uE000\uE001]/g, '');

  const links: string[] = [];
  text = text.replace(LINK, (link, scheme: string) => {
    links.push(shownLink(link, scheme));
    return `${HELD_OPEN}${links.length - 1}${HELD_CLOSE}`;
  });
  text = text
    .replace(EMAIL, HIDDEN.email)
    .replace(ACCESS_KEY, HIDDEN.token)
    .replace(HEADER, `$1 ${HIDDEN.token}`)
    .replace(SIGNED, HIDDEN.token)
    .replace(NAMED, `$1$2${HIDDEN.token}`)
    .replace(LONG, HIDDEN.token);
  text = hideQuoted(text);
  text = text.replace(PATH, (found) =>
    NOT_A_PATH.test(found) ? found : HIDDEN.path,
  );
  text = hideFiles(text);
  for (const name of options.names ?? []) {
    // A short name would be found inside ordinary words.
    if (name.length < 3) continue;
    text = text.replace(
      new RegExp(`(?<![A-Za-z0-9])${escape(name)}(?![A-Za-z0-9])`, 'gi'),
      HIDDEN.name,
    );
  }
  return prefix + text.replace(HELD, (_held, n: string) => links[Number(n)]!);
}

/** A whole log, line by line. */
export function redactLog(text: string, options: RedactOptions = {}): string {
  return text
    .split('\n')
    .map((line) => redactLine(line, options))
    .join('\n');
}
