import { defineOptions, rawOnly, select } from '../../options';

/** How a camera RAW file is made into a picture: the full picture, made by
 *  macOS, or the JPEG the camera saved inside the file, which needs the
 *  camera RAW reader that comes with the Media toolkit. */
export const FROM_RAW = ['Full Picture', 'Camera’s Preview (Fast)'] as const;

export const options = defineOptions({
  format: select('Format', ['JPEG', 'PNG', 'WebP', 'HEIC', 'AVIF', 'TIFF']),
  fromRaw: rawOnly({
    ...select('From RAW', [...FROM_RAW]),
    // The usual way needs no saying.
    summary: (value: string) =>
      value === FROM_RAW[0] ? null : 'Camera’s Preview',
  }),
});
