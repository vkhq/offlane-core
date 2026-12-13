// Clipboard history: what kinds of copy there are, how text is told apart,
// and its limits. No Electron, Node or React imports, so main, the launcher
// page and the unit tests all load it.
import type { ExpiryMinutes } from './clipboard/expiry';
import { asWebLink } from './urls';
import { isReshapeId, type ReshapeId } from '../text/reshape';

/** What was copied: text, a web link, a colour, or a picture. */
export type ClipKind = 'text' | 'link' | 'colour' | 'image';

export const CLIP_KINDS: readonly ClipKind[] = [
  'text',
  'link',
  'colour',
  'image',
];

export const isClipKind = (value: unknown): value is ClipKind =>
  CLIP_KINDS.includes(value as ClipKind);

/** How many days a copy is kept, as Settings › Launcher offers. */
export const RETENTION_DAYS = [1, 7, 30, 90] as const;
export type RetentionDays = (typeof RETENTION_DAYS)[number];
export const DEFAULT_RETENTION: RetentionDays = 30;

export const isRetention = (value: unknown): value is RetentionDays =>
  RETENTION_DAYS.includes(value as RetentionDays);

/** Where copies are kept: in the launcher's encrypted database, or only in
 *  memory, gone when clipboard history is turned off or Offlane quits. */
export type ClipPersist = 'disk' | 'memory';

export const isClipPersist = (value: unknown): value is ClipPersist =>
  value === 'disk' || value === 'memory';

/**
 * What a change of where copies are kept does to those on disk. Going to
 * memory only, they are deleted, so that none is left behind, and the person
 * is asked first if there are any. Nothing else touches them.
 */
export function persistChange(
  from: ClipPersist,
  to: ClipPersist,
  saved: number,
  confirmed: boolean,
): 'nothing' | 'ask' | 'delete' {
  if (from === to || to === 'disk') return 'nothing';
  return saved > 0 && !confirmed ? 'ask' : 'delete';
}

/** Clipboard history's settings, kept with the launcher's. */
export interface ClipboardSettings {
  /** Off until turned on: nothing is read from the clipboard till then. */
  enabled: boolean;
  retentionDays: RetentionDays;
  /** Apps whose copies are never read. */
  excludedApps: ExcludedApp[];
  /** Whether a copied link has its tracking parameters taken out, on the
   *  clipboard too. Off until turned on; only while history is on. */
  tidyLinks: boolean;
  /** After how many minutes without a new copy the clipboard is emptied;
   *  0 is never. Only while history is on; what history kept stays. */
  clearAfterMinutes: ExpiryMinutes;
  /** Whether the clipboard is emptied as the Mac sleeps or its screen
   *  locks. Off until turned on; only while history is on. */
  clearOnLock: boolean;
  /** Where copies are kept. In memory, nothing copied is written to disk. */
  persist: ClipPersist;
}

/** An app clipboard history leaves alone. */
export interface ExcludedApp {
  bundleId: string;
  name: string;
}

/**
 * Whether the text in a copied picture may be read, so the picture is found
 * by it. Never where copies are kept in memory only: an engine reads a file,
 * and nothing copied is written to disk then. Never one copied in an app
 * that is left alone, should one be kept from before the app was: a copy
 * knows its app by name only, so names are compared.
 */
export function readsPictureText(
  persist: ClipPersist,
  app: string | null,
  excluded: readonly ExcludedApp[],
): boolean {
  if (persist === 'memory') return false;
  if (app === null) return true;
  const name = app.trim().toLowerCase();
  return !excluded.some((one) => one.name.trim().toLowerCase() === name);
}

/** The most there can be. */
export const MAX_EXCLUDED = 100;

/** Password managers, to start with. */
export const DEFAULT_EXCLUDED: readonly ExcludedApp[] = [
  { bundleId: 'com.1password.1password', name: '1Password' },
  { bundleId: 'com.agilebits.onepassword7', name: '1Password 7' },
  { bundleId: 'com.bitwarden.desktop', name: 'Bitwarden' },
  { bundleId: 'com.apple.keychainaccess', name: 'Keychain Access' },
  { bundleId: 'com.apple.Passwords', name: 'Passwords' },
];

/** Those read from disk, made safe to use; null if it isn't a list. */
export function readExcluded(value: unknown): ExcludedApp[] | null {
  if (!Array.isArray(value)) return null;
  const apps = new Map<string, ExcludedApp>();
  for (const entry of value as unknown[]) {
    if (apps.size >= MAX_EXCLUDED) break;
    if (!entry || typeof entry !== 'object') continue;
    const { bundleId, name } = entry as Record<string, unknown>;
    if (!isBundleId(bundleId) || typeof name !== 'string' || !name) continue;
    apps.set(bundleId, { bundleId, name: name.slice(0, 100) });
  }
  return [...apps.values()];
}

export const isBundleId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.-]{1,200}$/.test(value);

export const DEFAULT_CLIPBOARD: ClipboardSettings = {
  enabled: false,
  retentionDays: DEFAULT_RETENTION,
  excludedApps: [...DEFAULT_EXCLUDED],
  tidyLinks: false,
  clearAfterMinutes: 0,
  clearOnLock: false,
  persist: 'disk',
};

/** The most kept, pinned ones aside. */
export const MAX_CLIPS = 5000;
/** The most space kept, pinned ones aside. */
export const MAX_CLIP_BYTES = 500 * 1024 * 1024;
/** The same two for copies kept in memory only, which is scarcer. */
export const MAX_MEMORY_CLIPS = 500;
export const MAX_MEMORY_CLIP_BYTES = 64 * 1024 * 1024;
/** A bigger picture isn't kept. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Nor a longer text. */
export const MAX_CLIP_TEXT = 1_000_000;
/** A picture's thumbnail, at most this wide or high. */
export const THUMBNAIL_PX = 160;
/** How often the clipboard is looked at while it is on. */
export const POLL_MS = 1000;
/** How often macOS's count of its changes is, where that can be had. */
export const COUNT_POLL_MS = 250;
/** How long Pause Clipboard History lasts. */
export const PAUSE_MS = 5 * 60_000;

/**
 * Markers apps put on the clipboard beside what they copy, saying it is not
 * to be kept: a password (concealed), something gone in a moment
 * (transient), or something made up for the person (auto-generated). Their
 * convention is nspasteboard.org's. Electron reads a raw macOS type through
 * the `electron application/osclipboard` format.
 */
export const SECRET_MARKERS = [
  'org.nspasteboard.ConcealedType',
  'org.nspasteboard.TransientType',
  'org.nspasteboard.AutoGeneratedType',
].map((type) => `electron application/osclipboard;format="${type}"`);

/** The one type a plain paste leaves on the clipboard, as macOS names it. */
export const PLAIN_TEXT_TYPE = 'public.utf8-plain-text';

/** The command that pastes what was copied without its formatting. It can
 *  be given a hotkey as any command can, and then needs no panel. */
export const PASTE_PLAIN_ID = 'command:paste-plain-text';

export const PASTE_PLAIN_COMMAND = {
  id: PASTE_PLAIN_ID,
  title: 'Paste as Plain Text',
  keywords: ['unformatted', 'formatting', 'strip', 'style', 'clipboard'],
} as const;

/**
 * What Paste as Plain Text pastes: the text that was copied and nothing
 * else, so no font, colour, link or picture comes with it. Null when what
 * was copied has no text (a picture, files, or nothing).
 */
export function plainPaste(text: string): { text: string } | null {
  return text.trim() ? { text } : null;
}

/** The command that reshapes the selected text, or else what was copied:
 *  capitals, lines, JSON, encodings. A copy offers it too (⌘K). */
export const RESHAPE_ID = 'command:reshape-text';

export const RESHAPE_COMMAND = {
  id: RESHAPE_ID,
  title: 'Reshape Text',
  keywords: [
    'uppercase',
    'lowercase',
    'title case',
    'sort lines',
    'json',
    'base64',
    'encode',
    'decode',
    'word count',
    'clipboard',
  ],
} as const;

/** Its view's title. */
export const RESHAPE_VIEW_TITLE = 'Reshape Text';

const RESHAPE_ROW = /^reshape:([a-z0-9-]{1,32})$/;

/** A reshape's row in its view, by the reshape's own id. */
export const reshapeItemId = (id: ReshapeId) => `reshape:${id}`;

/** The reshape behind a row, or null for any other id. */
export function reshapeIdOfItem(itemId: unknown): ReshapeId | null {
  if (typeof itemId !== 'string') return null;
  const id = RESHAPE_ROW.exec(itemId)?.[1];
  return isReshapeId(id) ? id : null;
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NUMBER = String.raw`\d{1,3}(?:\.\d+)?`;
const ALPHA = String.raw`(?:\s*[,/]\s*(?:0|1|0?\.\d+|${NUMBER}%))?`;
const RGB = new RegExp(
  String.raw`^rgba?\(\s*(${NUMBER})(%?)\s*,?\s*(${NUMBER})(%?)\s*,?\s*(${NUMBER})(%?)${ALPHA}\s*\)$`,
  'i',
);
const HSL = new RegExp(
  String.raw`^hsla?\(\s*${NUMBER}(?:deg)?\s*,?\s*(${NUMBER})%\s*,?\s*(${NUMBER})%${ALPHA}\s*\)$`,
  'i',
);

/** Whether `text` is just a colour as CSS writes one: #rgb, #rrggbb (with
 *  alpha or not), rgb() or hsl(). */
export function isColour(text: string): boolean {
  const colour = text.trim();
  if (colour.length > 64) return false;
  if (HEX.test(colour)) return true;
  const rgb = RGB.exec(colour);
  if (rgb) {
    const parts = [rgb.slice(1, 3), rgb.slice(3, 5), rgb.slice(5, 7)];
    return parts.every(([value, percent]) =>
      percent ? Number(value) <= 100 : Number(value) <= 255,
    );
  }
  const hsl = HSL.exec(colour);
  return !!hsl && Number(hsl[1]) <= 100 && Number(hsl[2]) <= 100;
}

/** What kind of text was copied: a link as the copied-link row takes one,
 *  a colour, or any other text. */
export function classify(text: string): Exclude<ClipKind, 'image'> {
  if (asWebLink(text)) return 'link';
  if (isColour(text)) return 'colour';
  return 'text';
}

const CLIP_ID = /^clip:([1-9]\d{0,15})$/;

/** A copy's row: by its number in the database, never by what it holds. */
export const clipItemId = (id: number) => `clip:${id}`;

/** The number behind a copy's row, or null for any other id. */
export function clipIdOf(itemId: unknown): number | null {
  if (typeof itemId !== 'string') return null;
  const match = CLIP_ID.exec(itemId);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** The tools a copied picture can be opened in, in this order. */
export const CLIP_IMAGE_TOOLS = [
  'compress-images',
  'convert-images',
  'remove-background',
] as const;

/** The kinds a clipboard list can be narrowed to (⌘P). */
export const CLIP_FILTERS: { value: 'all' | ClipKind; label: string }[] = [
  { value: 'all', label: 'All Types' },
  { value: 'text', label: 'Text' },
  { value: 'link', label: 'Links' },
  { value: 'colour', label: 'Colours' },
  { value: 'image', label: 'Images' },
];

/** What each kind is called on its row. */
export const CLIP_LABELS: Record<ClipKind, string> = {
  text: 'Text',
  link: 'Link',
  colour: 'Colour',
  image: 'Image',
};

/** The longest title a copy's row has. */
const MAX_TITLE = 100;
/** The most of a text its side pane shows. */
export const MAX_PREVIEW = 1000;

/** A copy's row title: its first line with text, spaces run together. */
export function clipTitle(text: string): string {
  const line =
    text
      .slice(0, MAX_PREVIEW)
      .split(/\r?\n/)
      .find((one) => one.trim()) ?? '';
  const plain = line.replace(/\s+/g, ' ').trim();
  return plain.length > MAX_TITLE ? `${plain.slice(0, MAX_TITLE - 1)}…` : plain;
}

/** What its side pane shows of a text: its start. */
export const clipPreview = (text: string) =>
  text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW - 1)}…` : text;

/** A size as a person reads it: "1.2 MB". */
export function writeBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  if (unit === 0) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  return `${size.toFixed(1)} ${units[unit]}`;
}
