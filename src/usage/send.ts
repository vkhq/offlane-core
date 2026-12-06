// SPDX-License-Identifier: GPL-3.0-or-later
// Sends the waiting events to Google Analytics with its Measurement
// Protocol: a POST of JSON, a few events at a time. What goes in the body
// is built here from the checked events and a handful of facts about the
// install, each held to a list or a shape, so nothing else can ride along.
//
// The API secret is in the address and nowhere else, and nothing here
// logs, throws or keeps a failure's text: a network error can quote the
// address it was for. A failure is only "try again later".
//
// The clock, the timers and `fetch` are passed in, so tests run without
// waiting and without a network.
import { USER_PROPERTIES } from '../../shared/usage/catalogue';
import { checkUserProperties } from '../../shared/usage/check';
import type { UsageConfig } from './config';
import { isInstallId } from './install';
import {
  asQueued,
  MAX_AGE_MS,
  type QueuedEvent,
  type UsageQueue,
} from './queue';

/** Where events are sent. */
export const COLLECT_URL = 'https://www.google-analytics.com/mp/collect';

/** The most events Google Analytics takes in one request. */
export const BATCH_MAX = 25;

/** With this many waiting, they are sent without waiting longer. */
export const SEND_AT = 20;

/** An event waits this long at most while the network is there. */
export const SEND_AFTER_MS = 60_000;

/** The wait after a first failure. It doubles with each one after. */
export const RETRY_FIRST_MS = 60_000;

/** The longest wait between tries. */
export const RETRY_MAX_MS = 60 * 60_000;

/** A request with no answer in this long has failed. */
export const TIMEOUT_MS = 10_000;

/** The longest the core's shutdown waits for a last send. */
export const SHUTDOWN_MS = 2_000;

/** What is said of the install with each request. Each is checked before
 *  it is sent, so they are taken as they come. */
export type UsageAbout = {
  /** The catalogue's user properties, by name. */
  properties?: unknown;
  /** The country of the Mac's Region setting, as two letters. */
  country?: unknown;
  /** The version of macOS, as numbers and dots. */
  osVersion?: unknown;
  /** The language the Mac is set to. */
  language?: unknown;
};

/** The body of one request, as the Measurement Protocol has it. */
export type CollectBody = {
  client_id: string;
  timestamp_micros: number;
  user_properties: Record<string, { value: string }>;
  user_location?: { country_id: string };
  consent: { ad_user_data: 'DENIED'; ad_personalization: 'DENIED' };
  device: {
    category: 'desktop';
    operating_system: 'macOS';
    operating_system_version?: string;
    language?: string;
  };
  events: {
    name: string;
    params: Record<string, string | number>;
    timestamp_micros: number;
  }[];
};

const COUNTRY = /^[A-Z]{2}$/;
const OS_VERSION = /^\d{1,3}(?:\.\d{1,3}){0,2}$/;

/** The country in a locale such as `en-GB`, or null where it has none.
 *  This is the Region the person chose for their Mac, not where they are. */
export function countryOf(locale: string): string | null {
  try {
    const region = new Intl.Locale(locale).region;
    return region !== undefined && COUNTRY.test(region) ? region : null;
  } catch {
    return null;
  }
}

/** The address a request goes to. The id and the secret are here only. */
export function collectUrl(config: UsageConfig): string {
  const query = new URLSearchParams({
    measurement_id: config.measurementId,
    api_secret: config.apiSecret,
  });
  return `${COLLECT_URL}?${query.toString()}`;
}

/** How long to wait after so many failures in a row. */
export function retryDelay(failures: number): number {
  if (!(failures >= 1)) return RETRY_FIRST_MS;
  // Past a few doublings the answer is the longest wait anyway, and the
  // power is kept small enough to stay a whole number.
  const doublings = Math.min(Math.floor(failures) - 1, 10);
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** doublings);
}

/**
 * The body for `events`, or null where there is nothing that may be sent:
 * no valid install id, or no event that passes the check. Every event goes
 * through the check once more here, and each fact about the install is
 * left out unless it is as expected.
 */
export function buildBody(input: {
  installId: string | null;
  events: readonly QueuedEvent[];
  about: UsageAbout;
  env: UsageConfig['env'];
  now: number;
}): CollectBody | null {
  const { installId, about, env, now } = input;
  if (!isInstallId(installId)) return null;

  // Google Analytics takes a time up to 72 hours back and none ahead, so
  // a clock that was moved doesn't put an event outside that.
  const micros = (at: number) =>
    Math.min(now, Math.max(now - MAX_AGE_MS, at)) * 1000;

  const events: CollectBody['events'] = [];
  let newest = 0;
  for (const raw of input.events.slice(0, BATCH_MAX)) {
    const event = asQueued(raw);
    if (!event) continue;
    newest = Math.max(newest, event.at);
    events.push({
      name: event.name,
      params: {
        ...event.params,
        face: event.face,
        session_id: event.session_id,
        engagement_time_msec: event.engagement_time_msec,
        // Trial builds show in Google Analytics' debug view, apart from
        // the real numbers.
        ...(env === 'dev' ? { debug_mode: 1 } : {}),
      },
      timestamp_micros: micros(event.at),
    });
  }
  if (events.length === 0) return null;

  const user_properties: CollectBody['user_properties'] = {};
  for (const [key, value] of Object.entries(
    checkUserProperties(about.properties),
  )) {
    user_properties[key] = { value };
  }

  const device: CollectBody['device'] = {
    category: 'desktop',
    operating_system: 'macOS',
  };
  if (typeof about.osVersion === 'string' && OS_VERSION.test(about.osVersion)) {
    device.operating_system_version = about.osVersion;
  }
  if (
    typeof about.language === 'string' &&
    USER_PROPERTIES.locale.shape.test(about.language)
  ) {
    device.language = about.language;
  }

  const body: CollectBody = {
    client_id: installId,
    timestamp_micros: micros(newest),
    user_properties,
    // Nothing here is for advertising, and Google is told so.
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
    device,
    events,
  };
  if (typeof about.country === 'string' && COUNTRY.test(about.country)) {
    body.user_location = { country_id: about.country };
  }
  return body;
}

/** The part of `fetch` that is used. */
export type UsageFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  body?: { cancel(): Promise<void> } | null;
}>;

/** The timers that are used; a test passes its own. */
export type UsageTimers = {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export type UsageSender = {
  /** Looks at the queue and sends, or sets a time to. Called after an
   *  event is added, and once at start for what was left waiting. */
  wake(): void;
  /** Drops the time set and any request under way, and forgets when
   *  events last went, as when sharing is turned off. An answer that
   *  comes after this changes nothing. */
  stop(): void;
  /** At shutdown: sends what is waiting, in `SHUTDOWN_MS` at most, and
   *  sends nothing after. What didn't go stays in the queue's file. */
  flush(): Promise<void>;
  /** Resolves when no request is under way. */
  settled(): Promise<void>;
  /** When events last went, or null if none have since the core started. */
  lastSent(): number | null;
};

type Outcome = 'sent' | 'failed' | 'nothing';

// An answer that says to wait: the server's trouble, or ours for sending
// too much, and the same request may pass later.
const mayPassLater = (status: number) =>
  status >= 500 || status === 408 || status === 429;

export function createUsageSender(deps: {
  config: UsageConfig;
  queue: UsageQueue;
  fetch: UsageFetch;
  now: () => number;
  timers: UsageTimers;
  /** The install id, or null while sharing is off. */
  installId: () => string | null;
  about: () => UsageAbout;
  /** Told each time events went, so the state shown can change. */
  onSent?: () => void;
}): UsageSender {
  const { config, queue, now, timers } = deps;
  const url = collectUrl(config);

  let timer: { handle: unknown; at: number } | null = null;
  let failures = 0;
  // While set, nothing is tried before it: the time of the next retry.
  let retryAt: number | null = null;
  let running: Promise<void> | null = null;
  let request: AbortController | null = null;
  // Goes up when `stop` is called, so an answer to a request made before
  // it is known to be stale.
  let generation = 0;
  let closed = false;
  let last: number | null = null;

  const unset = () => {
    if (timer) timers.clear(timer.handle);
    timer = null;
  };

  async function post(body: string): Promise<Outcome | 'refused'> {
    const abort = new AbortController();
    request = abort;
    const timeout = timers.set(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: abort.signal,
      });
      // The answer's text is never read; letting it go frees the
      // connection.
      void response.body?.cancel().catch(() => {});
      if (response.ok) return 'sent';
      return mayPassLater(response.status) ? 'failed' : 'refused';
    } catch {
      return 'failed';
    } finally {
      timers.clear(timeout);
      if (request === abort) request = null;
    }
  }

  async function attempt(): Promise<Outcome> {
    const mine = generation;
    const installId = deps.installId();
    if (!isInstallId(installId)) return 'nothing';
    const batch = await queue.next(BATCH_MAX, now());
    if (mine !== generation || batch.length === 0) return 'nothing';
    const body = buildBody({
      installId,
      events: batch,
      about: deps.about(),
      env: config.env,
      now: now(),
    });
    if (!body) {
      await queue.done(batch, { sent: false });
      return 'nothing';
    }

    const outcome = await post(JSON.stringify(body));
    // Sharing was turned off while the request was out: nothing is kept
    // or counted from its answer.
    if (mine !== generation) return 'nothing';

    if (outcome === 'sent') {
      failures = 0;
      retryAt = null;
      last = now();
      await queue.done(batch, { sent: true });
      deps.onSent?.();
      return 'sent';
    }
    // An answer that says the request itself is wrong would say so every
    // time, so these events are let go rather than sent again. The wait
    // still applies before the next ones are tried.
    if (outcome === 'refused') await queue.done(batch, { sent: false });
    failures += 1;
    retryAt = now() + retryDelay(failures);
    return 'failed';
  }

  /** Sends until fewer than a full trigger's worth wait, or one fails. */
  function run(): Promise<void> {
    running ??= (async () => {
      try {
        let outcome = await attempt();
        while (outcome === 'sent' && !closed && queue.size() >= SEND_AT) {
          outcome = await attempt();
        }
      } catch {
        // Nothing here may reach the caller; the next wake tries again.
      } finally {
        running = null;
      }
      plan();
    })();
    return running;
  }

  /** Decides when to send next, from what is waiting. */
  function plan() {
    if (closed || running) return;
    if (queue.size() === 0 || !isInstallId(deps.installId())) {
      unset();
      return;
    }
    const at = now();
    let due: number;
    if (retryAt !== null) due = retryAt;
    else if (queue.size() >= SEND_AT) due = at;
    else due = (queue.oldest() ?? at) + SEND_AFTER_MS;

    if (due <= at) {
      unset();
      void run();
      return;
    }
    if (timer && timer.at === due) return;
    unset();
    const handle = timers.set(() => {
      timer = null;
      retryAt = null;
      void run();
    }, due - at);
    timer = { handle, at: due };
  }

  return {
    wake: plan,

    stop() {
      generation += 1;
      unset();
      request?.abort();
      failures = 0;
      retryAt = null;
      // When events last went is part of what is forgotten.
      last = null;
    },

    async flush() {
      if (closed) return;
      closed = true;
      unset();
      let expired = false;
      let release = () => {};
      const deadline = new Promise<void>((resolve) => {
        release = resolve;
      });
      const limit = timers.set(() => {
        expired = true;
        request?.abort();
        release();
      }, SHUTDOWN_MS);
      const work = (async () => {
        await running;
        // One go at each batch, whatever wait a failure had set: this is
        // the last chance before the core is gone.
        while (!expired && queue.size() > 0) {
          if ((await attempt()) !== 'sent') break;
        }
      })().catch(() => {});
      await Promise.race([work, deadline]);
      timers.clear(limit);
    },

    settled: async () => {
      while (running) await running;
    },

    lastSent: () => last,
  };
}
