// SPDX-License-Identifier: GPL-3.0-or-later
// Pictures macOS draws for the core: thumbnails and apps' icons (see
// types.ts).
import { nativeImage } from 'electron';

import { THUMBNAIL_PX } from '../../shared/launcher/clipboard';
import type { LauncherImages } from '../launcher/service';

export const images: LauncherImages = {
  /** A file's Quick Look thumbnail, `px` high, as a data URL. */
  thumbnail: async (file, px) =>
    (await nativeImage.createThumbnailFromPath(file, { width: px, height: px }))
      .resize({ height: px, quality: 'best' })
      .toDataURL(),
  /** An app's icon as Quick Look draws it, which macOS makes 256px whatever
   *  is asked, so it is made `px` a side. */
  appIcon: async (appPath, px) =>
    (
      await nativeImage.createThumbnailFromPath(appPath, {
        width: px,
        height: px,
      })
    )
      .resize({ width: px, height: px, quality: 'best' })
      .toPNG(),
  /** A picture's size, and its thumbnail, at most 160px a side. */
  clipThumbnail: async (png) => {
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) throw new Error('Not a picture');
    const { width, height } = image.getSize();
    const scale = Math.min(1, THUMBNAIL_PX / Math.max(width, height));
    const thumbnail = image
      .resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: 'best',
      })
      .toPNG();
    return { width, height, thumbnail };
  },
  /** Width over height of a picture given as a data URL, or null. */
  aspectOf: (picture) => {
    const { width, height } = nativeImage.createFromDataURL(picture).getSize();
    return height > 0 ? width / height : null;
  },
};
