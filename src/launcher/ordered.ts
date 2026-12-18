// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's search answered as a face draws it: the sections in order
// with their rows, the notes under them, the person's aliases for the rows,
// what ↵, ⌘↵ and ⌘K say in the footer for each row, and what ⌘↵ runs. The
// Electron launcher's page works this out for itself from the service's
// scored items and what it was told as it showed; a face that decides
// nothing gets it whole from here. The page keeps its own copy of these
// rules for now, so the two are held together by tests over the same
// fixtures, not by sharing code.
//
// Pure: everything it reads comes in as arguments, so the tests run it as
// the core does. No Electron, and nothing of the service's stores.

import type {
  NativeFooterEntry,
  NativeNote,
  NativeSearchAnswer,
} from '../../shared/core/launcherApi';
import type { ExternalToolId } from '../../shared/externalTools';
import type { CantRun } from '../../shared/launcher/cantRun';
import {
  actionTitle,
  APP_COMMANDS,
  calcRow,
  ITEM_ACTIONS,
  secondaryOf,
} from '../../shared/launcher/commands';
import type { NumberStyle } from '../../shared/launcher/calc/numbers';
import type { CalcAnswer } from '../../shared/launcher/calc/types';
import {
  arrangeFallbacks,
  DEFAULT_NO_MATCH,
  fallbackItems,
} from '../../shared/launcher/fallbacks';
import {
  firstSelected,
  freshRunSelected,
  NOTHING_SELECTED,
} from '../../shared/launcher/finished';
import type { FileAccessView } from '../../shared/launcher/fileAccess';
import { showsSlim } from '../../shared/launcher/panel';
import {
  FINDER_REFUSED_ID,
  type FinderContext,
} from '../../shared/launcher/finder';
import { listsTool, type ToolReadiness } from '../../shared/launcher/fileTools';
import {
  heldRefusedItem,
  type HeldState,
  heldSections,
  heldToolOf,
  nothingMatches,
  SEE_WHY,
  type ToolWords,
  withTyped,
} from '../../shared/launcher/held';
import { hintItems, showsHints } from '../../shared/launcher/hints';
import type { TypedAnswer } from '../../shared/launcher/params';
import { pasteCopiedItem } from '../../shared/launcher/pasteRow';
import { arrangePins } from '../../shared/launcher/pins';
import { parseFileFilters } from '../../shared/launcher/fileFilters';
import { parseScope } from '../../shared/launcher/query';
import {
  matchAlias,
  quicklinkItem,
  taggedWith,
  tagQuery,
} from '../../shared/launcher/quicklinks';
import {
  byScore,
  isAlias,
  leadersFirst,
  matchQuality,
  MIN_MATCH,
  rankScored,
  suggestScored,
} from '../../shared/launcher/rank';
import { settingItems } from '../../shared/launcher/settingsPanes';
import {
  SETTING_RESULTS,
  settleSettingRows,
} from '../../shared/launcher/settingsSearch';
import {
  AUTOMATION_REFUSED_ID,
  isSystemCommand,
} from '../../shared/launcher/systemCommands';
import type { PhraseSection } from '../../shared/launcher/systemPhrases';
import { inWindowLayouts } from '../../shared/windows/commands';
import { newTimerItem, readTimer } from '../../shared/launcher/timers';
import type {
  ActionDescriptor,
  ActionId,
  CopiedThing,
  LauncherItem,
  LauncherSettings,
  LauncherState,
  ScoredItem,
} from '../../shared/launcher/types';
import { copiedLinkItem, offersLink } from '../../shared/launcher/urls';
import type { ViewSection } from '../../shared/launcher/views';

/** The most results listed; the list scrolls. */
export const MAX_RESULTS = 60;

/** How many suggestions there are, and how many of them are tools at
 *  least. */
export const SUGGESTIONS = 5;
export const SUGGESTED_TOOLS = 2;

/** The tools suggested after the pinned ones, in this order, while use
 *  hasn't put enough tools among the suggestions. */
export const SUGGESTED_TOOL_ORDER = [
  'tool:compress-video',
  'tool:trim-video',
  'tool:video-to-gif',
  'tool:extract-audio',
  'tool:convert-audio',
] as const;

/** The heading of the runs that ended lately, first in the empty launcher. */
const JUST_FINISHED = 'Just Finished';

/** What the footer calls ↵ on a file when it shows what can be done. */
export const SHOW_ACTIONS = 'Show What Can Be Done';

/** A tool as the launcher lists it: its row, whether the app pins it among
 *  the suggestions, and what it needs to be listed. */
export interface ToolRow {
  item: LauncherItem;
  featured: boolean;
  readiness: ToolReadiness;
}

/** What a tool's manifest says, as the rows are made from it. */
export interface ToolFacts {
  id: string;
  name: string;
  group: string;
  keywords?: readonly string[];
  description?: string;
  featured?: boolean;
  enabledBy?: ExternalToolId;
}

/**
 * The tools' rows, in the catalogue's order: each named, under its group's
 * name, found by its keywords and description. Only tools in a group that
 * is listed, each once.
 */
export function toolRows(
  tools: readonly ToolFacts[],
  groups: readonly { id: string; name: string }[],
): ToolRow[] {
  const seen = new Set<string>();
  return tools.flatMap((tool) => {
    const group = groups.find(({ id }) => id === tool.group);
    if (!group || seen.has(tool.id)) return [];
    seen.add(tool.id);
    return [
      {
        item: {
          id: `tool:${tool.id}`,
          source: 'tool',
          title: tool.name,
          subtitle: group.name,
          ...(tool.keywords && { keywords: [...tool.keywords] }),
          ...(tool.description !== undefined && {
            description: tool.description,
          }),
          actions: [...ITEM_ACTIONS.tool],
        },
        featured: tool.featured === true,
        readiness: {
          id: tool.id,
          ...(tool.enabledBy && { enabledBy: tool.enabledBy }),
        },
      },
    ];
  });
}

/** Offlane's own commands, as rows, ranked beside the tools. */
export const commandItems: LauncherItem[] = APP_COMMANDS.filter(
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

/** What the panel was told as it showed, and since: each as the page keeps
 *  it until it hides. */
export interface ShowContext {
  /** The site of a web link on the clipboard. */
  clipboardHost: string | null;
  /** Files or a picture on the clipboard. */
  copied: CopiedThing | null;
  /** macOS won't let Offlane ask Finder what is selected. */
  finder: FinderContext | null;
  /** The screenshot or download made just now. */
  justNow: LauncherItem | null;
  /** The app it was opened over, by name. */
  frontApp: string | null;
  /** Rows of runs that ended lately. */
  finished: readonly LauncherItem[];
  /** Whether quick conversions are under way. */
  running: boolean;
  /** What macOS wouldn't let Offlane do, said by a run this show. */
  refused: string | null;
}

/** Nothing told yet. */
export const NO_CONTEXT: ShowContext = {
  clipboardHost: null,
  copied: null,
  finder: null,
  justNow: null,
  frontApp: null,
  finished: [],
  running: false,
  refused: null,
};

/** Files found so far for the search. */
export interface FilesFound {
  items: readonly LauncherItem[];
  /** Whether that is all. */
  done: boolean;
  /** Why there are none, if there is something to say. */
  note?: string;
  /** The view that asks for access to files, drawn in place of the files
   *  until the person answers. */
  access?: FileAccessView;
}

/** What the answer is worked out from. */
export interface OrderedInput {
  /** What is typed. */
  query: string;
  /** Now, in milliseconds since 1970: what use has taught fades with it. */
  now: number;
  /** What the page is told on each show. */
  state: Pick<
    LauncherState,
    | 'enabledExternal'
    | 'ready'
    | 'cantRun'
    | 'frecency'
    | 'affinity'
    | 'aliases'
    | 'quicklinks'
    | 'locale'
    | 'numbers'
    | 'clipboardHistory'
    | 'commandSubtitles'
    | 'pins'
    | 'returnOnFile'
    | 'hints'
    | 'settingPanes'
  > &
    // Settings › Launcher's later choices: as they start, where not given.
    Partial<
      Pick<
        LauncherState,
        'matchStrictness' | 'noMatchRows' | 'slimStart' | 'walkthrough'
      >
    >;
  /** The tools there are. */
  tools: readonly ToolRow[];
  /** The service's answer to the same search: its apps (and snippets and
   *  scripts) scored, its recent outputs, its clipboard copies. */
  main: {
    items: readonly ScoredItem[];
    outputs?: readonly LauncherItem[];
    clips?: readonly LauncherItem[];
    fallbacks?: readonly LauncherItem[];
    /** Options inside System Settings' panes, best first. */
    settings?: readonly LauncherItem[];
    /** The rows for a phrase that names one of the Mac's commands. */
    phrase?: PhraseSection;
  };
  /** Files found for this search, as far as they have come. Only the
   *  files view ("f ") lists them: main search never looks for files. */
  files: FilesFound;
  shown: ShowContext;
  /** What is held, if anything: then only what can be done with it. */
  held?: HeldState | null;
  /** What was typed while it is held, read as settings. */
  typed?: Pick<TypedAnswer, 'rows' | 'note'> | null;
  /** A held tool's own word for what ↵ does ("Compress"), by tool id. */
  toolAction?: (toolId: string) => string | undefined;
  /** The calculator's answer to what is typed, if it is one. */
  calc?: CalcAnswer | null;
}

interface Section {
  heading: string;
  items: LauncherItem[];
}

/** A tool's row, dimmed with why this Mac can't run it, if it can't. */
function withReason(
  row: ToolRow,
  cantRun: Readonly<Record<string, CantRun>>,
): LauncherItem {
  const id = row.readiness.id;
  const why = Object.hasOwn(cantRun, id) ? cantRun[id] : undefined;
  return why
    ? { ...row.item, subtitle: why.short, dimmed: why.words }
    : row.item;
}

/** The tools listed: those ready and turned on; one that isn't ready only
 *  while its alias is typed whole (`named`). */
function listedTools(
  input: OrderedInput,
  named: (itemId: string) => boolean = () => false,
): ToolRow[] {
  const ready = new Set(input.state.ready);
  return input.tools.filter((row) =>
    listsTool(
      row.readiness,
      ready,
      input.state.enabledExternal,
      named(row.item.id),
    ),
  );
}

/** The tools the app pins, by name, of those that are ready. */
function featuredTools(input: OrderedInput): LauncherItem[] {
  return listedTools(input)
    .filter(({ featured }) => featured)
    .map((row) => withReason(row, input.state.cantRun))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/** The tools to suggest where use leaves room, best first, each once. */
function toolsToSuggest(
  featured: readonly LauncherItem[],
  listed: readonly LauncherItem[],
): LauncherItem[] {
  const ordered = SUGGESTED_TOOL_ORDER.flatMap(
    (id) => listed.find((item) => item.id === id) ?? [],
  );
  const seen = new Set<string>();
  return [...featured, ...ordered].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * The suggestions: the items used most (best first), with at least
 * SUGGESTED_TOOLS tools, which take the places of the apps and commands
 * used least; with too little to fill the list, `fill` follows.
 */
function mixSuggestions(
  used: readonly LauncherItem[],
  tools: readonly LauncherItem[],
  fill: readonly LauncherItem[],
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

/** The calculator's row. */
const answerItem = (
  answer: CalcAnswer,
  numbers: NumberStyle,
): LauncherItem => ({ id: 'calc:answer', ...calcRow(answer, numbers) });

/** The row that helps when macOS won't let Offlane ask Finder what is
 *  selected, until something is typed. */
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

/** Whether a row stands for a file that ⇥ can hold. */
const holdsFile = (item: LauncherItem) =>
  item.source === 'file' ||
  item.source === 'output' ||
  (item.source === 'run' && item.actions.includes('hold'));

/** Whether ↵ on this row shows what can be done with its file, rather
 *  than opening it (Settings › Launcher's Return on a File). */
const enterHolds = (
  item: LauncherItem,
  returnOnFile: LauncherSettings['returnOnFile'],
) =>
  returnOnFile === 'actions' &&
  (item.source === 'file' || item.source === 'output') &&
  !item.folder;

/** What an action is called in the footer: a held row that runs says its
 *  tool's word, one that opens says so, and one refused for the files,
 *  whose ↵ only says why, says that. */
function footerTitle(
  action: ActionId,
  item: LauncherItem,
  toolAction: OrderedInput['toolAction'],
): string {
  if (action === 'do' && heldRefusedItem(item)) return SEE_WHY;
  if (item.source === 'held' && action === 'do' && item.does === 'run') {
    return toolAction?.(heldToolOf(item.id) ?? '') ?? 'Run';
  }
  return actionTitle(action, item.source, item.id);
}

/** What a row's footer is worked out with beside the row: the app the panel
 *  was opened over, what ↵ does on a file, and a held tool's own word. */
export interface FooterContext {
  frontApp: string | null;
  returnOnFile: LauncherSettings['returnOnFile'];
  toolAction?: OrderedInput['toolAction'];
}

/** The footer's entries for a row: what ↵ and ⌘↵ do, ⇥ for a file, and
 *  ⌘K. None for a row with nothing to do. */
export function footerOf(
  item: LauncherItem,
  { frontApp, returnOnFile, toolAction }: FooterContext,
): NativeFooterEntry[] {
  const action = item.actions[0];
  if (!action) return [];
  const enter =
    (action === 'paste-clip' || action === 'paste-translation') && frontApp
      ? `Paste into ${frontApp}`
      : enterHolds(item, returnOnFile)
        ? SHOW_ACTIONS
        : footerTitle(action, item, toolAction);
  const entries: NativeFooterEntry[] = [{ label: enter, keys: ['↵'] }];
  const second = secondaryOf(item);
  if (second) {
    entries.push({
      label: footerTitle(second, item, toolAction),
      keys: ['⌘', '↵'],
    });
  }
  if (holdsFile(item) && !item.folder) {
    entries.push({ label: 'Hold', keys: ['⇥'] });
  }
  entries.push({ label: 'Actions', keys: ['⌘', 'K'] });
  return entries;
}

/** The sections while nothing is held, before pins and hints. */
function listedSections(input: OrderedInput): Section[] {
  const { query, state, shown } = input;
  const { scope, text } = parseScope(query, {
    clipboard: state.clipboardHistory,
  });
  const searching = query.trim() !== '';
  const learnt = {
    frecency: state.frecency,
    affinity: state.affinity,
    aliases: state.aliases,
    strictness: state.matchStrictness,
  };
  const commands = commandItemsFor(input);
  const items = [
    ...listedTools(input, (id) => isAlias(query, state.aliases[id])).map(
      (row) => withReason(row, state.cantRun),
    ),
    ...commands,
    ...(state.settingPanes ?? settingItems),
    ...state.quicklinks.map((link) => quicklinkItem(link)),
  ];
  const fromMain = input.main.items;
  const outputs = [...(input.main.outputs ?? [])];
  const clips = [...(input.main.clips ?? [])];

  // What matches what is typed: the tools, commands and quicklinks ranked
  // here and the service's apps, merged by score; then what is named by its
  // title or a word it goes by on top (what the person made, then the
  // launcher's folders, then tools, then apps), and the apps on top of the
  // rest.
  const local = scope
    ? []
    : rankScored(text, items, { ...learnt, now: input.now }, MAX_RESULTS);
  const results = leadersFirst(
    text,
    [...local, ...(scope && scope !== 'apps' ? [] : fromMain)]
      .sort(byScore)
      .slice(0, MAX_RESULTS)
      .map(({ item }) => item),
  );

  // Before anything is typed: what is used most, with room kept for tools.
  const featured = featuredTools(input);
  const defaults = [
    ...featured,
    ...commandItems.filter((item) => item.id === 'command:settings'),
  ];
  const suggestedTools = toolsToSuggest(
    featured,
    listedTools(input).map((row) => withReason(row, state.cantRun)),
  );
  const used = [
    ...suggestScored(items, state.frecency, input.now, SUGGESTIONS),
    ...fromMain,
  ]
    .sort((a, b) => b.score - a.score || byScore(a, b))
    .map(({ item }) => item);
  const suggestions = mixSuggestions(used, suggestedTools, defaults);

  // Files only in the files view: main search never looks for them, so
  // nothing there waits for them.
  const files: FilesFound =
    scope === 'files' ? input.files : { items: [], done: true };

  const copied =
    shown.clipboardHost === null ? null : copiedLinkItem(shown.clipboardHost);
  const link = copied && offersLink(query, copied) ? [copied] : [];
  const list = searching ? results : suggestions;
  // Outputs only for `o `: the empty launcher doesn't list them.
  if (scope === 'outputs')
    return [{ heading: 'Recent Outputs', items: outputs }];
  // Under "f " with no words typed (filters aside): the files opened
  // lately and what is in Downloads.
  if (scope === 'files') {
    return [
      {
        heading: fileWords(input.query) ? 'Files' : 'Recent Files',
        items: [...files.items],
      },
    ];
  }
  if (scope === 'apps') return [{ heading: 'Apps', items: results }];
  if (scope === 'clipboard') {
    return [{ heading: 'Clipboard History', items: clips }];
  }
  // "#work": the quicklinks tagged so, and nothing else; "#work jira"
  // narrows them. Typed with no such tag, it is searched like anything.
  const tag = tagQuery(query);
  const tagged = (tag ? taggedWith(state.quicklinks, tag.tag) : []).map(
    (link) => quicklinkItem(link),
  );
  if (tag && tagged.length > 0) {
    const found = tag.rest
      ? rankScored(
          tag.rest,
          tagged,
          { ...learnt, now: input.now },
          MAX_RESULTS,
        ).map(({ item }) => item)
      : tagged;
    if (found.length > 0) return [{ heading: 'Quicklinks', items: found }];
  }
  // "yt cats": the quicklink that goes by yt, first, filled with cats.
  const alias = matchAlias(query, state.quicklinks);
  const calc = alias ? null : (input.calc ?? null);
  const timer = alias ? null : readTimer(query, state.locale);
  // A phrase's rows, under its command's title, above the results they
  // never take the place of.
  const phrase = alias || scope ? null : (input.main.phrase ?? null);
  // What goes by just what is typed comes before even a copied link.
  // Looked for in the whole list: with the apps on top, it needn't be first.
  // A Settings option goes by its alias too, out of its own section.
  const aliased = searching
    ? [...list, ...(input.main.settings ?? [])].find((item) =>
        isAlias(query, state.aliases[item.id] ?? item.alias),
      )
    : undefined;
  const exact = aliased ? [aliased] : [];
  const named = alias ? [quicklinkItem(alias.link, alias.text)] : exact;
  const allow: LauncherItem[] = shown.refused
    ? [
        {
          id: AUTOMATION_REFUSED_ID,
          source: 'context',
          title: shown.refused,
          actions: ['open'],
        },
      ]
    : [];
  const found = [
    ...named,
    ...link,
    ...list.filter(({ id }) => id !== named[0]?.id),
  ];
  // Options inside System Settings, after the apps and commands, as there
  // are thousands: a few, best first, none already listed. A pane listed by
  // hand that is found only by its words goes after the options whose title
  // holds what is typed.
  const { results: hits, options } = settleSettingRows(
    text,
    found,
    scope
      ? []
      : (input.main.settings ?? [])
          .filter(({ id }) => !found.some((hit) => hit.id === id))
          .slice(0, SETTING_RESULTS),
    named[0]?.id,
  );
  const suggested = new Set(list.map(({ id }) => id));
  return searching
    ? [
        { heading: 'Permission Needed', items: allow },
        ...(phrase
          ? [{ heading: phrase.title, items: [...phrase.items] }]
          : []),
        { heading: 'Timer', items: timer ? [newTimerItem(timer)] : [] },
        {
          heading: 'Calculator',
          items: calc ? [answerItem(calc, state.numbers)] : [],
        },
        { heading: 'Results', items: hits },
        { heading: 'System Settings', items: options },
        {
          heading: `Use “${text.trim()}” with…`,
          // Whatever was typed can always be used some other way, in the
          // first answer, whatever else matches: Search in Files first.
          // The person's scripts that take what is typed come last, unless
          // Settings › Launcher orders the rows another way; rows hidden
          // there are left out.
          items: arrangeFallbacks(
            [...fallbackItems, ...(input.main.fallbacks ?? [])],
            state.noMatchRows ?? DEFAULT_NO_MATCH,
          ),
        },
      ]
    : [
        { heading: JUST_FINISHED, items: [...shown.finished] },
        { heading: 'Permission Needed', items: allow },
        {
          heading: 'Clipboard',
          items: [
            ...link,
            ...(shown.copied ? [pasteCopiedItem(shown.copied)] : []),
          ],
        },
        {
          heading: 'Finder Selection',
          items: finderItems(shown.finder, query),
        },
        { heading: 'Suggestions', items: list },
        {
          heading: 'Commands',
          items: [
            ...commands,
            ...listedTools(input).map((row) => withReason(row, state.cantRun)),
          ].filter(({ id }) => !suggested.has(id)),
        },
      ];
}

/**
 * The sections as the page shows them, in order: with something held,
 * what can be done with it; otherwise what was found, with what was pinned
 * at the top of the empty launcher, what was hidden nowhere, the file made
 * just now before the suggestions and the first-run hints last. Sections
 * with no rows are left out.
 */
export function orderedSections(input: OrderedInput): Section[] {
  const { query, held } = input;
  const searching = query.trim() !== '';
  const words = toolWordsOf(input.tools);
  const listed = held
    ? withTyped(heldSections(held, query, words), input.typed?.rows ?? [])
    : listedSections(input);
  const arranged = arrangePins(
    listed,
    input.state.pins,
    [
      ...listedTools(input, (id) =>
        isAlias(query, input.state.aliases[id]),
      ).map((row) => withReason(row, input.state.cantRun)),
      ...commandItemsFor(input),
      ...(input.state.settingPanes ?? settingItems),
      ...input.state.quicklinks.map((link) => quicklinkItem(link)),
      ...input.main.items.map(({ item }) => item),
    ],
    !searching && !held,
  );
  const { justNow, finished, running } = input.shown;
  const teach =
    input.state.hints.length > 0 &&
    showsHints({
      searching,
      busy: !!held,
      runs: finished.length > 0 || running,
    });
  const at =
    justNow && !searching && !held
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
  const all = teach
    ? [
        ...withNow,
        { heading: 'Getting Started', items: hintItems(input.state.hints) },
      ]
    : withNow;
  return all.filter(({ items }) => items.length > 0);
}

/** Offlane's commands as listed now: Clipboard History only while it is
 *  on, and each with the subtitle how things stand gives it, if any. */
function commandItemsFor(input: OrderedInput): LauncherItem[] {
  const { clipboardHistory, commandSubtitles = {} } = input.state;
  return (
    clipboardHistory
      ? commandItems
      : commandItems.filter(({ id }) => id !== 'command:clipboard-history')
  ).map((item) => {
    const subtitle = Object.hasOwn(commandSubtitles, item.id)
      ? commandSubtitles[item.id]
      : undefined;
    return subtitle === undefined ? item : { ...item, subtitle };
  });
}

/** What a tool offered for what is held is also found by: its words when
 *  nothing is held. */
function toolWordsOf(tools: readonly ToolRow[]): ToolWords {
  const byId = new Map(tools.map((row) => [row.readiness.id, row.item]));
  return (toolId) => {
    const item = byId.get(toolId);
    return (
      item && {
        subtitle: item.subtitle,
        keywords: [item.title.toLowerCase(), ...(item.keywords ?? [])],
        description: item.description,
      }
    );
  };
}

/** The words typed after "f ", with the filters among them taken out. */
const fileWords = (query: string) =>
  parseFileFilters(parseScope(query).text, '/').text;

/** The words under the rows: a note of the search, or what is said when
 *  there is nothing to show. */
export function orderedNotes(input: OrderedInput, rows: number): NativeNote[] {
  const { query, held } = input;
  const searching = query.trim() !== '';
  const notes: NativeNote[] = [];
  const note = (text: string | undefined) => {
    if (text) notes.push({ text, kind: 'note' });
  };
  const { scope } = parseScope(query, {
    clipboard: input.state.clipboardHistory,
  });
  const filesSearched = searching && scope === 'files';
  if (held) {
    note(input.typed?.note);
    note(held.note);
    if (searching && rows === 0) {
      notes.push({ text: nothingMatches(query, held), kind: 'empty' });
    }
    return notes;
  }
  const files: FilesFound = filesSearched
    ? input.files
    : { items: [], done: true };
  note(files.note);
  // The view that asks for access says all there is to say.
  if (searching && rows === 0 && files.done && !files.note && !files.access) {
    notes.push({
      text:
        scope !== 'files' || fileWords(query).length >= 2
          ? 'No results'
          : fileWords(query)
            ? 'Type part of a file’s name'
            : 'No recent files',
      kind: 'empty',
    });
  }
  return notes;
}

/** Whether only the search field shows: Slim Start is on, nothing is typed,
 *  and nothing has to be seen (see showsSlim). */
export function startsSlim(input: OrderedInput): boolean {
  const { finished, running, refused, finder } = input.shown;
  return showsSlim(input.state.slimStart ?? false, {
    query: input.query,
    held: !!input.held,
    walkthrough: !!input.state.walkthrough,
    runs: finished.length > 0 || running,
    note: refused !== null || finder !== null,
  });
}

/**
 * The whole answer for what is typed: sections, notes, the person's aliases
 * of the rows shown, each row's footer and what ⌘↵ runs on it. `done` says
 * whether more may come: files still being looked for, in the files view
 * alone.
 */
export function orderedAnswer(
  input: OrderedInput,
): Omit<NativeSearchAnswer, 'seq' | 'part'> {
  // Slim Start: nothing is listed until something is typed, so nothing a
  // person can't see is selected or run by ↵.
  if (startsSlim(input)) {
    return {
      done: true,
      sections: [],
      notes: [],
      aliases: {},
      footers: {},
      secondary: {},
      slim: true,
    };
  }
  const sections = orderedSections(input);
  const rows = sections.flatMap(({ items }) => items);
  const aliases: Record<string, string> = {};
  const footers: Record<string, NativeFooterEntry[]> = {};
  const secondary: Record<string, ActionId> = {};
  const context = {
    frontApp: input.shown.frontApp,
    returnOnFile: input.state.returnOnFile,
    toolAction: input.toolAction,
  };
  for (const item of rows) {
    if (Object.hasOwn(input.state.aliases, item.id)) {
      aliases[item.id] = input.state.aliases[item.id];
    }
    const footer = footerOf(item, context);
    if (footer.length > 0) footers[item.id] = footer;
    const second = secondaryOf(item);
    if (second) secondary[item.id] = second;
  }
  const { scope } = parseScope(input.query, {
    clipboard: input.state.clipboardHistory,
  });
  const filesSearched =
    !input.held && input.query.trim() !== '' && scope === 'files';
  const selected = firstSelectedOf(input, sections);
  // In the files view, until the person has answered, the view that asks
  // for access is drawn in place of the files.
  const access = filesSearched ? input.files.access : undefined;
  return {
    done: !filesSearched || input.files.done,
    sections,
    notes: orderedNotes(input, rows.length),
    aliases,
    footers,
    secondary,
    ...(selected && 'id' in selected && { selected: selected.id }),
    ...(selected && 'none' in selected && { none: true as const }),
    ...(access && { access }),
  };
}

/** The row an answer selects first: by id, none at all, or, as null, the
 *  first row as a face always has. */
export type FirstSelection = { id: string } | { none: true } | null;

/**
 * The row selected first. With nothing typed and nothing held: the newest
 * run that ended since the panel last showed; failing that, the first row
 * whose ↵ only opens or shows something (see safeFirstRow), by id where it
 * isn't the first row; and none at all where no row is one. Otherwise null,
 * and a face selects the first row as it always has.
 */
function firstSelectedOf(
  input: OrderedInput,
  sections: readonly Section[],
): FirstSelection {
  if (input.held || input.query.trim() !== '') return null;
  const finished = sections.find(({ heading }) => heading === JUST_FINISHED);
  const fresh = freshRunSelected(finished?.items ?? []);
  if (fresh !== null) return { id: fresh };
  const rows = sections.flatMap(({ items }) => items);
  const at = firstSelected(rows);
  if (at === NOTHING_SELECTED) return rows.length > 0 ? { none: true } : null;
  return at === 0 ? null : { id: rows[at].id };
}

/**
 * A view's sections with, beside their rows, what ⌘↵ runs on each row and
 * what the footer says for it (↵, ⌘↵, ⇥ and ⌘K), by row id, as the search's
 * rows have them. A view's own rows are left as they are, and a section with
 * nothing to say for any row gets neither.
 */
export function withRowKeys(
  sections: readonly ViewSection[],
  context: FooterContext,
): ViewSection[] {
  return sections.map((section) => {
    const secondary: Record<string, ActionId> = {};
    const footers: Record<string, NativeFooterEntry[]> = {};
    for (const item of section.items) {
      const second = secondaryOf(item);
      if (second) secondary[item.id] = second;
      const footer = footerOf(item, context);
      if (footer.length > 0) footers[item.id] = footer;
    }
    return {
      ...section,
      ...(Object.keys(secondary).length > 0 && { secondary }),
      ...(Object.keys(footers).length > 0 && { footers }),
    };
  });
}

/**
 * The ⌘K panel's actions for what is typed in it: every action that
 * matches, best first, one that can't be undone still last, equal ones as
 * given. Nothing typed: all of them, as given.
 */
export function filterActions(
  actions: readonly ActionDescriptor[],
  filter: string,
): ActionDescriptor[] {
  if (!filter.trim()) return [...actions];
  return actions
    .map((action, place) => ({
      action,
      place,
      match: matchQuality(filter, {
        title: action.title,
        keywords: action.keywords,
      }),
    }))
    .filter(({ match }) => match >= MIN_MATCH)
    .sort(
      (a, b) =>
        Number(a.action.group === 'danger') -
          Number(b.action.group === 'danger') ||
        b.match - a.match ||
        a.place - b.place,
    )
    .map(({ action }) => action);
}
