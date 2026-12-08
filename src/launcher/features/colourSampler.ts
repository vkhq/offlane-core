// SPDX-License-Identifier: GPL-3.0-or-later
// Screen Colour Sampler: Pick Colour from Screen hides the panel and shows
// macOS's colour magnifier; the colour picked is copied as hex, kept in
// Recent Colours, and said in an overlay near the pointer. Recent Colours
// lists the last ten as calculator rows, so each is drawn with its swatch
// and copied in every format a calculator's colour is. What is picked, kept
// and shown is decided in shared/launcher/colourSampler.ts; the native part
// only shows the magnifier. No Electron import: the native part, the store
// and the screen are passed in, so unit tests can load it.
import { writeColour } from '../../../shared/launcher/calc/colour';
import type { CalcAnswer } from '../../../shared/launcher/calc/types';
import {
  colourAnswer,
  colourItemId,
  type KeptColour,
  pickedColour,
  pickedOverlay,
  RECENT_COLOURS_COMMAND,
} from '../../../shared/launcher/colourSampler';
import { calcRow } from '../../../shared/launcher/commands';
import type { OverlayView } from '../../../shared/launcher/overlay';
import type { RunResult } from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';

/** Numbers as a colour's row is written: they are never grouped there. */
const POINT = { decimal: '.', group: ',' } as const;

export interface ColourSamplerDeps {
  native: () => Pick<LauncherNative, 'sampleColour'> | null;
  /** The colours kept, the newest first, and keeping one more. */
  kept: () => readonly KeptColour[];
  keep: (hex: string) => void;
  hidePanel: () => Promise<void>;
  /** Puts text on the clipboard. */
  copy: (text: string) => Promise<void>;
  /** Asks the launcher's screen for an overlay; whether it could. */
  overlay: (view: OverlayView) => boolean;
  /** Opens a view in the panel. */
  push: (view: LauncherView) => RunResult;
}

export class ColourSampler {
  /** Whether the magnifier shows now: a second pick waits for it. */
  private picking = false;

  constructor(private readonly deps: ColourSamplerDeps) {}

  /**
   * Hides the panel and has the person pick a colour. One picked is kept
   * and copied as hex, and an overlay says so; Esc leaves the clipboard
   * and Recent Colours as they were.
   */
  async pick(): Promise<RunResult> {
    const native = this.deps.native();
    if (!native?.sampleColour) {
      throw new Error('Colours can’t be picked on this Mac');
    }
    if (this.picking) throw new Error('A colour is being picked already');
    this.picking = true;
    try {
      // The panel goes first, so what is under it can be picked.
      await this.deps.hidePanel();
      const picked = await new Promise<unknown>((resolve, reject) => {
        try {
          if (!native.sampleColour?.(resolve)) {
            reject(new Error('The colour magnifier couldn’t be shown'));
          }
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      const colour = picked === null ? null : pickedColour(picked);
      if (!colour) return { kind: 'done', hide: true };
      const hex = writeColour(colour, 'hex');
      this.deps.keep(hex);
      await this.deps.copy(hex);
      this.deps.overlay(pickedOverlay(hex));
      return { kind: 'done', hide: true };
    } finally {
      this.picking = false;
    }
  }

  /** Recent Colours, the newest first, as a view. */
  view(): RunResult {
    const kept = this.deps.kept();
    return this.deps.push({
      type: 'list',
      title: RECENT_COLOURS_COMMAND.title,
      searchPlaceholder:
        kept.length === 0 ? 'No colours picked yet' : 'Search colours',
      sections: [
        {
          title: 'Picked Lately',
          items: kept.map((one) => {
            const answer = colourAnswer(one);
            return {
              id: colourItemId(one),
              ...calcRow(answer, POINT),
              keywords: [answer.copy, answer.expression],
            };
          }),
        },
      ],
    });
  }

  /** Whether `itemId` is a colour kept now. */
  has(itemId: string): boolean {
    return this.entry(itemId) !== undefined;
  }

  /** A colour kept, by its row's id, as a calculator's answer. */
  entry(itemId: string): CalcAnswer | undefined {
    const kept = this.deps.kept().find((one) => colourItemId(one) === itemId);
    return kept && colourAnswer(kept);
  }
}
