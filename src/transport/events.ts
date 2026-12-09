// SPDX-License-Identifier: GPL-3.0-or-later
// Tells each connection what it asked to follow, and only what it may see.
// The core says each thing once (through its hub); here that is sent to every
// connection that subscribed to the topic and holds its scope. A job topic
// goes to a caller that may only see its own jobs only when the job is its
// own. A connection that stops reading is never allowed to make the core hold
// more and more for it: once 4 MiB wait unsent, events for it are dropped,
// counted, and it is told it lagged so it asks again; answers to its calls
// are never dropped. Topics that carry a whole state keep only the latest for
// such a connection, and the same state twice in a row is told once.

import type { CallOutcome, CoreError } from '../../shared/core/errors';
import { onConnection, type OwnerKey } from '../../shared/core/owner';
import {
  mayHold,
  type Principal,
  type PrincipalKind,
} from '../../shared/core/principal';
import type { Scope } from '../../shared/core/scopes';
import {
  EVENT_METHOD,
  isTopic,
  jobIdOf,
  type JobFamily,
  LAGGED_TOPIC,
  SUBSCRIBE_METHOD,
  type SubscribeResult,
  type Topic,
  type TopicRule,
  topicRules,
  topicsParam,
  TopicsRefused,
  UNSUBSCRIBE_METHOD,
} from '../../shared/core/topics';
import { ErrorCode, type Notification } from '../../shared/core/wire';
import type { Connection } from './server';

/** Bytes a connection may have waiting unsent before its events are held. */
export const SEND_CAP_BYTES = 4 * 1024 * 1024;

/** How often a connection that fell behind is looked at again. */
export const DRAIN_CHECK_MS = 50;

/**
 * Jobs a connection is remembered to have been told of, so it also hears
 * when each goes. Far more than a grant may have under way at once.
 */
export const SEEN_JOBS_MAX = 4096;

/** Who a job belongs to, as the tool queue keeps it. */
export type JobOwner = {
  owner: OwnerKey;
  /** False once the connection that started it has gone. */
  held: boolean;
};

/** One thing the core says. `owner`, when given, addresses it to that
 *  caller's connection alone, such as a preview's progress. */
export type PublishedEvent = { topic: string; data: unknown; owner?: OwnerKey };

export type EventRouterOptions = {
  /** Who started a job, for job topics; undefined when unknown. */
  jobOwner?: (jobs: JobFamily, id: string) => JobOwner | undefined;
  sendCapBytes?: number;
  drainCheckMs?: number;
  /** For the core's log. */
  log?: (line: string) => void;
};

/** The part of a connection events go out on. */
export type EventSink = Pick<Connection, 'closed' | 'unsent' | 'send'>;

/** A connection that was let in, as the router needs to know it. */
export type Follower = {
  readonly connection: string;
  readonly principal: Principal;
  readonly scopes: ReadonlySet<Scope>;
};

/** One connection's subscriptions, as its session uses them. */
export interface ConnectionEvents {
  /**
   * Answers `subscribe` and `unsubscribe`; null for every other method, which
   * goes on to the method table.
   */
  call(method: string, params: unknown): CallOutcome | null;
  /** Stops following everything: the connection has closed. */
  close(): void;
}

const badParams = (message: string): CoreError => ({
  code: ErrorCode.badParams,
  message,
});

const FORBIDDEN: CoreError = {
  code: ErrorCode.forbidden,
  message: 'This connection may not follow one of these topics.',
};

/** Calls as a connection starts following a topic it didn't before. */
export type FollowListener = (topic: Topic, principal: Principal) => void;

/** Whether a follower holds `scope`, counting only scopes its kind may
 *  ever hold, as the method table does. */
const holds = (follower: Follower, scope: Scope) =>
  follower.scopes.has(scope) && mayHold(follower.principal, scope);

/**
 * Sends the core's events to the connections that follow them. Make one for
 * the core, give `attach` to the sessions, and `publish` everything the hub
 * says.
 */
export class EventRouter {
  readonly #options: EventRouterOptions;
  readonly #byTopic = new Map<Topic, Set<Subscriber>>();
  /** The last state told of each state topic, as JSON. */
  readonly #lastState = new Map<Topic, string>();
  readonly #unknown = new Set<string>();
  readonly #followListeners = new Set<FollowListener>();

  constructor(options: EventRouterOptions = {}) {
    this.#options = options;
  }

  /** Starts keeping the subscriptions of a connection that was let in. */
  attach = (follower: Follower, sink: EventSink): ConnectionEvents =>
    new Subscriber(follower, sink, this.#options, this.#byTopic, (topic) =>
      this.#followed(topic, follower.principal),
    );

  /** Whether a connection of `kind` follows `topic` now and may hear it, so
   *  an event on it would reach that client rather than no one. */
  follows(topic: Topic, kind: PrincipalKind): boolean {
    const scope = topicRules[topic].scope;
    for (const subscriber of this.#byTopic.get(topic) ?? []) {
      if (subscriber.principal.kind === kind && subscriber.holds(scope)) {
        return true;
      }
    }
    return false;
  }

  /** Calls `listener` each time a connection starts following a topic; the
   *  function given back stops that. */
  onFollow(listener: FollowListener): () => void {
    this.#followListeners.add(listener);
    return () => void this.#followListeners.delete(listener);
  }

  #followed(topic: Topic, principal: Principal) {
    for (const listener of this.#followListeners) {
      try {
        listener(topic, principal);
      } catch (error) {
        this.#log(`Telling of a topic followed failed: ${String(error)}`);
      }
    }
  }

  /** Connections following at least one topic, for status and tests. */
  get followers(): number {
    const all = new Set<Subscriber>();
    for (const set of this.#byTopic.values()) {
      for (const subscriber of set) all.add(subscriber);
    }
    return all.size;
  }

  /** Tells everyone who may hear it. Never throws: the core's work goes on
   *  whatever happens to a client. */
  publish(event: PublishedEvent): void {
    const { topic, data, owner } = event;
    if (!isTopic(topic)) {
      // Said once per name, not on every tick of progress.
      if (!this.#unknown.has(topic) && this.#unknown.size < 64) {
        this.#unknown.add(topic);
        this.#log(`An event with no rule was not sent: ${topic}.`);
      }
      return;
    }
    const rule = topicRules[topic];
    if (rule.kind === 'state' && owner === undefined) {
      let said: string | undefined;
      try {
        said = JSON.stringify(data);
      } catch {
        said = undefined;
      }
      // The same state again tells no one anything.
      if (said !== undefined && said === this.#lastState.get(topic)) return;
      if (said === undefined) this.#lastState.delete(topic);
      else this.#lastState.set(topic, said);
    }
    const subscribers = this.#byTopic.get(topic);
    if (!subscribers || subscribers.size === 0) return;

    const id = jobIdOf(rule, data);
    let looked = false;
    let run: JobOwner | undefined;
    const jobOwner = () => {
      if (!looked && id !== null && rule.kind === 'job') {
        looked = true;
        try {
          run = this.#options.jobOwner?.(rule.jobs, id);
        } catch {
          run = undefined;
        }
      }
      return run;
    };
    // A copy, as sending may close a connection, which leaves the set.
    for (const subscriber of Array.from(subscribers)) {
      if (subscriber.mayHear(rule, owner, id, jobOwner)) {
        subscriber.deliver(topic, rule, data);
      }
    }
  }

  #log(line: string) {
    try {
      this.#options.log?.(line);
    } catch {
      // A log that fails tells no one less.
    }
  }
}

class Subscriber implements ConnectionEvents {
  readonly #follower: Follower;
  readonly #sink: EventSink;
  readonly #options: EventRouterOptions;
  readonly #byTopic: Map<Topic, Set<Subscriber>>;
  readonly #onFollow: (topic: Topic) => void;
  readonly #topics = new Set<Topic>();
  /** Jobs it was told of, by family, so it also hears when each goes. */
  readonly #seen = new Map<JobFamily, Set<string>>();
  /** The latest of each state or ping held back while it is behind. */
  readonly #held = new Map<Topic, unknown>();
  #dropped = 0;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(
    follower: Follower,
    sink: EventSink,
    options: EventRouterOptions,
    byTopic: Map<Topic, Set<Subscriber>>,
    onFollow: (topic: Topic) => void,
  ) {
    this.#follower = follower;
    this.#sink = sink;
    this.#options = options;
    this.#byTopic = byTopic;
    this.#onFollow = onFollow;
  }

  /** Who this connection is. */
  get principal(): Principal {
    return this.#follower.principal;
  }

  /** Whether this connection holds `scope`, as an event would be checked. */
  holds(scope: Scope): boolean {
    return !this.#closed && !this.#sink.closed && holds(this.#follower, scope);
  }

  call(method: string, params: unknown): CallOutcome | null {
    if (method !== SUBSCRIBE_METHOD && method !== UNSUBSCRIBE_METHOD) {
      return null;
    }
    if (this.#closed)
      return { error: badParams('This connection has closed.') };
    let topics: Topic[];
    try {
      topics = topicsParam(params);
    } catch (error) {
      const message =
        error instanceof TopicsRefused ? error.message : 'Invalid request';
      return { error: badParams(message) };
    }
    if (method === SUBSCRIBE_METHOD) {
      // All or nothing: a list with one topic it may not follow changes none.
      if (
        !topics.every((topic) => holds(this.#follower, topicRules[topic].scope))
      ) {
        return { error: FORBIDDEN };
      }
      const added = topics.filter((topic) => this.#follow(topic));
      // Told once the answer has gone, so an event sent because of it never
      // reaches the client before the answer to its subscribe.
      if (added.length > 0) {
        setImmediate(() => {
          if (this.#closed) return;
          for (const topic of added) {
            if (this.#topics.has(topic)) this.#onFollow(topic);
          }
        });
      }
    } else {
      for (const topic of topics) this.#unfollow(topic);
    }
    const result: SubscribeResult = { topics: [...this.#topics] };
    return { result };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const topic of Array.from(this.#topics)) this.#unfollow(topic);
    this.#seen.clear();
    this.#stopWatching();
  }

  /** Whether this connection may be told of one event. */
  mayHear(
    rule: TopicRule,
    owner: OwnerKey | undefined,
    id: string | null,
    jobOwner: () => JobOwner | undefined,
  ): boolean {
    const follower = this.#follower;
    // Checked again on every event, not only at subscribe, as the method
    // table checks on every call.
    if (!holds(follower, rule.scope)) return false;
    // Addressed to one caller: that caller's connection, and no other, even
    // one that sees every job.
    if (owner !== undefined) return onConnection(owner, follower.connection);
    if (rule.kind !== 'job') return true;
    if (holds(follower, 'jobs.all')) return true;
    if (id === null) return false;
    const run = jobOwner();
    const own =
      !!run && run.held && onConnection(run.owner, follower.connection);
    const seen = this.#seenOf(rule.jobs);
    if (rule.change === 'removed') {
      // A job that has gone may no longer say whose it was; one this
      // connection was told of is still its own.
      const told = seen.delete(id);
      return own || told;
    }
    if (own) this.#remember(seen, id);
    return own;
  }

  /** Sends one event, or holds or drops it while the connection is behind. */
  deliver(topic: Topic, rule: TopicRule, data: unknown) {
    if (this.#closed || this.#sink.closed) return;
    const keepsLatest = rule.kind === 'state' || rule.kind === 'ping';
    if (this.#behind()) {
      if (keepsLatest) this.#held.set(topic, data);
      else this.#dropped += 1;
      this.#watch();
      return;
    }
    // This one is newer than any of its topic held back.
    if (keepsLatest) this.#held.delete(topic);
    this.#catchUp();
    this.#send(topic, data);
  }

  #behind() {
    return this.#sink.unsent > (this.#options.sendCapBytes ?? SEND_CAP_BYTES);
  }

  /** Once it has caught up: says what it missed, then what was held back. */
  #catchUp() {
    if (this.#dropped > 0) {
      const dropped = this.#dropped;
      this.#dropped = 0;
      this.#send(LAGGED_TOPIC, { dropped });
    }
    if (this.#held.size > 0) {
      const held = [...this.#held];
      this.#held.clear();
      for (const [topic, data] of held) this.#send(topic, data);
    }
    this.#stopWatching();
  }

  #send(topic: string, data: unknown) {
    const message: Notification = {
      jsonrpc: '2.0',
      method: EVENT_METHOD,
      params: { topic, data },
    };
    try {
      this.#sink.send(message);
    } catch {
      // Too large to send, or not JSON: no one can be told it, so it is
      // counted as missed and the connection told to ask again.
      this.#dropped += 1;
      this.#log(`An event on ${topic} couldn't be sent.`);
    }
  }

  /** Looks again, now and then, until a connection behind has caught up,
   *  so it hears it lagged even if nothing else is said. */
  #watch() {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      if (this.#closed || this.#sink.closed) {
        this.#stopWatching();
        return;
      }
      if (!this.#behind()) this.#catchUp();
    }, this.#options.drainCheckMs ?? DRAIN_CHECK_MS);
    this.#timer.unref();
  }

  #stopWatching() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Follows `topic`; true if it wasn't followed before. */
  #follow(topic: Topic): boolean {
    if (this.#topics.has(topic)) return false;
    this.#topics.add(topic);
    let set = this.#byTopic.get(topic);
    if (!set) {
      set = new Set();
      this.#byTopic.set(topic, set);
    }
    set.add(this);
    return true;
  }

  #unfollow(topic: Topic) {
    if (!this.#topics.delete(topic)) return;
    this.#held.delete(topic);
    const set = this.#byTopic.get(topic);
    set?.delete(this);
    if (set?.size === 0) this.#byTopic.delete(topic);
  }

  #seenOf(jobs: JobFamily) {
    let seen = this.#seen.get(jobs);
    if (!seen) {
      seen = new Set();
      this.#seen.set(jobs, seen);
    }
    return seen;
  }

  /** Remembers a job it was told of, forgetting the oldest past the cap. */
  #remember(seen: Set<string>, id: string) {
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > SEEN_JOBS_MAX) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }

  #log(line: string) {
    try {
      this.#options.log?.(line);
    } catch {
      // A log that fails tells no one less.
    }
  }
}
