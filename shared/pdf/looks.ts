// What a PDF screen is told when it asks how making a PDF smaller would come
// out, before anything is made: each preset's likely size and what the
// file's bytes are spent on now, and one page drawn as it is and as a
// preset would make it, served as two pictures.
//
// Pictures are named by a ticket main makes for each comparison, and
// nothing else: the page never sees a path or a PDF's bytes. Both sides use
// `lookUrl` and `readLookUrl`, so what a page is given and what main
// accepts can never drift apart.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.
import type { PdfWeight, PresetName } from './compress';
import type { PdfId } from './types';

/** What each preset would likely make of a PDF of `bytes` bytes. */
export interface CompressEstimate {
  bytes: number;
  weight: PdfWeight;
  sizes: Record<PresetName, number>;
}

/** One page as it is, and as a preset would make it: two pictures' URLs. */
export interface CompressCompared {
  before: string;
  after: string;
}

/** Where the app serves the pictures compared: its own scheme. */
export const appLookBase = 'pdf://look/';
/** Where a page outside the app is served them from, on its own origin. */
export const plainLookBase = '/pdf/look/';

export type LookSide = 'before' | 'after';

const ticketPattern = /^[A-Za-z0-9_-]{16,64}$/;

/** The URL of one side of a comparison. */
export const lookUrl = (base: string, ticket: string, side: LookSide) =>
  `${base}${ticket}/${side}.png`;

/** A comparison's picture URL read back, or null for anything `lookUrl`
 *  wouldn't have made from `base`. */
export function readLookUrl(
  url: string,
  base = appLookBase,
): { ticket: string; side: LookSide } | null {
  if (typeof url !== 'string' || url.length > 200 || !url.startsWith(base))
    return null;
  const [ticket, file, ...more] = url.slice(base.length).split('/');
  if (more.length > 0 || !ticketPattern.test(ticket)) return null;
  if (file !== 'before.png' && file !== 'after.png') return null;
  return { ticket, side: file === 'before.png' ? 'before' : 'after' };
}

/** What a screen asks to compare: a page of an open PDF, by id. */
export interface CompareAsk {
  id: PdfId;
  page: number;
  preset: PresetName;
  width: number;
}
