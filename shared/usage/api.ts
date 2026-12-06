// SPDX-License-Identifier: GPL-3.0-or-later
// What a client is told about sharing anonymous usage data: whether this
// build can share at all, what the person answered, and what was sent, for
// them to look at. Types only: no Electron, Node or React, so the app's
// pages use them as they are.
import type { Face } from './catalogue';
import type { UsageEvent } from './check';

/** The topic that tells of the state whenever it changes. */
export const USAGE_TOPIC = 'usage';

/** How sharing stands now. */
export type UsageState = {
  /** This build has somewhere to send to. One made from source has not. */
  available: boolean;
  /** The person turned sharing on. */
  on: boolean;
  /** The question was answered, either way. */
  asked: boolean;
  /** How many events wait to be sent. */
  queued: number;
  /** When events last went, in milliseconds, or null if none have since
   *  the core started. */
  lastSent: number | null;
};

/** An event that was sent, as the person is shown it. */
export type UsageSent = UsageEvent & { face: Face; at: number };

/** What `usage.track` is given. Nothing in it is trusted: a name or a value
 *  the catalogue doesn't list is dropped, and the answer is the same. */
export type UsageTrackParams = {
  name: string;
  params?: Record<string, string | number | boolean>;
};
