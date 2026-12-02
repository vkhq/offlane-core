// The app's own Noto Sans as TrueType files in a folder, for libass to draw
// subtitles with: it can't read the WOFF2 files the app ships, and a font
// handed to it by folder is used whatever fonts the Mac has. The files are
// unpacked as PDF text is (see pdf/worker/fonts.ts), whole, in the folder
// of the run that needs them, which removes them with the rest of its work.
//
// No Electron import, so tests load it under plain Node.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  FONT_FILES,
  decodeWoff2,
  fontFolder,
  trueType,
} from '../pdf/worker/fonts';

/** Said when the app's fonts can't be read: only if the app is damaged. */
export const SUBTITLE_FONT_BROKEN =
  'Offlane couldn’t load the letters to write subtitles with. Reinstall Offlane, then try again.';

/**
 * Writes Noto Sans as TrueType, one file for each group of scripts, into a
 * new folder `dir` and gives its path. `from` is where the app's WOFF2
 * files are; throws SUBTITLE_FONT_BROKEN if they can't be read.
 */
export async function writeSubtitleFonts(
  dir: string,
  from: string | null = fontFolder(),
): Promise<string> {
  if (!from) throw new Error(SUBTITLE_FONT_BROKEN);
  await mkdir(dir, { recursive: true });
  try {
    await Promise.all(
      FONT_FILES.map(async (name) => {
        const bytes = await readFile(path.join(from, name));
        const font = trueType(decodeWoff2(new Uint8Array(bytes)));
        await writeFile(path.join(dir, name.replace(/\.woff2$/, '.ttf')), font);
      }),
    );
  } catch {
    throw new Error(SUBTITLE_FONT_BROKEN);
  }
  return dir;
}
