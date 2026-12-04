// SPDX-License-Identifier: GPL-3.0-or-later
// What the core tells whoever listens: a job moved on, a toolkit changed,
// History changed. The core says it once, here, and never sends to a window
// itself; the app forwards what its pages follow, and later each connection
// gets what its scopes allow. Each topic is named as the page's channel for
// it always was, so the pages see no change.

import type { OwnerKey } from '../../shared/core/owner';

/** One thing the core says: its topic and what goes with it. `owner`, when
 *  given, addresses it to that caller's connection alone, such as what the
 *  launcher's service tells the one connection that is its screen. */
export type CoreEvent = { topic: string; data: unknown; owner?: OwnerKey };

export type CoreListener = (event: CoreEvent) => void;

export class EventHub {
  private readonly listeners = new Set<CoreListener>();

  /** Hears every event from now on; the function given back stops that. */
  on(listener: CoreListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Tells every listener. One that throws is logged, and the others are
   *  still told: a face that fails never stops the core's work. */
  emit(topic: string, data: unknown, owner?: OwnerKey): void {
    const event: CoreEvent =
      owner === undefined ? { topic, data } : { topic, data, owner };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error(`[events] a listener to ${topic} failed:`, error);
      }
    }
  }
}
