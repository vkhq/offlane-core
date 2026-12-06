// SPDX-License-Identifier: GPL-3.0-or-later
// Sharing anonymous usage data, as one service: the person's answer, the
// install id, the events waiting and the sending of them. It is the only
// owner of the usage folder while the core runs, so turning sharing off or
// erasing everything is done here, in one place, and leaves nothing behind
// on disk or in memory.
//
// Nothing is kept or sent until the person turns sharing on, and nothing at
// all in a build with nowhere to send to. Every event goes through the
// catalogue's check, whoever reports it, and a client may report only what
// the main window alone can see.
//
// Everything that changes what is kept takes its turn, one after another,
// so an event reported while sharing is being turned off is never kept
// after it. No Electron import: the folder, the clock, the timers, `fetch`
// and the facts about the install are passed in.
import type { UsageSent, UsageState } from '../../shared/usage/api';
import {
  type Face,
  isAppEvent,
  LAUNCHER_KINDS,
  type UsageEventName,
  type UsageParams,
} from '../../shared/usage/catalogue';
import { check, type UsageEvent } from '../../shared/usage/check';
import type { UsageConfig } from './config';
import {
  clearUsageData,
  type Consent,
  eraseUsage,
  markUsageAsked,
  NO_CONSENT,
  tidyUsage,
  turnUsageOff,
  turnUsageOn,
} from './consent';
import { readInstallId } from './install';
import { createUsageQueue } from './queue';
import {
  createUsageSender,
  type UsageAbout,
  type UsageFetch,
  type UsageSender,
  type UsageTimers,
} from './send';
import { createSessions } from './session';

export type { UsageSent, UsageState };

export type UsageServiceDeps = {
  /** The usage folder, under the core's data folder. */
  dir: string;
  /** Where to send to, read once at start; null where this build has
   *  nowhere, which turns the whole of this off. */
  config: () => Promise<UsageConfig | null>;
  fetch: UsageFetch;
  now: () => number;
  timers: UsageTimers;
  /** What is said of the install with each request. */
  about: () => UsageAbout;
  /** Told the state each time it changes. */
  onState?: (state: UsageState) => void;
  /** Makes an install id; a test gives its own. */
  makeId?: () => string;
};

/** Who an event came from, and whether anyone was looking. */
export type UsageFrom = {
  face: Face;
  /** Nothing was on screen, as when a run finishes by itself. */
  background?: boolean;
};

export type UsageService = {
  /** Reads the person's answer and what a run before left, and sends what
   *  was waiting. Everything else here waits for it. */
  start(): Promise<void>;
  state(): Promise<UsageState>;
  /** Turns sharing on or off. Off deletes the id, the events waiting and
   *  the list of those sent; on makes a new id. On does nothing in a build
   *  with nowhere to send to. */
  set(on: boolean): Promise<UsageState>;
  /** Notes that the question was answered without sharing turned on. */
  asked(): Promise<UsageState>;
  /** An event the core saw itself. Dropped while sharing is off, and if
   *  it isn't as the catalogue has it. Never throws. */
  record<N extends UsageEventName>(
    name: N,
    params: UsageParams<N>,
    from: UsageFrom,
  ): Promise<void>;
  /** An event a client reports, which is untrusted: only the desktop app
   *  may report one, and only what the main window alone sees. Anything
   *  else is dropped without a word. Never throws. */
  report(raw: unknown, by: 'app' | 'launcher' | 'grant'): Promise<void>;
  /** The main window gained or lost focus, on `connection`. */
  focus(focused: boolean, connection?: string): void;
  /** The launcher panel was shown or hidden. */
  panel(shown: boolean): void;
  /** A connection closed: a window it said was focused no longer is. */
  forgetConnection(connection: string): void;
  /** The last events sent, oldest first. */
  recent(): Promise<UsageSent[]>;
  /** Erase All: everything goes, the answer with it. */
  erase(): Promise<void>;
  /** Sends what is waiting, briefly, and takes nothing after. */
  shutdown(): Promise<void>;
};

const isPlain = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

export function createUsageService(deps: UsageServiceDeps): UsageService {
  const { dir, now } = deps;
  const queue = createUsageQueue({ dir });
  const sessions = createSessions({ now });

  // Null until read, and for good in a build with nowhere to send to.
  let sender: UsageSender | null = null;
  let consent: Consent = { ...NO_CONSENT };
  let installId: string | null = null;
  // Which launcher the app said it uses when it loaded: said of the
  // install with each request. Kept in memory only.
  let launcherKind: string | null = null;
  // The connection whose window is focused, so its closing ends that.
  let focusedOn: string | null = null;
  let closed = false;
  let told = '';

  const snapshot = (): UsageState => ({
    available: sender !== null,
    on: consent.on,
    asked: consent.asked,
    queued: queue.size(),
    lastSent: sender?.lastSent() ?? null,
  });

  /** Tells the state, if it isn't what was last told. */
  const changed = () => {
    const state = snapshot();
    const text = JSON.stringify(state);
    if (text === told) return;
    told = text;
    try {
      deps.onState?.(state);
    } catch {
      // Whoever listens never stops the work here.
    }
  };

  const about = (): UsageAbout => {
    const base = deps.about();
    return {
      ...base,
      properties: {
        ...(isPlain(base.properties) ? base.properties : {}),
        ...(launcherKind === null ? {} : { launcher_kind: launcherKind }),
      },
    };
  };

  /** Whether events are kept now: only with somewhere to send them, the
   *  person's yes and the id made when they gave it. */
  const sharing = () =>
    !closed && sender !== null && consent.on && installId !== null;

  let loaded: Promise<void> | null = null;
  const load = async () => {
    const config = await deps.config().catch(() => null);
    consent = await tidyUsage(dir);
    if (consent.on) {
      installId = await readInstallId(dir);
      // A yes with no id isn't a yes to a new one: the person is asked to
      // turn sharing on again rather than counted as someone new.
      if (installId === null) {
        consent = await turnUsageOff(dir).catch(() => ({
          on: false,
          asked: true,
        }));
      }
    }
    if (config) {
      sender = createUsageSender({
        config,
        queue,
        fetch: deps.fetch,
        now,
        timers: deps.timers,
        installId: () => (consent.on ? installId : null),
        about,
        onSent: changed,
      });
    }
    if (sharing()) {
      await queue.open(now());
      sender?.wake();
    }
    told = JSON.stringify(snapshot());
  };

  // One thing at a time, each after the first reading. A step that fails
  // fails its caller and no one after it.
  let turn: Promise<void> = Promise.resolve();
  const inTurn = <T>(step: () => Promise<T> | T): Promise<T> => {
    const result = turn.then(async () => {
      await (loaded ??= load().catch(() => {}));
      return step();
    });
    turn = result.then(
      () => {},
      () => {},
    );
    return result;
  };

  /** Forgets everything held in memory that sharing made, and stops any
   *  request under way: an answer that comes after changes nothing. */
  const forget = () => {
    installId = null;
    sender?.stop();
    sessions.reset();
  };

  /** Keeps a checked event to send. `at` is when it happened, which may be
   *  a moment before its turn came. */
  const keep = async (event: UsageEvent, from: UsageFrom, at: number) => {
    if (!sharing()) return;
    const stamp = sessions.stamp({ background: from.background === true });
    await queue.add({ ...event, face: from.face, ...stamp, at });
    sender?.wake();
    changed();
  };

  const turnOff = async () => {
    consent = { on: false, asked: true };
    forget();
    let failure: unknown = null;
    // The answer is written first, then everything else is deleted.
    await turnUsageOff(dir).catch((error: unknown) => {
      failure = error;
    });
    // The queue's own files once more, after any write of its own that was
    // under way, and then whatever such a write left.
    await queue.clear();
    await clearUsageData(dir).catch((error: unknown) => {
      failure ??= error;
    });
    changed();
    // The reason may name a file, so it isn't passed on.
    if (failure) throw new Error('Couldn’t delete the usage data.');
  };

  const turnOn = async () => {
    // Nowhere to send to, so there is nothing to turn on; and a second yes
    // is the first one still.
    if (closed || sender === null || sharing()) return;
    try {
      const made = await turnUsageOn(dir, deps.makeId);
      await queue.open(now());
      consent = made.consent;
      installId = made.installId;
    } catch {
      // Half turned on is off, with nothing kept.
      await turnOff().catch(() => {});
      throw new Error('Couldn’t turn sharing on.');
    }
    await keep({ name: 'usage_on', params: {} }, { face: 'core' }, now());
    changed();
  };

  return {
    start: () => inTurn(() => {}),

    state: () => inTurn(snapshot),

    set: (on) =>
      inTurn(async () => {
        if (on) await turnOn();
        else await turnOff();
        return snapshot();
      }),

    asked: () =>
      inTurn(async () => {
        if (!consent.asked) {
          try {
            consent = await markUsageAsked(dir);
          } catch {
            throw new Error('Couldn’t save your answer.');
          }
          changed();
        }
        return snapshot();
      }),

    record(name, params, from) {
      const at = now();
      return inTurn(() => {
        const event = check({ name, params });
        return event ? keep(event, from, at) : undefined;
      }).catch(() => {});
    },

    report(raw, by) {
      const at = now();
      return inTurn(() => {
        if (by !== 'app') return undefined;
        // Checked whole, as it came: anything beside the name and the
        // values drops it.
        const event = check(raw);
        if (!event || !isAppEvent(event.name)) return undefined;
        if (event.name === 'desktop_loaded') {
          const kind = event.params.launcher_kind;
          if ((LAUNCHER_KINDS as readonly string[]).includes(kind)) {
            launcherKind = kind;
          }
        }
        return keep(event, { face: 'window' }, at);
      }).catch(() => {});
    },

    focus(focused, connection) {
      // Losing focus is heard only from the connection that has it, or one
      // window's going would end another's.
      if (!focused && focusedOn !== null && connection !== focusedOn) return;
      focusedOn = focused ? (connection ?? null) : null;
      sessions.focus(focused);
    },

    panel: (shown) => sessions.panel(shown),

    forgetConnection(connection) {
      if (focusedOn !== connection) return;
      focusedOn = null;
      sessions.focus(false);
    },

    recent: () => inTurn(() => (sharing() ? queue.recent() : [])),

    erase: () =>
      inTurn(async () => {
        consent = { ...NO_CONSENT };
        forget();
        let failure: unknown = null;
        await eraseUsage(dir).catch((error: unknown) => {
          failure = error;
        });
        // After any write of the queue's that was under way, which may
        // have made the folder's files again.
        await queue.clear();
        await eraseUsage(dir).catch((error: unknown) => {
          failure ??= error;
        });
        changed();
        if (failure) throw new Error('Couldn’t delete the usage data.');
      }),

    async shutdown() {
      await inTurn(() => {
        closed = true;
      }).catch(() => {});
      await sender?.flush();
    },
  };
}
