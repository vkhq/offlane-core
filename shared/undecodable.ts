// SPDX-License-Identifier: GPL-3.0-or-later
// Video formats Offlane's FFmpeg can read the details of and copy, but has
// no decoder for: their patents are pooled, so none is shipped. The tools'
// back ends refuse to re-encode them, and the launcher says so before.
// No Electron, Node or React imports: both processes and the tools use it.

const undecodable: Record<string, { name: string; short: string }> = {
  hevc: { name: 'HEVC (H.265)', short: 'HEVC' },
  vvc: { name: 'VVC (H.266)', short: 'VVC' },
};

/** Why a video can't be decoded here, by its codec as FFmpeg names it
 *  ("HEVC (H.265)"), or null if it can. */
export const undecodableName = (codec: string): string | null =>
  Object.hasOwn(undecodable, codec) ? undecodable[codec].name : null;

/** The same, in a word: "HEVC". */
export const undecodableShort = (codec: string): string | null =>
  Object.hasOwn(undecodable, codec) ? undecodable[codec].short : null;
