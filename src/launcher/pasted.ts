// ⌘V in the launcher: what is on the clipboard then, read only then, and
// what the empty launcher offers of it, told without reading anything. No
// Electron import, so unit tests can load it.
import { MAX_PASTED_IMAGE_BYTES } from '../../shared/pageInput';
import { pathsInText } from '../../shared/launcher/clipboardForms';
import { SECRET_MARKERS } from '../../shared/launcher/clipboard';
import type { CopiedThing } from '../../shared/launcher/types';
import { asWebLink } from '../../shared/launcher/urls';
import type { PastedImages } from '../pageFiles';

export interface PasteClipboard {
  /** Whether it holds data of this type; reads nothing. */
  has(format: string): Promise<boolean>;
  /** The files Finder put there, by path. */
  filePaths(): string[];
  readPng(max: number): Promise<Uint8Array | 'too-big' | null>;
  readText(): Promise<string>;
  /** Rises each time something is put there; null where that isn't known. */
  changeCount(): number | null;
}

/** What ⌘V gave. */
export type Pasted =
  | { kind: 'files'; paths: string[] }
  | { kind: 'link'; url: string }
  /** Nothing to hold: as text, as ever. */
  | { kind: 'text' }
  /** Nothing, and why. */
  | { kind: 'none'; note: string };

/** Whether it is marked never to be read: a password, say. If that can't be
 *  told, it is taken to be. */
const concealed = (from: PasteClipboard) =>
  Promise.all(SECRET_MARKERS.map((marker) => from.has(marker))).then(
    (marks) => marks.some(Boolean),
    () => true,
  );

/**
 * What is on the clipboard: files (never the text Finder puts with them,
 * which is only their names), else a picture, a path to a file, or a web
 * link. A picture that comes with text of its own, as from a document or a
 * spreadsheet, is that text.
 */
export async function readPasted(
  from: PasteClipboard,
  images: PastedImages,
  {
    home,
    exists,
  }: { home: string; exists: (file: string) => Promise<boolean> },
): Promise<Pasted> {
  if (await concealed(from)) return { kind: 'text' };
  const copied = from.filePaths();
  if (copied.length > 0) {
    const there = await Promise.all(copied.map(exists));
    const paths = copied.filter((_, index) => there[index]);
    return paths.length > 0
      ? { kind: 'files', paths }
      : { kind: 'none', note: 'What was copied isn’t there any more' };
  }
  const text = await from.readText();
  const url = asWebLink(text);
  if (!text.trim() || url) {
    const png = await from.readPng(MAX_PASTED_IMAGE_BYTES);
    if (png === 'too-big') {
      return { kind: 'none', note: 'The picture is too large to paste' };
    }
    if (png) {
      images.sweep();
      return { kind: 'files', paths: [images.save(png)] };
    }
  }
  if (url) return { kind: 'link', url };
  for (const path of pathsInText(text, home)) {
    if (await exists(path)) return { kind: 'files', paths: [path] };
  }
  return { kind: 'text' };
}

/** Files, as macOS itself marks them (a link copied in a browser has the
 *  other types files have), and a picture. */
export const COPIED_FILES =
  'electron application/osclipboard;format="NSFilenamesPboardType"';
const PICTURE = 'image/png';
const TEXT = 'text/plain';

/**
 * Whether there are files or a picture on the clipboard, looked for each
 * time the launcher shows: only of what types it is, never what it says.
 * Not offered again once pasted.
 */
export class CopiedThings {
  private show = 0;
  private used: number | null = null;

  constructor(
    private readonly from: Pick<PasteClipboard, 'has' | 'changeCount'>,
    private readonly found: (thing: CopiedThing) => void,
  ) {}

  async look(): Promise<void> {
    this.clear();
    const show = this.show;
    try {
      const count = this.from.changeCount();
      if (count !== null && count === this.used) return;
      for (const marker of SECRET_MARKERS) {
        if (await this.from.has(marker)) return;
      }
      const thing = (await this.from.has(COPIED_FILES))
        ? 'files'
        : (await this.from.has(PICTURE)) && !(await this.from.has(TEXT))
          ? 'image'
          : null;
      if (thing && show === this.show) this.found(thing);
    } catch (error) {
      console.warn('[launcher] The clipboard could not be looked at:', error);
    }
  }

  /** What is there now has been pasted. */
  pasted(): void {
    this.used = this.from.changeCount();
  }

  /** The change count of what was pasted last, if it is known. */
  pastedCount(): number | null {
    return this.used;
  }

  clear(): void {
    this.show += 1;
  }
}
