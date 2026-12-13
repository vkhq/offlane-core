// SPDX-License-Identifier: GPL-3.0-or-later
// A picture an editor shows whole, as Mark Up Image does: the file itself
// when a page can draw it, or a lossless copy the right way up when it
// can't (HEIC, TIFF, BMP, camera RAW), made once in the cache. A caller
// names it by a reference the app holds, as for playing a file (media.ts),
// and is answered with the file to read; the app hands its page the bytes
// and never the path. Under `files.tokens`, which no AI app may hold.
//
// No Electron import, so the core can carry it as it is.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { ImageFormat } from '../images/formats';
import { imageKindOf } from '../images/kind';
import { imageRunner } from '../images/pool';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import { checkMediaRef, mediaSources, type MediaSourcesDeps } from './media';

/** A picture to show: where it is, and what it is served as. */
export type ShownPicture = { path: string; type: string };

/** The kinds a page draws itself, the right way up, as the core does. */
const SHOWN: Partial<Record<ImageFormat, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export type PictureMethodsDeps = MediaSourcesDeps & {
  /** Where copies are kept, emptied as the playback cache is. */
  cacheDir: string;
  /** What works on pictures; the image worker unless a test says. */
  runner?: typeof imageRunner;
};

/**
 * Finds or makes the picture to show for a file. The copy is named by the
 * file's path, size and time, so a file that changed is made again; two
 * callers asking at once share the work.
 */
export function picturesToShow(
  deps: Pick<PictureMethodsDeps, 'cacheDir' | 'runner'>,
) {
  const runner = deps.runner ?? imageRunner;
  const making = new Map<string, Promise<string>>();

  const make = async (file: string, name: string): Promise<string> => {
    const output = path.join(deps.cacheDir, `${name}.png`);
    const there = await fs.stat(output).catch(() => null);
    if (there?.isFile()) return output;
    await fs.mkdir(deps.cacheDir, { recursive: true });
    const dir = await fs.mkdtemp(path.join(deps.cacheDir, 'work-'));
    try {
      const made = await runner().run(
        {
          input: path.resolve(file),
          dir: path.resolve(dir),
          op: { kind: 'convert', format: 'png' },
        },
        // Shared by every caller waiting, so no one of them stops it.
        { signal: new AbortController().signal },
      );
      if (!made.file) throw new Error('This picture couldn’t be opened.');
      await fs.rename(made.file, output);
      return output;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };

  return async (file: string): Promise<ShownPicture> => {
    const { format } = await imageKindOf(file);
    const type = format && format !== 'svg' ? SHOWN[format] : undefined;
    if (type) return { path: file, type };
    const { size, mtimeMs } = await fs.stat(file);
    const name = createHash('sha256')
      .update(`${file}\0${size}\0${mtimeMs}`)
      .digest('hex')
      .slice(0, 32);
    let made = making.get(name);
    if (!made) {
      made = make(file, name).finally(() => making.delete(name));
      making.set(name, made);
    }
    return { path: await made, type: 'image/png' };
  };
}

/** Adds `media.picture`, under `files.tokens`. */
export function addPictureMethods(
  registry: Registry,
  deps: PictureMethodsDeps,
): void {
  const find = mediaSources(deps);
  const show = picturesToShow(deps);
  registry.add(
    defineMethod({
      name: 'media.picture',
      scope: 'files.tokens',
      params: (raw: unknown) => ({
        media: checkMediaRef((raw as { media?: unknown } | null)?.media),
      }),
      run: (ctx, { media }): Promise<ShownPicture> =>
        show(find(media, ctx).file),
    }),
  );
}
