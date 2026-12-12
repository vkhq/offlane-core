// SPDX-License-Identifier: GPL-3.0-or-later
// The shape of decoding a camera RAW file, whichever engine does it: the
// image tools ask for a RAW file as a TIFF and never call an engine's
// program themselves.
//
// No Electron, sharp or Node import.

/** A RAW file decoded: the TIFF made, in the job's folder, and anything
 *  the person should be told about how it was made. */
export type DecodedRaw = { tiff: string; note?: string };
