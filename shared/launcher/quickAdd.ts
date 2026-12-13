// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add in the launcher: a view whose search field is the line typed,
// with a row under it saying what the line would become, as it is typed.
// Its filter is what it is to become (⇥ steps through them; a face that
// doesn't know ⇥ has ⌘P); ↵ adds it, and the row for what was added then
// undoes it. A reminder or a note can take the page in front, or the text
// selected as the view opened. Here are its rules only: the rows, what
// they say and their ids. The service does the work (see
// src/launcher/features/quickAdd.ts). No Electron, Node or React imports,
// so main, the launcher's pages and the unit tests all load it.
import {
  dueWords,
  kindOf,
  nextChoice,
  type QuickAddChoice,
  type QuickAddKind,
  type QuickAddReading,
  repeatWords,
  whenWords,
} from '../agenda/quickAdd';
import type { RemindersAccess } from '../agenda/reminders';
import type { SentenceContext } from '../agenda/sentence';
import type { LauncherItem } from './types';
import type { ViewFilter, ViewSection } from './views';

/** The command that opens the view, which can have a hotkey of its own. */
export const QUICK_ADD_COMMAND = {
  id: 'command:quick-add',
  title: 'Quick Add',
  keywords: [
    'reminder',
    'remind me',
    'todo',
    'task',
    'event',
    'calendar',
    'note',
    'idea',
    'add',
  ],
} as const;

/** The view's rows: what the line would become; the same with the page in
 *  front, or with the text selected, attached; and what was just added. */
export const QUICK_ADD_ID = 'quick-add:add';
export const QUICK_ADD_PAGE_ID = 'quick-add:add-page';
export const QUICK_ADD_SELECTION_ID = 'quick-add:add-selection';
export const QUICK_ADD_UNDO_ID = 'quick-add:undo';

const ROW_IDS: readonly string[] = [
  QUICK_ADD_ID,
  QUICK_ADD_PAGE_ID,
  QUICK_ADD_SELECTION_ID,
  QUICK_ADD_UNDO_ID,
];

export const isQuickAddId = (itemId: string) => ROW_IDS.includes(itemId);

/** What each row attaches. */
export const attachmentOf = (itemId: string): 'page' | 'selection' | null =>
  itemId === QUICK_ADD_PAGE_ID
    ? 'page'
    : itemId === QUICK_ADD_SELECTION_ID
      ? 'selection'
      : null;

const KIND_NAMES: Record<QuickAddKind, string> = {
  reminder: 'Reminder',
  event: 'Event',
  note: 'Note',
};

export const kindName = (kind: QuickAddKind) => KIND_NAMES[kind];

/** The filter: what the line is to become, guessed until it is chosen. */
export function quickAddFilter(choice: QuickAddChoice): ViewFilter {
  return {
    label: 'Add As',
    options: [
      { value: 'auto', label: 'Guess' },
      { value: 'reminder', label: 'Reminder' },
      { value: 'event', label: 'Event' },
      { value: 'note', label: 'Note' },
    ],
    value: choice,
  };
}

/** What ⇥ chooses next, for a face that steps through the filter. */
export const tabChoice = (choice: QuickAddChoice) => nextChoice(choice);

/** What the view shows, as the service knows it now. */
export interface QuickAddShown {
  choice: QuickAddChoice;
  reading: QuickAddReading | null;
  /** What Reminders allows now, for a reminder; null where not known. */
  access: RemindersAccess | null;
  /** The list a reminder would go to, where it is known. */
  list: string | null;
  /** Why it can't be added as it is, where that is known. */
  problem: string | null;
  /** It can't be added at all as it is: there is nothing to press ↵ for. */
  blocked: boolean;
  ctx: SentenceContext;
  /** A browser is in front: its page can be attached. */
  page: boolean;
  /** Text was selected as the view opened: it can be attached. */
  selection: boolean;
  /** What this view added last, while it can be undone. */
  added: { kind: QuickAddKind; title: string; where: string } | null;
}

/** What a reading says it would become, in a few words each. */
function factsOf(
  kind: QuickAddKind,
  reading: QuickAddReading,
  shown: QuickAddShown,
): { title: string; facts: string[]; metadata?: LauncherItem['detail'] } {
  const { ctx } = shown;
  const guessed = shown.choice === 'auto' && !reading.said ? ' (Guessed)' : '';
  const as = { label: 'Add As', value: `${kindName(kind)}${guessed}` };
  if (kind === 'event') {
    const event = reading.event;
    if (!event) return { title: reading.note.title, facts: [] };
    const when = whenWords(event.when, ctx);
    return {
      title: event.title,
      facts: [when, ...(event.location ? [`@ ${event.location}`] : [])],
      metadata: {
        metadata: [
          as,
          { label: 'When', value: when },
          ...(event.location
            ? [{ label: 'Place', value: event.location }]
            : []),
        ],
      },
    };
  }
  if (kind === 'note') {
    return {
      title: reading.note.title,
      facts: ['In Pad'],
      metadata: {
        text: reading.note.text,
        metadata: [as, { label: 'Goes To', value: 'Pad' }],
      },
    };
  }
  const { reminder } = reading;
  const due = reminder.due ? dueWords(reminder.due, ctx) : null;
  const repeat = reminder.repeat ? repeatWords(reminder.repeat) : null;
  const list =
    shown.list ?? (reminder.list !== null ? `#${reminder.list}` : null);
  return {
    title: reminder.title,
    facts: [due, repeat, list].filter((fact): fact is string => fact !== null),
    metadata: {
      metadata: [
        as,
        { label: 'Due', value: due ?? 'No Date' },
        ...(repeat ? [{ label: 'Repeats', value: repeat }] : []),
        ...(list ? [{ label: 'List', value: list }] : []),
      ],
    },
  };
}

/** The view's rows for what it holds now. */
export function quickAddSections(shown: QuickAddShown): ViewSection[] {
  const sections: ViewSection[] = [];
  const { reading } = shown;
  if (!reading) {
    sections.push({
      items: [
        {
          id: QUICK_ADD_ID,
          source: 'quick-add',
          title: 'Type a Reminder, Event or Note',
          subtitle:
            'Such as “call Priya tomorrow 4pm”. Start with “event:” or “note:” to say which',
          actions: [],
        },
      ],
    });
  } else {
    const kind = kindOf(reading, shown.choice);
    const { title, facts, metadata } = factsOf(kind, reading, shown);
    const name = kindName(kind);
    const subtitle = shown.problem ?? [name, ...facts].join(' · ');
    const actions: LauncherItem['actions'] = shown.blocked ? [] : ['add'];
    const items: LauncherItem[] = [
      {
        id: QUICK_ADD_ID,
        source: 'quick-add',
        title,
        subtitle,
        label: name,
        enter: `Add ${name}`,
        ...(metadata && { detail: metadata }),
        actions,
      },
    ];
    // An event takes nothing attached.
    if (kind !== 'event' && !shown.blocked) {
      if (shown.page) {
        items.push({
          id: QUICK_ADD_PAGE_ID,
          source: 'quick-add',
          title: `Add ${name} with This Page`,
          subtitle: 'With a link to the page in front',
          label: name,
          actions: ['add'],
        });
      }
      if (shown.selection) {
        items.push({
          id: QUICK_ADD_SELECTION_ID,
          source: 'quick-add',
          title: `Add ${name} with Selected Text`,
          subtitle: 'With the text that was selected',
          label: name,
          actions: ['add'],
        });
      }
    }
    sections.push({ items });
  }
  if (shown.added) {
    const { kind, title, where } = shown.added;
    sections.push({
      title: 'Just Added',
      items: [
        {
          id: QUICK_ADD_UNDO_ID,
          source: 'quick-add',
          title: `Undo “${title}”`,
          subtitle: `${kindName(kind)} added to ${where}`,
          enter: 'Undo',
          actions: ['undo'],
        },
      ],
    });
  }
  return sections;
}

/** What is said once something is added. */
export const addedNote = (kind: QuickAddKind, where: string) =>
  kind === 'note'
    ? 'Added to Pad'
    : kind === 'event'
      ? 'Added to Calendar'
      : `Added to ${where}`;

/** What is said once it is undone. */
export const undoneNote = (kind: QuickAddKind) =>
  kind === 'note'
    ? 'Moved to Pad’s Bin'
    : kind === 'event'
      ? 'Removed from Calendar'
      : 'Removed from Reminders';
