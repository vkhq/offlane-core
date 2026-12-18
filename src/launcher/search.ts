// What main searches for the launcher: the items only it knows (apps, so
// far), ranked by the same rank() as the page's, so the page can merge the
// two lists by score. Every item handed to the page is kept in an item
// cache until the panel next hides; main acts only on items in it, so the
// page names an app by id and never by a path. This is the pattern for
// every later main-side source. No Electron import, so unit tests load it.
import { appActions } from '../../shared/launcher/appActions';
import { ITEM_ACTIONS } from '../../shared/launcher/commands';
import type { FrecencyTable } from '../../shared/launcher/frecency';
import {
  rankScoredSteps,
  type Strictness,
  suggestScored,
} from '../../shared/launcher/rank';
import { checkKinds } from '../../shared/launcher/toolFirst';
import { isTraceId } from '../../shared/launcher/trace';
import type {
  LauncherItem,
  ScoredItem,
  SearchRequest,
  SearchResponse,
} from '../../shared/launcher/types';
import type { PinState } from '../../shared/launcher/pins';
import type { AppEntry } from './providers/apps';
import { iconKey } from './providers/icons';
import { type AppUses, baselineScores } from './providers/usage';
import { runThrough, type Steps } from './turns';

/** At most this many apps in one answer; the list scrolls. */
export const MAX_APPS = 30;
/** Before anything is typed: at most this many apps, as suggestions:
 *  enough to fill the list before any tool has been used. */
const MAX_SUGGESTED_APPS = 8;
/** The longest query searched. */
const MAX_QUERY = 1000;

/** What use has taught the launcher (launcher.json), for ranking. */
export interface Learnt {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  /** The short names the person gave items. */
  aliases?: Readonly<Record<string, string>>;
  /** How strictly what is typed is matched (Settings › Launcher). */
  strictness?: Strictness;
}

/** An app as a launcher row. Its other names (Code, for Visual Studio
 *  Code) are matched as keywords. Its row lists what can be done to it
 *  whether it runs or not: what is only for one that runs is asked for
 *  with its actions, which look then. */
export function appItem(app: AppEntry): LauncherItem {
  return {
    id: `app:${app.bundleId}`,
    source: 'app',
    title: app.name,
    keywords: app.altNames,
    icon: { type: 'cached', key: iconKey(app) },
    actions: appActions(ITEM_ACTIONS.app, app, { running: false }),
  };
}

export class AppSearch {
  /** The index's apps as rows, for the list last seen. */
  private rows: {
    apps: readonly AppEntry[];
    items: LauncherItem[];
    byId: Map<string, AppEntry>;
  } | null = null;
  /** Every app handed to the page since the panel last hid. */
  private readonly returned = new Map<string, AppEntry>();

  constructor(
    private readonly listApps: () => readonly AppEntry[],
    private readonly learnt: () => Learnt,
    private readonly now: () => number = Date.now,
    /** How much macOS says each app is used. */
    private readonly uses: () => AppUses = () => new Map(),
    /** What is pinned to the empty launcher, and what is never listed. */
    private readonly pins: () => PinState = () => ({ pinned: [], hidden: [] }),
  ) {}

  /**
   * The apps matching a request from the page (untrusted, so checked), as
   * rank() scores them; for an empty query, the apps used most,
   * in the launcher and on this Mac, as suggest() scores them. Each is added to the item cache.
   */
  search(request: unknown): SearchResponse {
    return runThrough(this.searchSteps(request));
  }

  /** search() in steps, stopping as the apps are ranked (see
   *  rankScoredSteps), so a search no longer wanted can be left part way.
   *  Nothing is added to the item cache until the last step. */
  *searchSteps(request: unknown): Steps<SearchResponse> {
    const { requestId, query } = checkSearch(request);
    const { found, byId } = yield* this.found(query);
    for (const { item } of found) {
      const app = byId.get(item.id);
      if (app) this.returned.set(item.id, app);
    }
    return { requestId, items: found };
  }

  /** Finds what a search for `query` would and drops it, handing nothing
   *  out: rehearsed as the launcher turns on, so the first letter typed
   *  isn't the first time the apps are ranked. */
  warm(query: string): void {
    runThrough(this.found(query));
  }

  /** What a search for `query` finds, before anything is handed out, and
   *  the apps behind the rows it was found in. */
  private *found(query: string): Steps<{
    found: ScoredItem[];
    byId: ReadonlyMap<string, AppEntry>;
  }> {
    const { items, byId } = this.current();
    const { frecency, affinity, aliases, strictness } = this.learnt();
    const now = this.now();
    const { pinned, hidden } = this.pins();
    const gone = new Set(hidden);
    const listed = query.trim()
      ? yield* rankScoredSteps(
          query,
          items,
          { frecency, affinity, aliases, strictness, now },
          MAX_APPS,
        )
      : this.suggested(frecency, now);
    // Those pinned go to the empty launcher whether used or not, to be
    // shown at its top; those hidden go nowhere.
    const extra = query.trim()
      ? []
      : pinned.flatMap((id): ScoredItem[] => {
          const app = byId.get(id);
          const item = app && items.find((one) => one.id === id);
          return item && !listed.some((one) => one.item.id === id)
            ? [{ item, score: 0 }]
            : [];
        });
    return {
      found: [...listed, ...extra].filter(({ item }) => !gone.has(item.id)),
      byId,
    };
  }

  /** Whether main handed this app to the page since the panel last hid. */
  has(itemId: string): boolean {
    return this.returned.has(itemId);
  }

  /** The app behind an item main handed the page. */
  lookup(itemId: string): AppEntry | undefined {
    return this.returned.get(itemId);
  }

  /** The app an item id names, found or not; it can then be acted on as one
   *  handed out can. */
  admit(itemId: string): AppEntry | undefined {
    const app = this.find(itemId);
    if (app) this.returned.set(itemId, app);
    return app;
  }

  /** The app an item id names, in the index. */
  find(itemId: string): AppEntry | undefined {
    return this.current().byId.get(itemId);
  }

  /** Forgets what was handed out: the panel has hidden and its page has
   *  cleared itself. */
  clear(): void {
    this.returned.clear();
  }

  private suggested(frecency: FrecencyTable, now: number): ScoredItem[] {
    const { apps, items, byId } = this.current();
    const scores = baselineScores(apps, this.uses(), now);
    return suggestScored(items, frecency, now, MAX_SUGGESTED_APPS, (item) => {
      const app = byId.get(item.id);
      return (app && scores.get(app.path)) ?? 0;
    });
  }

  private current() {
    const apps = this.listApps();
    if (this.rows?.apps !== apps) {
      const pairs = apps.map((app) => [appItem(app), app] as const);
      this.rows = {
        apps,
        items: pairs.map(([item]) => item),
        byId: new Map(pairs.map(([item, app]) => [item.id, app])),
      };
    }
    return this.rows;
  }
}

/** A search request, checked: a whole-number id, a query of sane length
 *  and, if sent, a trace id of its shape. Anything else is refused. */
export function checkSearch(request: unknown): SearchRequest {
  if (!request || typeof request !== 'object') throw new Error('Not a search');
  const { requestId, query, kinds, traceId } = request as Record<
    string,
    unknown
  >;
  if (!Number.isSafeInteger(requestId)) throw new Error('Not a search');
  if (typeof query !== 'string' || query.length > MAX_QUERY) {
    throw new Error('Not a search');
  }
  if (traceId !== undefined && !isTraceId(traceId)) {
    throw new Error('Not a search');
  }
  const only = checkKinds(kinds);
  return {
    requestId: requestId as number,
    query,
    ...(only && { kinds: only }),
    ...(traceId !== undefined && { traceId }),
  };
}
