// SPDX-License-Identifier: GPL-3.0-or-later
// What a tool's manifest.ts (and groups.ts) imports: the manifest's shape and
// defineTool, and nothing else. Manifests are read by the core and by the
// app's pages alike, so this imports no Node, Electron or React, and names
// each icon rather than drawing it: the app has the pictures, the core only
// the words. A tool's banner, a picture too, is found by the app beside the
// tool's page.

import type { ExternalToolId } from '../shared/externalTools';
import type { FileKind } from '../shared/fileKinds';
import type { HelperNeed } from '../shared/helper/reasons';
import type { FileToolkits, ToolkitId } from '../shared/toolkits';

/**
 * What the rest of Offlane knows about a tool: its manifest.ts. The sidebar,
 * Home, quick search, History and the tabs read only this; the tool's page
 * is loaded when it is first opened.
 */
export type ToolManifest = {
  /** Also the route path, e.g. `/compress-video`, and the folder's name. */
  id: string;
  name: string;
  /** One sentence shown under the page title and on tool cards. */
  description: string;
  /** The name of the icon the app draws for it, such as `'Minimize2'`. */
  icon: string;
  /**
   * The kinds of file it works on, as its page's input takes them. A run's
   * outputs offer the tools that accept their kind as the next step. Left
   * out by tools that take links or recordings.
   */
  accepts?: FileKind[];
  /**
   * It reads documents (text, Markdown, subtitles, Word and the rest that
   * shared/text/detect.ts names). Subtitles have no kind of their own, so a
   * run's text outputs offer it as the next step, as a kind it accepts
   * does.
   */
  readsText?: boolean;
  /**
   * The files it takes, by extension, lower-case and without the dot: of
   * the kinds it accepts, only these, and a file of another kind named as
   * one of these. Convert Spreadsheet takes spreadsheets, not every
   * document, and JSON, which is no document. The launcher offers it for no
   * other file.
   */
  extensions?: string[];
  /**
   * Its page works on one file at a time (it has an editor), so it isn't
   * offered several at once.
   */
  oneFile?: boolean;
  /** Offered first: in the sidebar's Pinned list. */
  featured?: boolean;
  /** Other words quick search and Home's search find it by. */
  keywords?: string[];
  /**
   * The toolkits it needs (see shared/toolkits.ts). Until they are installed
   * its page offers to install them in place of its input, and the core
   * refuses to run its jobs. The build checks each is a toolkit Offlane
   * knows.
   */
  requires?: ToolkitId[];
  /**
   * Toolkits it needs only for some files, by extension: Convert to PDF
   * needs the Documents toolkit for Office files, and none for Markdown or
   * a book. Unlike `requires`, its page opens and runs without them; once
   * a file named here is chosen, its page offers to install the toolkit,
   * the launcher's rows for that file say it is needed, and the core
   * refuses a run on it until it is installed (see toolkitsForFiles).
   */
  requiresFor?: FileToolkits;
  /**
   * What it needs of macOS (see shared/helper/reasons.ts). Where this Mac
   * can't do one, its page says why in place of its button, with what to do
   * about it, and the core refuses its runs. The build checks each is one
   * Offlane knows.
   */
  needs?: HelperNeed[];
  /**
   * A program the person installs themselves, which Offlane never ships
   * (see shared/externalTools.ts). The tool is hidden from the sidebar, Home
   * and quick search until it is turned on in Settings › Toolkits, and its
   * page says so if opened another way.
   */
  enabledBy?: ExternalToolId;
};

/** Declares a tool's manifest; only here for the type. */
export const defineTool = (manifest: ToolManifest): ToolManifest => manifest;

/** A group of tools, as groups.ts lists them. */
export type ToolGroupInfo = {
  /** The folder its tools sit in: `tools/<group id>/<tool id>/`. */
  id: string;
  name: string;
  /** The name of the icon the app draws for it in the sidebar rail. */
  icon: string;
};
