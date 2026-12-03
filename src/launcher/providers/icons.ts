// App icons for the launcher's rows: each made once, as macOS draws it,
// cached as a PNG in userData/launcher/icons/<bundleId>-<mtime>.<version>.png, and
// sent to the page as data: URLs (its CSP allows data: images). Only apps
// in the index can be asked for, so the page can't make main read any path.
// No Electron import: the thumbnail maker is passed in, so unit tests can
// load this with a stub.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import type { AppEntry } from './apps';

/** The most icons one request may ask for: a screenful of rows, with room. */
export const MAX_ICON_KEYS = 30;

/** Makes an app's icon as PNG bytes (see makeAppIcon). */
export type MakeThumbnail = (app: AppEntry) => Promise<Buffer>;

/** The size icons are kept at: sharp at 2× in a 22px tile. */
export const ICON_PX = 64;

/**
 * An app's icon as a 64px PNG: as macOS draws it (`system`). Failing that,
 * from its .icns file, converted by sips, which is right for nearly every
 * app but leaves a square one square; and failing that too, `fallback`'s.
 * Quick Look thumbnails come last: for some apps (Safari) they give a
 * generic document icon.
 */
export async function makeAppIcon(
  app: AppEntry,
  workDir: string,
  system: (appPath: string) => Promise<Buffer>,
  fallback: (appPath: string) => Promise<Buffer>,
): Promise<Buffer> {
  try {
    return await system(app.path);
  } catch (error) {
    console.warn(`[launcher] macOS gave no icon for ${app.path}:`, error);
  }
  if (app.iconFile) {
    try {
      return await pngFromIcns(app.iconFile, workDir);
    } catch {
      // Not there, or not an .icns sips reads: the fallback's, then.
    }
  }
  return fallback(app.path);
}

/** An .icns file as a 64px PNG, by sips (no shell): written to a temp file
 *  in `workDir`, read, and removed. */
export async function pngFromIcns(
  icns: string,
  workDir: string,
): Promise<Buffer> {
  await mkdir(workDir, { recursive: true });
  const out = path.join(
    workDir,
    `.sips-${process.pid}-${createHash('sha1').update(icns).digest('hex')}.png`,
  );
  try {
    await new Promise<void>((resolve, reject) =>
      execFile(
        '/usr/bin/sips',
        ['-s', 'format', 'png', '-Z', String(ICON_PX), icns, '--out', out],
        { timeout: 10_000 },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    const png = await readFile(out);
    if (png.length === 0) throw new Error('sips wrote nothing');
    return png;
  } finally {
    await rm(out, { force: true });
  }
}

/** An app's icon key: changes when the app updates (its mtime does), so a
 *  new icon is made for the new version. */
export const iconKey = (app: Pick<AppEntry, 'bundleId' | 'mtime'>) =>
  `${app.bundleId}-${app.mtime}`;

/** The file part an app's icons are named by: its bundle id where that is
 *  a safe file name (nearly always), else a hash of it (a bundle with no
 *  id is known by its path). */
function filePrefix(bundleId: string): string {
  return /^[\w.-]{1,200}$/.test(bundleId) && !bundleId.startsWith('.')
    ? bundleId
    : createHash('sha1').update(bundleId).digest('hex');
}

/** Bumped when icons are made another way, to make each again. */
const MADE = 'v3';

/** The cached icon file for an app. */
export const iconFileName = (app: Pick<AppEntry, 'bundleId' | 'mtime'>) =>
  `${filePrefix(app.bundleId)}-${app.mtime}.${MADE}.png`;

/**
 * Icon keys the page asked for, checked: an array of at most MAX_ICON_KEYS
 * strings, each an app in the index. Anything else is refused whole.
 */
export function checkIconKeys(
  keys: unknown,
  byKey: ReadonlyMap<string, AppEntry>,
): AppEntry[] {
  if (!Array.isArray(keys) || keys.length > MAX_ICON_KEYS) {
    throw new Error('Not a list of icons');
  }
  return [...new Set(keys)].map((key) => {
    const app = typeof key === 'string' ? byKey.get(key) : undefined;
    if (!app) throw new Error('Not an app the launcher knows');
    return app;
  });
}

const dataUrl = (png: Buffer) =>
  `data:image/png;base64,${png.toString('base64')}`;

/**
 * The icons of the apps in the index: from memory, else from the icons
 * folder, else made from the bundle and saved there. An app whose icon
 * can't be made gets none: its row keeps a plain tile.
 */
export class IconCache {
  /** Data URLs made or read this session, by icon key. */
  private readonly memory = new Map<string, string>();
  /** Icons being read or made now, so two asks make one. */
  private readonly pending = new Map<string, Promise<string | null>>();
  /** The index's apps by icon key, for the list last seen. */
  private byKey: {
    apps: readonly AppEntry[];
    map: Map<string, AppEntry>;
  } | null = null;

  constructor(
    private readonly dir: string,
    private readonly listApps: () => readonly AppEntry[],
    private readonly makeThumbnail: MakeThumbnail,
  ) {}

  /** The icons for `keys` (untrusted, from the page), as data URLs by key;
   *  keys with no icon are left out. */
  async get(keys: unknown): Promise<Record<string, string>> {
    const apps = checkIconKeys(keys, this.lookup());
    const urls = await Promise.all(apps.map((app) => this.icon(app)));
    const icons: Record<string, string> = {};
    apps.forEach((app, index) => {
      const url = urls[index];
      if (url) icons[iconKey(app)] = url;
    });
    return icons;
  }

  /** Deletes every icon; each is made again when next asked for. */
  async clear(): Promise<void> {
    this.memory.clear();
    await rm(this.dir, { recursive: true, force: true });
  }

  private lookup(): Map<string, AppEntry> {
    const apps = this.listApps();
    if (this.byKey?.apps !== apps) {
      this.byKey = {
        apps,
        map: new Map(apps.map((app) => [iconKey(app), app])),
      };
    }
    return this.byKey.map;
  }

  private icon(app: AppEntry): Promise<string | null> {
    const key = iconKey(app);
    const known = this.memory.get(key);
    if (known) return Promise.resolve(known);
    let running = this.pending.get(key);
    if (!running) {
      running = this.load(app)
        .then((url) => {
          if (url) this.memory.set(key, url);
          return url;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, running);
    }
    return running;
  }

  /** From the folder if it was made before, else made and saved. */
  private async load(app: AppEntry): Promise<string | null> {
    const file = path.join(this.dir, iconFileName(app));
    const saved = await readFile(file).catch(() => null);
    if (saved && saved.length > 0) return dataUrl(saved);
    let png: Buffer;
    try {
      png = await this.makeThumbnail(app);
    } catch (error) {
      console.warn(`[launcher] No icon for ${app.path}:`, error);
      return null;
    }
    if (png.length === 0) return null;
    await this.save(app, file, png).catch((error) =>
      console.warn(`[launcher] Couldn't save the icon of ${app.path}:`, error),
    );
    return dataUrl(png);
  }

  /** Writes the icon (to a temp file, then renamed, so a half-written one
   *  is never read), and removes the app's icons for older versions. */
  private async save(app: AppEntry, file: string, png: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, png);
    await rename(temp, file);
    const prefix = `${filePrefix(app.bundleId)}-`;
    const name = path.basename(file);
    for (const other of await readdir(this.dir)) {
      if (
        other !== name &&
        other.startsWith(prefix) &&
        /^\d+(?:\.v\d+)?\.png$/.test(other.slice(prefix.length))
      ) {
        await rm(path.join(this.dir, other), { force: true });
      }
    }
  }
}
