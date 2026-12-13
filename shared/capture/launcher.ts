// SPDX-License-Identifier: GPL-3.0-or-later
// What the launcher shows as a capture is taken from it or by hotkey: a
// short note by the pointer once it is kept, or why it wasn't.
//
// Pure: no Electron, Node or React here.
import type { OverlayView } from '../launcher/overlay';
import type { Capture } from './types';

export const CAPTURE_OVERLAY_ID = 'capture';
export const CAPTURE_OVERLAY_MS = 1600;

/** The note for a capture kept: its size in pixels. */
export function capturedNote(capture: Pick<Capture, 'width' | 'height'>) {
  const view: OverlayView = {
    type: 'overlay',
    id: CAPTURE_OVERLAY_ID,
    place: { at: 'pointer' },
    content: {
      kind: 'hud',
      title: 'Capture Taken',
      detail: `${capture.width} × ${capture.height}`,
      tone: 'done',
    },
    clickThrough: true,
    ms: CAPTURE_OVERLAY_MS,
  };
  return view;
}
