// SPDX-License-Identifier: GPL-3.0-or-later
// What the Electron launcher's page assembles from the service's answers, as
// its own code does it: a copy, line for line, of the parts of the app's
// launcher page that rank, group and label the rows (useSearch.ts's three
// hooks, suggestions.ts, the tool and command providers, LauncherApp.tsx's
// `listed` and `sections`, Footer.tsx's labels and the words under the
// list), taken from offlane-app at 03cb748, with React's hooks turned into
// plain calls and the page's state passed in. The core's own answer
// (src/launcher/ordered.ts) is checked against this over the same fixtures,
// so the two can't drift apart unseen. When the page changes, this copy
// changes with it. One change is ahead of the page: main search lists no
// files and never waits for them, so the rows for whatever was typed come
// with the first answer; files are listed only under "f ". Another is too:
// a row named by its title or a word it goes by, typed whole, or by its
// title's start, is listed above weaker matches of every kind, not only
// after the apps (leadersFirst in place of appsFirst).

import type { ExternalToolId } from '../../../shared/externalTools';
import type { NumberStyle } from '../../../shared/launcher/calc/numbers';
import type { CalcAnswer } from '../../../shared/launcher/calc/types';
import type { CantRun } from '../../../shared/launcher/cantRun';
import {
  actionTitle,
  APP_COMMANDS,
  calcRow,
  ITEM_ACTIONS,
  secondaryOf,
} from '../../../shared/launcher/commands';
import { fallbackItems } from '../../../shared/launcher/fallbacks';
import { listsTool } from '../../../shared/launcher/fileTools';
import {
  FINDER_REFUSED_ID,
  type FinderContext,
} from '../../../shared/launcher/finder';
import type { FrecencyTable } from '../../../shared/launcher/frecency';
import {
  type HeldState,
  heldSections,
  heldToolOf,
  nothingMatches,
  withTyped,
} from '../../../shared/launcher/held';
import { hintItems, showsHints } from '../../../shared/launcher/hints';
import { pasteCopiedItem } from '../../../shared/launcher/pasteRow';
import { arrangePins, type PinState } from '../../../shared/launcher/pins';
import { parseScope } from '../../../shared/launcher/query';
import {
  matchAlias,
  quicklinkItem,
  type QuicklinkSummary,
} from '../../../shared/launcher/quicklinks';
import {
  byScore,
  isAlias,
  leadersFirst,
  rankScored,
  suggestScored,
} from '../../../shared/launcher/rank';
import { settingItems } from '../../../shared/launcher/settingsPanes';
import {
  AUTOMATION_REFUSED_ID,
  isSystemCommand,
} from '../../../shared/launcher/systemCommands';
import { inWindowLayouts } from '../../../shared/windows/commands';
import { newTimerItem, readTimer } from '../../../shared/launcher/timers';
import type {
  CopiedThing,
  LauncherItem,
  LauncherSettings,
  ScoredItem,
} from '../../../shared/launcher/types';
import { copiedLinkItem, offersLink } from '../../../shared/launcher/urls';

// --- providers/tools.ts ------------------------------------------------------

/** A tool as the page's catalogue gives it. */
export interface PageTool {
  item: LauncherItem;
  manifest: {
    id: string;
    featured?: boolean;
    enabledBy?: ExternalToolId;
  };
}

type CantRunTools = Readonly<Record<string, CantRun>>;

function withReason(entry: PageTool, cantRun: CantRunTools): LauncherItem {
  const why = Object.hasOwn(cantRun, entry.manifest.id)
    ? cantRun[entry.manifest.id]
    : undefined;
  return why
    ? { ...entry.item, subtitle: why.short, dimmed: why.words }
    : entry.item;
}

const listed = (
  entries: readonly PageTool[],
  enabledExternal: readonly ExternalToolId[],
  ready: ReadonlySet<string>,
  named: (itemId: string) => boolean = () => false,
) =>
  entries.filter(({ item, manifest }) =>
    listsTool(manifest, ready, enabledExternal, named(item.id)),
  );

function listedToolItems(
  entries: readonly PageTool[],
  enabledExternal: readonly ExternalToolId[],
  ready: ReadonlySet<string>,
  named: (itemId: string) => boolean = () => false,
  cantRun: CantRunTools = {},
): LauncherItem[] {
  return listed(entries, enabledExternal, ready, named).map((entry) =>
    withReason(entry, cantRun),
  );
}

function featuredToolItems(
  entries: readonly PageTool[],
  enabledExternal: readonly ExternalToolId[],
  ready: ReadonlySet<string>,
  cantRun: CantRunTools = {},
): LauncherItem[] {
  return listed(entries, enabledExternal, ready)
    .filter(({ manifest }) => manifest.featured)
    .map((entry) => withReason(entry, cantRun))
    .sort((a, b) => a.title.localeCompare(b.title));
}

function finderItems(
  finder: FinderContext | null,
  query: string,
): LauncherItem[] {
  if (!finder || query.trim()) return [];
  return [
    {
      id: FINDER_REFUSED_ID,
      source: 'context',
      title: 'Allow Offlane to see Finder’s selection',
      actions: [...ITEM_ACTIONS.context],
    },
  ];
}

// --- providers/commands.ts and providers/calculator.ts ----------------------

const commandItems: LauncherItem[] = APP_COMMANDS.filter(
  (command) => !('unlisted' in command),
).map((command) => ({
  id: command.id,
  source: 'command',
  title: command.title,
  subtitle: isSystemCommand(command.id)
    ? 'System'
    : inWindowLayouts(command.id)
      ? 'Window Layouts'
      : 'Offlane',
  keywords: [...command.keywords],
  actions: [...ITEM_ACTIONS.command],
  ...('confirm' in command && { confirm: command.confirm }),
}));

// The row is built by the shared code, as the page is to build it: its
// parts to colour, a colour's swatch and its copy actions come with it.
const answerItem = (
  answer: CalcAnswer,
  numbers: NumberStyle,
): LauncherItem => ({ id: 'calc:answer', ...calcRow(answer, numbers) });

// --- shared/launcher/suggestions.ts -----------------------------------------

const SUGGESTIONS = 5;
const SUGGESTED_TOOLS = 2;
const SUGGESTED_TOOL_ORDER = [
  'tool:compress-video',
  'tool:trim-video',
  'tool:video-to-gif',
  'tool:extract-audio',
  'tool:convert-audio',
] as const;

function toolsToSuggest(
  featured: readonly LauncherItem[],
  listedItems: readonly LauncherItem[],
): LauncherItem[] {
  const ordered = SUGGESTED_TOOL_ORDER.flatMap(
    (id) => listedItems.find((item) => item.id === id) ?? [],
  );
  const seen = new Set<string>();
  return [...featured, ...ordered].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function mixSuggestions(
  used: readonly LauncherItem[],
  tools: readonly LauncherItem[],
  fill: readonly LauncherItem[] = [],
): LauncherItem[] {
  const top = used.slice(0, SUGGESTIONS);
  const usedTools = top.filter(({ source }) => source === 'tool').length;
  const shown = new Set(top.map(({ id }) => id));
  const extra = tools
    .filter(({ id }) => !shown.has(id))
    .slice(0, Math.max(0, SUGGESTED_TOOLS - usedTools));
  let over = top.length + extra.length - SUGGESTIONS;
  const kept = [...top]
    .reverse()
    .filter(({ source }) => {
      if (over <= 0 || source === 'tool') return true;
      over -= 1;
      return false;
    })
    .reverse();
  const mixed = [...kept, ...extra];
  const taken = new Set(mixed.map(({ id }) => id));
  return [...mixed, ...fill.filter(({ id }) => !taken.has(id))].slice(
    0,
    SUGGESTIONS,
  );
}

// --- useSearch.ts ------------------------------------------------------------

interface Learnt {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  aliases: Record<string, string>;
}

const MAX_RESULTS = 60;

interface FileResults {
  items: LauncherItem[];
  done: boolean;
  note?: string;
}

function useSearch(
  { scope, text }: ReturnType<typeof parseScope>,
  items: readonly LauncherItem[],
  learnt: Learnt,
  fromMain: ScoredItem[],
  now: number,
): LauncherItem[] {
  const local = scope
    ? []
    : rankScored(text, items, { ...learnt, now }, MAX_RESULTS);
  return leadersFirst(
    text,
    [...local, ...(scope && scope !== 'apps' ? [] : fromMain)]
      .sort(byScore)
      .slice(0, MAX_RESULTS)
      .map(({ item }) => item),
  );
}

function useSuggestions(
  items: readonly LauncherItem[],
  learnt: Learnt,
  tools: readonly LauncherItem[],
  defaults: LauncherItem[],
  fromMain: ScoredItem[],
  now: number,
): LauncherItem[] {
  const local = suggestScored(items, learnt.frecency, now, SUGGESTIONS);
  const used = [...local, ...fromMain]
    .sort((a, b) => b.score - a.score || byScore(a, b))
    .map(({ item }) => item);
  return mixSuggestions(used, tools, defaults);
}

// --- escape.ts and returnOnFile.ts -------------------------------------------

const holdsFile = (item: LauncherItem | undefined) =>
  item !== undefined &&
  (item.source === 'file' ||
    item.source === 'output' ||
    (item.source === 'run' && item.actions.includes('hold')));

const SHOW_ACTIONS = 'Show What Can Be Done';

const enterHolds = (
  item: LauncherItem | undefined,
  returnOnFile: LauncherSettings['returnOnFile'],
): boolean =>
  returnOnFile === 'actions' &&
  !!item &&
  (item.source === 'file' || item.source === 'output') &&
  !item.folder;

// --- LauncherApp.tsx ---------------------------------------------------------

/** What the page holds as it searches: what it was told, and what main
 *  answered. */
export interface PageInput {
  query: string;
  now: number;
  tools: readonly PageTool[];
  /** Each tool's word for what ↵ does with what is held, by id. */
  toolAction?: (toolId: string) => string | undefined;
  enabledExternal: ExternalToolId[];
  readyTools: ReadonlySet<string>;
  cantRunTools: CantRunTools;
  learnt: Learnt;
  quicklinks: QuicklinkSummary[];
  locale?: string;
  clipboardOn: boolean;
  pinState: PinState;
  hints: Parameters<typeof hintItems>[0];
  justNow: LauncherItem | null;
  returnOnFile: LauncherSettings['returnOnFile'];
  copiedHost: string | null;
  frontApp: string | null;
  finder: FinderContext | null;
  copied: CopiedThing | null;
  attached: HeldState | null;
  typedNow: {
    rows: { item: LauncherItem; replaces?: string }[];
    note?: string;
  } | null;
  refused: string | null;
  jobs: unknown[];
  finished: LauncherItem[];
  calc: CalcAnswer | null;
  /** How the calculator writes numbers (the state's). */
  numbers: NumberStyle;
  /** What main answered for the query: its apps, outputs and copies. */
  fromMain: ScoredItem[];
  outputs: LauncherItem[];
  clips: LauncherItem[];
  /** Files for this very query (useMainResults' shownFiles). */
  files: FileResults;
}

/** One row of the footer, as Footer.tsx draws it. */
export interface PageFooterEntry {
  label: string;
  keys: string[];
}

/** What the page shows for `input`: its sections (with empty ones, as the
 *  list leaves them out), the words under the list, each row's footer and
 *  what ⌘↵ runs. */
export function pageSearch(input: PageInput) {
  const {
    query,
    now,
    tools,
    enabledExternal,
    readyTools,
    cantRunTools,
    learnt,
    quicklinks,
    locale,
    clipboardOn,
    pinState,
    hints,
    justNow,
    copiedHost,
    finder,
    copied,
    attached,
    typedNow,
    refused,
    jobs,
    finished,
    fromMain,
    outputs,
    clips,
  } = input;
  const adding = false;
  const toolFirst = null;
  const view = null;
  const commands = clipboardOn
    ? commandItems
    : commandItems.filter(({ id }) => id !== 'command:clipboard-history');
  const items = [
    ...listedToolItems(
      tools,
      enabledExternal,
      readyTools,
      (id) => isAlias(query, learnt.aliases[id]),
      cantRunTools,
    ),
    ...commands,
    ...settingItems,
    ...quicklinks.map((link) => quicklinkItem(link)),
  ];
  // useMainResults' shownFiles, for the query asked.
  const scoped = parseScope(query, { clipboard: clipboardOn });
  const typed = query.trim() !== '';
  const files: FileResults =
    typed && scoped.scope === 'files' ? input.files : { items: [], done: true };
  const { scope, text } = scoped;
  const alias =
    scope || attached || toolFirst ? null : matchAlias(query, quicklinks);
  const calc = scope || attached || alias || toolFirst ? null : input.calc;
  const timer =
    scope || attached || alias || toolFirst ? null : readTimer(query, locale);
  const results = useSearch({ scope, text }, items, learnt, fromMain, now);
  const defaults = [
    ...featuredToolItems(tools, enabledExternal, readyTools, cantRunTools),
    ...commandItems.filter((item) => item.id === 'command:settings'),
  ];
  const suggestedTools = toolsToSuggest(
    featuredToolItems(tools, enabledExternal, readyTools, cantRunTools),
    listedToolItems(
      tools,
      enabledExternal,
      readyTools,
      undefined,
      cantRunTools,
    ),
  );
  const suggestions = useSuggestions(
    items,
    learnt,
    suggestedTools,
    defaults,
    fromMain,
    now,
  );
  const searching = query.trim() !== '';
  const listedSections = (() => {
    const item = copiedHost === null ? null : copiedLinkItem(copiedHost);
    const link = item && offersLink(query, item) ? [item] : [];
    const list = searching ? results : suggestions;
    const found = { heading: 'Files', items: files.items };
    if (attached) {
      return withTyped(
        heldSections(attached, query, (toolId) => {
          const tool = tools.find(({ manifest }) => manifest.id === toolId);
          return (
            tool && {
              subtitle: tool.item.subtitle,
              keywords: [
                tool.item.title.toLowerCase(),
                ...(tool.item.keywords ?? []),
              ],
              description: tool.item.description,
            }
          );
        }),
        typedNow?.rows ?? [],
      );
    }
    if (scope === 'outputs') {
      return [{ heading: 'Recent Outputs', items: outputs }];
    }
    if (scope === 'files') return [found];
    if (scope === 'apps') return [{ heading: 'Apps', items: results }];
    if (scope === 'clipboard') {
      return [{ heading: 'Clipboard History', items: clips }];
    }
    const aliased = searching
      ? list.find((item) =>
          isAlias(query, learnt.aliases[item.id] ?? item.alias),
        )
      : undefined;
    const exact = aliased ? [aliased] : [];
    const named = alias ? [quicklinkItem(alias.link, alias.text)] : exact;
    const allow: LauncherItem[] = refused
      ? [
          {
            id: AUTOMATION_REFUSED_ID,
            source: 'context',
            title: refused,
            actions: ['open'],
          },
        ]
      : [];
    const hits = [
      ...named,
      ...link,
      ...list.filter(({ id }) => id !== named[0]?.id),
    ];
    const fallbacks = {
      heading: `Use “${text.trim()}” with…`,
      items: fallbackItems,
    };
    const suggested = new Set(list.map(({ id }) => id));
    return searching
      ? [
          { heading: 'Permission Needed', items: allow },
          { heading: 'Timer', items: timer ? [newTimerItem(timer)] : [] },
          {
            heading: 'Calculator',
            items: calc ? [answerItem(calc, input.numbers)] : [],
          },
          { heading: 'Results', items: hits },
          fallbacks,
        ]
      : [
          { heading: 'Just Finished', items: finished },
          { heading: 'Permission Needed', items: allow },
          {
            heading: 'Clipboard',
            items: [...link, ...(copied ? [pasteCopiedItem(copied)] : [])],
          },
          { heading: 'Finder Selection', items: finderItems(finder, query) },
          { heading: 'Suggestions', items: list },
          {
            heading: 'Commands',
            items: [
              ...commands,
              ...listedToolItems(
                tools,
                enabledExternal,
                readyTools,
                undefined,
                cantRunTools,
              ),
            ].filter(({ id }) => !suggested.has(id)),
          },
        ];
  })();
  const arranged = arrangePins(
    listedSections,
    pinState,
    [...items, ...fromMain.map(({ item }) => item)],
    !searching && !attached && !toolFirst,
  );
  const teach =
    hints.length > 0 &&
    showsHints({
      searching,
      busy: !!attached || !!toolFirst || !!view,
      runs: finished.length > 0 || jobs.length > 0,
    });
  const at =
    justNow && !searching && !attached && !toolFirst
      ? arranged.findIndex(
          ({ heading }) => heading === 'Pinned' || heading === 'Suggestions',
        )
      : -1;
  const withNow =
    at === -1 || !justNow
      ? arranged
      : [
          ...arranged.slice(0, at),
          { heading: 'Just Now', items: [justNow] },
          ...arranged.slice(at),
        ];
  const sections = teach
    ? [...withNow, { heading: 'Getting Started', items: hintItems(hints) }]
    : withNow;
  const rows = sections.flatMap((section) => section.items);

  // The words under the list.
  const notes: { text: string; kind: 'note' | 'empty' }[] = [];
  if (files.note && (!attached || adding)) {
    notes.push({ text: files.note, kind: 'note' });
  }
  if (typedNow?.note) notes.push({ text: typedNow.note, kind: 'note' });
  if (attached?.note && !adding) {
    notes.push({ text: attached.note, kind: 'note' });
  }
  if (
    searching &&
    rows.length === 0 &&
    ((attached && !adding) || (files.done && !files.note))
  ) {
    notes.push({
      text:
        attached && !adding
          ? nothingMatches(query, attached)
          : scope === 'files' && text.trim().length < 2
            ? 'Type part of a file’s name'
            : 'No results',
      kind: 'empty',
    });
  }

  // Footer.tsx's labels for each row, as it would draw them selected.
  const footerTitle = (action: string, item: LauncherItem) => {
    if (item.source === 'held' && action === 'do' && item.does === 'run') {
      return input.toolAction?.(heldToolOf(item.id) ?? '') ?? 'Run';
    }
    return actionTitle(
      action as LauncherItem['actions'][number],
      item.source,
      item.id,
    );
  };
  const footers: Record<string, PageFooterEntry[]> = {};
  const secondary: Record<string, string> = {};
  for (const item of rows) {
    const action = item.actions[0];
    const second = secondaryOf(item);
    if (second) secondary[item.id] = second;
    if (!action) continue;
    const entries: PageFooterEntry[] = [
      {
        label:
          action === 'paste-clip' && input.frontApp
            ? `Paste into ${input.frontApp}`
            : enterHolds(item, input.returnOnFile)
              ? SHOW_ACTIONS
              : footerTitle(action, item),
        keys: ['↵'],
      },
    ];
    if (second) {
      entries.push({ label: footerTitle(second, item), keys: ['⌘', '↵'] });
    }
    if (holdsFile(item) && !item.folder) {
      entries.push({ label: 'Hold', keys: ['⇥'] });
    }
    entries.push({ label: 'Actions', keys: ['⌘', 'K'] });
    footers[item.id] = entries;
  }
  const aliases: Record<string, string> = {};
  for (const item of rows) {
    if (Object.hasOwn(learnt.aliases, item.id)) {
      aliases[item.id] = learnt.aliases[item.id];
    }
  }
  return {
    // The list draws no heading for a section with no rows.
    sections: sections.filter(({ items: shown }) => shown.length > 0),
    notes,
    aliases,
    footers,
    secondary,
  };
}
