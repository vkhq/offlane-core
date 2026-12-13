// SPDX-License-Identifier: GPL-3.0-or-later
// Show as QR Code and Make Wi-Fi QR Code: a code is drawn by Core Image in
// the Mac helper and shown large beside one row, whose picture is copied or
// saved as a PNG. The command takes the selected text, else the address of
// the browser's page in front, else what was copied, else a form to type
// it in; a copy in Clipboard History and a quicklink offer it too. What
// fits in a code, and how a network's code is written, are decided in
// shared/launcher/qrCode.ts. The code shown is kept in memory only, until
// another is made or the launcher is turned off: a network's holds its
// password. No Electron import: the helper, the screen and the disk are
// passed in, so unit tests can load it.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import {
  qrActions,
  QR_FILE_NAME,
  qrProblem,
  type QrSubject,
  qrView,
  textForm,
  wifiCode,
  wifiForm,
  wifiOf,
  QR_ROW_ID,
} from '../../../shared/launcher/qrCode';
import type {
  ActionDescriptor,
  RunResult,
} from '../../../shared/launcher/types';
import type { FormResult } from '../../../shared/launcher/views';
import { runHelper } from '../../helper/run';
import type { TabAnswer } from '../browserTab';
import type { Views } from '../views';

/** Draws a code of `text`: a PNG in base64. Rejects where it can't. */
export type DrawQr = (text: string) => Promise<{ png: string }>;

/** The app's own: Core Image, in the helper. */
export const appDrawQr: DrawQr = (text) => runHelper('make-qr', { text });

export interface QrCodeDeps {
  /** Draws a code; null where there is no helper to. */
  draw: DrawQr | null;
  /** What is selected in the app in front, once the panel is out of the
   *  way; null for nothing. */
  selectedText: () => Promise<string | null>;
  /** The browser's page in front; none where none can be asked. */
  browserTab?: () => Promise<TabAnswer>;
  /** What is on the clipboard, as text. */
  clipboardText: () => Promise<string>;
  views: Pick<Views, 'push' | 'pushForm'>;
  /** Puts text, or a picture as PNG, on the clipboard. */
  copy: (text: string) => Promise<void>;
  copyPng: (png: Uint8Array) => Promise<void>;
  /** The folder downloads and tools save to. */
  saveFolder: () => string;
  /** Shows a file in Finder, the panel gone. */
  reveal: (file: string) => void;
  /** Writes a file that must be new: never one that is there. */
  writeNew?: (file: string, bytes: Uint8Array) => Promise<void>;
}

/** The code shown now, and what it is of. */
interface Shown {
  subject: QrSubject;
  png: string;
}

/** The most numbered names tried for a saved code. */
const MOST_NAMES = 1000;

const notOffered = () => new Error('That isn’t offered');

export class QrCodes {
  private shown: Shown | null = null;

  constructor(private readonly deps: QrCodeDeps) {}

  /** Whether codes can be drawn here. */
  available(): boolean {
    return this.deps.draw !== null;
  }

  /**
   * Show as QR Code: the selected text, else the browser's page, else
   * what was copied; with none, a form to type it in. Text too long for a
   * code is said so, and nothing is made.
   */
  async start(): Promise<RunResult> {
    const text = await this.firstText();
    if (text === null) return this.form();
    return this.show({ kind: 'text', text });
  }

  /** The first text there is to make a code of. */
  private async firstText(): Promise<string | null> {
    const selected = await this.deps.selectedText().catch(() => null);
    if (selected && selected.trim() !== '') return selected;
    if (this.deps.browserTab) {
      try {
        const answer = await this.deps.browserTab();
        if (answer.kind === 'tab') return answer.tab.url;
      } catch {
        // No browser in front, or none that answered: on to the clipboard.
      }
    }
    const copied = await this.deps.clipboardText().catch(() => '');
    return copied.trim() === '' ? null : copied;
  }

  /** The form text is typed in. */
  private form(): RunResult {
    return this.deps.views.pushForm(
      textForm(),
      async (values): Promise<FormResult> => {
        const typed = typeof values.text === 'string' ? values.text : '';
        const problem = qrProblem(typed);
        if (problem) return { kind: 'errors', errors: { text: problem } };
        return this.show({ kind: 'text', text: typed });
      },
    );
  }

  /** Make Wi-Fi QR Code: the network is described in a form. */
  wifi(): RunResult {
    return this.deps.views.pushForm(
      wifiForm(),
      async (values): Promise<FormResult> => {
        const network = wifiOf(values);
        const made = wifiCode(network);
        if (!made.ok) return { kind: 'errors', errors: made.errors };
        return this.show({
          kind: 'wifi',
          network: network.name,
          text: made.code,
        });
      },
    );
  }

  /** Draws a code of `subject` and shows it in a view of its own. */
  async show(subject: QrSubject): Promise<RunResult> {
    const problem = qrProblem(subject.text);
    if (problem) throw new Error(problem);
    if (!this.deps.draw) throw new Error('QR codes can’t be made on this Mac');
    const { png } = await this.deps.draw(subject.text);
    this.shown = { subject, png };
    return this.deps.views.push(qrView(subject, png));
  }

  /** Whether `itemId` is the code shown now. */
  has(itemId: string): boolean {
    return itemId === QR_ROW_ID && this.shown !== null;
  }

  /** What the code's row offers, as the ⌘K panel lists it. */
  actions(item: Extract<CheckedItem, { kind: 'qr-code' }>): ActionDescriptor[] {
    if (!this.shown) return [];
    const own = qrActions(this.shown.subject);
    const all = describeActions(item);
    return own.flatMap((id, place) => {
      const action = all.find((one) => one.id === id);
      if (!action) return [];
      const { shortcut: _was, ...rest } = action;
      const shortcut = place === 0 ? '↵' : place === 1 ? '⌘↵' : undefined;
      return [
        { ...rest, group: 'main' as const, ...(shortcut && { shortcut }) },
      ];
    });
  }

  /** Does what the page asked to the code's row: only what it offers. */
  async run(run: Extract<CheckedRun, { kind: 'qr-code' }>): Promise<RunResult> {
    const shown = this.shown;
    if (!shown || run.itemId !== QR_ROW_ID) throw notOffered();
    if (!qrActions(shown.subject).includes(run.action)) throw notOffered();
    switch (run.action) {
      case 'copy-qr-code':
        await this.deps.copyPng(Buffer.from(shown.png, 'base64'));
        return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
      case 'copy-qr-text':
        await this.deps.copy(shown.subject.text);
        return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
      case 'save-qr-code': {
        const file = await this.save(Buffer.from(shown.png, 'base64'));
        this.deps.reveal(file);
        return { kind: 'done', hide: true };
      }
      default:
        throw notOffered();
    }
  }

  /** Saves the picture in the save folder, under a name nothing has. */
  private async save(png: Uint8Array): Promise<string> {
    const folder = this.deps.saveFolder();
    const writeNew =
      this.deps.writeNew ??
      ((file: string, bytes: Uint8Array) =>
        writeFile(file, bytes, { flag: 'wx', mode: 0o644 }));
    for (let number = 1; number <= MOST_NAMES; number += 1) {
      const name =
        number === 1 ? QR_FILE_NAME : `${QR_FILE_NAME} ${String(number)}`;
      const file = path.join(folder, `${name}.png`);
      try {
        await writeNew(file, png);
        return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new Error('The QR code couldn’t be saved');
        }
      }
    }
    throw new Error('The QR code couldn’t be saved');
  }

  /** The launcher is turned off: the code shown is forgotten. */
  stop(): void {
    this.shown = null;
  }
}
