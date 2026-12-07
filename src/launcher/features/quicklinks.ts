// Quicklinks in main: the forms that make and change them, and opening them.
// The page only ever names one by id; where it goes stays here. No Electron
// import: what opens things is passed in, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import {
  MAX_QUICKLINKS,
  type Quicklink,
  quicklinkErrors,
  quicklinkItem,
  quicklinkItemId,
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
import {
  argumentsOf,
  usesField,
  type ArgumentSpec,
  fill,
} from '../../../shared/launcher/template';
import type { RunResult } from '../../../shared/launcher/types';
import type {
  FormField,
  FormOption,
  FormResult,
  FormValues,
  ViewSection,
} from '../../../shared/launcher/views';
import type { AppEntry } from '../providers/apps';
import { iconKey } from '../providers/icons';
import type { LauncherStore } from '../store';
import type { Views } from '../views';

export interface QuicklinkDeps {
  store: LauncherStore;
  views: Views;
  /** The installed apps, to open with. */
  apps: () => readonly AppEntry[];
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
}

/** The choice that keeps an app that isn't installed any more. */
const KEEP = 'keep';

const MISSING = 'That quicklink isn’t there any more';

export class Quicklinks {
  /** The open lists that change when quicklinks do. */
  private editList = '';
  private libraryList = '';

  constructor(private readonly deps: QuicklinkDeps) {}

  /** What the page lists. */
  summaries(): QuicklinkSummary[] {
    const apps = new Map(this.deps.apps().map((app) => [app.path, app]));
    return this.deps.store.quicklinks().map((link) => {
      const app = link.openWith ? apps.get(link.openWith) : undefined;
      return summaryOf(link, app && iconKey(app));
    });
  }

  get(id: string): Quicklink | undefined {
    return this.deps.store.quicklinks().find((link) => link.id === id);
  }

  // ---- Opening

  /** Opens one, filled with `args`; asks for what it needs first. */
  async open(
    id: string,
    args: Record<string, string>,
    typed: string,
  ): Promise<RunResult> {
    const link = this.need(id);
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
  ): Promise<RunResult> | RunResult {
    const link = this.need(id);
    const specs = argumentsOf(link.template);
    return specs.length > 0
      ? this.ask(link, specs, args)
      : this.go(link, {}, '');
  }

  private need(id: string): Quicklink {
    const link = this.get(id);
    if (!link) throw new Error(MISSING);
    return link;
  }

  private async context(link: Quicklink, args: Record<string, string>) {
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
      args,
    };
  }

  private ask(
    link: Quicklink,
    specs: ArgumentSpec[],
    args: Record<string, string>,
  ): RunResult {
    const fields = specs.map(
      (spec, index): FormField => ({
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
      }),
    );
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
    const { text } = fill(link.template, await this.context(link, args), {
      // A path isn't a link: what goes in it is as it is.
      encode: kind === 'path' ? 'none' : 'url',
    });
    if (link.openWith && !(await exists(link.openWith))) {
      const app = path.basename(link.openWith, '.app');
      throw new Error(`${app} isn’t installed any more`);
    }
    let run: () => Promise<void>;
    if (kind === 'path' || kind === 'file') {
      const target = this.pathOf(text, kind);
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

  /** The form that makes one, or changes the one with `id`. */
  form(id?: string): RunResult {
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
            value: link?.template ?? '',
            placeholder: 'https://www.youtube.com/results?search_query={query}',
            hint: 'Include {Dynamic Placeholders} to add arguments or context like the copied text in the link',
            required: true,
          },
          {
            id: 'alias',
            kind: 'text',
            label: 'Alias & Icon',
            value: link?.alias ?? link?.name ?? '',
            placeholder: 'yt',
            hint: 'With yt, “yt cats” opens it with cats filled in.',
            required: true,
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
          file: async () => {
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
      return {
        value: '',
        label: known?.name ?? found.name,
        ...(known ? { iconKey: iconKey(known) } : { iconUrl: found.icon() }),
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
    const openWith =
      text('openWith') === KEEP
        ? before?.openWith
        : this.deps.apps().find(({ bundleId }) => bundleId === text('openWith'))
            ?.path;
    const alias = text('alias').replace(/\s+/g, ' ');
    // One name for both; one that came with another keeps it.
    const ownName = before && before.name !== before.alias && before.alias;
    const icon = text('icon');
    const tags = splitTags(text('tags'));
    const link: Quicklink = {
      id: before?.id ?? randomUUID(),
      name: ownName ? before.name : alias,
      template: wholeTemplate(text('template')),
      ...(openWith && { openWith }),
      ...(alias && { alias }),
      ...(isQuicklinkIcon(icon) && { icon }),
      ...(tags.length > 0 && { tags }),
    };
    const others = store.quicklinks().filter(({ id }) => id !== link.id);
    const errors = quicklinkErrors(link, others, this.deps.aliasTaken);
    if (Object.keys(errors).length > 0) {
      const { name, ...others } = errors;
      return {
        kind: 'errors',
        errors: { ...(name && { alias: 'Required' }), ...others },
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
      !quicklinkErrors({ ...plain, alias }, links, this.deps.aliasTaken).alias;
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
- \`{date}\`, \`{time}\` and \`{datetime}\` are now, or \`{date format="yyyy-MM-dd" offset="+3d"}\`
- \`{uuid}\` is a new one each time

## Finding them

- With the alias \`yt\`, type **yt cats** and press **↵**
- **⇥** on a quicklink asks for everything it takes
- Tags are other words to find it by
- **⌘K** on one edits or deletes it, or gives it a hotkey
`;
