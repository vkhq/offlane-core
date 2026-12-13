// SPDX-License-Identifier: GPL-3.0-or-later
// Paste in Order: copies picked in Clipboard History, or collected as they
// are copied, pasted back one at a time by Paste Next in Order (which is
// given a hotkey), with a small count at the top of the screen; or all at
// once, with something between them. It ends with the last one pasted,
// after 10 minutes unused, on Esc, as a password field takes the keys, or
// as clipboard history or the launcher is turned off.
//
// Nothing copied is kept here: only the copies' numbers in clipboard
// history, in memory, so one deleted meanwhile is skipped and nothing is
// left when it ends. What it decides is in
// shared/launcher/clipboard/inOrder.ts. No Electron import: what reaches
// outside is passed in, so unit tests run it with fakes.
import {
  collected,
  finished,
  IN_ORDER_OVERLAY_ID,
  inOrderOverlay,
  type InOrder,
  type InOrderNote,
  isJoinWith,
  joinTexts,
  type JoinWith,
  startCollecting,
  startPasting,
  takeNext,
  togglePick,
} from '../../../../shared/launcher/clipboard/inOrder';
import type { PasteContent } from '../../../../shared/launcher/effects';
import { ESCAPE_KEY_CODE } from '../../../../shared/launcher/speakToType';
import type { OverlayView } from '../../../../shared/launcher/overlay';
import type { RunResult } from '../../../../shared/launcher/types';
import type { InputMonitor } from '../../../input/monitor';
import type { ClipHistory } from './history';

/** Its name to the input monitor, which tells it of Esc. */
export const IN_ORDER_OWNER = 'paste-in-order';

export interface PasteInOrderDeps {
  history: Pick<
    ClipHistory,
    'state' | 'get' | 'body' | 'image' | 'hashOf' | 'touch' | 'mac'
  >;
  /** Whether clipboard history is turned on. */
  enabled: () => boolean;
  /** Tells the watcher that what Offlane puts on the clipboard isn't a new
   *  copy. */
  ownCopy(hash: string, kind: 'text' | 'image'): void;
  /** Whether pasting can be done now: Accessibility is allowed, and no
   *  password field has the keys. */
  pasteReady(): boolean;
  /** Whether a password field has the keys now. */
  secureInput(): boolean;
  /** Pastes into the app in front, the panel hidden by then; whether it
   *  was. */
  paste(content: PasteContent): Promise<boolean>;
  writeText(text: string): Promise<void>;
  writeImage(png: Uint8Array): Promise<void>;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
  /** Shows the count; whether it could. */
  overlay(view: OverlayView): boolean;
  hideOverlay(id: string): void;
  /** The one input monitor, which hears Esc where macOS allows it. Without
   *  it, Stop Paste in Order and the time end it. */
  monitor?: Pick<InputMonitor, 'set' | 'remove'>;
  /** Paste Next in Order's hotkey, as it is shown, if it has one. */
  hotkey: () => string | null;
  now?: () => number;
  /** A timer that doesn't keep the process running. */
  later?: (run: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

function unrefTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

export class PasteInOrder {
  /** The one under way. */
  private state: InOrder | null = null;
  /** Its timer, which ends it once unused for too long. */
  private cancelTimer: (() => void) | null = null;
  /** The copies picked in Clipboard History this show, in order. */
  private picks: number[] = [];
  /** Rises with each press, so one that waited on another is dropped. */
  private presses = 0;

  constructor(private readonly deps: PasteInOrderDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[paste-in-order] ${message}`);
  }

  /** Whether one is under way: collecting, or pasting. */
  active(): 'collect' | 'paste' | null {
    return this.state?.mode ?? null;
  }

  // ---- Picking, in Clipboard History

  /** Picks a copy, or unpicks it; whether it is picked now. */
  pick(id: number): boolean {
    this.picks = togglePick(this.picks, id);
    return this.picks.includes(id);
  }

  /** Where a copy is among those picked, from 1; null if it isn't. */
  placeOf(id: number): { place: number; total: number } | null {
    const at = this.picks.indexOf(id);
    return at < 0 ? null : { place: at + 1, total: this.picks.length };
  }

  picked(): readonly number[] {
    return this.picks;
  }

  /** The panel hid: what was picked in it is forgotten. */
  clearPicks(): void {
    this.picks = [];
  }

  /** Throws why it can't be used: clipboard history is off or not open. */
  private check(): void {
    if (!this.deps.enabled() || this.deps.history.state().state !== 'open') {
      throw new Error('Clipboard history is off. Turn it on in Settings.');
    }
  }

  // ---- Starting

  /** Starts pasting the copies picked, in the order picked. */
  async pasteInOrder(): Promise<RunResult> {
    this.check();
    const picked = this.picks.filter((id) => this.deps.history.get(id));
    const state = startPasting(picked, this.now());
    if (!state) {
      throw new Error('Choose copies with Add to Paste in Order first.');
    }
    this.begin(state, {
      kind: 'ready',
      total: state.ids.length,
      hotkey: this.deps.hotkey(),
    });
    this.picks = [];
    await this.deps.hidePanel();
    return { kind: 'done', hide: true };
  }

  /** Starts collecting: each copy from now on is kept to paste in order. */
  async collect(): Promise<RunResult> {
    this.check();
    this.begin(startCollecting(this.now()), {
      kind: 'collecting',
      count: 0,
      hotkey: this.deps.hotkey(),
    });
    await this.deps.hidePanel();
    return { kind: 'done', hide: true };
  }

  /** Puts one in place of any under way, with its note and its Esc. */
  private begin(state: InOrder, note: InOrderNote): void {
    this.state = state;
    this.presses += 1;
    this.note(note);
    this.listenForEsc();
    this.keepTimer();
  }

  /** A copy was kept by clipboard history: taken only while collecting. */
  copied(id: number | null): void {
    if (id === null || !this.state) return;
    const next = collected(this.state, id, this.now());
    if (!next) return;
    this.state = next;
    this.note({
      kind: 'collecting',
      count: next.ids.length,
      hotkey: this.deps.hotkey(),
    });
    this.keepTimer();
  }

  // ---- Pasting

  /**
   * Paste Next in Order: pastes the next one, and shows how far it is.
   * Where pasting isn't allowed, it is copied for ⌘V instead. Stops as a
   * password field has the keys, and never pastes there.
   */
  async next(): Promise<RunResult> {
    const state = this.state;
    if (!state) {
      throw new Error(
        'Nothing is waiting to be pasted in order. Pick copies in Clipboard History, or use Start Collecting.',
      );
    }
    if (!this.deps.enabled() || this.deps.history.state().state !== 'open') {
      this.end('stopped');
      throw new Error('Clipboard history is off, so Paste in Order stopped.');
    }
    if (this.deps.secureInput()) {
      this.end('secure');
      return { kind: 'done', hide: true };
    }
    const step = takeNext(
      state,
      (id) => this.deps.history.get(id) !== null,
      this.now(),
    );
    switch (step.kind) {
      case 'expired':
        this.end('expired');
        return { kind: 'done', hide: true };
      case 'empty':
        this.end('done');
        return { kind: 'done', hide: true };
      case 'nothing-yet':
        throw new Error(
          'Nothing has been collected yet. Copy something first.',
        );
    }
    const press = (this.presses += 1);
    this.state = step.state;
    const content = await this.contentOf(step.id);
    // Stopped, or another press, while it was read.
    if (press !== this.presses || this.state !== step.state) {
      return { kind: 'done', hide: true };
    }
    if (!content) {
      // Deleted as it was read: the next press goes on with the rest.
      return { kind: 'done', hide: true };
    }
    this.deps.ownCopy(
      content.hash,
      'png' in content.content ? 'image' : 'text',
    );
    if (this.deps.pasteReady()) {
      if (!(await this.deps.paste(content.content))) {
        await this.write(content.content);
        this.deps.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
      }
    } else {
      await this.write(content.content);
      this.deps.tell(
        'Copied',
        'Press ⌘V. To paste at once, allow Accessibility in Settings.',
      );
    }
    this.deps.history.touch(content.hash);
    if (this.state !== step.state) return { kind: 'done', hide: true };
    this.note({ kind: 'pasted', place: step.place, total: step.total });
    if (finished(step.state) || step.place === step.total) this.end(null);
    else this.keepTimer();
    return { kind: 'done', hide: true };
  }

  /**
   * Paste All Together: the texts picked, in order, as one, with `how`
   * between them. Pictures can't be joined to text, so they are refused.
   */
  async together(how: unknown): Promise<RunResult> {
    this.check();
    if (!isJoinWith(how)) throw new Error('That isn’t a way to join them');
    const texts: string[] = [];
    for (const id of this.picks) {
      const row = this.deps.history.get(id);
      if (!row) continue;
      if (row.kind === 'image') {
        throw new Error('Only text can be pasted together. Unpick pictures.');
      }
      const body = this.deps.history.body(id);
      if (body) texts.push(body.toString());
    }
    if (texts.length === 0) {
      throw new Error('Choose copies with Add to Paste in Order first.');
    }
    const text = joinTexts(texts, how as JoinWith);
    this.picks = [];
    // What is put on the clipboard to paste it isn't a new copy.
    const hash = this.deps.history.mac('text', text);
    if (hash) this.deps.ownCopy(hash, 'text');
    if (this.deps.pasteReady() && (await this.deps.paste({ text }))) {
      return { kind: 'done', hide: true };
    }
    await this.deps.writeText(text);
    await this.deps.hidePanel();
    this.deps.tell(
      'Copied',
      this.deps.pasteReady()
        ? 'It couldn’t be pasted there. Press ⌘V.'
        : 'Press ⌘V. To paste at once, allow Accessibility in Settings.',
    );
    return { kind: 'done', hide: true };
  }

  private async write(content: PasteContent): Promise<void> {
    if ('png' in content) await this.deps.writeImage(content.png);
    else await this.deps.writeText(content.text);
  }

  /** A copy's content and hash; null if it is gone. */
  private async contentOf(
    id: number,
  ): Promise<{ hash: string; content: PasteContent } | null> {
    const { history } = this.deps;
    const row = history.get(id);
    const hash = history.hashOf(id);
    if (!row || !hash) return null;
    if (row.kind === 'image') {
      const png = await history.image(id);
      return png ? { hash, content: { png } } : null;
    }
    const body = history.body(id);
    return body ? { hash, content: { text: body.toString() } } : null;
  }

  // ---- Ending

  /** Stop Paste in Order, or Esc. */
  stop(): RunResult {
    if (this.state) this.end('stopped');
    return { kind: 'done', hide: true };
  }

  /** Ends it, if one is under way, saying why (or leaving the last count
   *  showing, for null); nothing of it is left. */
  end(why: Extract<InOrderNote, { kind: 'ended' }>['why'] | null): void {
    if (!this.state) return;
    this.state = null;
    this.presses += 1;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.deps.monitor?.remove(IN_ORDER_OWNER);
    if (why === null) return;
    if (!this.note({ kind: 'ended', why })) {
      this.deps.hideOverlay(IN_ORDER_OVERLAY_ID);
    }
  }

  /** Clipboard history or the launcher was turned off: it ends at once,
   *  with what was picked, and its note goes. */
  turnedOff(): void {
    this.picks = [];
    if (!this.state) return;
    this.end(null);
    this.deps.hideOverlay(IN_ORDER_OVERLAY_ID);
  }

  private note(note: InOrderNote): boolean {
    return this.deps.overlay(inOrderOverlay(note));
  }

  /** Esc ends it, where the input monitor can hear it. Only heard: Esc
   *  still reaches the app. */
  private listenForEsc(): void {
    const set = this.deps.monitor?.set(IN_ORDER_OWNER, {
      rules: { keys: [{ id: 'esc', key: ESCAPE_KEY_CODE }] },
      match: (match) => {
        if (match.id === 'esc' && match.kind === 'down') this.stop();
      },
    });
    if (set && !set.ok) this.log(`Esc can’t be heard: ${set.error}`);
  }

  /** Ends it once unused for too long, from now. */
  private keepTimer(): void {
    const state = this.state;
    if (!state) return;
    this.cancelTimer?.();
    const later = this.deps.later ?? unrefTimer;
    this.cancelTimer = later(
      () => {
        if (this.state) this.end('expired');
      },
      Math.max(0, state.until - this.now()),
    );
  }
}
