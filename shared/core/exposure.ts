// SPDX-License-Identifier: GPL-3.0-or-later
// Which tools an AI app may ever be let run, as data. Every tool is classed
// here by id, and a test fails when a tool folder isn't, so a new tool is
// never handed to AI apps by accident: until it is classed it is treated as
// one no grant may run. Settings reads this to offer tools when the person
// makes a grant, and the core reads it again on every run a grant asks for.
//
// No Electron, Node or React: the app's pages read it too.
import type { Scope } from './scopes';

/**
 * How a tool is offered to AI apps:
 * - `on`: ticked for a new grant; it reads files and writes new ones.
 * - `off`: never ticked for one, but the person may tick it.
 * - `never`: no grant may run it, whatever its list says.
 */
export type Exposure = 'on' | 'off' | 'never';

export type ToolExposure = {
  exposure: Exposure;
  /** A scope a grant must also hold to run it, beyond `tools.run`. */
  needs?: Scope;
  /** Its options that name a saved signature, which no grant may use. */
  signatures?: readonly string[];
};

const on: ToolExposure = { exposure: 'on' };
const off: ToolExposure = { exposure: 'off' };
const never: ToolExposure = { exposure: 'never' };

export const toolExposure: Readonly<Record<string, ToolExposure>> = {
  // Audio.
  'clean-up-audio': on,
  'convert-audio': on,
  'extract-audio': on,
  'trim-audio': on,
  // A silent recorder, from the microphone or the Mac's own sound, would be
  // too much to hand an AI app.
  'record-audio': never,

  // Documents.
  'convert-spreadsheet': on,
  'convert-to-pdf': on,
  'convert-pdf': on,
  'convert-document': on,

  // Files. Renaming changes the person's own files rather than making new
  // ones, so it is theirs to allow.
  'batch-rename': off,
  // An archive can hold whole folders of the person's, so making one is
  // theirs to allow. Extracting saves beside the archive, wherever that
  // is, and not in the one folder an AI app's results go to.
  'create-archive': off,
  'extract-archive': never,

  // Images.
  'add-backdrop': on,
  'compress-images': on,
  'convert-images': on,
  // What is drawn on a picture, and where, is the person's to allow.
  'mark-up-image': off,
  'remove-background': on,
  'remove-metadata': on,
  'resize-images': on,
  'rotate-images': on,

  // PDF.
  'add-page-numbers': on,
  'add-watermark': on,
  'compress-pdf': on,
  'crop-pdf': on,
  'delete-pages': on,
  'extract-pages': on,
  'images-to-pdf': on,
  'merge-pdfs': on,
  'organize-pdf': on,
  'pdf-to-images': on,
  'redact-pdf': on,
  'remove-pdf-metadata': on,
  'split-pdf': on,
  // Both need a password to do anything, and passwords never pass through
  // an AI app, so offering them would only offer a tool that can't work.
  'add-password': never,
  'remove-password': never,
  // Filling in a form and placing ticks is the person's to allow; their
  // saved signatures stay theirs even then.
  'sign-pdf': { exposure: 'off', signatures: ['things'] },

  // Text.
  'extract-text': on,
  summarize: on,
  transcribe: on,
  translate: on,

  // Video.
  'burn-in-subtitles': on,
  'change-aspect-ratio': on,
  'change-speed': on,
  'compress-video': on,
  'convert-video': on,
  'crop-video': on,
  // It reads the shortcuts noted as the person recorded their screen.
  'easier-to-follow': never,
  'cut-silences': on,
  // Its cuts are struck out word by word on its page, so it is the
  // person's to allow.
  'cut-by-words': off,
  'merge-videos': on,
  'mute-video': on,
  'replace-audio': on,
  'resize-video': on,
  'rotate-video': on,
  'trim-video': on,
  'video-to-gif': on,
  // It fetches from the internet on the person's behalf, so it needs
  // downloads allowed as well as the tool ticked.
  'download-video': { exposure: 'off', needs: 'downloads' },
};

/** How a tool is classed; one not in the table is never offered. Only own
 *  keys count, so an id such as "constructor" is never mistaken for one. */
export function exposureOf(toolId: string): ToolExposure {
  return Object.hasOwn(toolExposure, toolId) ? toolExposure[toolId] : never;
}

/** Whether the person may tick a tool for a grant at all. */
export const grantable = (toolId: string): boolean =>
  exposureOf(toolId).exposure !== 'never';

/** The tools ticked for a new grant, sorted as a grant keeps them. */
export const defaultGrantTools = (): string[] =>
  Object.keys(toolExposure)
    .filter((id) => toolExposure[id].exposure === 'on')
    .sort();
