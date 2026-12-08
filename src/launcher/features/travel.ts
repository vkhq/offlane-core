// SPDX-License-Identifier: GPL-3.0-or-later
// Travel time in the launcher. A journey typed in the search ("drive to
// Heathrow") gets a row of its own; ↵ opens a view whose field holds the
// places and whose filter is how the journey is made, with one row for how
// long it takes, asked of Apple Maps a moment after the typing stops. From
// here, macOS asks the person to allow Location the first time.
//
// The one owner of the answers: they are kept in memory for a few minutes,
// so the same journey isn't asked twice while it is looked at, and are
// forgotten as the panel hides. Nothing of a journey is written to disk or
// to the log. What is read from what is typed and how an answer is written
// are decided in shared/launcher/travel.ts. No Electron import: asking Maps
// is passed in, so unit tests can load it.
import {
  type CheckedItem,
  type CheckedRun,
  describeActions,
} from '../../../shared/launcher/commands';
import type { NumberStyle } from '../../../shared/launcher/calc/numbers';
import { Debounce, type WaitTimers } from '../../../shared/launcher/translate';
import {
  isTravelMode,
  mapsLink,
  MAX_PLACE,
  MAX_TRAVEL_KEPT,
  placesText,
  readPlaces,
  readTravel,
  TRAVEL_ANSWER_ID,
  TRAVEL_BY_LABEL,
  TRAVEL_FAILED,
  TRAVEL_KEPT_MS,
  TRAVEL_MODE_LABELS,
  TRAVEL_MODES,
  TRAVEL_NOT_HERE,
  TRAVEL_ROW_ID,
  TRAVEL_WAIT_MS,
  type TravelAnswer,
  travelKey,
  travelProblem,
  type TravelQuestion,
  travelRowTitle,
  travelTitle,
  writeDistance,
} from '../../../shared/launcher/travel';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import { HelperError } from '../../helper/run';
import type { Views } from '../views';

/** Asks Apple Maps how long a journey takes. */
export type AskTravel = (
  journey: TravelQuestion,
  signal: AbortSignal,
) => Promise<TravelAnswer>;

export interface TravelDeps {
  /** Asks Maps; null where nothing can, as off a Mac. */
  ask: AskTravel | null;
  views: Pick<Views, 'push' | 'patch'>;
  writeText: (text: string) => Promise<void>;
  /** Opens a link, the panel hidden first. */
  openUrl: (url: string) => Promise<void>;
  hidePanel: () => Promise<void>;
  /** How distances and numbers are written. */
  locale: () => string;
  numbers: () => NumberStyle;
  /** The wait after typing, and its timers and clock: a test's own. */
  waitMs?: number;
  timers?: WaitTimers;
  now?: () => number;
}

/** What came of asking: Maps' answer, or why there is none. */
type Outcome = TravelAnswer | { status: 'failed' };

/** The view open now. */
interface Session {
  viewId: string;
  /** The journey its field and filter hold; null while the field holds
   *  no place. */
  journey: TravelQuestion | null;
  mode: TravelQuestion['mode'];
  wait: Debounce;
  working: Promise<void> | null;
  /** The journey changed while one was asked about. */
  again: boolean;
  closed: boolean;
}

/** How highly the row for a journey typed ranks: above any name matched,
 *  as all of what is typed asks for it. */
const TYPED_SCORE = 1.5;

export class TravelTime {
  private session: Session | null = null;
  /** Answers by journey, with when each came. */
  private readonly kept = new Map<string, { at: number; outcome: Outcome }>();
  /** Stops what is asked of Maps as the panel hides. */
  private stopping = new AbortController();

  constructor(private readonly deps: TravelDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- The search

  /** The row for a journey typed in the launcher's search, if it is one. */
  search(text: string): ScoredItem[] {
    if (!this.deps.ask) return [];
    const journey = readTravel(text);
    if (!journey) return [];
    return [{ item: this.typedRow(journey), score: TYPED_SCORE }];
  }

  private typedRow(journey: TravelQuestion): LauncherItem {
    return {
      id: TRAVEL_ROW_ID,
      source: 'travel',
      title: travelRowTitle(journey),
      subtitle: 'Travel Time',
      actions: ['show-travel-time', 'open-in-maps'],
    };
  }

  /** Whether a row is one main has out now. */
  has(itemId: string): boolean {
    if (itemId === TRAVEL_ROW_ID) return this.deps.ask !== null;
    if (itemId === TRAVEL_ANSWER_ID) return this.session !== null;
    return false;
  }

  /** A row's actions, as the ⌘K panel lists them: only those it has now,
   *  the first done by ↵ and Open in Maps by ⌘↵. */
  actions(item: Extract<CheckedItem, { kind: 'travel' }>): ActionDescriptor[] {
    const own: ActionId[] =
      item.itemId === TRAVEL_ROW_ID
        ? ['show-travel-time', 'open-in-maps']
        : this.session
          ? this.answerActions(this.session)
          : [];
    const all = describeActions(item);
    return own.flatMap((id, place) => {
      const action = all.find((one) => one.id === id);
      if (!action) return [];
      const shortcut =
        place === 0 ? '↵' : id === 'open-in-maps' ? '⌘↵' : undefined;
      const { shortcut: _was, ...rest } = action;
      return [
        { ...rest, group: 'main' as const, ...(shortcut && { shortcut }) },
      ];
    });
  }

  /** Does what the page asked to a row. */
  async run(run: Extract<CheckedRun, { kind: 'travel' }>): Promise<RunResult> {
    if (run.itemId === TRAVEL_ROW_ID) {
      const journey = readTravel(run.query);
      if (!journey) {
        throw new Error('Type a journey first, such as “drive to Heathrow”');
      }
      if (run.action === 'show-travel-time') return this.open(journey);
      if (run.action === 'open-in-maps') return this.openInMaps(journey);
      throw new Error('Not an action for a journey');
    }
    const session = this.session;
    if (!session || session.closed) throw new Error('Open a journey first');
    if (!session.journey) throw new Error('Type where to first');
    if (run.action === 'open-in-maps') {
      return this.openInMaps(session.journey);
    }
    if (run.action !== 'copy-travel-time') {
      throw new Error('Not an action for a travel time');
    }
    const outcome = await this.settled(session);
    if (outcome.status !== 'found') throw new Error(this.problemOf(outcome));
    await this.deps.writeText(this.copyText(outcome, session.journey.mode));
    return { kind: 'done', hide: false, toast: 'Copied', thenHide: true };
  }

  private async openInMaps(journey: TravelQuestion): Promise<RunDone> {
    await this.deps.hidePanel();
    await this.deps.openUrl(mapsLink(journey));
    return { kind: 'done', hide: true };
  }

  // ---- The view

  /** Opens the view for a journey, its answer asked for at once. */
  private open(journey: TravelQuestion): RunResult {
    if (!this.deps.ask) throw new Error(TRAVEL_NOT_HERE);
    this.close();
    const session: Session = {
      viewId: '',
      journey,
      mode: journey.mode,
      wait: new Debounce(
        () => void this.work(session),
        this.deps.waitMs ?? TRAVEL_WAIT_MS,
        this.deps.timers,
      ),
      working: null,
      again: false,
      closed: false,
    };
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: 'Travel Time',
        searchPlaceholder: 'Where To? Or “from Leeds to York”',
        search: 'main',
        detail: 'side',
        filter: {
          label: TRAVEL_BY_LABEL,
          options: TRAVEL_MODES.map((mode) => ({
            value: mode,
            label: TRAVEL_MODE_LABELS[mode],
          })),
          value: journey.mode,
        },
        query: placesText(journey),
        maxLength: 2 * MAX_PLACE + 10,
        sections: this.sections(session),
      },
      (query, filter) => this.typed(session, query, filter),
      { maxQuery: 2 * MAX_PLACE + 10 },
    );
    session.viewId = pushed.viewId;
    this.session = session;
    void this.work(session);
    return pushed;
  }

  /** The field or the filter changed: the row as it stands, its answer to
   *  follow once the typing has stopped a moment. */
  private typed(
    session: Session,
    query: string,
    filter: string | undefined,
  ): ViewSection[] {
    if (session.closed) return [];
    if (isTravelMode(filter)) session.mode = filter;
    const places = readPlaces(query);
    session.journey = places ? { mode: session.mode, ...places } : null;
    if (session.journey && !this.outcome(session.journey)) {
      session.wait.call();
    } else {
      session.wait.cancel();
    }
    return this.sections(session);
  }

  /** The answer kept for a journey, while it is fresh. */
  private outcome(journey: TravelQuestion): Outcome | null {
    const key = travelKey(journey);
    const kept = this.kept.get(key);
    if (!kept) return null;
    if (this.now() - kept.at > TRAVEL_KEPT_MS) {
      this.kept.delete(key);
      return null;
    }
    return kept.outcome;
  }

  private keep(journey: TravelQuestion, outcome: Outcome): void {
    const key = travelKey(journey);
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), outcome });
    // The oldest go first: a Map keeps the order they were set in.
    while (this.kept.size > MAX_TRAVEL_KEPT) {
      const oldest = this.kept.keys().next().value;
      if (oldest === undefined) break;
      this.kept.delete(oldest);
    }
  }

  /** Asks Maps about the journey the view holds now, unless it is known.
   *  One question at a time: a change meanwhile is asked about after. */
  private work(session: Session): Promise<void> {
    const { ask } = this.deps;
    const journey = session.journey;
    if (session.closed || !ask || !journey) return Promise.resolve();
    if (session.working) {
      session.again = true;
      return session.working;
    }
    if (this.outcome(journey)) return Promise.resolve();
    const signal = this.stopping.signal;
    const working = ask(journey, signal)
      .then(
        (answer): Outcome => answer,
        (error: unknown): Outcome | null =>
          // One let go of as the panel hid says nothing of the journey.
          signal.aborted ||
          (error instanceof HelperError && error.code === 'cancelled')
            ? null
            : { status: 'failed' },
      )
      .then((outcome) => {
        if (outcome === null || session.closed) return;
        this.keep(journey, outcome);
        this.show(session);
      })
      // Nothing of the journey goes in the log.
      .catch(() => console.error('[launcher] A travel time couldn’t be shown'))
      .finally(() => {
        session.working = null;
        const more = session.again && !session.wait.pending();
        session.again = false;
        if (more) void this.work(session);
      });
    session.working = working;
    return working;
  }

  /** The answer for the journey the view holds now, waited for. */
  private async settled(session: Session): Promise<Outcome> {
    for (let tries = 0; tries < 10; tries += 1) {
      if (session.closed || !session.journey) break;
      session.wait.cancel();
      const outcome = this.outcome(session.journey);
      if (outcome) return outcome;
      await this.work(session);
    }
    throw new Error('The travel time couldn’t be found. Try again.');
  }

  private show(session: Session): void {
    if (session.closed) return;
    const open = this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
    if (!open) this.close();
  }

  private problemOf(outcome: Exclude<Outcome, { status: 'found' }>): string {
    const journey = this.session?.journey;
    return outcome.status === 'failed' || !journey
      ? TRAVEL_FAILED
      : travelProblem(outcome, journey);
  }

  private distance(metres: number): string {
    return writeDistance(metres, this.deps.locale(), this.deps.numbers());
  }

  private copyText(
    answer: Extract<TravelAnswer, { status: 'found' }>,
    mode: TravelQuestion['mode'],
  ): string {
    return `${travelTitle(answer, mode)}, ${this.distance(answer.metres)}`;
  }

  private answerActions(session: Session): ActionId[] {
    const outcome = session.journey ? this.outcome(session.journey) : null;
    if (!session.journey) return [];
    return outcome?.status === 'found'
      ? ['copy-travel-time', 'open-in-maps']
      : ['open-in-maps'];
  }

  /** The view's one row: the answer, that it is on its way, or why there
   *  is none. */
  private sections(session: Session): ViewSection[] {
    const row = (title: string, more: Partial<LauncherItem>): LauncherItem => ({
      id: TRAVEL_ANSWER_ID,
      source: 'travel',
      title,
      actions: this.answerActions(session),
      ...more,
    });
    const journey = session.journey;
    if (!journey) {
      return [
        {
          items: [
            row('Type Where To', {
              subtitle: 'A place, or “from Leeds to York”',
            }),
          ],
        },
      ];
    }
    const outcome = this.outcome(journey);
    if (!outcome) {
      return [{ items: [row('Asking Maps…', { subtitle: journey.to })] }];
    }
    if (outcome.status !== 'found') {
      const problem = this.problemOf(outcome);
      return [
        {
          items: [
            row('No Travel Time', {
              subtitle: problem,
              detail: { text: problem, metadata: [] },
            }),
          ],
        },
      ];
    }
    const distance = this.distance(outcome.metres);
    return [
      {
        items: [
          row(travelTitle(outcome, journey.mode), {
            subtitle: `${distance} · ${outcome.from} to ${outcome.to}`,
            detail: {
              metadata: [
                { label: 'From', value: outcome.from },
                { label: 'To', value: outcome.to },
                { label: 'Distance', value: distance },
                {
                  label: TRAVEL_BY_LABEL,
                  value: TRAVEL_MODE_LABELS[journey.mode],
                },
              ],
            },
          }),
        ],
      },
    ];
  }

  // ---- Ending

  private close(): void {
    const session = this.session;
    if (!session) return;
    session.closed = true;
    session.wait.cancel();
    this.session = null;
  }

  /** The panel has hidden: the view, what is asked and what was answered
   *  go with it. */
  clear(): void {
    this.close();
    this.kept.clear();
    this.stopping.abort();
    this.stopping = new AbortController();
  }
}
