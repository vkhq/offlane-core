// Quicklinks in main: the forms that make and change them, and opening them.
// The page only ever names one by id; where it goes stays here. No Electron
// import: what opens things is passed in, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open as openFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  type BrowserTab,
  canKeep,
  linkOf,
  nameFor,
} from '../../../shared/launcher/browserTab';
import { isBundleId } from '../../../shared/launcher/clipboard';
import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import {
  type ClashChoice,
  exportQuicklinks,
  type ImportPlan,
  isClashChoice,
  MAX_QUICKLINK_IMPORT_BYTES,
  MAX_QUICKLINKS,
  nameOfLink,
  planImport,
  plainName,
  type Quicklink,
  type QuicklinkEntry,
  quicklinkErrors,
  quicklinkItem,
  quicklinkItemId,
  readQuicklinkImport,
  splitTags,
  type QuicklinkSummary,
  summaryOf,
  targetKind,
  wholeTemplate,
} from '../../../shared/launcher/quicklinks';
import {
  libraryItemId,
  quicklinkLibrary,
  SAVE_FOLDER,
} from '../../../shared/launcher/quicklinks-library';
import { isQuicklinkIcon } from '../../../shared/launcher/quicklinkIcons';
import type { LeftOut } from '../../../shared/launcher/snippets';
import {
  argumentsOf,
  usesField,
  type ArgumentSpec,
  fill,
} from '../../../shared/launcher/template';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type {
  FormField,
  FormOption,
  FormResult,
  FormValues,
  ViewSection,
} from '../../../shared/launcher/views';
import { SAVE_FOLDER_NAME } from '../../../shared/saveFolder';
import { NO_BROWSER, type TabAnswer, tabRefused } from '../browserTab';
import type { AppEntry } from '../providers/apps';
import { iconKey } from '../providers/icons';
import type { FolderGuard, LauncherStore } from '../store';
import type { Views } from '../views';

export interface QuicklinkDeps {
  store: LauncherStore;
  views: Views;
  /** The installed apps, to open with. */
  apps: () => readonly AppEntry[];
  /** The key a link's site's own icon is asked for by, where Settings ›
   *  Launcher has a source for them and the link goes to a site. */
  faviconKey?: (template: string) => string | undefined;
  /** Whether something that isn't a quicklink has an alias, or what has it
   *  (a snippet, by its keyword). */
  aliasTaken?: (alias: string) => boolean | string | null;
  home: string;
  saveFolder: () => string;
  locale: () => string;
  readClipboard: () => Promise<string> | string;
  hidePanel: () => Promise<void>;
  /** Opens a link in whichever app is for its kind. */
  openLink: (url: string) => Promise<void>;
  /** Opens a file or folder; an empty string is success. */
  openPath: (target: string) => Promise<string>;
  /** Opens either in one app. */
  openIn: (appPath: string, target: string) => Promise<void>;
  /** Whether some app opens links like this one. */
  hasHandler: (url: string) => Promise<boolean>;
  /** The app that opens links like this one; rejects if none does. */
  defaultApp: (
    url: string,
  ) => Promise<{ name: string; path: string; icon: () => string }>;
  /** Has the person choose a file or folder. */
  chooseFile: () => Promise<string | null>;
  /** Has the person choose a backup file to import. */
  chooseImport: () => Promise<string | null>;
  /** Shows a file in Finder. */
  reveal: (file: string) => Promise<void>;
  /** Today, as a file's name has it: 2026-12-07. */
  today?: () => string;
  /** The tab in front in the browser in front, for {browser-tab} and a
   *  quicklink made from it. Missing where there is no way to ask. */
  browserTab?: () => Promise<TabAnswer>;
  /** The links listed, where they aren't all the store's: those being
   *  taken in from the Offlane folder show once all of them are in. */
  listed?: () => readonly Quicklink[];
  /** Whether a link from the Offlane folder waits to be approved on this
   *  Mac before it opens, and approving it. */
  held?: (id: string) => boolean;
  approve?: (id: string) => void;
  /** The Offlane folder's guard, while a folder is in use: a link taken
   *  in from it never opens anything inside it. */
  folder?: () => FolderGuard | null;
}

/** Where a run came from: a press in the panel, a hotkey or a link. */
export type RunFrom = 'panel' | 'hotkey' | 'link';

/** The form's button that has a file or folder chosen for the link. */
export const FOLDER_BUTTON = 'file';

/** The choice that keeps an app that isn't installed any more. */
const KEEP = 'keep';

const MISSING = 'That quicklink isn’t there any more';

const TOO_BIG = 'That file is too big: quicklinks are imported from up to 1 MB';

/** The most entries left out of an import that are each said. */
const LISTED_LEFT_OUT = 50;

export class Quicklinks {
  /** The open lists that change when quicklinks do. */
  private editList = '';
  private libraryList = '';

  /** The second ↵ that approves a link from the Offlane folder. */
  private readonly approval = new Confirm();

  constructor(private readonly deps: QuicklinkDeps) {}

  /** What the page lists. */
  summaries(): QuicklinkSummary[] {
    const apps = new Map(this.deps.apps().map((app) => [app.path, app]));
    return this.shown().map((link) => {
      const app = link.openWith ? apps.get(link.openWith) : undefined;
      // The app it opens in says more than the site it goes to.
      return summaryOf(
        link,
        app ? iconKey(app) : this.deps.faviconKey?.(link.template),
        this.deps.held?.(link.id) ?? false,
      );
    });
  }

  get(id: string): Quicklink | undefined {
    return this.shown().find((link) => link.id === id);
  }

  // ---- Opening

  /** Opens one, filled with `args`; asks for what it needs first. */
  async open(
    id: string,
    args: Record<string, string>,
    typed: string,
    from: RunFrom = 'link',
  ): Promise<RunResult> {
    const link = this.need(id);
    this.refuseUnasked(link, from);
    const { missing } = fill(link.template, await this.context(link, args), {
      encode: 'none',
    });
    return missing.length > 0
      ? this.ask(link, missing, args)
      : this.go(link, args, typed);
  }

  /** Asks for everything it takes, defaults and all. */
  fillIn(
    id: string,
    args: Record<string, string>,
    from: RunFrom = 'link',
  ): Promise<RunResult> | RunResult {
    const link = this.need(id);
    this.refuseUnasked(link, from);
    const specs = argumentsOf(link.template);
    return specs.length > 0
      ? this.ask(link, specs, args)
      : this.go(link, {}, '');
  }

  /** A link from the Offlane folder that isn't approved on this Mac yet
   *  is asked about only in the panel. From a hotkey or a link there is
   *  nowhere to ask, so it is refused, as an unapproved script is. */
  private refuseUnasked(link: Quicklink, from: RunFrom): void {
    if (from === 'panel' || !this.deps.held?.(link.id)) return;
    throw new Error(`Open ${link.name} from the launcher first, to approve it`);
  }

  /** Asks about a link from the Offlane folder that isn't approved on
   *  this Mac yet, saying what it opens, as filled in now: the second ↵
   *  approves it, here only. Null once it may open. */
  private trust(link: Quicklink, opens: string): RunDone | null {
    if (!this.deps.held?.(link.id)) return null;
    const app = link.openWith ? path.basename(link.openWith, '.app') : null;
    const what = app ? `${opens} in ${app}` : opens;
    if (!this.approval.ask(`approve ${link.id} ${what}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `“${link.name}” came from the Offlane folder and opens ${what}: press ↵ again to trust it and open it`,
      };
    }
    this.deps.approve?.(link.id);
    return null;
  }

  /** Refuses a link from the Offlane folder whose path, or app, leads into
   *  the folder as the disk knows it, however it was filled in or named. */
  private async guard(link: Quicklink, paths: string[]): Promise<void> {
    const folder = this.deps.folder?.();
    if (!folder?.fromFolder(link.id)) return;
    for (const at of paths) {
      if (await folder.leadsIntoFolder(at)) {
        throw new Error(
          'That quicklink leads into the Offlane folder, so it isn’t opened',
        );
      }
    }
  }

  /** The links as they are listed: one taken in from the Offlane folder
   *  isn't, until all of the folder is in. */
  private shown(): readonly Quicklink[] {
    return this.deps.listed?.() ?? this.deps.store.quicklinks();
  }

  private need(id: string): Quicklink {
    const link = this.get(id);
    if (!link) throw new Error(MISSING);
    return link;
  }

  private async context(
    link: Quicklink,
    args: Record<string, string>,
    browserTab: BrowserTab | null = null,
  ) {
    return {
      now: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: this.deps.locale(),
      uuid: randomUUID,
      // Read only for one that uses it.
      clipboard: usesField(link.template, 'clipboard')
        ? (await this.deps.readClipboard()).trim()
        : '',
      calculator: this.deps.store.calcHistory()[0]?.copy,
      browserTab,
      args,
    };
  }

  /** The tab in front; or, if macOS won't let Offlane ask its browser, what
   *  to say. Throws, in plain words, if there is no tab to ask for. */
  private async tab(): Promise<BrowserTab | RunDone> {
    const read = this.deps.browserTab;
    if (!read) throw new Error(NO_BROWSER);
    const answer = await read();
    if (answer.kind === 'tab') return answer.tab;
    return { kind: 'done', hide: false, refused: tabRefused(answer.browser) };
  }

  private ask(
    link: Quicklink,
    specs: ArgumentSpec[],
    args: Record<string, string>,
  ): RunResult {
    const fields = specs.map((spec, index): FormField => ({
      id: `arg${index}`,
      label: titleOf(spec.name),
      ...(spec.options
        ? {
            kind: 'dropdown',
            value: optionOf(spec, args[spec.name]),
            options: spec.options.map((option) => ({
              value: option,
              label: option,
            })),
          }
        : {
            kind: 'text',
            value: args[spec.name] ?? spec.default ?? '',
            required: spec.default === undefined,
          }),
    }));
    return this.deps.views.pushForm(
      { type: 'form', title: link.name, fields, submit: 'Open Quicklink' },
      (values) => {
        const given = Object.fromEntries(
          specs.map(({ name }, index) => [name, String(values[`arg${index}`])]),
        );
        return this.go(this.need(link.id), { ...args, ...given }, '');
      },
    );
  }

  /** Opens one whose arguments are all there. Everything that can be wrong
   *  is found before the panel goes, while there is somewhere to say so. */
  private async go(
    link: Quicklink,
    args: Record<string, string>,
    typed: string,
  ): Promise<RunResult> {
    const { deps } = this;
    const kind = targetKind(link.template);
    // Asked before anything else, while the panel can say it was refused.
    let tab: BrowserTab | null = null;
    if (usesField(link.template, 'browser-tab')) {
      const answer = await this.tab();
      if ('kind' in answer) return answer;
      tab = answer;
    }
    const { text } = fill(link.template, await this.context(link, args, tab), {
      // A path isn't a link: what goes in it is as it is.
      encode: kind === 'path' ? 'none' : 'url',
    });
    const apps = link.openWith ? [link.openWith] : [];
    let run: () => Promise<void>;
    if (kind === 'path' || kind === 'file') {
      const target = this.pathOf(text, kind);
      // Where it lands as it opens is what counts, whatever its template.
      await this.guard(link, [target, ...apps]);
      const asked = this.trust(link, target);
      if (asked) return asked;
      await this.appThere(link);
      if (!(await exists(target))) {
        throw new Error(`There’s nothing at ${target}`);
      }
      run = async () => {
        if (link.openWith) return deps.openIn(link.openWith, target);
        const problem = await deps.openPath(target);
        if (problem) throw new Error(problem);
      };
    } else if (kind === 'web' || kind === 'other') {
      const url = new URL(text).href;
      await this.guard(link, apps);
      const asked = this.trust(link, url);
      if (asked) return asked;
      await this.appThere(link);
      if (kind === 'other' && !link.openWith && !(await deps.hasHandler(url))) {
        throw new Error(`No app here opens ${new URL(url).protocol} links`);
      }
      const { openWith } = link;
      run = () => (openWith ? deps.openIn(openWith, url) : deps.openLink(url));
    } else throw new Error('Links of that kind can’t be opened');
    await deps.hidePanel();
    await run();
    deps.store.recordUse(quicklinkItemId(link.id), typed, 1);
    return { kind: 'done', hide: true };
  }

  /** Throws, in plain words, if the app it opens in has gone. */
  private async appThere(link: Quicklink): Promise<void> {
    if (link.openWith && !(await exists(link.openWith))) {
      const app = path.basename(link.openWith, '.app');
      throw new Error(`${app} isn’t installed any more`);
    }
  }

  private pathOf(text: string, kind: 'path' | 'file'): string {
    if (kind === 'file') {
      try {
        return fileURLToPath(text);
      } catch {
        throw new Error('That isn’t a file on this Mac');
      }
    }
    return path.normalize(text.replace(/^~(?=\/|$)/, () => this.deps.home));
  }

  // ---- Making and changing

  /** The form that makes one from the tab in front in the browser. */
  async formFromTab(): Promise<RunResult> {
    const tab = await this.tab();
    if ('kind' in tab) return tab;
    if (!canKeep(tab)) {
      throw new Error('That page can’t be kept as a quicklink');
    }
    return this.form(undefined, {
      template: linkOf(tab),
      name: nameFor(tab),
    });
  }

  /** The form that makes one, starting from `start` if given, or changes
   *  the one with `id`. */
  form(
    id?: string,
    start?: { template: string; name: string },
  ): Extract<RunResult, { kind: 'push' }> {
    const link = id === undefined ? undefined : this.need(id);
    const { views, store } = this.deps;
    if (!link && store.quicklinks().length >= MAX_QUICKLINKS) {
      throw new Error(`There can be ${MAX_QUICKLINKS} quicklinks at most`);
    }
    const apps = this.deps
      .apps()
      .toSorted((a, b) => a.name.localeCompare(b.name));
    const app = apps.find((entry) => entry.path === link?.openWith);
    const gone = link?.openWith !== undefined && !app;
    return views.pushForm(
      {
        type: 'form',
        title: link ? 'Edit Quicklink' : 'Create Quicklink',
        submit: 'Save Quicklink',
        untitled: true,
        aside: 'Quicklinks Guide',
        resolvesFrom: 'template',
        fields: [
          {
            id: 'template',
            kind: 'text',
            link: true,
            label: 'Link',
            value: link?.template ?? start?.template ?? '',
            placeholder: 'https://www.youtube.com/results?search_query={query}',
            hint: 'Include {Dynamic Placeholders} to add arguments or context like the copied text in the link',
            required: true,
          },
          {
            id: 'name',
            kind: 'text',
            label: 'Name',
            value: link?.name ?? start?.name ?? '',
            placeholder: 'YouTube Search',
            hint: 'Left empty, it is named by its alias or its link.',
          },
          {
            // Only an alias the person typed, never one made from the name:
            // an alias is a word they run it by, so it is theirs to choose.
            id: 'alias',
            kind: 'text',
            label: 'Alias & Icon',
            value: link?.alias ?? '',
            // Said as an example, so an empty box isn't taken for one that
            // already has an alias.
            placeholder: 'e.g. yt',
            hint: 'With yt, “yt cats” opens it with cats filled in.',
          },
          {
            id: 'icon',
            kind: 'icon',
            label: 'Icon',
            value: link?.icon ?? '',
            from: 'template',
          },
          {
            id: 'openWith',
            kind: 'dropdown',
            label: 'Open With',
            value: app?.bundleId ?? (gone ? KEEP : ''),
            options: [
              { ...this.usualApp(), note: 'Default' },
              ...(link?.openWith && gone
                ? [
                    {
                      value: KEEP,
                      label: `${path.basename(link.openWith, '.app')} (not found)`,
                    },
                  ]
                : []),
              ...apps.map((entry) => ({
                value: entry.bundleId,
                label: entry.name,
                iconKey: iconKey(entry),
              })),
            ],
          },
          {
            id: 'tags',
            kind: 'tags',
            label: 'Tags',
            value: (link?.tags ?? []).join(','),
            placeholder: 'Words to find it by',
          },
        ],
      },
      (values) => this.save(values, link),
      {
        resolve: async (text) => ({ openWith: await this.defaultFor(text) }),
        tools: {
          aside: () =>
            views.push({
              type: 'detail',
              title: 'Quicklinks Guide',
              markdown: GUIDE,
            }),
          [FOLDER_BUTTON]: async () => {
            const file = await this.deps.chooseFile();
            // As a link, whose own braces can't be taken for placeholders.
            return file
              ? { kind: 'text', text: pathToFileURL(file).href }
              : null;
          },
        },
      },
    );
  }

  /** What Open With starts on, until there is a link. */
  private usualApp(): FormOption {
    const finder = this.deps
      .apps()
      .find(({ bundleId }) => bundleId === 'com.apple.finder');
    return {
      value: '',
      label: 'Finder',
      ...(finder && { iconKey: iconKey(finder) }),
    };
  }

  /** The first choice of Open With: the app a link opens in by itself. */
  private async defaultFor(text: string): Promise<FormOption> {
    const plain = this.usualApp();
    // Placeholders as a plain word, to have something to open.
    const template = wholeTemplate(text).replace(/\{[^{}]*\}/g, 'x');
    const kind = targetKind(template);
    if (!kind) return plain;
    try {
      const url =
        kind === 'path'
          ? pathToFileURL(this.pathOf(template, kind)).href
          : new URL(template).href;
      const found = await this.deps.defaultApp(url);
      const known = this.deps.apps().find((app) => app.path === found.path);
      const label = known?.name ?? found.name;
      return {
        value: '',
        label,
        ...(known ? { iconKey: iconKey(known) } : { iconUrl: found.icon() }),
        // A web link opens in a browser rather than in Finder, which the
        // form started on, so the change is said under the field.
        ...(kind === 'web' && {
          hint: `Opens in ${label}, your default browser`,
        }),
      };
    } catch {
      // Not whole yet, or nothing opens it.
      return plain;
    }
  }

  private save(values: FormValues, before?: Quicklink): FormResult {
    const { store } = this.deps;
    const text = (id: string) => String(values[id] ?? '').trim();
    // Changed or deleted from elsewhere meanwhile.
    if (before) this.need(before.id);
    const kept = text('openWith') === KEEP;
    const app = kept
      ? undefined
      : this.deps.apps().find(({ bundleId }) => bundleId === text('openWith'));
    const openWith = kept ? before?.openWith : app?.path;
    // Kept beside its path, so the app is found on another Mac.
    const openWithBundleId = kept ? before?.openWithBundleId : app?.bundleId;
    const alias = text('alias').replace(/\s+/g, ' ');
    // A name left as it was is kept as it was, even one from a file that
    // the form would have tidied: a plain save changes nothing.
    const givenName = String(values.name ?? '');
    const typed =
      before && givenName === before.name ? before.name : plainName(givenName);
    const template = wholeTemplate(text('template'));
    // A name left empty is the alias, or else one taken from the link, so
    // every quicklink has a name to be listed by.
    const name = typed || alias || (template && nameOfLink(template));
    const icon = text('icon');
    const tags = splitTags(text('tags'));
    const link: Quicklink = {
      id: before?.id ?? randomUUID(),
      name,
      template,
      ...(openWith && { openWith }),
      ...(openWith && isBundleId(openWithBundleId) && { openWithBundleId }),
      ...(alias && { alias }),
      ...(isQuicklinkIcon(icon) && { icon }),
      ...(tags.length > 0 && { tags }),
    };
    const others = this.shown().filter(({ id }) => id !== link.id);
    const errors = quicklinkErrors(link, others, this.deps.aliasTaken);
    if (Object.keys(errors).length > 0) {
      // A name the person didn't type is wrong only as its link is, and
      // that is said there.
      const { name: wrongName, ...others } = errors;
      return {
        kind: 'errors',
        errors: { ...(typed && wrongName && { name: wrongName }), ...others },
      };
    }
    store.saveQuicklink(link);
    this.refreshLists();
    return {
      kind: 'done',
      hide: false,
      pop: true,
      toast: before ? 'Quicklink saved' : 'Quicklink created',
    };
  }

  /** Deletes one, once it has been asked for twice (see actions.ts). */
  remove(id: string): RunResult {
    this.need(id);
    this.deps.store.removeQuicklink(id);
    this.refreshLists();
    return { kind: 'done', hide: false, toast: 'Quicklink deleted' };
  }

  /** Every quicklink, to change or delete. */
  editView(): RunResult {
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Edit Quicklinks',
      sections: this.editSections(),
    });
    this.editList = pushed.viewId;
    return pushed;
  }

  private editSections(): ViewSection[] {
    return [
      {
        title: 'Quicklinks',
        items: this.summaries().map((summary) => ({
          ...quicklinkItem(summary),
          actions: ['edit', 'delete'],
        })),
      },
    ];
  }

  // ---- The library

  /** Those to start from, not added yet. */
  libraryView(): RunResult {
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Quicklink Library',
      sections: this.librarySections(),
    });
    this.libraryList = pushed.viewId;
    return pushed;
  }

  private library() {
    return quicklinkLibrary.map((entry) =>
      entry.id === SAVE_FOLDER
        ? { ...entry, template: this.deps.saveFolder() }
        : entry,
    );
  }

  private librarySections(): ViewSection[] {
    const have = new Set(
      this.deps.store.quicklinks().map(({ template }) => template),
    );
    return [
      {
        title: 'Library',
        items: this.library()
          .filter(({ template }) => !have.has(template))
          .map(({ id, name, alias }) => ({
            id: libraryItemId(id),
            source: 'library',
            title: name,
            subtitle: alias,
            keywords: alias ? [alias] : [],
            actions: [...ITEM_ACTIONS.library],
          })),
      },
    ];
  }

  /** Adds one from the library, without its alias if that is taken. */
  add(itemId: string): RunResult {
    const { store } = this.deps;
    const entry = this.library().find(({ id }) => libraryItemId(id) === itemId);
    if (!entry) throw new Error('That isn’t in the library');
    const links = store.quicklinks();
    if (links.some(({ template }) => template === entry.template)) {
      throw new Error('You have that one already');
    }
    if (links.length >= MAX_QUICKLINKS) {
      throw new Error(`There can be ${MAX_QUICKLINKS} quicklinks at most`);
    }
    const { alias, ...plain } = { ...entry, id: randomUUID() };
    const free =
      alias &&
      !quicklinkErrors({ ...plain, alias }, this.shown(), this.deps.aliasTaken)
        .alias;
    const link: Quicklink = free ? { ...plain, alias } : plain;
    if (Object.keys(quicklinkErrors(link)).length > 0) {
      throw new Error('That one can’t be added');
    }
    store.saveQuicklink(link);
    this.refreshLists();
    return {
      kind: 'done',
      hide: false,
      toast: link.alias
        ? `Added ${link.name}: type “${link.alias} …”`
        : `Added ${link.name}`,
    };
  }

  // ---- Backup

  /** Writes every quicklink to a JSON file in the save folder, never over
   *  another, and shows it in Finder. */
  async exportFile(): Promise<RunResult> {
    const links = this.deps.store.quicklinks();
    if (links.length === 0) throw new Error('There are no quicklinks yet');
    const json = `${JSON.stringify(exportQuicklinks(links), null, 2)}\n`;
    const day = this.deps.today?.() ?? new Date().toLocaleDateString('en-CA');
    const folder = this.deps.saveFolder();
    let file = '';
    for (let copy = 1; !file; copy += 1) {
      const name = `Quicklinks ${day}${copy > 1 ? ` ${copy}` : ''}.json`;
      try {
        // Only if nothing has that name: a backup made before is kept.
        const handle = await openFile(path.join(folder, name), 'wx', 0o600);
        try {
          await handle.writeFile(json);
        } finally {
          await handle.close();
        }
        file = path.join(folder, name);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'EEXIST' || copy >= 100) {
          throw new Error('The backup couldn’t be saved', { cause: error });
        }
      }
    }
    await this.deps.hidePanel();
    await this.deps.reveal(file);
    return { kind: 'done', hide: true };
  }

  /**
   * Imports a backup file the person chooses. If any in it has the name or
   * alias of a quicklink here, asks first whether to keep both or replace;
   * nothing is kept until that is answered.
   */
  async importFile(): Promise<RunResult> {
    const file = await this.deps.chooseImport();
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
    const parsed = readQuicklinkImport(json);
    if (!parsed) throw new Error('That file isn’t a list of quicklinks');
    return this.addImported(parsed.entries, parsed.leftOut);
  }

  /** Adds what was read from a file, asking first if any clash; for tests,
   *  too. */
  addImported(
    entries: readonly (QuicklinkEntry & { at: number })[],
    leftOut: readonly LeftOut[],
  ): RunResult {
    const { clashes } = this.plan(entries, 'keep-both');
    if (clashes === 0) return this.keep(entries, leftOut, 'keep-both', false);
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Import Quicklinks',
        submit: 'Import',
        fields: [
          {
            id: 'clash',
            kind: 'dropdown',
            label: 'If One Is Already Here',
            value: 'keep-both',
            hint:
              clashes === 1
                ? '1 has the name or alias of a quicklink you have.'
                : `${clashes} have the name or alias of a quicklink you have.`,
            options: [
              { value: 'keep-both', label: 'Keep Both' },
              { value: 'replace', label: 'Replace' },
            ],
          },
        ],
      },
      (values) => {
        const choice = values.clash;
        if (!isClashChoice(choice)) {
          return { kind: 'errors', errors: { clash: 'Choose one' } };
        }
        return this.keep(entries, leftOut, choice, true);
      },
    );
  }

  private plan(
    entries: readonly (QuicklinkEntry & { at: number })[],
    choice: ClashChoice,
  ): ImportPlan {
    return planImport(
      this.deps.store.quicklinks(),
      entries,
      choice,
      randomUUID,
      this.deps.aliasTaken,
    );
  }

  /** Keeps what an import comes to, as things are now, and says how it
   *  went: in a line, or in full if any were left out. */
  private keep(
    entries: readonly (QuicklinkEntry & { at: number })[],
    leftOut: readonly LeftOut[],
    choice: ClashChoice,
    pop: boolean,
  ): RunResult {
    const plan = this.plan(entries, choice);
    if (plan.added + plan.replaced > 0) {
      this.deps.store.setQuicklinks(plan.links);
      this.refreshLists();
    }
    const skipped = [...leftOut, ...plan.leftOut].sort((a, b) => a.at - b.at);
    if (skipped.length === 0) {
      const count = (n: number, what: string) =>
        n > 0 ? [`${n} ${what}`] : [];
      const parts = [
        ...count(plan.added, 'added'),
        ...count(plan.replaced, 'replaced'),
        ...count(plan.same, 'already there'),
      ];
      return {
        kind: 'done',
        hide: false,
        ...(pop && { pop: true }),
        toast: `Quicklinks: ${parts.join(', ') || 'none in that file'}`,
      };
    }
    const listed = skipped.slice(0, LISTED_LEFT_OUT);
    const more = skipped.length - listed.length;
    const counts = [
      `- Added: ${plan.added}`,
      `- Replaced: ${plan.replaced}`,
      `- Already there: ${plan.same}`,
      `- Left out: ${skipped.length}`,
    ].join('\n');
    return this.deps.views.push({
      type: 'detail',
      title: 'Import Quicklinks',
      markdown: `${counts}\n\n## Left Out`,
      text: [
        ...listed.map(
          ({ at, name, reason }) =>
            `${at}. ${name ? `${name}: ` : ''}${reason}`,
        ),
        ...(more > 0 ? [`And ${more.toLocaleString('en-GB')} more`] : []),
      ].join('\n'),
    });
  }

  /** The lists that are open, as things now are. */
  private refreshLists(): void {
    const { views } = this.deps;
    views.patch(this.editList, {
      op: 'set-items',
      payload: this.editSections(),
    });
    views.patch(this.libraryList, {
      op: 'set-items',
      payload: this.librarySections(),
    });
  }
}

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

/** Reads a file to import: a regular file of at most
 *  MAX_QUICKLINK_IMPORT_BYTES, read through one handle, so what is measured
 *  is what is read. */
async function readImport(file: string): Promise<string> {
  // Without waiting: a named pipe chosen can't hold the launcher up.
  const handle = await openFile(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('That isn’t a file');
    if (info.size > MAX_QUICKLINK_IMPORT_BYTES) throw new Error(TOO_BIG);
    const buffer = Buffer.alloc(MAX_QUICKLINK_IMPORT_BYTES + 1);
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
      if (length > MAX_QUICKLINK_IMPORT_BYTES) throw new Error(TOO_BIG);
    }
    return buffer.subarray(0, length).toString('utf8');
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

const GUIDE = `A quicklink opens a link, a file or a folder, filled in with what you type.

## Links

- A website: \`https://www.youtube.com/results?search_query={query}\`
- A file or folder: choose one with the folder button, or type a path such as \`~/Movies\`
- Anything else an app on this Mac opens: \`dict://{query}\`

## Placeholders

- \`{query}\` is what follows the alias, or is asked for
- \`{argument name="to" default="en" options="en,fr"}\` asks for something by name; a link can have up to 3
- \`{clipboard}\` is the copied text
- \`{browser-tab}\` is the address of the page in front in Safari or a Chromium browser, or its \`part="title"\` or \`part="domain"\`
- \`{date}\`, \`{time}\` and \`{datetime}\` are now, or \`{date format="yyyy-MM-dd" offset="+3d"}\`
- \`{uuid}\` is a new one each time

## Finding them

- With the alias \`yt\`, type **yt cats** and press **↵**
- **Create Quicklink from Tab** starts one from the page in front in your browser
- **⇥** on a quicklink asks for everything it takes
- Tags are other words to find it by; **#work** lists those tagged work

## Backup

- **Export Quicklinks** saves them all to a JSON file in your ${SAVE_FOLDER_NAME}
- **Import Quicklinks** reads one back. If one has the name or alias of a quicklink you have, choose **Keep Both** or **Replace**
- **⌘K** on one edits or deletes it, or gives it a hotkey
`;
