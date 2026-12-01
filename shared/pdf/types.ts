// What main tells a page about an open PDF. A page names a PDF by its id and
// never gets a path or the file's bytes.
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.

/** A random id for one open PDF, which belongs to one window and dies with
 *  its tab. Matches ^[A-Za-z0-9_-]{16,64}$. */
export type PdfId = string;

/** A quarter turn clockwise, in degrees. */
export type Turn = 0 | 90 | 180 | 270;

/** One page as it is seen, in points. */
export interface PageInfo {
  width: number;
  height: number;
  turn: Turn;
  label: string;
}

export interface PdfInfo {
  id: PdfId;
  name: string;
  bytes: number;
  /** Goes up each time the file is reopened because it changed. */
  version: number;
  pages: PageInfo[];
  outline: boolean;
  forms: boolean;
  signed: boolean;
  xfa: boolean;
  attachments: number;
  repaired: boolean;
  limits: { print: boolean; copy: boolean; edit: boolean };
  encrypted: 'no' | 'limits' | 'password';
}

export type PdfOpened =
  | { state: 'ready'; info: PdfInfo }
  | { state: 'locked'; id: PdfId; name: string }
  | {
      state: 'failed';
      name: string;
      reason: 'not-pdf' | 'damaged' | 'too-big' | 'gone' | 'busy';
    };
