// SPDX-License-Identifier: GPL-3.0-or-later
// What a client can be told without asking, by topic, and what each topic
// needs. A client subscribes to the topics it wants, and is told of each only
// while it holds that topic's scope, the same scope as the method that would
// answer the same question. Job topics go further: a caller that may only see
// its own jobs is told only of those. Each topic is named as the page's
// channel for it always was, so the pages see no change. Names and rules
// only: no Electron, Node or React.

import { ACCOUNT_TOPIC } from '../account/api';
import { ENGINE_DOWNLOADS_IPC } from '../engineDownloads';
import { ENGINE_IPC } from '../engines';
import { MAC_IPC } from '../helper/reasons';
import { IPC } from '../ipc';
import type { OpenRequest } from '../launcher/types';
import { CARDS_TOPIC } from '../capture/card';
import { SCROLL_TOPIC } from '../capture/scroll';
import { CAPTURE_TOPIC } from '../capture/types';
import { RECORDING_TOPIC } from '../capture/recording';
import { FOLDER_TOPIC } from '../folder/api';
import { RECIPE_RUN_TOPIC } from '../recipes/run';
import { RULES_TOPIC } from '../rules/types';
import { TWEAKS_TOPIC } from '../tweaks/types';
import { USAGE_TOPIC } from '../usage/api';
import { MEETING_LINE_TOPIC, MEETING_TOPIC } from '../meetings/api';
import { launcherTopicNames, type LauncherTopic } from './launcherApi';
import type { Scope } from './scopes';

/** The notification every event is sent as: `event { topic, data }`. */
export const EVENT_METHOD = 'event';

/** Asks to be told of topics: `subscribe { topics }`. */
export const SUBSCRIBE_METHOD = 'subscribe';

/** Asks to be told of them no more: `unsubscribe { topics }`. */
export const UNSUBSCRIBE_METHOD = 'unsubscribe';

/**
 * Sent instead of events a client was too slow to take. Whatever it follows
 * may have moved on without it hearing, so it should ask again for all of
 * it. Never subscribed to: every connection with a subscription may get it.
 */
export const LAGGED_TOPIC = 'lagged';

/**
 * Asks the desktop app to show a job's result: the person clicked the
 * notification the core posted as it ended. Carries `{ job }`, the job's id,
 * which the app checks with the core before showing anything.
 */
export const APP_SHOW_TOPIC = 'app:show';

/**
 * Asks the desktop app to do what the person asked of Offlane through macOS:
 * opening it again from the Dock, the Finder or a launcher, an offlane://
 * link, files opened with it, or a page the launcher opened on a screen
 * other than the app's. The core is a process of the app's own
 * bundle, so macOS may hand any of these to the core rather than the app; the
 * core passes each on here, in the order they came, or starts the app and
 * passes them on once it follows this topic.
 */
export const APP_OPEN_TOPIC = 'app:open';

/**
 * Tells the app and the launcher that the core is quitting for good, as the
 * person asked (`core.quit`): each quits itself, so nothing of Offlane is
 * left running. Carries `{}`. Sent after the answer, and before the core
 * closes its connections.
 */
export const CORE_QUITTING_TOPIC = 'core:quitting';

/** What `core:quitting` carries. */
export type CoreQuittingData = Record<string, never>;

/** What `app:open` carries. */
export type AppOpenRequest =
  /** Offlane was opened again: show the app's window. */
  | { kind: 'reopen' }
  /** An offlane:// link was opened. */
  | { kind: 'link'; url: string }
  /** Files were opened with Offlane, as full paths, in the order given. */
  | { kind: 'files'; files: string[] }
  /** The launcher opened a page of the main window (a tool, History,
   *  Settings) on a screen that isn't the app's own, so the app opens it,
   *  as it would have for its own screen. */
  | { kind: 'page'; request: OpenRequest };

/**
 * How a topic is sent.
 * - `job`: one job moved on or went; told only to callers that may see it.
 * - `state`: the whole of something as it is now. The same state twice in a
 *   row is told once, and a slow client is told only the latest.
 * - `ping`: "this changed, ask again". A slow client is told once.
 * - `stream`: a step of something under way; a slow client misses steps and
 *   is told it lagged.
 */
export type TopicKind = 'job' | 'state' | 'ping' | 'stream';

/** Which jobs a job topic is about. */
export type JobFamily = 'tools' | 'downloads';

export type TopicRule =
  | { scope: Scope; kind: 'state' | 'ping' | 'stream' }
  | {
      scope: Scope;
      kind: 'job';
      jobs: JobFamily;
      /** `updated` carries the job, `removed` only its id. */
      change: 'updated' | 'removed';
    };

/** Launcher topics each of whose steps counts: none is ever left out for a
 *  newer one, and a slow screen is told it lagged. What the core asks of
 *  its screen is among them, as each request is its own. */
const launcherSteps: ReadonlySet<LauncherTopic> = new Set([
  'launcher:results',
  'launcher:view-patch',
  'launcher:push-view',
  'launcher:screen',
  'launcher:detached',
]);

const launcherRules = Object.fromEntries(
  launcherTopicNames.map((topic): [LauncherTopic, TopicRule] => [
    topic,
    {
      scope: 'launcher',
      kind: launcherSteps.has(topic) ? 'stream' : 'state',
    },
  ]),
) as Record<LauncherTopic, TopicRule>;

/**
 * Every topic, with the scope it needs. A topic's scope is that of the
 * method a client would otherwise call for the same thing, so being told
 * never shows more than asking would.
 */
export const topicRules = Object.freeze({
  [IPC.toolJobUpdated]: {
    scope: 'jobs.own',
    kind: 'job',
    jobs: 'tools',
    change: 'updated',
  },
  [IPC.toolJobRemoved]: {
    scope: 'jobs.own',
    kind: 'job',
    jobs: 'tools',
    change: 'removed',
  },
  [IPC.jobUpdated]: {
    scope: 'downloads',
    kind: 'job',
    jobs: 'downloads',
    change: 'updated',
  },
  [IPC.jobRemoved]: {
    scope: 'downloads',
    kind: 'job',
    jobs: 'downloads',
    change: 'removed',
  },
  // A preview and the player belong to a page, which names its files by
  // tokens; their progress is sent only to the connection it is for.
  [IPC.toolPreviewProgress]: { scope: 'files.tokens', kind: 'stream' },
  [IPC.playbackProgress]: { scope: 'files.tokens', kind: 'stream' },
  // Statuses of toolkits, engines and the Mac hold names, sizes and states.
  [IPC.toolkitsChanged]: { scope: 'catalog.read', kind: 'state' },
  [ENGINE_IPC.changed]: { scope: 'catalog.read', kind: 'state' },
  [ENGINE_DOWNLOADS_IPC.changed]: { scope: 'catalog.read', kind: 'state' },
  [MAC_IPC.changed]: { scope: 'catalog.read', kind: 'state' },
  // Holds where yt-dlp is, so only for those who may change it.
  [IPC.externalToolsChanged]: { scope: 'toolkits', kind: 'state' },
  [IPC.sessionsChanged]: { scope: 'history', kind: 'ping' },
  // Only for the app, which alone holds what stops and starts the core.
  [APP_SHOW_TOPIC]: { scope: 'core.control', kind: 'stream' },
  // The same: only the app may be asked to show itself or open what the
  // person opened, and a link or files may name what is the person's.
  [APP_OPEN_TOPIC]: { scope: 'core.control', kind: 'stream' },
  // Only for those that may quit the core: the app and the launcher, which
  // both hold the launcher's scope, and no AI app, which never can.
  [CORE_QUITTING_TOPIC]: { scope: 'launcher', kind: 'stream' },
  // What `usage.state` answers, told whenever it changes.
  [USAGE_TOPIC]: { scope: 'usage', kind: 'state' },
  // What `account.get` answers, told whenever it changes. Never a token.
  [ACCOUNT_TOPIC]: { scope: 'account', kind: 'state' },
  // Tweaks changed: those holding what `tweaks.list` needs ask again.
  [TWEAKS_TOPIC]: { scope: 'settings', kind: 'ping' },
  // What `folder.state` answers, told whenever it changes: it names the
  // folder's path, so only for those that may change settings.
  [FOLDER_TOPIC]: { scope: 'settings', kind: 'state' },
  // What `meetings.state` answers, and each line of the transcript as it is
  // written: what was said in a meeting is the person's, as its recording
  // is, so only for those that may hold their files.
  [MEETING_TOPIC]: { scope: 'files.tokens', kind: 'state' },
  [MEETING_LINE_TOPIC]: { scope: 'files.tokens', kind: 'stream' },
  // Each recipe run as it moves on: it names the person's files and where
  // they were saved, and recipes are the app's alone.
  [RECIPE_RUN_TOPIC]: { scope: 'launcher', kind: 'stream' },
  // Folder rules, their states or their log changed: they name the
  // person's folders and files, and are the app's alone.
  [RULES_TOPIC]: { scope: 'launcher', kind: 'ping' },
  // Each capture as it is taken: a picture of the person's screen, which
  // is the app's alone.
  [CAPTURE_TOPIC]: { scope: 'launcher', kind: 'stream' },
  // The capture cards, as they change: the app's alone, as captures are.
  [CARDS_TOPIC]: { scope: 'launcher', kind: 'state' },
  // A scrolling capture as it grows: its size alone, but of the person's
  // screen all the same.
  [SCROLL_TOPIC]: { scope: 'launcher', kind: 'state' },
  // A recording of the screen, as its bar is drawn: the app's alone.
  [RECORDING_TOPIC]: { scope: 'launcher', kind: 'state' },
  ...launcherRules,
} satisfies Record<string, TopicRule>) as Readonly<Record<Topic, TopicRule>>;

export type Topic =
  | (typeof IPC)[
      | 'toolJobUpdated'
      | 'toolJobRemoved'
      | 'jobUpdated'
      | 'jobRemoved'
      | 'toolPreviewProgress'
      | 'playbackProgress'
      | 'toolkitsChanged'
      | 'externalToolsChanged'
      | 'sessionsChanged']
  | typeof ENGINE_IPC.changed
  | typeof ENGINE_DOWNLOADS_IPC.changed
  | typeof MAC_IPC.changed
  | typeof APP_SHOW_TOPIC
  | typeof APP_OPEN_TOPIC
  | typeof CORE_QUITTING_TOPIC
  | typeof USAGE_TOPIC
  | typeof ACCOUNT_TOPIC
  | typeof TWEAKS_TOPIC
  | typeof FOLDER_TOPIC
  | typeof MEETING_TOPIC
  | typeof MEETING_LINE_TOPIC
  | typeof RECIPE_RUN_TOPIC
  | typeof RULES_TOPIC
  | typeof CAPTURE_TOPIC
  | typeof CARDS_TOPIC
  | typeof SCROLL_TOPIC
  | typeof RECORDING_TOPIC
  | LauncherTopic;

export const topicNames: readonly Topic[] = Object.freeze(
  Object.keys(topicRules) as Topic[],
);

export const isTopic = (value: unknown): value is Topic =>
  typeof value === 'string' && Object.hasOwn(topicRules, value);

/** What `event` carries. */
export type EventParams = { topic: Topic; data: unknown };

/** What `event { topic: 'lagged' }` carries: how many events were missed. */
export type LaggedParams = { topic: typeof LAGGED_TOPIC; data: LaggedData };
export type LaggedData = { dropped: number };

/** What `subscribe` and `unsubscribe` answer: every topic now followed. */
export type SubscribeResult = { topics: Topic[] };

/** Why a list of topics was refused. */
export class TopicsRefused extends Error {
  constructor(
    readonly why: 'invalid' | 'forbidden',
    message: string,
  ) {
    super(message);
  }
}

/**
 * The topics `subscribe` or `unsubscribe` names, checked as untrusted: a
 * list of known topics, each once at most. Anything else is refused whole,
 * so nothing changes on a list that is partly wrong.
 */
export function topicsParam(raw: unknown): Topic[] {
  const topics =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as { topics?: unknown }).topics
      : undefined;
  if (
    !Array.isArray(topics) ||
    topics.length === 0 ||
    topics.length > topicNames.length ||
    !topics.every(isTopic)
  ) {
    throw new TopicsRefused('invalid', 'Name the topics to follow.');
  }
  return [...new Set(topics)];
}

/** The id of the job a job topic's `data` is about, or null if it has none. */
export function jobIdOf(rule: TopicRule, data: unknown): string | null {
  if (rule.kind !== 'job') return null;
  const id =
    rule.change === 'removed'
      ? data
      : typeof data === 'object' && data !== null
        ? (data as { id?: unknown }).id
        : undefined;
  return typeof id === 'string' && id.length > 0 && id.length <= 64 ? id : null;
}
