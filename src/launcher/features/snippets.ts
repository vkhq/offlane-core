// Snippets in main: kept in the launcher's encrypted database, found with the
// launcher's own ranking, and inserted into the app in front. Their names and
// keywords are decrypted into memory while the launcher is on, to be searched;
// a text is decrypted only when it is used, or for the start the side pane
// shows. The page names one only by its random id; nothing of what it holds
// goes in launcher.json, an item id, or what the launcher learns from use.
// No Electron import: what reaches outside is passed in, so unit tests can
// load it.
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open as openFile } from 'node:fs/promises';

import { aliasProblem } from '../../../shared/launcher/bindings';
import type { BrowserTab } from '../../../shared/launcher/browserTab';
import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import { rankScored } from '../../../shared/launcher/rank';
import {
  type BackupSnippet,
  planSnippets,
  type RestoreChoice,
  type SnippetPlan,
} from '../../../shared/launcher/backup';
import type {
  FilledSnippet,
  KeywordEntry,
} from '../../../shared/launcher/expansions';
import {
  isSnippetFormat,
  renderMarks,
  type SnippetFormat,
} from '../../../shared/launcher/richText';
import {
  cursorBack,
  keywordKey,
  type LeftOut,
  MAX_IMPORT_BYTES,
  MAX_SNIPPET_TEXT,
  MAX_SNIPPETS,
  readSnippetImport,
  SNIPPET_PREVIEW,
  snippetErrors,
  type SnippetInput,
  snippetItemId,
  snippetName,
  snippetTags,
  tagsOfText,
} from '../../../shared/launcher/snippets';
import {
  type ArgumentSpec,
  argumentsOf,
  usesField,
  fill,
} from '../../../shared/launcher/template';
import type { CheckedRun } from '../../../shared/launcher/commands';
import type { SnippetItem } from '../../../shared/folder/lockedItems';
import type {
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type {
  FormField,
  FormResult,
  FormValues,
  ViewSection,
} from '../../../shared/launcher/views';
import { NO_BROWSER, type TabAnswer, tabRefused } from '../browserTab';
import type { LauncherDatabase } from '../database';
import {
  changeCount,
  countChange,
  deleteThrough,
  type FolderTold,
  tellChanged,
} from '../../folder/joining';
import type { LauncherDb } from '../db';
import type { Learnt } from '../search';
import type { PasteContent } from '../../../shared/launcher/effects';
import type { Views } from '../views';

/** Its name as a user of the database. */
const USER = 'snippets';
/** And while a backup reads or restores them with the launcher off. */
const BACKUP_USER = 'snippets-backup';

/** The most found for what is typed in the launcher's search. */
const FOUND = 20;
/** The most rows Search Snippets lists. */
const LISTED = 100;

const MISSING = 'That snippet isn’t there any more';

/** The most entries left out of an import that are each said. */
const LISTED_LEFT_OUT = 100;

/** One as it is known in memory: never its text. */
interface Entry {
  id: string;
  name: string;
  keyword: string | null;
  tags: string[];
  format: SnippetFormat;
  created: number;
  updated: number;
  used: number;
}

/** What inserting one needs from outside the database. */
export interface SnippetUse {
  /** Whether pasting can be done now: Accessibility is allowed, and no
   *  password field has the keys. */
  pasteReady(): boolean;
  /** Pastes into the app in front, the panel hidden by then; then moves the
   *  cursor back this many characters. Whether it was pasted. */
  paste(content: PasteContent, cursorBack: number): Promise<boolean>;
  /** What is selected in the app in front; the panel must be hidden. */
  selectedText(): Promise<string | null>;
  readClipboard(): Promise<string>;
  writeText(text: string): Promise<void>;
  hidePanel(): Promise<void>;
  /** Says something once the panel has hidden. */
  tell(title: string, body: string): void;
  /** Has the person choose a file to import; held while the dialog is open. */
  chooseImport(): Promise<string | null>;
}

export interface SnippetsDeps {
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  views: Pick<Views, 'push' | 'pushForm' | 'patch'>;
  use: SnippetUse;
  /** What the launcher learnt from use: a snippet's by its random id only. */
  learnt: () => Learnt;
  recordUse: (itemId: string) => void;
  forget: (itemId: string) => void;
  /** The name of what has this alias (an item, a quicklink), if anything. */
  aliasOwner: (alias: string) => string | null;
  locale: () => string;
  /** The calculator's last answer as it is copied, for {calculator}. */
  lastAnswer?: () => string | undefined;
  /** The tab in front in the browser in front, for {browser-tab}. Missing
   *  where there is no way to ask. */
  browserTab?: () => Promise<TabAnswer>;
  now?: () => number;
}

export class Snippets {
  private db: LauncherDb | null = null;
  private readonly entries = new Map<string, Entry>();
  /** Whether the launcher is on: they are held in memory only then. */
  private on = false;
  /** Why they can't be read, if they can't, as the database opens. */
  private problem: string | null = null;
  /** Rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();
  /** Search Snippets, while it is open. */
  private listId: string | null = null;
  private readonly confirm: Confirm;
  /** Loading under way, so callers share it. */
  private loading: Promise<void> | null = null;
  /** Told when the keywords there are may have changed. */
  private readonly keywordWatchers = new Set<() => void>();
  /** The keywords as last told, to tell only of a change. */
  private keywordsTold = '[]';
  /** Told of each change and deletion, while an Offlane folder is used. */
  private folder: FolderTold | null = null;

  constructor(private readonly deps: SnippetsDeps) {
    this.confirm = new Confirm(deps.now);
    // Erased with everything else in the database: nothing read is kept.
    deps.database.onErase(() => {
      this.db = null;
      this.entries.clear();
      this.handed.clear();
      this.problem = null;
      this.tellKeywords();
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- On and off

  /** The launcher is on: those kept are read, if there is a database. None
   *  is made for this. */
  start(): Promise<void> {
    this.on = true;
    this.loading ??= this.load(false).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** The launcher is off: what was read is forgotten, and the database let
   *  go of. */
  stop(): void {
    this.on = false;
    this.entries.clear();
    this.handed.clear();
    this.listId = null;
    if (this.db) this.deps.database.release(USER);
    this.db = null;
    this.tellKeywords();
  }

  /** Opens the database, making it only if `create`, and reads every name
   *  and keyword. */
  private async load(create: boolean): Promise<void> {
    if (this.db) return;
    const db = await this.deps.database.open(USER, { create });
    if (!db) return;
    // Turned off meanwhile.
    if (!this.on) {
      this.deps.database.release(USER);
      return;
    }
    try {
      const rows = db.sql
        .prepare(
          'SELECT id, name, keyword, tags, format, created, updated, used FROM snippet',
        )
        .all() as {
        id: string;
        name: Uint8Array;
        keyword: Uint8Array | null;
        tags: Uint8Array | null;
        format: string | null;
        created: number;
        updated: number;
        used: number;
      }[];
      this.entries.clear();
      for (const row of rows) {
        this.entries.set(row.id, {
          id: row.id,
          name: db.unseal(row.name).toString(),
          keyword: row.keyword ? db.unseal(row.keyword).toString() : null,
          tags: row.tags ? readTags(db.unseal(row.tags).toString()) : [],
          format: isSnippetFormat(row.format) ? row.format : 'plain',
          created: row.created,
          updated: row.updated,
          used: row.used,
        });
      }
    } catch (error) {
      console.error('[launcher] Snippets couldn’t be read:', error);
      this.entries.clear();
      this.deps.database.release(USER);
      this.problem =
        'Snippets couldn’t be decrypted. They may be damaged, or their key replaced. Settings › Launcher can reset them.';
      return;
    }
    this.problem = null;
    this.db = db;
    this.tellKeywords();
  }

  /** The database, to keep something in: made if there is none yet. */
  private async writable(): Promise<LauncherDb> {
    if (!this.on) throw new Error('The launcher is off');
    await this.loading?.catch(() => undefined);
    if (!this.db && !this.problem) await this.load(true);
    if (this.db) return this.db;
    throw new Error(this.unreadable());
  }

  /** Why they can't be used now. */
  private unreadable(): string {
    if (this.problem) return this.problem;
    const status = this.deps.database.state();
    return status.state === 'failed'
      ? `${status.message} Settings › Launcher can reset it.`
      : 'Snippets couldn’t be opened. Try again.';
  }

  /** How many there are. */
  count(): number {
    return this.entries.size;
  }

  // ---- Finding

  /** Snippets matching what is typed in the launcher, ranked as everything
   *  else is: a keyword typed alone puts its snippet first. */
  search(text: string): ScoredItem[] {
    if (!text.trim() || this.entries.size === 0) return [];
    const found = this.ranked(text, FOUND);
    for (const { item } of found) this.handed.add(item.id);
    return found;
  }

  private ranked(text: string, limit: number): ScoredItem[] {
    const items = [...this.entries.values()].map((entry) => this.item(entry));
    const { frecency, affinity, strictness } = this.deps.learnt();
    const aliases = Object.fromEntries(
      items.flatMap(({ id, alias }) => (alias ? [[id, alias]] : [])),
    );
    return rankScored(
      text,
      items,
      { frecency, affinity, aliases, strictness, now: this.now() },
      limit,
    );
  }

  /** A snippet's row: its name, and its keyword and tags to find it by. */
  private item(entry: Entry): LauncherItem {
    const keywords = [...(entry.keyword ? [entry.keyword] : []), ...entry.tags];
    return {
      id: snippetItemId(entry.id),
      source: 'snippet',
      title: entry.name,
      ...(entry.keyword && { alias: entry.keyword }),
      ...(keywords.length > 0 && { keywords }),
      actions: [...ITEM_ACTIONS.snippet],
    };
  }

  /** Whether the page was handed this row this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId);
  }

  /** The panel has hidden: what was handed out is forgotten. */
  clear(): void {
    this.handed.clear();
    this.listId = null;
  }

  /** The name of the snippet with this keyword, if one has it. */
  keywordOwner(keyword: string): string | null {
    const key = keywordKey(keyword);
    for (const entry of this.entries.values()) {
      if (entry.keyword && keywordKey(entry.keyword) === key) return entry.name;
    }
    return null;
  }

  /** Those with a keyword, as Typed Expansions watches for them: never a
   *  snippet's text. Empty while the launcher is off. */
  keywordEntries(): KeywordEntry[] {
    return [...this.entries.values()].flatMap(({ id, keyword }) =>
      keyword ? [{ id, keyword }] : [],
    );
  }

  /** Calls `fn` whenever the keywords there are may have changed: one is
   *  set or cleared, a snippet added or deleted, or all of them read or
   *  forgotten. Gives back what stops it. */
  onKeywords(fn: () => void): () => void {
    this.keywordWatchers.add(fn);
    return () => this.keywordWatchers.delete(fn);
  }

  private tellKeywords(): void {
    const now = JSON.stringify(
      this.keywordEntries().sort((a, b) => a.id.localeCompare(b.id)),
    );
    if (now === this.keywordsTold) return;
    this.keywordsTold = now;
    for (const fn of this.keywordWatchers) {
      try {
        fn();
      } catch (error) {
        console.error('[launcher] A change of keywords failed:', error);
      }
    }
  }

  /**
   * A snippet filled in to replace its keyword where it was typed, counted
   * as a use. Refused, with why, where it can't be filled in without the
   * launcher: it uses what is selected, which typing has just replaced, or
   * asks for something to be filled in that has no default.
   */
  async expansion(
    id: string,
  ): Promise<{ filled: FilledSnippet } | { refused: string }> {
    const entry = this.entries.get(id);
    if (!entry) return { refused: MISSING };
    const body = this.body(id);
    if (usesField(body, 'selection')) {
      return {
        refused: `“${entry.name}” uses the selected text, so it can only be pasted from the launcher.`,
      };
    }
    if (fill(body, this.context({}), { encode: 'none' }).missing.length > 0) {
      return {
        refused: `“${entry.name}” asks for something to be filled in, so it can only be pasted from the launcher.`,
      };
    }
    let tab: BrowserTab | null = null;
    if (usesField(body, 'browser-tab')) {
      const answer = await this.deps.browserTab?.();
      if (!answer) return { refused: NO_BROWSER };
      if (answer.kind === 'refused') {
        return { refused: tabRefused(answer.browser) };
      }
      tab = answer.tab;
    }
    const clipboard = usesField(body, 'clipboard')
      ? (await this.deps.use.readClipboard()).trim()
      : '';
    const filled = fill(body, this.context({}, clipboard, '', tab), {
      encode: entry.format === 'markdown' ? 'marks' : 'none',
    });
    this.used(id);
    return {
      filled: {
        text: filled.text,
        format: entry.format,
        ...(filled.cursorOffset !== undefined && {
          cursorOffset: filled.cursorOffset,
        }),
      },
    };
  }

  /** Those with a keyword, for the page that lists every short name:
   *  never a snippet's text. */
  keywords(): { id: string; name: string; keyword: string }[] {
    return [...this.entries.values()].flatMap(({ id, name, keyword }) =>
      keyword ? [{ id, name, keyword }] : [],
    );
  }

  /** Gives a snippet this keyword, or none for an empty one, leaving its
   *  name and text as they are. Why it can't be had, if it can't. */
  async setKeyword(id: string, keyword: string): Promise<string | null> {
    const wanted = keyword.trim();
    if (wanted) {
      const problem = aliasProblem(wanted) ?? this.keywordTaken(wanted, id);
      if (problem) return problem;
    }
    this.need(id);
    const db = await this.writable();
    // Deleted meanwhile, as the database opened.
    const before = this.need(id);
    const now = this.now();
    db.transaction(() => {
      db.sql
        .prepare(
          'UPDATE snippet SET keyword = ?, keyword_mac = ?, updated = ? WHERE id = ?',
        )
        .run(
          wanted ? db.seal(wanted) : null,
          wanted ? db.mac('keyword', keywordKey(wanted)) : null,
          now,
          id,
        );
      countChange(db.sql, 'snippet');
    });
    this.entries.set(id, { ...before, keyword: wanted || null, updated: now });
    this.refresh();
    tellChanged(this.folder, 'snippet', [id]);
    return null;
  }

  /** Search Snippets: every one, with the start of the selected one's text
   *  at the side. */
  async view(): Promise<RunResult> {
    await this.loading?.catch(() => undefined);
    if (this.problem) throw new Error(this.problem);
    const pushed = this.deps.views.push(
      {
        type: 'list',
        title: 'Search Snippets',
        searchPlaceholder: 'Search Snippets…',
        search: 'main',
        detail: 'side',
        sections: this.sections(''),
      },
      (query) => this.sections(query),
    );
    this.listId = pushed.viewId;
    return pushed;
  }

  private sections(query: string): ViewSection[] {
    const entries = query.trim()
      ? this.ranked(query, LISTED).flatMap(
          ({ item }) => this.entryOf(item.id) ?? [],
        )
      : [...this.entries.values()]
          .sort((a, b) => b.used - a.used || a.name.localeCompare(b.name))
          .slice(0, LISTED);
    const items = entries.map((entry) => {
      const item = this.item(entry);
      this.handed.add(item.id);
      return { ...item, detail: this.detail(entry) };
    });
    return [{ title: query.trim() ? 'Results' : 'Snippets', items }];
  }

  private entryOf(itemId: string): Entry | undefined {
    return this.entries.get(itemId.slice('snippet:'.length));
  }

  /** What the side pane shows: the start of its text, and facts. */
  private detail(entry: Entry): LauncherItem['detail'] {
    let text = '';
    try {
      text = this.body(entry.id);
    } catch {
      // Shown without it.
    }
    return {
      text:
        text.length > SNIPPET_PREVIEW
          ? `${text.slice(0, SNIPPET_PREVIEW - 1)}…`
          : text,
      metadata: [
        ...(entry.keyword ? [{ label: 'Keyword', value: entry.keyword }] : []),
        ...(entry.tags.length > 0
          ? [{ label: 'Tags', value: entry.tags.join(', ') }]
          : []),
        ...(entry.format === 'markdown'
          ? [{ label: 'Format', value: 'Formatted' }]
          : []),
        {
          label: 'Used',
          value:
            entry.used === 1 ? 'Once' : `${entry.used.toLocaleString()} times`,
        },
        { label: 'Changed', value: this.when(entry.updated) },
      ],
    };
  }

  private when(at: number): string {
    try {
      return new Intl.DateTimeFormat(this.deps.locale(), {
        dateStyle: 'medium',
      }).format(at);
    } catch {
      return new Date(at).toDateString();
    }
  }

  /** A snippet's text, decrypted. */
  private body(id: string): string {
    const row = this.db?.sql
      .prepare('SELECT body FROM snippet WHERE id = ?')
      .get(id) as { body: Uint8Array } | undefined;
    if (!this.db || !row) throw new Error(MISSING);
    return this.db.unseal(row.body).toString();
  }

  private need(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(MISSING);
    return entry;
  }

  // ---- Doing

  /** Does what the page asked to a snippet, by its id. */
  async run(run: Extract<CheckedRun, { kind: 'snippet' }>): Promise<RunResult> {
    switch (run.action) {
      case 'insert-snippet':
        return this.insert(run.id, run.args ?? {}, 'paste');
      case 'copy-snippet':
        return this.insert(run.id, run.args ?? {}, 'copy');
      case 'edit-snippet':
        return this.form(run.id);
      case 'delete-snippet':
        if (!this.confirm.ask(`delete ${run.id}`)) {
          return {
            kind: 'done',
            hide: false,
            confirm: true,
            toast: 'Press ↵ again to delete this snippet',
          };
        }
        return await this.remove(run.id);
      default:
        throw new Error('Not an action for a snippet');
    }
  }

  /** Fills in what it asks for with a form first, if anything is missing;
   *  then pastes it, or copies it. */
  private insert(
    id: string,
    args: Record<string, string>,
    how: 'paste' | 'copy',
  ): RunResult | Promise<RunResult> {
    const entry = this.need(id);
    const body = this.body(id);
    const { missing } = fill(body, this.context(args), { encode: 'none' });
    if (missing.length === 0) return this.go(id, args, how);
    return this.ask(entry, argumentsOf(body), args, how);
  }

  private context(
    args: Record<string, string>,
    clipboard = '',
    selection = '',
    browserTab: BrowserTab | null = null,
  ) {
    return {
      now: this.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: this.deps.locale(),
      uuid: randomUUID,
      clipboard,
      selection,
      calculator: this.deps.lastAnswer?.(),
      browserTab,
      args,
    };
  }

  private ask(
    entry: Entry,
    specs: ArgumentSpec[],
    args: Record<string, string>,
    how: 'paste' | 'copy',
  ): RunResult {
    const fields = specs.map((spec, index): FormField =>
      spec.options
        ? {
            id: `arg${index}`,
            label: titleOf(spec.name),
            kind: 'dropdown',
            value: optionOf(spec, args[spec.name]),
            options: spec.options.map((option) => ({
              value: option,
              label: option,
            })),
          }
        : {
            id: `arg${index}`,
            label: titleOf(spec.name),
            kind: 'text',
            value: args[spec.name] ?? spec.default ?? '',
            required: spec.default === undefined,
          },
    );
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: entry.name,
        fields,
        submit: how === 'paste' ? 'Paste Snippet' : 'Copy Snippet',
      },
      (values) => {
        const given = Object.fromEntries(
          specs.map(({ name }, index) => [name, String(values[`arg${index}`])]),
        );
        return this.go(entry.id, { ...args, ...given }, how);
      },
    );
  }

  /**
   * Inserts one whose arguments are all there. What was copied is read
   * before anything is put on the clipboard. The panel hides before what is
   * selected is read, as that is asked of the app in front. Without
   * Accessibility it is copied instead, and that is said; one that uses what
   * is selected can't be, and says what it needs.
   */
  private async go(
    id: string,
    args: Record<string, string>,
    how: 'paste' | 'copy',
  ): Promise<RunDone> {
    const { use } = this.deps;
    const body = this.body(id);
    const wantsSelection = usesField(body, 'selection');
    const ready = use.pasteReady();
    if (wantsSelection && !ready) {
      throw new Error(
        'This snippet uses the selected text, which needs Accessibility. Allow it in Settings › Launcher.',
      );
    }
    // Asked while the panel can still say it was refused. The browser is
    // in front either way: the panel never takes that from it.
    let tab: BrowserTab | null = null;
    if (usesField(body, 'browser-tab')) {
      if (!this.deps.browserTab) throw new Error(NO_BROWSER);
      const answer = await this.deps.browserTab();
      if (answer.kind === 'refused') {
        return {
          kind: 'done',
          hide: false,
          refused: tabRefused(answer.browser),
        };
      }
      tab = answer.tab;
    }
    const clipboard = usesField(body, 'clipboard')
      ? (await use.readClipboard()).trim()
      : '';
    const paste = how === 'paste' && ready;
    const hidden = paste || wantsSelection;
    if (hidden) await use.hidePanel();
    const selection = wantsSelection ? ((await use.selectedText()) ?? '') : '';
    const formatted = this.entries.get(id)?.format === 'markdown';
    const raw = fill(body, this.context(args, clipboard, selection, tab), {
      encode: formatted ? 'marks' : 'none',
    });
    if (raw.missing.length > 0)
      throw new Error('Something it asks for is missing');
    // A formatted one is pasted with its formatting, and copied as the
    // text it comes to.
    const rendered = formatted
      ? renderMarks(raw.text, 'as-is', raw.cursorOffset)
      : null;
    const filled = rendered ?? raw;
    this.used(id);
    if (paste) {
      const back = cursorBack(filled.text, filled.cursorOffset);
      const content = rendered
        ? { text: rendered.text, html: rendered.html, rtf: rendered.rtf }
        : { text: filled.text };
      if (await use.paste(content, back)) {
        return { kind: 'done', hide: true };
      }
      await use.writeText(filled.text);
      use.tell('Copied', 'It couldn’t be pasted there. Press ⌘V.');
      return { kind: 'done', hide: true };
    }
    await use.writeText(filled.text);
    const said =
      how === 'paste'
        ? 'Copied: press ⌘V. To paste at once, allow Accessibility in Settings'
        : 'Copied: press ⌘V to paste';
    if (hidden) {
      use.tell('Copied', said.slice('Copied: '.length));
      return { kind: 'done', hide: true };
    }
    return { kind: 'done', hide: false, toast: said, thenHide: true };
  }

  /** Counts a use, and lets the launcher learn it: by its id only, with
   *  nothing of what was typed. */
  private used(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || !this.db) return;
    entry.used += 1;
    this.db.sql
      .prepare('UPDATE snippet SET used = used + 1 WHERE id = ?')
      .run(id);
    this.deps.recordUse(snippetItemId(id));
  }

  // ---- Making and changing

  /** The form that makes one, or changes the one with `id`. */
  async form(id?: string): Promise<RunResult> {
    await this.loading?.catch(() => undefined);
    if (this.problem) throw new Error(this.problem);
    const entry = id === undefined ? undefined : this.need(id);
    if (!entry && this.entries.size >= MAX_SNIPPETS) {
      throw new Error(
        `There can be ${MAX_SNIPPETS.toLocaleString('en-GB')} snippets at most`,
      );
    }
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: entry ? 'Edit Snippet' : 'Create Snippet',
        submit: 'Save Snippet',
        untitled: true,
        fields: [
          {
            id: 'name',
            kind: 'text',
            label: 'Name',
            value: entry?.name ?? '',
            placeholder: 'Signature',
            required: true,
          },
          {
            id: 'text',
            kind: 'text',
            multiline: true,
            maxLength: MAX_SNIPPET_TEXT,
            label: 'Text',
            value: entry ? this.body(entry.id) : '',
            placeholder: 'Best wishes,\nAlex',
            hint: 'Include {Dynamic Placeholders} for the copied or selected text, the date, or something to fill in',
            required: true,
          },
          {
            id: 'keyword',
            kind: 'text',
            label: 'Keyword',
            value: entry?.keyword ?? '',
            placeholder: 'sig',
            hint: 'Optional. Typed alone in the launcher, it puts this snippet first; with Typed Expansions on, typed in any app, it becomes this snippet.',
          },
          {
            id: 'tags',
            kind: 'tags',
            label: 'Tags',
            value: entry?.tags.join(', ') ?? '',
            placeholder: 'Work, Email',
          },
          {
            id: 'format',
            kind: 'dropdown',
            label: 'Format',
            value: entry?.format ?? 'plain',
            options: [
              { value: 'plain', label: 'Plain text' },
              {
                value: 'markdown',
                label: 'Formatted: **bold**, *italic*, [links](https://…)',
              },
            ],
          },
        ],
      },
      (values) => this.save(values, entry),
    );
  }

  private async save(values: FormValues, before?: Entry): Promise<FormResult> {
    const input: SnippetInput = {
      name: snippetName(String(values.name ?? '')),
      text: String(values.text ?? ''),
      keyword: String(values.keyword ?? '').trim() || undefined,
      tags: tagsOfText(String(values.tags ?? '')),
      format: values.format === 'markdown' ? 'markdown' : 'plain',
    };
    const errors: Record<string, string> = { ...snippetErrors(input) };
    if (!errors.keyword && input.keyword) {
      const taken = this.keywordTaken(input.keyword, before?.id);
      if (taken) errors.keyword = taken;
    }
    if (Object.keys(errors).length > 0) return { kind: 'errors', errors };
    // Deleted from elsewhere meanwhile.
    if (before) this.need(before.id);
    const db = await this.writable();
    if (!before && this.entries.size >= MAX_SNIPPETS) {
      throw new Error(
        `There can be ${MAX_SNIPPETS.toLocaleString('en-GB')} snippets at most`,
      );
    }
    const entry = db.transaction(() => this.write(db, input, before));
    this.entries.set(entry.id, entry);
    this.refresh();
    tellChanged(this.folder, 'snippet', [entry.id]);
    return {
      kind: 'done',
      hide: false,
      pop: true,
      toast: before ? 'Snippet saved' : 'Snippet created',
    };
  }

  /** Why a keyword can't be had, saying what has it; null if it can. */
  private keywordTaken(keyword: string, own?: string): string | null {
    const key = keywordKey(keyword);
    for (const entry of this.entries.values()) {
      if (
        entry.id !== own &&
        entry.keyword &&
        keywordKey(entry.keyword) === key
      ) {
        return `The snippet “${entry.name}” has that keyword`;
      }
    }
    const owner = this.deps.aliasOwner(keyword);
    return owner ? `${owner} has that as its alias` : null;
  }

  /** Writes one, new or in place of `before`, in the transaction the caller
   *  holds, and counts the change. */
  private write(db: LauncherDb, input: SnippetInput, before?: Entry): Entry {
    countChange(db.sql, 'snippet');
    const now = this.now();
    const id = before?.id ?? randomBytes(16).toString('hex');
    const keyword = input.keyword ?? null;
    const tags = snippetTags(input.tags ?? []);
    const format = input.format ?? 'plain';
    const sealed = {
      name: db.seal(input.name),
      keyword: keyword === null ? null : db.seal(keyword),
      mac: keyword === null ? null : db.mac('keyword', keywordKey(keyword)),
      body: db.seal(input.text),
      tags: sealTags(db, tags),
      format: format === 'plain' ? null : format,
    };
    if (before) {
      db.sql
        .prepare(
          `UPDATE snippet SET name = ?, keyword = ?, keyword_mac = ?, body = ?,
             tags = ?, format = ?, updated = ? WHERE id = ?`,
        )
        .run(
          sealed.name,
          sealed.keyword,
          sealed.mac,
          sealed.body,
          sealed.tags,
          sealed.format,
          now,
          id,
        );
    } else {
      db.sql
        .prepare(
          `INSERT INTO snippet
             (id, name, keyword, keyword_mac, body, tags, format, created,
              updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sealed.name,
          sealed.keyword,
          sealed.mac,
          sealed.body,
          sealed.tags,
          sealed.format,
          now,
          now,
        );
    }
    return {
      id,
      name: input.name,
      keyword,
      tags,
      format,
      created: before?.created ?? now,
      updated: now,
      used: before?.used ?? 0,
    };
  }

  /** Deletes one, once it has been asked for twice, and what the launcher
   *  learnt of it: through the Offlane folder, while one is used. */
  private async remove(id: string): Promise<RunDone> {
    this.need(id);
    if (!this.db) throw new Error(MISSING);
    const note = await deleteThrough(this.folder, 'snippet', id, () =>
      this.folderRemove(id),
    );
    return {
      kind: 'done',
      hide: false,
      toast: note ? `Snippet deleted. ${note}` : 'Snippet deleted',
    };
  }

  /** Search Snippets, as things now are, and Typed Expansions told of any
   *  change of keywords. */
  private refresh(): void {
    this.tellKeywords();
    if (this.listId === null) return;
    const open = this.deps.views.patch(this.listId, {
      op: 'set-items',
      payload: this.sections(''),
    });
    if (!open) this.listId = null;
  }

  // ---- Backups

  /**
   * Runs `fn` on the database: the one that is open while the launcher is
   * on, or one opened for this alone while it is off. Null where there is
   * no database and none is to be made; throws if it can't be read.
   */
  private async withDb<T>(
    create: boolean,
    fn: (db: LauncherDb) => T,
  ): Promise<T | null> {
    if (this.on) {
      await this.loading?.catch(() => undefined);
      if (!this.db && !this.problem) await this.load(create);
      if (this.db) return fn(this.db);
      if (this.problem) throw new Error(this.problem);
      if (this.deps.database.state().state === 'failed') {
        throw new Error(this.unreadable());
      }
      return null;
    }
    const db = await this.deps.database.open(BACKUP_USER, { create });
    if (!db) {
      if (this.deps.database.state().state === 'failed') {
        throw new Error(this.unreadable());
      }
      return null;
    }
    try {
      return fn(db);
    } finally {
      this.deps.database.release(BACKUP_USER);
    }
  }

  /** Every snippet, decrypted, the oldest first: for a backup, or a file of
   *  them. Whether the launcher is on or off. */
  async all(): Promise<BackupSnippet[]> {
    const read = await this.withDb(false, (db) => {
      const rows = db.sql
        .prepare(
          `SELECT id, name, keyword, body, tags, format, created, updated, used
             FROM snippet ORDER BY created, rowid`,
        )
        .all() as {
        id: string;
        name: Uint8Array;
        keyword: Uint8Array | null;
        body: Uint8Array;
        tags: Uint8Array | null;
        format: string | null;
        created: number;
        updated: number;
        used: number;
      }[];
      return rows.map((row): BackupSnippet => {
        const tags = row.tags ? readTags(db.unseal(row.tags).toString()) : [];
        return {
          id: row.id,
          name: db.unseal(row.name).toString(),
          text: db.unseal(row.body).toString(),
          ...(row.keyword && { keyword: db.unseal(row.keyword).toString() }),
          ...(tags.length > 0 && { tags }),
          ...(row.format === 'markdown' && { format: 'markdown' as const }),
          created: row.created,
          updated: row.updated,
          used: row.used,
        };
      });
    });
    return read ?? [];
  }

  /**
   * Restores a backup's snippets, which were checked as they were read, in
   * one transaction: all that the plan comes to is written, or none. What
   * it came to, to be said.
   */
  async restore(
    theirs: readonly BackupSnippet[],
    choice: RestoreChoice,
  ): Promise<SnippetPlan> {
    const nothing = { add: [], remove: [], same: 0, kept: 0, leftOut: 0 };
    if (theirs.length === 0) return nothing;
    const planOf = (db: LauncherDb) => {
      const rows = db.sql
        .prepare('SELECT id, name, keyword, body FROM snippet')
        .all() as {
        id: string;
        name: Uint8Array;
        keyword: Uint8Array | null;
        body: Uint8Array;
      }[];
      return planSnippets(
        rows.map((row) => ({
          id: row.id,
          name: db.unseal(row.name).toString(),
          keyword: row.keyword ? db.unseal(row.keyword).toString() : null,
          text: () => db.unseal(row.body).toString(),
        })),
        theirs,
        choice,
        (keyword) => this.deps.aliasOwner(keyword) !== null,
      );
    };
    // The snippets the backup's take the place of are noted for the folder
    // before they go, as a single deletion is, so a stop part way through
    // can't bring them back from there. The plan is made again in the
    // transaction; what it no longer deletes is let go after.
    const folder = this.folder;
    let noted: string[] = [];
    if (folder) {
      const ahead = await this.withDb(false, (db) => gone(planOf(db)));
      if (ahead && ahead.length > 0) {
        try {
          await folder.deleting('snippet', ahead);
          noted = ahead;
        } catch {
          // Noted again as each is finished, after the change.
        }
      }
    }
    const letGo = (ids: readonly string[]) => {
      if (folder && ids.length > 0) {
        folder.notDeleted('snippet', ids).catch(() => {});
      }
    };
    let done;
    try {
      done = await this.withDb(true, (db) =>
        db.transaction(() => {
          const plan = planOf(db);
          const remove = db.sql.prepare('DELETE FROM snippet WHERE id = ?');
          for (const id of plan.remove) remove.run(id);
          if (plan.remove.length > 0 || plan.add.length > 0) {
            countChange(db.sql, 'snippet');
          }
          const insert = db.sql.prepare(
            `INSERT INTO snippet
               (id, name, keyword, keyword_mac, body, tags, format, created,
                updated, used)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const made = plan.add.map((snippet): Entry => {
            const entry: Entry = {
              id: snippet.id ?? randomBytes(16).toString('hex'),
              name: snippet.name,
              keyword: snippet.keyword ?? null,
              tags: snippetTags(snippet.tags ?? []),
              format: snippet.format ?? 'plain',
              created: snippet.created,
              updated: snippet.updated,
              used: snippet.used,
            };
            insert.run(
              entry.id,
              db.seal(entry.name),
              entry.keyword === null ? null : db.seal(entry.keyword),
              entry.keyword === null
                ? null
                : db.mac('keyword', keywordKey(entry.keyword)),
              db.seal(snippet.text),
              sealTags(db, entry.tags),
              entry.format === 'plain' ? null : entry.format,
              entry.created,
              entry.updated,
              entry.used,
            );
            return entry;
          });
          return { plan, made };
        }),
      );
    } catch (error) {
      letGo(noted);
      throw error;
    }
    if (!done) {
      letGo(noted);
      return nothing;
    }
    const taken = new Set(done.made.map(({ id }) => id));
    for (const id of done.plan.remove) {
      this.entries.delete(id);
      // One that went for its keyword, not for its own later self: what
      // the launcher learnt of it goes with it.
      if (!taken.has(id)) this.deps.forget(snippetItemId(id));
    }
    if (this.on) {
      for (const entry of done.made) this.entries.set(entry.id, entry);
      this.refresh();
    }
    // Each one gone is finished now: out of the folder, and its note let
    // go. One the plan no longer deleted is let go at once.
    const removed = new Set(gone(done.plan));
    letGo(noted.filter((id) => !removed.has(id)));
    for (const id of removed) {
      folder?.deleted('snippet', id).catch(() => {});
    }
    tellChanged(
      this.folder,
      'snippet',
      done.made.map(({ id }) => id),
    );
    return done.plan;
  }

  // ---- The Offlane folder

  /** Tells `told` of each change and deletion from now on; null stops. */
  tellFolder(told: FolderTold | null): void {
    this.folder = told;
  }

  /** The ids of every snippet kept, whether the launcher is on or off;
   *  throws where they can't be read. */
  async folderIds(): Promise<string[]> {
    const ids = await this.withDb(false, (db) =>
      (db.sql.prepare('SELECT id FROM snippet').all() as { id: string }[]).map(
        ({ id }) => id,
      ),
    );
    return ids ?? [];
  }

  /** How many changes were made to snippets here, kept with them. */
  async folderChanges(): Promise<number> {
    return (
      (await this.withDb(false, (db) => changeCount(db.sql, 'snippet'))) ?? 0
    );
  }

  /** One snippet, decrypted, as the folder keeps it, and when it last
   *  changed; null where there is none. */
  async folderRead(
    id: string,
  ): Promise<{ item: SnippetItem; changed: number } | null> {
    const read = await this.withDb(false, (db) => {
      const row = db.sql
        .prepare(
          `SELECT name, keyword, body, tags, format, created, updated
             FROM snippet WHERE id = ?`,
        )
        .get(id) as
        | {
            name: Uint8Array;
            keyword: Uint8Array | null;
            body: Uint8Array;
            tags: Uint8Array | null;
            format: string | null;
            created: number;
            updated: number;
          }
        | undefined;
      if (!row) return null;
      const item: SnippetItem = {
        name: db.unseal(row.name).toString(),
        text: db.unseal(row.body).toString(),
        keyword: row.keyword ? db.unseal(row.keyword).toString() : null,
        tags: row.tags ? readTags(db.unseal(row.tags).toString()) : [],
        format: isSnippetFormat(row.format) ? row.format : 'plain',
        created: row.created,
      };
      return { item, changed: row.updated };
    });
    return read ?? null;
  }

  /**
   * Keeps a snippet taken in from the Offlane folder, checked already, in
   * the database only: the launcher's list is made from it when everything
   * taken in is put in place at once. Its keyword is left out where another
   * snippet, or anything else, has it. Not counted as a change made here.
   */
  async folderTakeIn(
    id: string,
    item: SnippetItem,
    changed: number,
  ): Promise<void> {
    await this.withDb(true, (db) =>
      db.transaction(() => {
        const was = db.sql
          .prepare('SELECT created FROM snippet WHERE id = ?')
          .get(id) as { created: number } | undefined;
        if (!was) {
          const count = db.sql
            .prepare('SELECT count(*) AS n FROM snippet')
            .get() as { n: number };
          if (count.n >= MAX_SNIPPETS) {
            throw new Error(
              `There can be ${MAX_SNIPPETS.toLocaleString('en-GB')} snippets at most`,
            );
          }
        }
        const keyword =
          item.keyword !== null &&
          !db.sql
            .prepare('SELECT 1 FROM snippet WHERE keyword_mac = ? AND id != ?')
            .get(db.mac('keyword', keywordKey(item.keyword)), id) &&
          this.deps.aliasOwner(item.keyword) === null
            ? item.keyword
            : null;
        const sealed = {
          name: db.seal(item.name),
          keyword: keyword === null ? null : db.seal(keyword),
          mac: keyword === null ? null : db.mac('keyword', keywordKey(keyword)),
          body: db.seal(item.text),
          tags: sealTags(db, snippetTags(item.tags)),
          format: item.format === 'plain' ? null : item.format,
        };
        if (was) {
          db.sql
            .prepare(
              `UPDATE snippet SET name = ?, keyword = ?, keyword_mac = ?,
                 body = ?, tags = ?, format = ?, updated = ? WHERE id = ?`,
            )
            .run(
              sealed.name,
              sealed.keyword,
              sealed.mac,
              sealed.body,
              sealed.tags,
              sealed.format,
              changed,
              id,
            );
        } else {
          db.sql
            .prepare(
              `INSERT INTO snippet
                 (id, name, keyword, keyword_mac, body, tags, format, created,
                  updated)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              id,
              sealed.name,
              sealed.keyword,
              sealed.mac,
              sealed.body,
              sealed.tags,
              sealed.format,
              item.created || changed,
              changed,
            );
        }
      }),
    );
  }

  /** Deletes one from the database, the launcher's list and what it learnt
   *  of it; one that isn't there is no matter. Counted as a change. */
  async folderRemove(id: string): Promise<void> {
    const gone = await this.withDb(false, (db) =>
      db.transaction(() => {
        const run = db.sql.prepare('DELETE FROM snippet WHERE id = ?').run(id);
        if (Number(run.changes) === 0) return false;
        countChange(db.sql, 'snippet');
        return true;
      }),
    );
    // Asked twice, through the folder and then directly, it is forgotten
    // once: what the launcher learnt goes with the snippet itself.
    if (!gone && !this.entries.has(id)) return;
    this.entries.delete(id);
    this.handed.delete(snippetItemId(id));
    this.deps.forget(snippetItemId(id));
    this.refresh();
  }

  /** The snippets the launcher's list is to hold now: none while it is
   *  off, as it holds none then. */
  async folderWanted(): Promise<string[]> {
    const db = this.db;
    if (!this.on || !db) return [];
    return (
      db.sql.prepare('SELECT id FROM snippet').all() as { id: string }[]
    ).map(({ id }) => id);
  }

  /**
   * The launcher's list of `ids`, or of every snippet for null, made from
   * the database to one side: what puts it in place neither fails nor
   * waits. Nothing is made while the launcher is off, as nothing is held.
   */
  async folderList(ids: ReadonlySet<string> | null): Promise<() => void> {
    const db = this.db;
    if (!this.on || !db) return () => {};
    const rows = (
      ids === null
        ? db.sql
            .prepare(
              'SELECT id, name, keyword, tags, format, created, updated, used FROM snippet',
            )
            .all()
        : [...ids].flatMap((id) =>
            db.sql
              .prepare(
                `SELECT id, name, keyword, tags, format, created, updated,
                     used FROM snippet WHERE id = ?`,
              )
              .all(id),
          )
    ) as {
      id: string;
      name: Uint8Array;
      keyword: Uint8Array | null;
      tags: Uint8Array | null;
      format: string | null;
      created: number;
      updated: number;
      used: number;
    }[];
    const made = new Map<string, Entry>();
    for (const row of rows) {
      made.set(row.id, {
        id: row.id,
        name: db.unseal(row.name).toString(),
        keyword: row.keyword ? db.unseal(row.keyword).toString() : null,
        tags: row.tags ? readTags(db.unseal(row.tags).toString()) : [],
        format: isSnippetFormat(row.format) ? row.format : 'plain',
        created: row.created,
        updated: row.updated,
        used: row.used,
      });
    }
    return () => {
      // Let go of, or opened again, meanwhile: nothing is put back.
      if (this.db !== db) return;
      if (ids === null) this.entries.clear();
      for (const id of ids ?? []) {
        if (!made.has(id)) this.entries.delete(id);
      }
      for (const [id, entry] of made) this.entries.set(id, entry);
      this.refresh();
    };
  }

  /** Takes one out of the launcher's list at once. */
  folderDrop(id: string): void {
    if (!this.entries.delete(id)) return;
    this.handed.delete(snippetItemId(id));
    this.refresh();
  }

  /** The ids the launcher's list holds now. */
  folderListed(): ReadonlySet<string> {
    return new Set(this.entries.keys());
  }

  // ---- Importing

  /**
   * Imports a JSON file the person chooses: an array of `{ name, text,
   * keyword? }`. Every entry is checked; those that can be are added in one
   * transaction, and the rest said, with why.
   */
  async importFile(): Promise<RunResult> {
    await this.loading?.catch(() => undefined);
    if (this.problem) throw new Error(this.problem);
    const file = await this.deps.use.chooseImport();
    if (!file) return { kind: 'done', hide: false };
    let json: unknown;
    try {
      json = JSON.parse(await readImport(file));
    } catch (error) {
      // Not what the parser says: it quotes the file.
      if (error instanceof SyntaxError) {
        throw new Error('That file isn’t JSON', { cause: error });
      }
      throw error;
    }
    const parsed = readSnippetImport(json);
    if (!parsed) throw new Error('That file isn’t a list of snippets');
    return this.add(parsed.entries, parsed.leftOut);
  }

  /** Adds what was read from a file; for tests, too. */
  async add(
    entries: readonly (SnippetInput & { at: number })[],
    leftOut: LeftOut[],
  ): Promise<RunResult> {
    const db = await this.writable();
    const skipped = [...leftOut];
    let duplicates = 0;
    const added = db.transaction(() => {
      const made: Entry[] = [];
      // The texts of those with the same name, here or added so far, to
      // find the same again: only those are decrypted, when first asked.
      const texts = new Map<string, string[]>();
      const known = (name: string) => {
        const key = name.toLowerCase();
        let found = texts.get(key);
        if (!found) {
          found = [...this.entries.values()]
            .filter((entry) => entry.name.toLowerCase() === key)
            .map((entry) => this.body(entry.id));
          texts.set(key, found);
        }
        return found;
      };
      const keywords = new Set(
        [...this.entries.values()].flatMap(({ keyword }) =>
          keyword ? [keywordKey(keyword)] : [],
        ),
      );
      for (const { at, ...input } of entries) {
        if (known(input.name).includes(input.text)) {
          duplicates += 1;
          continue;
        }
        const leave = (reason: string) =>
          skipped.push({ at, name: input.name, reason });
        if (this.entries.size + made.length >= MAX_SNIPPETS) {
          leave(
            `There can be ${MAX_SNIPPETS.toLocaleString('en-GB')} snippets at most`,
          );
          continue;
        }
        if (input.keyword) {
          const key = keywordKey(input.keyword);
          const alias = this.deps.aliasOwner(input.keyword);
          const clash = keywords.has(key)
            ? 'Another snippet has its keyword'
            : alias
              ? `Its keyword is the alias of ${alias}`
              : null;
          if (clash) {
            leave(clash);
            continue;
          }
          keywords.add(key);
        }
        made.push(this.write(db, input));
        known(input.name).push(input.text);
      }
      return made;
    });
    for (const entry of added) this.entries.set(entry.id, entry);
    this.refresh();
    tellChanged(
      this.folder,
      'snippet',
      added.map(({ id }) => id),
    );
    skipped.sort((a, b) => a.at - b.at);
    const listed = skipped.slice(0, LISTED_LEFT_OUT);
    const more = skipped.length - listed.length;
    const counts = [
      `- Added: ${added.length}`,
      `- Already there: ${duplicates}`,
      `- Left out: ${skipped.length}`,
    ].join('\n');
    return this.deps.views.push({
      type: 'detail',
      title: 'Import Snippets',
      markdown: `${counts}${skipped.length > 0 ? '\n\n## Left Out' : ''}`,
      ...(skipped.length > 0 && {
        text: [
          ...listed.map(
            ({ at, name, reason }) =>
              `${at}. ${name ? `${name}: ` : ''}${reason}`,
          ),
          ...(more > 0 ? [`And ${more.toLocaleString('en-GB')} more`] : []),
        ].join('\n'),
      }),
    });
  }
}

/** Reads a file to import: a regular file of at most MAX_IMPORT_BYTES, read
 *  through one handle, so what is measured is what is read. */
async function readImport(file: string): Promise<string> {
  // Without waiting: a named pipe chosen can't hold the launcher up.
  const handle = await openFile(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('That isn’t a file');
    if (info.size > MAX_IMPORT_BYTES) {
      throw new Error(
        'That file is too big: snippets are imported from up to 5 MB',
      );
    }
    const buffer = Buffer.alloc(MAX_IMPORT_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_IMPORT_BYTES) {
        throw new Error(
          'That file is too big: snippets are imported from up to 5 MB',
        );
      }
    }
    try {
      return buffer.subarray(0, length).toString('utf8');
    } catch {
      throw new Error('That file isn’t text');
    }
  } finally {
    await handle.close();
  }
}

const titleOf = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Which option a choice starts on. */
function optionOf({ options = [], default: first }: ArgumentSpec, given = '') {
  const same = (wanted: string) =>
    options.find((option) => option.toLowerCase() === wanted.toLowerCase());
  return same(given) ?? same(first ?? '') ?? options[0];
}

/** Tags as they are kept: sealed, as a JSON list; none for none. */
function sealTags(db: LauncherDb, tags: readonly string[]): Uint8Array | null {
  return tags.length > 0 ? db.seal(JSON.stringify(tags)) : null;
}

/** Tags as they were kept; none if they can't be read. */
function readTags(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value)
      ? snippetTags(value.filter((tag) => typeof tag === 'string'))
      : [];
  } catch {
    return [];
  }
}

/** The snippets a restore's plan deletes for good: not one the backup's own
 *  later self takes the place of, under the same id. */
function gone(plan: SnippetPlan): string[] {
  const back = new Set(plan.add.flatMap(({ id }) => (id ? [id] : [])));
  return plan.remove.filter((id) => !back.has(id));
}
