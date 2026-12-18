// Screens pushed inside the launcher panel, over the search: a list, a
// grid of cells or a page of text. Main makes them and the page shows them;
// Esc goes back. No
// Electron, Node or React imports, so both sides and the unit tests load it.
import { MIN_MATCH, matchQuality } from './rank';
import type { ActionId, LauncherItem, RunResult } from './types';

/** One of the footer's labels for a row, with the keys that do it: what ↵
 *  does (`["↵"]`), what ⌘↵ does (`["⌘", "↵"]`), ⇥ for a file, and ⌘K. */
export interface NativeFooterEntry {
  label: string;
  keys: string[];
}

/** A group of rows in a list view; one with no rows isn't shown. */
export interface ViewSection {
  title?: string;
  items: LauncherItem[];
  /** What ⌘↵ runs on each row that has something for it, by row id, for a
   *  face that decides nothing itself. */
  secondary?: Record<string, ActionId>;
  /** What the footer says for each row that has something to do, by row
   *  id, as the search's rows have it: what ↵, ⌘↵, ⇥ and ⌘K do. */
  footers?: Record<string, NativeFooterEntry[]>;
}

/** A list view's choice of what to show (⌘P), such as one kind of thing. */
export interface ViewFilter {
  label: string;
  options: { value: string; label: string }[];
  /** The one chosen at first. */
  value: string;
}

export interface ListView {
  type: 'list';
  title: string;
  sections: ViewSection[];
  searchPlaceholder?: string;
  /** Said in place of the rows while there are none and nothing is typed:
   *  how to make the first. */
  empty?: string;
  /** Main searches it (`launcher:view-search`), as what is typed changes;
   *  otherwise the page filters its rows. */
  search?: 'main';
  /** A pane at the right with the selected row's detail. */
  detail?: 'side';
  /** A choice of what to list, which main searches by. */
  filter?: ViewFilter;
  /** What its search field holds as it opens, for one main searches:
   *  text main found to start with (what was selected). */
  query?: string;
  /** The most its search field may hold, where that is more than a search
   *  takes: a view whose field is for text to work on. */
  maxLength?: number;
}

/** One cell of a grid: a character or a picture, with its name. Kept small,
 *  since a grid may hold a few thousand: what can be done to a cell is said
 *  once, by its view (`keys`), and by `launcher:actions` for the one
 *  selected. */
export interface GridCell {
  /** Its item id, run and asked about as any row's. */
  id: string;
  /** Its name, shown for the cell selected and read out for it. */
  title: string;
  /** What is drawn in it: text of a character or two. */
  glyph?: string;
  /** Or a picture, as a data: URL. */
  image?: string;
  /** Or a picture main makes and keeps, asked for by key with
   *  `launcher.icons` once its cell shows, as a row's icon is: a grid of
   *  thumbnails would be too large to send with them all in it. */
  icon?: { type: 'cached'; key: string };
  /** Its own keys, in place of the view's. */
  keys?: GridKey[];
  /** The terminal command it stands for, shown at the footer's left:
   *  plain text, never run. */
  command?: string;
  /** It is asked for twice: what the first press says, in the cell, which
   *  is then drawn as a warning ("Press again to end node"). */
  asks?: string;
  /** How a `tiles` grid draws it: `heading` large (a port's number), its
   *  name and a note under it, and a dot for `state`, which `stateText`
   *  says in words for the tooltip and VoiceOver. */
  tile?: GridTile;
  /** What the pane at the right shows while it is selected, in a grid
   *  with `detail: 'side'`: a chain of what started what, the one where
   *  ending it works for good marked `end`, and a line of text. */
  side?: {
    title: string;
    chain: { name: string; end?: true }[];
    text: string;
  };
  /** How a `map` grid draws it: `weight` (above 0) is its size, `heat`
   *  (0 to 1) its colour, `lines` the words in it. Where each block goes
   *  is worked out in heatMap.ts. */
  block?: { weight: number; heat: number; lines: string[] };
  /** How a `bars` grid draws it: a row with `share` (0 to 1) drawn behind
   *  it, and `columns` lined up at its right. */
  bar?: { share: number; columns: string[] };
}

/** What a dot says: private to this Mac, open to the network, or macOS's
 *  own. */
export type TileState = 'private' | 'network' | 'system';

/** A cell as a tile of the switchboard. */
export interface GridTile {
  heading: string;
  name: string;
  note: string;
  state: TileState;
  stateText: string;
}

/** How a grid's cells are drawn: as cells (characters, pictures), tiles,
 *  a heat map's blocks, or rows with bars. A face that doesn't know one
 *  draws cells, each with its `glyph`, which is always given. */
export type GridLook = 'cells' | 'tiles' | 'map' | 'bars';

/** A group of cells under a header; one with no cells isn't shown. */
export interface GridSection {
  title?: string;
  cells: GridCell[];
}

/** One of a grid's keys: what it does to the selected cell. The footer
 *  lists them in this order, and then ⌘K, which every grid has. */
export interface GridKey {
  /** As symbols: `["↵"]`, `["⌘", "C"]`. */
  keys: string[];
  action: ActionId;
  /** What the footer calls it: "Paste". */
  label: string;
}

export interface GridView {
  type: 'grid';
  title: string;
  /** How many cells are in each row. Main says, so that every face lays
   *  the cells out, and moves between them, alike (grid.ts). */
  columns: number;
  sections: GridSection[];
  /** What ↵ and its other keys do to the selected cell. */
  keys: GridKey[];
  /** Main searches it (`launcher.gridSearch`) as what is typed changes. A
   *  grid without this has no search field: its cells are all there is. */
  search?: 'main';
  searchPlaceholder?: string;
  /** A choice of what to show (⌘P), which main searches by. */
  filter?: ViewFilter;
  /** What is said in place of its cells when it has none. */
  empty?: string;
  /** How its cells are drawn; absent, as cells. */
  look?: GridLook;
  /** The look and the columns each choice of its filter (⌘P) has, by the
   *  choice's value: a heat map's ⌘P gives the plain list. */
  looks?: Record<string, { look: GridLook; columns: number }>;
  /** A pane at the right with the selected cell's `side`. */
  detail?: 'side';
}

/** A grid's look and columns for a choice of its filter: the choice's
 *  own, where `looks` has it, otherwise the grid's. */
export function lookOf(
  view: Pick<GridView, 'look' | 'looks' | 'columns'>,
  filter?: string,
): { look: GridLook; columns: number } {
  const chosen =
    filter !== undefined && view.looks && Object.hasOwn(view.looks, filter)
      ? view.looks[filter]
      : undefined;
  return chosen ?? { look: view.look ?? 'cells', columns: view.columns };
}

export interface DetailView {
  type: 'detail';
  title: string;
  markdown: string;
  /** Text shown as it is, under the markdown, in a block of its own: never
   *  read as markdown, so nothing in it can change how the page looks. */
  text?: string;
  metadata?: { label: string; value: string }[];
}

/** One of a dropdown's choices. */
export interface FormOption {
  value: string;
  label: string;
  /** An app's icon, by key, as a row's is (`launcher:icons`). */
  iconKey?: string;
  /** Or the icon itself, as a data: URL. */
  iconUrl?: string;
  /** Beside it: "Default". */
  note?: string;
  /** The line under the dropdown while it is chosen, in place of the
   *  field's own: what choosing it means. */
  hint?: string;
}

/** What comes of one of a form's buttons: a view, some text, or nothing. */
export type FormToolResult =
  | Extract<RunResult, { kind: 'push' }>
  | { kind: 'text'; text: string }
  | null;

interface FieldBase {
  id: string;
  label: string;
  /** A line under it. */
  hint?: string;
}

/** One thing to fill in, with what it starts as. */
export type FormField = FieldBase &
  (
    | {
        kind: 'text';
        value: string;
        placeholder?: string;
        required?: boolean;
        /** A tall box, with placeholders and files to put in it. */
        link?: boolean;
        /** A tall box with placeholders to put in it, which keeps line
         *  breaks: a snippet's text. */
        multiline?: boolean;
        /** The most it may hold, where that is more than usual. */
        maxLength?: number;
        /** A password: what is typed shows as dots, on one line, and a face
         *  keeps it nowhere once the form has gone. */
        secret?: boolean;
      }
    /** Words, with commas between. */
    | { kind: 'tags'; value: string; placeholder?: string }
    /** A quicklink's icon, at the end of the box before it; what is empty
     *  follows from the link in the field `from`. */
    | { kind: 'icon'; value: string; from: string }
    | {
        kind: 'dropdown';
        value: string;
        options: FormOption[];
      }
    | { kind: 'checkbox'; value: boolean }
    /** Keys to press: accelerator text, or nothing. */
    | { kind: 'hotkey'; value: string }
  );

export interface FormView {
  type: 'form';
  title: string;
  fields: FormField[];
  /** What sending it does: "Save Quicklink". */
  submit: string;
  /** Its title isn't shown: what it is for is plain. */
  untitled?: boolean;
  /** A link at its top. */
  aside?: string;
  /** The field some choices follow from: main is asked for them as it
   *  changes (`launcher:form-resolve`). */
  resolvesFrom?: string;
}

/** What is filled in, by field id. */
export type FormValues = Record<string, string | boolean>;

/** Main's answer to a form: as to a run request, or what is wrong, by
 *  field. */
export type FormResult =
  | RunResult
  | { kind: 'errors'; errors: Record<string, string> };

/** The longest text a field may have. */
const MAX_TEXT = 4000;

/** What was filled in, from the page, which is untrusted: every field, of its
 *  own kind, a choice being one that was offered. Null for anything else. */
export function checkForm(
  fields: readonly FormField[],
  values: unknown,
): FormValues | null {
  if (!values || typeof values !== 'object') return null;
  const given = values as Record<string, unknown>;
  const checked: FormValues = {};
  for (const field of fields) {
    const value = Object.hasOwn(given, field.id) ? given[field.id] : undefined;
    if (field.kind === 'checkbox') {
      if (typeof value !== 'boolean') return null;
      checked[field.id] = value;
      continue;
    }
    const max =
      field.kind === 'text' && field.maxLength ? field.maxLength : MAX_TEXT;
    if (typeof value !== 'string' || value.length > max) return null;
    if (
      field.kind === 'dropdown' &&
      !field.options.some((option) => option.value === value)
    ) {
      return null;
    }
    checked[field.id] = value;
  }
  return checked;
}

export type LauncherView = ListView | GridView | DetailView | FormView;

/** A change to a view that is open, from main (`launcher:view-patch`). */
export type ViewPatch = { viewId: string } & (
  | { op: 'replace'; payload: LauncherView }
  | { op: 'append-markdown'; payload: string }
  /** More of a detail view's plain text. */
  | { op: 'append-text'; payload: string }
  | { op: 'set-items'; payload: ViewSection[] }
  /** A grid's cells, in place of those it had. */
  | { op: 'set-cells'; payload: GridSection[] }
  /** What a list's search field holds, and its filter's choice, changed
   *  by main: the rows for them follow in a patch of their own, so the
   *  face doesn't search again for it. */
  | { op: 'set-search'; payload: { query: string; filter?: string } }
);

/** An open view, with what was typed in it and which row is selected (null
 *  is the first). */
export interface OpenView {
  viewId: string;
  view: LauncherView;
  query: string;
  selectedId: string | null;
  /** What a form had filled in. */
  values?: FormValues;
  /** A list's filter, once it is changed from its first. */
  filter?: string;
}

export type StackAction =
  | { type: 'push'; viewId: string; view: LauncherView }
  | { type: 'pop' }
  | { type: 'clear' }
  | { type: 'patch'; patch: ViewPatch }
  /** In the one on top: typing selects the first row again. */
  | { type: 'query'; query: string }
  | { type: 'select'; itemId: string | null }
  | { type: 'values'; values: FormValues }
  /** In the one on top: a new filter selects the first row again. */
  | { type: 'filter'; filter: string };

/** The views open over the search, the last on top. */
export function stackReducer(
  stack: readonly OpenView[],
  action: StackAction,
): readonly OpenView[] {
  const top = stack.at(-1);
  const onTop = (change: Partial<OpenView>) =>
    top ? [...stack.slice(0, -1), { ...top, ...change }] : stack;
  switch (action.type) {
    case 'push':
      return [
        ...stack,
        {
          viewId: action.viewId,
          view: action.view,
          query: action.view.type === 'list' ? (action.view.query ?? '') : '',
          selectedId: null,
        },
      ];
    case 'pop':
      return stack.slice(0, -1);
    case 'clear':
      return stack.length > 0 ? [] : stack;
    case 'query':
      return onTop({ query: action.query, selectedId: null });
    case 'select':
      return onTop({ selectedId: action.itemId });
    case 'values':
      return onTop({ values: action.values });
    case 'filter':
      return onTop({ filter: action.filter, selectedId: null });
    case 'patch': {
      const { patch } = action;
      return stack.map((open) => {
        if (open.viewId !== patch.viewId) return open;
        // What is typed and chosen is the open view's, not the view's own.
        if (patch.op === 'set-search') {
          if (open.view.type !== 'list' && open.view.type !== 'grid') {
            return open;
          }
          const { query, filter } = patch.payload;
          return {
            ...open,
            query,
            ...(filter !== undefined && { filter }),
            selectedId: null,
          };
        }
        return { ...open, view: applyPatch(open.view, patch) };
      });
    }
  }
}

/** A view with a change made; one that doesn't fit its kind changes nothing. */
export function applyPatch(view: LauncherView, patch: ViewPatch): LauncherView {
  switch (patch.op) {
    case 'replace':
      return patch.payload;
    case 'append-markdown':
      return view.type === 'detail'
        ? { ...view, markdown: view.markdown + patch.payload }
        : view;
    case 'append-text':
      return view.type === 'detail'
        ? { ...view, text: (view.text ?? '') + patch.payload }
        : view;
    case 'set-items':
      return view.type === 'list' ? { ...view, sections: patch.payload } : view;
    case 'set-cells':
      return view.type === 'grid' ? { ...view, sections: patch.payload } : view;
    // Nothing of the view itself changes (see stackReducer).
    case 'set-search':
      return view;
  }
}

/** A list view's rows that match what is typed, in the order they were in. */
export function filterSections(
  sections: readonly ViewSection[],
  query: string,
): ViewSection[] {
  if (!query.trim()) return [...sections];
  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter(
        (item) => matchQuality(query, item) >= MIN_MATCH,
      ),
    }))
    .filter(({ items }) => items.length > 0);
}
