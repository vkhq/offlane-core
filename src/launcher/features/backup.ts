// SPDX-License-Identifier: GPL-3.0-or-later
// Backups of the launcher: Export Everything writes one file, sealed with a
// password, of what launcher.json holds, the snippets and copies decrypted
// from the database, and the app's settings. Import, and Restore Backup,
// open one, say what is in it, and ask what to do where something is here
// already. Automatic backups are made on the scheduler, each day or week,
// into a folder of their own, of which this is the only owner: the backups,
// and a file that says how often and holds their password, wrapped as the
// database's keys are.
//
// A backup is read as any file is: nothing in it is trusted. What it holds
// of launcher.json is read by the store as the file on disk is; a setting
// is changed the way Settings changes it, checked and put into effect; and
// it can't approve a script, choose the scripts folder or turn the launcher
// off. No Electron import: what shows dialogs and files is passed in, so
// unit tests can load it.
import { constants } from 'node:fs';
import {
  mkdir,
  open as openFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  autoBackupName,
  autoBackupTime,
  BACKUP_EXTENSION,
  BACKUP_VERSION,
  type BackupContents,
  type BackupEvery,
  type BackupPart,
  backupParts,
  backupsToPrune,
  bindingClashes,
  isBackupEvery,
  isRestoreChoice,
  listBackups,
  MAX_BACKUP_BYTES,
  mergeLauncher,
  nextBackupAt,
  passwordProblem,
  quicklinkClashes,
  readBackup,
  type RestoreChoice,
  settingsToRestore,
  snippetClashes,
} from '../../../shared/launcher/backup';
import { writeBytes } from '../../../shared/launcher/clipboard';
import type { RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import { BACKUP_PROBLEMS, openBackup, sealBackup } from '../backupFile';
import type { KeySealer } from '../db';
import type { Scheduler } from '../scheduler';
import { type LauncherStore, readLauncherData } from '../store';
import type { Views } from '../views';
import type { ClipboardFeature } from './clipboard/feature';
import type { ProjectStore } from '../../projects/store';
import type { RecipeStore } from '../../recipes/store';
import { HELD_CHANGE, isAsideOf, openKept } from '../../storage/kept';
import { lastWrite } from '../../storage/lastWrites';
import type { Snippets } from './snippets';

/** The scheduler's job that makes the next automatic backup. */
export const BACKUP_JOB = 'backup';

/** How long after a backup that couldn't be made the next is tried. */
const RETRY = 3_600_000;

/** The file, in the backups folder, that says how often they are made. */
const STATE_FILE = 'automatic.json';

/** The launcher's settings a backup never changes: it can't turn the
 *  launcher off, choose the folder scripts are run from, or have macOS ask
 *  for a permission nobody asked for here. */
const NEVER_LAUNCHER = ['enabled', 'scriptsFolder', 'useFinderSelection'];
/** The app's: a folder is this Mac's own. */
const NEVER_APP = ['downloadDir'];

/** The app's own settings, as a backup needs them: by name. */
export interface AppSettings {
  get(): Record<string, unknown>;
  /** As they start. */
  defaults(): Record<string, unknown>;
  /** Changes one, checked; throws if it can't have that value. */
  set(name: string, value: unknown): void;
}

export interface BackupsDeps {
  /** The folder automatic backups are kept in, which nothing else uses. */
  dir: string;
  /** Wraps the automatic backups' password: safeStorage, in the app. */
  sealer: KeySealer;
  store: Pick<
    LauncherStore,
    'snapshot' | 'backup' | 'restore' | 'changedSettings'
  >;
  snippets: Pick<Snippets, 'all' | 'restore'>;
  /** Recipes, kept in the same database. */
  recipes?: Pick<RecipeStore, 'all' | 'restore'>;
  /** Projects, kept beside the database. */
  projects?: Pick<ProjectStore, 'all' | 'restore'>;
  clips: Pick<ClipboardFeature, 'backedUp' | 'backup' | 'restore'>;
  appSettings?: AppSettings;
  /** Changes one of the launcher's settings as Settings does, checked and
   *  put into effect; throws if it can't have that value here. */
  setLauncherSetting: (name: string, value: unknown) => Promise<void>;
  /** What launcher.json holds was restored: hotkeys are held again, and
   *  open lists and the menu bar follow. */
  restored: () => void;
  scheduler: Pick<Scheduler, 'list' | 'schedule' | 'cancel'>;
  views: Pick<Views, 'push' | 'pushForm'>;
  /** Has the person choose a backup file. */
  chooseImport: () => Promise<string | null>;
  saveFolder: () => string;
  hidePanel: () => Promise<void>;
  /** Shows a file in Finder. */
  reveal: (file: string) => Promise<void>;
  /** Says something where no panel shows. */
  tell: (title: string, body: string) => void;
  locale: () => string;
  /** Today, as a file's name has it: 2026-12-07. */
  today?: () => string;
  now?: () => number;
  /** How hard a password is made to guess; for tests, which have no time
   *  for the real cost. */
  cost?: number;
}

/** What the state file holds. */
interface Automatic {
  every: BackupEvery;
  /** The password, wrapped, as base64; null while off. */
  password: string | null;
  /** When the last one was made. */
  last: number | null;
}

const OFF: Automatic = { every: 'off', password: null, last: null };

const EVERY_LABELS: Record<BackupEvery, string> = {
  off: 'Off',
  daily: 'Every Day',
  weekly: 'Every Week',
};

export class Backups {
  /** One automatic backup at a time. */
  private making: Promise<void> | null = null;
  /** Writes of how often they are made, one at a time. */
  private writing: Promise<void> = Promise.resolve();
  /** Whether a failed one was said already. */
  private toldFailed = false;
  /** Set when the automatic backups' file is a newer Offlane's: they are
   *  off here, and the file is left as it is until Offlane is updated. */
  private held = false;

  constructor(private readonly deps: BackupsDeps) {}

  /** Changes one of the launcher's settings as a restore does, checked
   *  and put into effect, then holds its hotkeys again: for the Offlane
   *  folder, which takes settings in the same way. */
  async applySetting(name: string, value: unknown): Promise<void> {
    await this.deps.setLauncherSetting(name, value);
    this.deps.restored();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private today(): string {
    return this.deps.today?.() ?? new Date().toLocaleDateString('en-CA');
  }

  // ---- What a backup holds

  /** Everything, as it is now. */
  private async contents(withClips: boolean): Promise<BackupContents> {
    const { downloadDir: _folder, ...settings } =
      this.deps.appSettings?.get() ?? {};
    return {
      v: BACKUP_VERSION,
      made: this.now(),
      launcher: this.deps.store.backup(),
      settings,
      snippets: await this.deps.snippets.all(),
      clips: withClips ? await this.deps.clips.backup() : [],
      recipes: [...((await this.deps.recipes?.all()) ?? [])],
      projects: [...((await this.deps.projects?.all()) ?? [])],
    };
  }

  // ---- Export

  /** Export Everything: asks for the password to seal the file with. */
  exportForm(): RunResult {
    const clips = this.deps.clips.backedUp();
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Export Everything',
        submit: 'Export',
        fields: [
          {
            id: 'password',
            kind: 'text',
            secret: true,
            label: 'Password',
            value: '',
            required: true,
            hint: 'The backup can’t be opened without it, and it can’t be recovered.',
          },
          {
            id: 'again',
            kind: 'text',
            secret: true,
            label: 'Password Again',
            value: '',
            required: true,
          },
          ...(clips
            ? [
                {
                  id: 'clips',
                  kind: 'checkbox',
                  label: 'Include Clipboard History',
                  value: true,
                  hint: 'Copied text only. Copied pictures aren’t backed up.',
                } satisfies FormField,
              ]
            : []),
        ],
      },
      async (values): Promise<FormResult> => {
        const password = String(values.password);
        const problem = passwordProblem(password);
        if (problem) return { kind: 'errors', errors: { password: problem } };
        if (values.again !== password) {
          return {
            kind: 'errors',
            errors: { again: 'The passwords aren’t the same' },
          };
        }
        const sealed = await sealBackup(
          await this.contents(clips && values.clips === true),
          password,
          this.deps.cost,
        );
        const file = await this.writeNew(
          `Offlane Backup ${this.today()}`,
          BACKUP_EXTENSION,
          sealed,
        );
        await this.deps.hidePanel();
        await this.deps.reveal(file);
        return { kind: 'done', hide: true };
      },
    );
  }

  /** Export Snippets: every snippet as plain JSON, as Import Snippets
   *  reads it. Not sealed, which the command's name can't say: so it asks
   *  nothing, and the file is the person's to look after. */
  async exportSnippets(): Promise<RunResult> {
    const snippets = await this.deps.snippets.all();
    if (snippets.length === 0) throw new Error('There are no snippets yet');
    const plain = snippets.map(({ name, text, keyword }) => ({
      name,
      text,
      ...(keyword && { keyword }),
    }));
    const file = await this.writeNew(
      `Snippets ${this.today()}`,
      'json',
      `${JSON.stringify(plain, null, 2)}\n`,
    );
    await this.deps.hidePanel();
    await this.deps.reveal(file);
    return { kind: 'done', hide: true };
  }

  /** Writes a file in the save folder, never over another: one made before
   *  is kept, and this one is numbered. Only the person may read it. */
  private async writeNew(
    base: string,
    extension: string,
    data: Buffer | string,
  ): Promise<string> {
    const folder = this.deps.saveFolder();
    for (let copy = 1; ; copy += 1) {
      const name = `${base}${copy > 1 ? ` ${copy}` : ''}.${extension}`;
      const file = path.join(folder, name);
      try {
        const handle = await openFile(file, 'wx', 0o600);
        try {
          await handle.writeFile(data);
        } catch (error) {
          // Half a backup is none: nothing is left of it.
          await rm(file, { force: true }).catch(() => undefined);
          throw error;
        } finally {
          await handle.close();
        }
        return file;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'EEXIST' || copy >= 100) {
          throw new Error('The backup couldn’t be saved', { cause: error });
        }
      }
    }
  }

  // ---- Import

  /** Import Backup: a file the person chooses, then its password. */
  async importFile(): Promise<RunResult> {
    const file = await this.deps.chooseImport();
    if (!file) return { kind: 'done', hide: false };
    return this.askPassword(await readBackupFile(file));
  }

  /** Asks for a backup's password, and opens it with that. */
  private askPassword(bytes: Buffer): RunResult {
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Open Backup',
        submit: 'Open',
        fields: [
          {
            id: 'password',
            kind: 'text',
            secret: true,
            label: 'Password',
            value: '',
            required: true,
            hint: 'The one the backup was made with.',
          },
        ],
      },
      async (values): Promise<FormResult> => {
        const opened = await openBackup(bytes, String(values.password));
        if (!opened.ok) {
          // A wrong password can be typed again; anything else can't be
          // put right here.
          if (opened.problem === 'password') {
            return {
              kind: 'errors',
              errors: { password: BACKUP_PROBLEMS.password },
            };
          }
          throw new Error(BACKUP_PROBLEMS[opened.problem]);
        }
        return this.choose(this.checked(opened.value));
      },
    );
  }

  /** What an opened file held, checked; throws if it isn't a backup's. */
  private checked(value: unknown): BackupContents {
    const contents = readBackup(value);
    if (!contents) throw new Error(BACKUP_PROBLEMS.damaged);
    return contents;
  }

  /** The app's settings a backup has that there are here, by name. */
  private appSettingsIn(contents: BackupContents): Record<string, unknown> {
    const known = this.deps.appSettings?.defaults() ?? {};
    return Object.fromEntries(
      Object.entries(contents.settings).filter(([name]) =>
        Object.hasOwn(known, name),
      ),
    );
  }

  /**
   * Says what is in a backup, part by part, each to be restored or left,
   * and asks what to do where something is here already, if anything is.
   * Nothing is changed until that is answered.
   */
  async choose(contents: BackupContents): Promise<RunResult> {
    const { store, clips } = this.deps;
    const theirs = readLauncherData({ ...contents.launcher, v: 1 });
    const here = store.snapshot();
    const settings =
      Object.keys(theirs.settings).length +
      Object.keys(this.appSettingsIn(contents)).length;
    const parts = backupParts(theirs, contents, settings).filter(
      // Copies come back only into a history that is on, and on disk.
      ({ part }) => part !== 'clips' || clips.backedUp(),
    );
    if (parts.length === 0) throw new Error('That backup is empty');
    const mine = await this.deps.snippets.all();
    const clashing =
      quicklinkClashes(here.quicklinks, theirs.quicklinks) +
      bindingClashes(here.bindings, theirs.bindings) +
      snippetClashes(
        mine.map(({ id = '', name, keyword, text }) => ({
          id,
          name,
          keyword: keyword ?? null,
          text: () => text,
        })),
        contents.snippets,
      );
    const when =
      contents.made > 0
        ? new Date(contents.made).toLocaleString(this.deps.locale(), {
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : null;
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: when ? `Backup of ${when}` : 'Backup',
        submit: 'Restore',
        fields: [
          ...parts.map(({ part, label, count }): FormField => ({
            id: part,
            kind: 'checkbox',
            label,
            value: true,
            ...(count !== undefined && {
              hint: `${count.toLocaleString('en-GB')} in this backup`,
            }),
          })),
          {
            id: 'clash',
            kind: 'dropdown',
            label: 'If One Is Already Here',
            value: 'keep',
            hint:
              clashing === 0
                ? 'Nothing in this backup clashes with what you have.'
                : clashing === 1
                  ? '1 quicklink, snippet, alias or hotkey here differs from the backup’s.'
                  : `${clashing.toLocaleString('en-GB')} quicklinks, snippets, aliases or hotkeys here differ from the backup’s.`,
            options: [
              { value: 'keep', label: 'Keep What Is Here' },
              { value: 'replace', label: 'Use the Backup’s' },
            ],
          },
        ],
      },
      async (values): Promise<FormResult> => {
        const choice = values.clash;
        if (!isRestoreChoice(choice)) {
          return { kind: 'errors', errors: { clash: 'Choose one' } };
        }
        const chosen = new Set(
          parts.flatMap(({ part }) => (values[part] === true ? [part] : [])),
        );
        if (chosen.size === 0) {
          return {
            kind: 'errors',
            errors: { [parts[0].part]: 'Choose something to restore' },
          };
        }
        const lines = await this.restore(contents, chosen, choice);
        return this.deps.views.push({
          type: 'detail',
          title: 'Backup Restored',
          markdown: lines.map((line) => `- ${line}`).join('\n'),
        });
      },
    );
  }

  /**
   * Restores the chosen parts of a backup; what was done, in lines to show.
   * launcher.json first, as a snippet's keyword and a hotkey are checked
   * against the aliases and hotkeys there are by then.
   */
  async restore(
    contents: BackupContents,
    parts: ReadonlySet<BackupPart>,
    choice: RestoreChoice,
  ): Promise<string[]> {
    const { store } = this.deps;
    const lines: string[] = [];
    const count = (n: number) => n.toLocaleString('en-GB');
    const theirs = readLauncherData({ ...contents.launcher, v: 1 });
    const here = store.snapshot();
    const merged = mergeLauncher(here, theirs, choice, parts);
    // A walkthrough finished where the backup was made isn't shown again.
    const progress = parts.has('settings') && theirs.walkthrough.done;
    store.restore(
      {
        ...merged,
        ...(progress && {
          hints: theirs.hints,
          walkthrough: theirs.walkthrough,
        }),
      },
      progress,
    );
    const after = store.snapshot();
    if (parts.has('quicklinks')) {
      lines.push(`Quicklinks: ${count(after.quicklinks.length)} now`);
    }
    if (parts.has('bindings')) {
      lines.push(
        `Aliases and hotkeys: ${count(Object.keys(after.bindings).length)} now`,
      );
    }
    if (parts.has('pins')) lines.push('Pinned and hidden items: restored');
    if (parts.has('learning')) {
      lines.push('Ranking and calculator history: restored');
    }
    if (parts.has('snippets')) {
      const plan = await this.deps.snippets.restore(contents.snippets, choice);
      const said = [
        `${count(plan.add.length)} added`,
        ...(plan.remove.length > 0
          ? [`${count(plan.remove.length)} replaced`]
          : []),
        ...(plan.same > 0 ? [`${count(plan.same)} already here`] : []),
        ...(plan.kept > 0 ? [`${count(plan.kept)} kept as they are here`] : []),
        ...(plan.leftOut > 0
          ? [`${count(plan.leftOut)} left out, as there is no room`]
          : []),
      ];
      lines.push(`Snippets: ${said.join(', ')}`);
    }
    if (parts.has('recipes') && this.deps.recipes) {
      const plan = await this.deps.recipes.restore(contents.recipes, choice);
      const said = [
        `${count(plan.added)} added`,
        ...(plan.replaced > 0 ? [`${count(plan.replaced)} replaced`] : []),
        ...(plan.same > 0 ? [`${count(plan.same)} already here`] : []),
        ...(plan.kept > 0 ? [`${count(plan.kept)} kept as they are here`] : []),
        ...(plan.leftOut > 0
          ? [`${count(plan.leftOut)} left out, as there is no room`]
          : []),
        ...(plan.refused > 0
          ? [`${count(plan.refused)} left out, as they no longer fit`]
          : []),
      ];
      lines.push(`Recipes: ${said.join(', ')}`);
    }
    if (parts.has('projects') && this.deps.projects) {
      const plan = await this.deps.projects.restore(
        contents.projects ?? [],
        choice,
      );
      const said = [
        `${count(plan.added)} added`,
        ...(plan.replaced > 0 ? [`${count(plan.replaced)} replaced`] : []),
        ...(plan.same > 0 ? [`${count(plan.same)} already here`] : []),
        ...(plan.kept > 0 ? [`${count(plan.kept)} kept as they are here`] : []),
        ...(plan.leftOut > 0
          ? [`${count(plan.leftOut)} left out, as there is no room`]
          : []),
        ...(plan.refused > 0
          ? [`${count(plan.refused)} left out, as they couldn’t be read`]
          : []),
      ];
      lines.push(`Projects: ${said.join(', ')}`);
    }
    if (parts.has('settings')) {
      let refused = 0;
      const launcher = settingsToRestore(
        new Set(store.changedSettings()),
        theirs.settings,
        choice,
        NEVER_LAUNCHER,
      );
      for (const [name, value] of Object.entries(launcher)) {
        // Each alone: one this Mac can't have doesn't stop the rest.
        await this.deps.setLauncherSetting(name, value).catch(() => {
          refused += 1;
        });
      }
      const app = this.deps.appSettings;
      if (app) {
        const now = app.get();
        const defaults = app.defaults();
        const changed = new Set(
          Object.keys(now).filter(
            (name) =>
              JSON.stringify(now[name]) !== JSON.stringify(defaults[name]),
          ),
        );
        const wanted = settingsToRestore(
          changed,
          this.appSettingsIn(contents),
          choice,
          NEVER_APP,
        );
        for (const [name, value] of Object.entries(wanted)) {
          try {
            app.set(name, value);
          } catch {
            refused += 1;
          }
        }
      }
      lines.push(
        refused === 0
          ? 'Settings: restored'
          : `Settings: restored, but for ${count(refused)} this Mac can’t have`,
      );
    }
    if (parts.has('clips') && this.deps.clips.backedUp()) {
      const added = await this.deps.clips.restore(contents.clips);
      lines.push(`Clipboard history: ${count(added)} added`);
    }
    this.deps.restored();
    return lines;
  }

  // ---- Automatic backups

  private get stateFile(): string {
    return path.join(this.deps.dir, STATE_FILE);
  }

  /** How often, and with what password, as kept; off if nothing sound is. */
  private async state(): Promise<Automatic> {
    // One that can't be read is set aside, and they are off.
    const opened = await openKept(this.stateFile);
    if (opened.state === 'held') this.held = true;
    if (opened.state !== 'read') return OFF;
    try {
      const read = opened.value as Record<string, unknown>;
      const { every, password, last } = read;
      if (!isBackupEvery(every) || every === 'off') return OFF;
      if (typeof password !== 'string' || !password) return OFF;
      return {
        every,
        password,
        last:
          typeof last === 'number' && Number.isSafeInteger(last) && last >= 0
            ? last
            : null,
      };
    } catch {
      return OFF;
    }
  }

  private keepState(state: Automatic): Promise<void> {
    const write = this.writing.then(() => this.writeState(state));
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    return write;
  }

  /** Resolves once how often they are made is written, as the core quits. A
   *  backup being made isn't waited for: it is made anew next time. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  private async writeState(state: Automatic): Promise<void> {
    if (this.held) return;
    if (state.every === 'off') {
      // Off, nothing of the password is left, wrapped or not: a copy set
      // aside as it couldn't be read goes too.
      await rm(this.stateFile, { force: true });
      const names = await readdir(this.deps.dir).catch(() => []);
      for (const name of names) {
        if (isAsideOf(name, STATE_FILE)) {
          await rm(path.join(this.deps.dir, name), { force: true });
        }
      }
      return;
    }
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, this.stateFile);
  }

  /** The automatic backups there are, the latest first. */
  private async files(): Promise<{ name: string; at: number; size: number }[]> {
    const names = await readdir(this.deps.dir).catch(() => []);
    const found = [];
    for (const name of listBackups(names)) {
      const info = await stat(path.join(this.deps.dir, name)).catch(() => null);
      if (info?.isFile()) {
        found.push({ name, at: autoBackupTime(name) ?? 0, size: info.size });
      }
    }
    return found;
  }

  /** How often they are made: for the menu, and tests. */
  async every(): Promise<BackupEvery> {
    return (await this.state()).every;
  }

  /** Automatic Backups: how often, and the password they are sealed with. */
  async automaticForm(): Promise<RunResult> {
    const state = await this.state();
    const made = (await this.files()).length;
    const on = state.every !== 'off';
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Automatic Backups',
        submit: 'Save',
        fields: [
          {
            id: 'every',
            kind: 'dropdown',
            label: 'Back Up',
            value: state.every,
            options: (['off', 'daily', 'weekly'] as const).map((value) => ({
              value,
              label: EVERY_LABELS[value],
            })),
            hint: 'The last 5 are kept, and Restore Backup lists them. Clipboard history isn’t in them: it would outlast the time it is kept for.',
          },
          {
            id: 'password',
            kind: 'text',
            secret: true,
            label: 'Password',
            value: '',
            hint: on
              ? 'Leave empty to keep the one you chose. Backups made before a change keep the old one.'
              : 'Each backup is sealed with it. Offlane keeps it, protected by your Keychain, to make them.',
          },
          ...(made > 0
            ? [
                {
                  id: 'delete',
                  kind: 'checkbox',
                  label: 'Delete the Backups Made So Far',
                  value: false,
                  hint: `${made} ${made === 1 ? 'is' : 'are'} kept.`,
                } satisfies FormField,
              ]
            : []),
        ],
      },
      async (values): Promise<FormResult> => {
        const every = values.every;
        if (!isBackupEvery(every)) {
          return { kind: 'errors', errors: { every: 'Choose one' } };
        }
        if (this.held) {
          return { kind: 'errors', errors: { every: HELD_CHANGE } };
        }
        const password = String(values.password);
        if (every !== 'off' && (password || !state.password)) {
          const problem = passwordProblem(password);
          if (problem) {
            return { kind: 'errors', errors: { password: problem } };
          }
        }
        if (values.delete === true) await this.deleteBackups();
        await this.keepState(
          every === 'off'
            ? OFF
            : {
                every,
                password: password
                  ? (await this.deps.sealer.encrypt(password)).toString(
                      'base64',
                    )
                  : state.password,
                // Deleted, the next is made at once: there is none.
                last: values.delete === true ? null : state.last,
              },
        );
        await this.keepJob();
        return {
          kind: 'done',
          hide: false,
          pop: true,
          toast:
            every === 'off'
              ? 'Automatic backups are off'
              : `Backing up ${EVERY_LABELS[every].toLowerCase()}`,
        };
      },
    );
  }

  /** Deletes every automatic backup; the folder's other file stays. */
  private async deleteBackups(): Promise<void> {
    for (const { name } of await this.files()) {
      await rm(path.join(this.deps.dir, name), { force: true });
    }
  }

  /**
   * Keeps one job on the scheduler for the next backup while they are on,
   * and none while they are off: at start, and whenever how often changes.
   * One that is there stays, so starting the app often puts nothing off.
   */
  async keepJob(): Promise<void> {
    const { scheduler } = this.deps;
    const state = await this.state();
    const jobs = scheduler.list().filter(({ kind }) => kind === BACKUP_JOB);
    const at = nextBackupAt(state.every, state.last, this.now());
    // Its time may have changed with how often: it is set anew.
    for (const job of jobs) {
      if (at === null || job.at !== at || job !== jobs[0]) {
        scheduler.cancel(job.id);
      }
    }
    if (at !== null && jobs[0]?.at !== at) scheduler.schedule(BACKUP_JOB, at);
  }

  /** The job came due: a backup is made, and the next one put on the
   *  scheduler, whether or not this one could be made. */
  due(): Promise<void> {
    this.making ??= this.make()
      .then(
        () => this.keepJob(),
        (error: unknown) => {
          // Never the error itself: it may name a file.
          console.error(
            '[launcher] The automatic backup couldn’t be made:',
            (error as NodeJS.ErrnoException).code ?? 'error',
          );
          // Said once, however often it fails before the app is restarted.
          if (!this.toldFailed) {
            this.toldFailed = true;
            this.deps.tell(
              'Automatic Backup Failed',
              'Offlane couldn’t make a backup. It will try again each hour.',
            );
          }
          // In an hour, not a minute: a full disk isn't hammered.
          this.deps.scheduler.schedule(BACKUP_JOB, this.now() + RETRY);
        },
      )
      .catch(() => undefined)
      .finally(() => {
        this.making = null;
      });
    return this.making;
  }

  private async make(): Promise<void> {
    const state = await this.state();
    if (state.every === 'off' || !state.password) return;
    const password = await this.deps.sealer.decrypt(
      Buffer.from(state.password, 'base64'),
    );
    // Never the copies: a backup would keep them past the time they are
    // kept for, and past their being cleared.
    const sealed = await sealBackup(
      await this.contents(false),
      password,
      this.deps.cost,
    );
    const now = this.now();
    const file = path.join(this.deps.dir, autoBackupName(now));
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    // Whole or not at all: half a backup isn't taken for one.
    await writeFile(`${file}.tmp`, sealed, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    // Tried again sooner, a failed one has no time of its own.
    await this.keepState({ ...(await this.state()), last: now });
    this.toldFailed = false;
    const names = await readdir(this.deps.dir);
    for (const name of backupsToPrune(names)) {
      await rm(path.join(this.deps.dir, name), { force: true });
    }
  }

  /** Restore Backup: the automatic backups, to open one of. */
  async restoreView(): Promise<RunResult> {
    const files = await this.files();
    if (files.length === 0) {
      throw new Error('There are no automatic backups yet');
    }
    const state = await this.state();
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Restore Backup',
        submit: 'Open',
        fields: [
          {
            id: 'backup',
            kind: 'dropdown',
            label: 'Backup',
            value: files[0].name,
            options: files.map(({ name, at, size }) => ({
              value: name,
              label: new Date(at).toLocaleString(this.deps.locale(), {
                dateStyle: 'medium',
                timeStyle: 'short',
              }),
              note: writeBytes(size),
            })),
            hint: 'Another backup file is opened with Import Backup.',
          },
        ],
      },
      async (values): Promise<FormResult> => {
        // One of those offered, so never a path of the page's making.
        const name = String(values.backup);
        if (autoBackupTime(name) === null) {
          return { kind: 'errors', errors: { backup: 'Choose one' } };
        }
        const bytes = await readBackupFile(path.join(this.deps.dir, name));
        // The password kept opens those made with it; one made with a
        // password since changed is asked for.
        const password = state.password
          ? await this.deps.sealer
              .decrypt(Buffer.from(state.password, 'base64'))
              .catch(() => null)
          : null;
        if (password !== null) {
          const opened = await openBackup(bytes, password);
          if (opened.ok) return this.choose(this.checked(opened.value));
          if (opened.problem !== 'password') {
            throw new Error(BACKUP_PROBLEMS[opened.problem]);
          }
        }
        return this.askPassword(bytes);
      },
    );
  }

  /** The launcher was reset: the backups, their password and their job go
   *  with everything else it kept. */
  async reset(): Promise<void> {
    await this.making?.catch(() => undefined);
    await this.written();
    await rm(this.deps.dir, { recursive: true, force: true });
    await this.keepJob();
  }
}

/** Reads a backup file: a regular file of at most MAX_BACKUP_BYTES, read
 *  through one handle, so what is measured is what is read. */
async function readBackupFile(file: string): Promise<Buffer> {
  const tooBig = 'That file is too big to be an Offlane backup';
  // Without waiting: a named pipe chosen can't hold the launcher up.
  const handle = await openFile(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    throw new Error('That file couldn’t be read', { cause: error });
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('That isn’t a file');
    if (info.size > MAX_BACKUP_BYTES) throw new Error(tooBig);
    const buffer = Buffer.alloc(info.size);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}
