// SPDX-License-Identifier: GPL-3.0-or-later
// The shape of decoding a camera RAW file, whichever engine does it: the
// image tools ask for a RAW file as a TIFF and never call an engine's
// program themselves. And what offlane-raw, the camera RAW reader that
// comes with the Media toolkit, says of a file, once its answer has been
// checked (see answers.ts).
//
// No Electron, sharp or Node import.

/** A RAW file decoded: the TIFF made, in the job's folder, with the
 *  details to keep if they aren't the TIFF's own; or the camera's own JPEG,
 *  with its details in it. Each with anything the person should be told
 *  about how it was made. */
export type DecodedRaw =
  | { tiff: string; exif?: Uint8Array; note?: string }
  | { jpeg: Uint8Array; note: string };

/** The kinds of picture a RAW file can carry besides its own: a JPEG, a
 *  bitmap, or another (H.265, JPEG XL), which is never asked for. */
export type RawPreviewFormat = 'jpeg' | 'bitmap' | 'other';

/** What offlane-raw's `identify` says of a file. Anything it doesn't know
 *  is null. Strings come from the file: at most 200 characters, with no
 *  control characters, and still the file's own words. */
export type RawFacts = {
  make: string | null;
  model: string | null;
  lens: string | null;
  iso: number | null;
  /** Seconds. */
  shutter: number | null;
  /** The f-number. */
  aperture: number | null;
  /** Millimetres. */
  focalLength: number | null;
  /** "YYYY-MM-DDTHH:MM:SS", by the camera's own clock: never moved to this
   *  computer's time zone. */
  takenAt: string | null;
  gps: { lat: number; lon: number; alt: number | null } | null;
  /** As a full picture of it would be: cropped to the camera's frame, and
   *  upright. */
  width: number | null;
  height: number | null;
  /** The EXIF orientation (1–8) its stored picture needs. */
  orientation: number | null;
  previews: {
    width: number;
    height: number;
    format: RawPreviewFormat;
    bytes: number;
  }[];
  /** False where the reader knows the camera but not how this file is
   *  compressed (Nikon's high efficiency RAW); null if it doesn't say. */
  decodable: boolean | null;
  /** The reader's own name for how it would decode the file: for logs, and
   *  to tell a known kind of file it can't read. */
  decoder: string | null;
};

/** What offlane-raw's `preview` wrote: the camera's JPEG, as it was. */
export type RawPreview = {
  width: number;
  height: number;
  /** The EXIF orientation (1–8) the picture needs. */
  orientation: number;
  bytes: number;
};
