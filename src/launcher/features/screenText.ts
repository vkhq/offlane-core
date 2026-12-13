// SPDX-License-Identifier: GPL-3.0-or-later
// Copy Text from Screen: hides the panel, has the person pick an area with
// macOS's own selection, reads the text and any QR code or barcode in it,
// and copies the text, or offers the codes in a view. The picture is
// written to a folder of the launcher's own and deleted as soon as it has
// been read, whether that went well, was cancelled or failed; whatever a
// core that stopped half-way left there is cleared the next time it starts.
// What is copied, offered and opened is decided in
// shared/launcher/screenText.ts. No Electron import: the selection, the
// readers, the clipboard and the screen are passed in, so unit tests can
// load it.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import type { FoundCode } from '../../../shared/helper/protocol';
import type { OverlayView } from '../../../shared/launcher/overlay';
import {
  allowView,
  codeContent,
  isScreenTextId,
  offerView,
  rowActions,
  SCREEN_ALLOW_ID,
  SCREEN_TEXT_ROW_ID,
  screenCodeOf,
  screenNote,
  screenOutcome,
} from '../../../shared/launcher/screenText';
import type {
  ActionDescriptor,
  RunResult,
} from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import { runHelper } from '../../helper/run';
import type { ReadPicture } from '../screenshots/queue';

/** macOS's own screen capture, which draws the selection itself. */
const SCREENCAPTURE = '/usr/sbin/screencapture';

/** Has the person pick an area of the screen with macOS's own selection,
 *  written at `file` as PNG, with no sound: resolves once they have picked
 *  one or pressed Esc (then nothing is written), and ends the selection
 *  if `signal` is aborted. */
export type CaptureArea = (file: string, signal: AbortSignal) => Promise<void>;

/** The app's own: `screencapture -i -x`, which needs no permission of its
 *  own beyond Screen Recording. */
export const appCaptureArea: CaptureArea = (file, signal) =>
  new Promise<void>((resolve) => {
    execFile(SCREENCAPTURE, ['-i', '-x', '-t', 'png', file], { signal }, () =>
      resolve(),
    );
  });

/** The codes in a picture; null where they can't be looked for here. */
export type ReadCodes = (
  file: string,
  signal: AbortSignal,
) => Promise<FoundCode[] | null>;

/** The app's own: macOS's Vision, in the helper. A helper that isn't
 *  there, or fails, finds none: the text is still read. */
export const appReadCodes: ReadCodes = async (file, signal) => {
  try {
    return (await runHelper('read-codes', { image: file }, { signal })).codes;
  } catch {
    return null;
  }
};

export interface ScreenTextDeps {
  /** The launcher's own folder the pictures are written in. */
  folder: string;
  capture: CaptureArea;
  /** Reads the text in a picture, on the first engine that can. */
  read: ReadPicture;
  readCodes: ReadCodes;
  /** Whether Offlane may read the screen, and asking for it. */
  screenRecording: () => boolean;
  askScreenRecording: () => Promise<void>;
  hidePanel: () => Promise<void>;
  /** Puts text on the clipboard. */
  copy: (text: string) => Promise<void>;
  /** Hides the panel and opens a web link. */
  open: (url: string) => void;
  /** Asks the launcher's screen for an overlay; whether it could. */
  overlay: (view: OverlayView) => boolean;
  /** Opens a view in the panel. */
  push: (view: LauncherView) => RunResult;
}

/** What the last reading offered in its view: kept in memory only, until
 *  the next reading or the launcher is turned off. */
interface Offered {
  text: string | null;
  codes: FoundCode[];
}

const notOffered = () => new Error('That isn’t offered');

export class ScreenText {
  private offered: Offered | null = null;
  /** The reading under way: a second is refused meanwhile, and turning the
   *  launcher off ends it. */
  private running: AbortController | null = null;

  constructor(private readonly deps: ScreenTextDeps) {}

  /** Deletes any picture a core that stopped half-way left behind. */
  async clearLeftovers(): Promise<void> {
    await rm(this.deps.folder, { recursive: true, force: true });
  }

  /**
   * Hides the panel and has the person pick an area; its text is copied,
   * or its codes offered. Esc leaves everything as it was. Where Screen
   * Recording isn't allowed, nothing is taken and a row asks for it.
   */
  async start(): Promise<RunResult> {
    if (!this.deps.screenRecording()) return this.deps.push(allowView());
    if (this.running) throw new Error('An area is being picked already');
    const controller = new AbortController();
    this.running = controller;
    const { signal } = controller;
    const file = path.join(this.deps.folder, `${randomUUID()}.png`);
    try {
      // The panel goes first, so what is under it can be picked.
      await this.deps.hidePanel();
      await mkdir(this.deps.folder, { recursive: true, mode: 0o700 });
      await this.deps.capture(file, signal);
      if (signal.aborted || !(await exists(file))) {
        return { kind: 'done', hide: true };
      }
      const [read, codes] = await Promise.all([
        this.deps.read(file, signal),
        this.deps.readCodes(file, signal).catch(() => null),
      ]);
      // Gone as soon as it has been read: nothing below needs it.
      await removeFile(file);
      if (signal.aborted) return { kind: 'done', hide: true };
      const outcome = screenOutcome({
        // A picture no engine could read has no text; where no engine
        // could be used at all, that is said instead.
        text: read.ok ? read.text : read.blame === 'engine' ? null : '',
        codes,
      });
      if (outcome.kind === 'offer') {
        this.offered = { text: outcome.text, codes: outcome.codes };
        return this.deps.push(offerView(outcome));
      }
      if (outcome.kind === 'copy') await this.deps.copy(outcome.text);
      this.deps.overlay(screenNote(outcome));
      return { kind: 'done', hide: true };
    } finally {
      await removeFile(file);
      if (this.running === controller) this.running = null;
    }
  }

  /** Whether `itemId` is a row this view has out now. */
  has(itemId: string): boolean {
    if (!isScreenTextId(itemId)) return false;
    if (itemId === SCREEN_ALLOW_ID) return true;
    return this.rowActions(itemId).length > 0;
  }

  private rowActions(itemId: string) {
    return rowActions(
      itemId,
      this.offered?.codes ?? null,
      this.offered?.text ?? null,
    );
  }

  /** What a row offers, as the ⌘K panel lists it. */
  actions(
    item: Extract<CheckedItem, { kind: 'screen-code' }>,
  ): ActionDescriptor[] {
    const own = this.rowActions(item.itemId);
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

  /** Does what the page asked to a row: only what that row offers. */
  async run(
    run: Extract<CheckedRun, { kind: 'screen-code' }>,
  ): Promise<RunResult> {
    const { itemId, action } = run;
    if (!this.rowActions(itemId).includes(action)) throw notOffered();
    if (action === 'allow-screen-recording') {
      await this.deps.askScreenRecording();
      return { kind: 'done', hide: true };
    }
    const text =
      itemId === SCREEN_TEXT_ROW_ID
        ? this.offered?.text
        : this.offered?.codes[screenCodeOf(itemId) ?? -1]?.text;
    if (!text) throw notOffered();
    if (action === 'copy-screen-text') {
      await this.deps.copy(text);
      return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
    }
    // Only a link that passes the checks is ever opened, as it was shown.
    const content = codeContent(text);
    if (action !== 'open-link' || content.kind !== 'link') throw notOffered();
    this.deps.open(content.url);
    return { kind: 'done', hide: true };
  }

  /** The launcher is turned off: a selection or reading under way ends,
   *  and what was found is forgotten. */
  stop(): void {
    this.running?.abort();
    this.running = null;
    this.offered = null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function removeFile(file: string): Promise<void> {
  await rm(file, { force: true }).catch((error: unknown) =>
    console.error(
      '[launcher] A picture of the screen couldn’t be deleted:',
      error,
    ),
  );
}
