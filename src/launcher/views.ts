// The views open in the launcher panel, as main knows them. No Electron
// import, so unit tests can load it.
import { randomUUID } from 'node:crypto';

import type { RunResult } from '../../shared/launcher/types';
import {
  checkForm,
  type FormOption,
  type FormResult,
  type FormToolResult,
  type FormValues,
  type FormView,
  type GridSection,
  type GridView,
  type LauncherView,
  type ViewPatch,
  type ViewSection,
} from '../../shared/launcher/views';

/** The longest text a view is searched for. */
const MAX_QUERY = 1000;

/** Finds a list view's rows, for one that main searches: what is typed,
 *  and its filter's choice, one it offered. */
export type SearchView = (
  query: string,
  filter?: string,
) => ViewSection[] | Promise<ViewSection[]>;

/** Finds a grid view's cells, as SearchView finds a list's rows. */
export type SearchGrid = (
  query: string,
  filter?: string,
) => GridSection[] | Promise<GridSection[]>;

/** One patch, without which view it is for. */
type Change = ViewPatch extends infer Patch
  ? Patch extends ViewPatch
    ? Omit<Patch, 'viewId'>
    : never
  : never;

/** Takes a form that was filled in. */
export type SubmitForm = (
  values: FormValues,
) => FormResult | Promise<FormResult>;

/** What else a form can do. */
export interface FormExtras {
  /** The choices that follow from what a field has, by field. */
  resolve?: (text: string) => Promise<Record<string, FormOption>>;
  /** Its buttons. */
  tools?: Record<string, () => FormToolResult | Promise<FormToolResult>>;
}

interface Open {
  search?: SearchView;
  /** For a grid, in place of `search`. */
  grid?: SearchGrid;
  /** The longest text it is searched for, where that isn't the usual. */
  maxQuery?: number;
  /** The choices its filter offers. */
  filters?: readonly string[];
  form?: FormExtras & {
    fields: FormView['fields'];
    submit: SubmitForm;
    busy: boolean;
  };
}

export class Views {
  private readonly open = new Map<string, Open>();

  constructor(private readonly send: (patch: ViewPatch) => void) {}

  /** Answers a run request with a view for the page to push. */
  push(
    view: LauncherView,
    search?: SearchView,
    options: { maxQuery?: number } = {},
  ): Extract<RunResult, { kind: 'push' }> {
    const viewId = randomUUID();
    const filters =
      view.type === 'list'
        ? view.filter?.options.map(({ value }) => value)
        : [];
    this.open.set(viewId, { search, filters, ...options });
    return { kind: 'push', viewId, view };
  }

  /** The same, for a grid main searches: its cells are found by `search`,
   *  for what is typed and for its filter's choice. */
  pushGrid(
    view: GridView,
    search?: SearchGrid,
  ): Extract<RunResult, { kind: 'push' }> {
    const pushed = this.push(view);
    this.open.set(pushed.viewId, {
      grid: search,
      filters: view.filter?.options.map(({ value }) => value),
    });
    return pushed;
  }

  /** The same, for a form: what is filled in goes to `submit`. */
  pushForm(
    view: FormView,
    submit: SubmitForm,
    extras: FormExtras = {},
  ): Extract<RunResult, { kind: 'push' }> {
    const pushed = this.push(view);
    this.open.set(pushed.viewId, {
      form: { ...extras, fields: view.fields, submit, busy: false },
    });
    return pushed;
  }

  /** The choices that follow from some text, for an open form; its
   *  arguments, from the page, are untrusted. */
  async resolveForm(
    viewId: unknown,
    text: unknown,
  ): Promise<Record<string, FormOption>> {
    const { resolve } = this.formOf(viewId);
    if (!resolve || typeof text !== 'string' || text.length > 4000) {
      throw new Error('Not something to look up');
    }
    return resolve(text);
  }

  /** One of an open form's buttons; as untrusted. */
  async formTool(viewId: unknown, tool: unknown): Promise<FormToolResult> {
    const { tools = {} } = this.formOf(viewId);
    if (typeof tool !== 'string' || !Object.hasOwn(tools, tool)) {
      throw new Error('Not one of its buttons');
    }
    return tools[tool]();
  }

  private formOf(viewId: unknown) {
    const form =
      typeof viewId === 'string' ? this.open.get(viewId)?.form : undefined;
    if (!form) throw new Error('Not a form that is open');
    return form;
  }

  /** Takes a form from the page, whose arguments are untrusted. One that was
   *  accepted isn't taken again; one whose answer asks for ↵ again is. */
  async submit(viewId: unknown, values: unknown): Promise<FormResult> {
    const form = this.formOf(viewId);
    if (form.busy) throw new Error('Already on its way');
    const checked = checkForm(form.fields, values);
    if (!checked) throw new Error('Not what the form asks for');
    form.busy = true;
    try {
      const result = await form.submit(checked);
      // One that is to be sent again stays: its fields were wrong, or
      // what it does is asked for twice.
      const again =
        result.kind === 'errors' || (result.kind === 'done' && result.confirm);
      if (!again) this.open.delete(viewId as string);
      return result;
    } finally {
      form.busy = false;
    }
  }

  /** Changes an open view; nothing once the panel has hidden. Whether it is
   *  still open, so that what makes the changes can stop. */
  patch(viewId: string, change: Change): boolean {
    if (!this.open.has(viewId)) return false;
    this.send({ viewId, ...change } as ViewPatch);
    return true;
  }

  /** Searches a view for the page, whose arguments are untrusted. */
  async search(
    viewId: unknown,
    query: unknown,
    filter?: unknown,
  ): Promise<ViewSection[]> {
    const view = typeof viewId === 'string' ? this.open.get(viewId) : undefined;
    if (!view?.search) throw new Error('Not a view that can be searched');
    return view.search(...checkSearch(view, query, filter));
  }

  /** Searches a grid for the page, whose arguments are untrusted. */
  async searchGrid(
    viewId: unknown,
    query: unknown,
    filter?: unknown,
  ): Promise<GridSection[]> {
    const view = typeof viewId === 'string' ? this.open.get(viewId) : undefined;
    if (!view?.grid) throw new Error('Not a grid that can be searched');
    return view.grid(...checkSearch(view, query, filter));
  }

  /** The panel has hidden, and its page has dropped its views. */
  clear(): void {
    this.open.clear();
  }
}

/** What a view is searched for, from the page: text of a length it takes,
 *  and a filter that is one of those it offered. Throws for anything else. */
function checkSearch(
  view: Open,
  query: unknown,
  filter: unknown,
): [query: string, filter?: string] {
  if (
    typeof query !== 'string' ||
    query.length > (view.maxQuery ?? MAX_QUERY)
  ) {
    throw new Error('Not a search');
  }
  if (filter === undefined) return [query];
  if (typeof filter !== 'string' || !view.filters?.includes(filter)) {
    throw new Error('Not one of its filters');
  }
  return [query, filter];
}
