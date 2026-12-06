// SPDX-License-Identifier: GPL-3.0-or-later
// Which visit an event belongs to, and how long the person was looking at
// Offlane before it. Both are numbers counted here from a clock that is
// passed in: nothing the person did, opened or typed is part of either.
//
// A visit (a session) starts with the first event after half an hour with
// none. Time counts only while the main window is focused or the launcher
// panel is on screen, so a Mac left on overnight adds nothing.

/** A session ends after this long with no event. */
export const SESSION_GAP_MS = 30 * 60_000;

/** The most time one event may carry: a window left focused over lunch
 *  isn't an hour of use. */
export const MAX_ENGAGEMENT_MS = 30 * 60_000;

/** What an event carries when nobody was looking: Google Analytics counts
 *  a session only from events with some time on them. */
export const BACKGROUND_ENGAGEMENT_MS = 1;

/** The two numbers the core adds to every event. */
export type SessionStamp = {
  /** When the session started, in seconds. */
  session_id: number;
  /** Time in view since the event before, in milliseconds. */
  engagement_time_msec: number;
};

export type Sessions = {
  /** The main window gained or lost focus. */
  focus(focused: boolean): void;
  /** The launcher panel was shown or hidden. */
  panel(shown: boolean): void;
  /** The numbers for an event happening now. A background event (a run
   *  finishing with nothing on screen) carries the least there is, and
   *  leaves the time in view for the next event the person causes. */
  stamp(options?: { background?: boolean }): SessionStamp;
  /** Forgets the session and the time counted, as when sharing is turned
   *  off: turning it on again starts a new session. What is on screen
   *  stays as it is, because that is still true. */
  reset(): void;
};

export function createSessions(deps: { now: () => number }): Sessions {
  const { now } = deps;

  let focused = false;
  let shown = false;
  // When the current stretch in view began, or null while nothing is.
  let since: number | null = null;
  // Time in view from stretches that ended since the last event.
  let banked = 0;

  let sessionId: number | null = null;
  let lastEventAt: number | null = null;

  /** Moves the open stretch, up to now, into the bank. A clock that was
   *  set back gives no time rather than a negative one. */
  const settle = (at: number) => {
    if (since === null) return;
    banked += Math.max(0, at - since);
    since = at;
  };

  const view = (next: { focused: boolean; shown: boolean }) => {
    const at = now();
    const inView = next.focused || next.shown;
    settle(at);
    since = inView ? at : null;
    focused = next.focused;
    shown = next.shown;
  };

  return {
    focus(value) {
      if (value === focused) return;
      view({ focused: value, shown });
    },

    panel(value) {
      if (value === shown) return;
      view({ focused, shown: value });
    },

    stamp(options = {}) {
      const at = now();
      const gap = lastEventAt === null ? null : at - lastEventAt;
      if (sessionId === null || gap === null || gap >= SESSION_GAP_MS) {
        sessionId = Math.floor(at / 1000);
        // Whatever was counted before belongs to the session that ended.
        banked = 0;
        if (since !== null) since = at;
      }
      lastEventAt = at;

      if (options.background) {
        return {
          session_id: sessionId,
          engagement_time_msec: BACKGROUND_ENGAGEMENT_MS,
        };
      }

      settle(at);
      const spent = Math.round(banked);
      banked = 0;
      return {
        session_id: sessionId,
        engagement_time_msec: Math.min(
          MAX_ENGAGEMENT_MS,
          Math.max(BACKGROUND_ENGAGEMENT_MS, spent),
        ),
      };
    },

    reset() {
      sessionId = null;
      lastEventAt = null;
      banked = 0;
      if (since !== null) since = now();
    },
  };
}
