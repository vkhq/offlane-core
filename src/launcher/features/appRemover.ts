// SPDX-License-Identifier: GPL-3.0-or-later
// App Remover: Remove App… on an app's row lists the app and what it left
// in ~/Library, with sizes and a tick for each, and once asked for twice
// quits the app and moves all that is ticked to the Trash. Which apps may
// go, and which entries are an app's, is decided by the rules in
// shared/launcher/leftovers.ts; here the disk is read, the app is quit
// through the launcher's native part and things are moved to the Trash,
// all passed in. Paths never come from the page: the form names each by a
// field of its own, and the paths stay here. No Electron import.
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { Confirm } from '../../../shared/launcher/confirm';
import {
  LIBRARY_PLACES,
  type Leftover,
  type LibraryPlace,
  leftoverLabel,
  leftoverSize,
  leftoversOf,
  type OtherApps,
  type RemovableApp,
  removedText,
  removeQuestion,
  removeRefusal,
  tickedAtFirst,
} from '../../../shared/launcher/leftovers';
import type { RunResult } from '../../../shared/launcher/types';
import type {
  FormField,
  FormResult,
  FormValues,
} from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';
import type { Effects } from '../effects';
import type { Views } from '../views';
import type { AppControl } from './appControl';

/** Most entries counted for one thing's size: past this it is said to be
 *  at least what was counted, so a huge cache never holds the list up. */
const MOST_COUNTED = 20_000;

/** Most leftovers listed: more than this is no app's. */
const MOST_LISTED = 200;

/** How often an app asked to quit is looked at again, and for how long,
 *  before nothing is moved: one asking about unsaved changes may never
 *  quit. */
const QUIT_POLL_MS = 200;
const QUIT_WAIT_MS = 15_000;

/** The form's field for the app itself. */
const APP_FIELD = 'app';

export interface AppRemoverDeps {
  /** The person's home folder: ~/Library and ~/Applications are in it. */
  home: string;
  /** Says whether the app runs. */
  appControl: Pick<AppControl, 'state'>;
  /** The launcher's native part, which quits an app; null where it didn't
   *  load, and then no app is removed, as one that runs can't be told. */
  native: () => Pick<LauncherNative, 'runningApps' | 'quitApp'> | null;
  /** Every app installed, this one too: nothing of another's is taken. */
  installed: () => readonly RemovableApp[];
  /** Offlane's own: never removed, and nothing named for it taken. */
  own: { bundleId: string; name: string };
  views: Pick<Views, 'pushForm'>;
  fx: Pick<Effects, 'add'>;
  /** Moves a file or folder to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Says how it went, once the panel has gone. */
  tell: (title: string, body: string) => void;
  /** Waits; the clock's, unless a test passes its own. */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** One thing the form lists, with where it is, kept here. */
interface Listed {
  field: string;
  path: string;
  bytes: number;
  whole: boolean;
}

/** An open form: the app and what it left, by field. */
interface Removal {
  app: RemovableApp;
  leftovers: Listed[];
}

export class AppRemover {
  /** The second ↵ the Trash needs, for the same app and the same ticks. */
  private readonly confirm: Confirm;
  /** The apps being removed now, by bundle id. */
  private readonly removing = new Set<string>();

  constructor(private readonly deps: AppRemoverDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Whether an app can be removed here: never where macOS can't be asked
   *  whether it runs. */
  offers(app: RemovableApp): boolean {
    return this.refusal(app) === null;
  }

  private refusal(app: RemovableApp): string | null {
    const native = this.deps.native();
    if (!native?.runningApps || !native.quitApp) {
      return 'That can’t be done on this Mac';
    }
    return removeRefusal(app, this.deps.home, this.deps.own);
  }

  /** The form Remove App… opens: the app and what it left, each with its
   *  size and a tick. It throws, saying why, for an app that can't go. */
  async form(app: RemovableApp): Promise<RunResult> {
    const refused = this.refusal(app);
    if (refused) throw new Error(refused);
    const bundle = await measure(app.path);
    if (!bundle) throw new Error(`${app.name} isn’t there any more`);
    const found = (await this.leftovers(app)).slice(0, MOST_LISTED);
    const removal: Removal = { app, leftovers: [] };
    const fields: FormField[] = [
      {
        id: APP_FIELD,
        kind: 'checkbox',
        label: app.name,
        value: true,
        hint: `The app, ${sizeOf(bundle)}`,
      },
    ];
    for (const [index, leftover] of found.entries()) {
      const where = this.pathOf(leftover);
      const size = await measure(where);
      if (!size) continue;
      const field = `left-${index}`;
      removal.leftovers.push({ field, path: where, ...size });
      fields.push({
        id: field,
        kind: 'checkbox',
        label: leftoverLabel(leftover),
        value: tickedAtFirst(leftover),
        hint: leftover.shared
          ? `${sizeOf(size)}. Another app may use it too.`
          : sizeOf(size),
      });
    }
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: `Remove ${app.name}`,
        submit: 'Move to Trash',
        fields,
      },
      (values) => this.submit(removal, values),
    );
  }

  /** What the app left: each place in ~/Library is read, and one that
   *  isn't there has nothing in it. */
  private async leftovers(app: RemovableApp): Promise<Leftover[]> {
    const listing = new Map<LibraryPlace, string[]>();
    for (const place of LIBRARY_PLACES) {
      const names = await readdir(path.join(this.library(), place)).catch(
        () => [],
      );
      listing.set(place, names);
    }
    const installed = this.deps.installed();
    const others: OtherApps = {
      // Offlane's own are never another's to take.
      bundleIds: [
        ...installed.map(({ bundleId }) => bundleId),
        this.deps.own.bundleId,
      ],
      names: [
        ...installed
          .filter(({ bundleId }) => bundleId !== app.bundleId)
          .flatMap(({ name, altNames = [] }) => [name, ...altNames]),
        this.deps.own.name,
      ],
    };
    return leftoversOf(listing, app, others);
  }

  private library(): string {
    return path.join(this.deps.home, 'Library');
  }

  private pathOf({ place, name }: Leftover): string {
    return path.join(this.library(), place, name);
  }

  /**
   * Takes the form: the first time it says what would go and asks for ↵
   * again; the second, for the same ticks, it hides the panel and goes
   * ahead, saying how it went once done. The app itself always goes.
   */
  private async submit(
    removal: Removal,
    values: FormValues,
  ): Promise<FormResult> {
    const { app } = removal;
    if (values[APP_FIELD] !== true) {
      return {
        kind: 'errors',
        errors: {
          [APP_FIELD]: `${app.name} itself always goes. Press Esc to keep it.`,
        },
      };
    }
    if (this.removing.has(app.bundleId)) {
      return {
        kind: 'errors',
        errors: { [APP_FIELD]: `${app.name} is being removed already.` },
      };
    }
    // Looked at again: the app may have moved since the form opened.
    const refused = this.refusal(app);
    if (refused) throw new Error(refused);
    const picked = removal.leftovers.filter(
      ({ field }) => values[field] === true,
    );
    const asked = [app.bundleId, ...picked.map(({ field }) => field)].join(
      '\n',
    );
    if (!this.confirm.ask(asked)) {
      const bytes = picked.reduce((sum, one) => sum + one.bytes, 0);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: removeQuestion(app.name, picked.length, bytes),
      };
    }
    this.removing.add(app.bundleId);
    this.remove(app, picked)
      .catch((error) => {
        console.error('[launcher] An app couldn’t be removed:', error);
        this.deps.tell(app.name, 'It couldn’t be removed.');
      })
      .finally(() => this.removing.delete(app.bundleId));
    this.deps.fx.add({ kind: 'hide' });
    return { kind: 'done', hide: true };
  }

  /** Quits the app if it runs, then moves it to the Trash, then what was
   *  ticked. Nothing it left is moved unless the app itself went. */
  private async remove(
    app: RemovableApp,
    picked: readonly Listed[],
  ): Promise<void> {
    if (!(await this.quit(app))) {
      this.deps.tell(
        app.name,
        'It hasn’t quit, so nothing was moved to the Trash. It may be asking about unsaved changes.',
      );
      return;
    }
    try {
      await this.deps.trash(app.path);
    } catch {
      this.deps.tell(
        app.name,
        'It couldn’t be moved to the Trash, so what it left was kept.',
      );
      return;
    }
    let moved = 0;
    let left = 0;
    for (const one of picked) {
      // Gone already: there is nothing to move, and nothing to say.
      if ((await lstat(one.path).catch(() => null)) === null) continue;
      try {
        await this.deps.trash(one.path);
        moved += 1;
      } catch {
        left += 1;
      }
    }
    this.deps.tell(`${app.name} Removed`, removedText(app.name, moved, left));
  }

  /** Asks the app to quit, as ⌘Q does, and waits for every copy of it to
   *  go. Whether it isn't running now. */
  private async quit(app: RemovableApp): Promise<boolean> {
    const { now = Date.now, wait = sleep } = this.deps;
    const first = this.deps.appControl.state(app);
    if (!first.running) return true;
    const native = this.deps.native();
    for (const pid of first.pids) native?.quitApp?.(pid, false);
    const until = now() + QUIT_WAIT_MS;
    while (this.deps.appControl.state(app).running) {
      if (now() >= until) return false;
      await wait(QUIT_POLL_MS);
    }
    return true;
  }
}

/** A size as the list says it. */
const sizeOf = ({ bytes, whole }: { bytes: number; whole: boolean }) =>
  leftoverSize(bytes, whole);

/**
 * How much a file or folder takes, without following links: a link is
 * counted as itself, never what it points to. Null if it isn't there.
 * Past `most` entries it stops, and says the size isn't whole.
 */
export async function measure(
  where: string,
  most = MOST_COUNTED,
): Promise<{ bytes: number; whole: boolean } | null> {
  const top = await lstat(where).catch(() => null);
  if (!top) return null;
  let bytes = sizeOnDisk(top);
  let counted = 1;
  const folders = top.isDirectory() ? [where] : [];
  while (folders.length > 0) {
    const folder = folders.pop() as string;
    const entries: Dirent[] = await readdir(folder, {
      withFileTypes: true,
    }).catch(() => []);
    for (const entry of entries) {
      if (counted >= most) return { bytes, whole: false };
      counted += 1;
      const full = path.join(folder, entry.name);
      const stats = await lstat(full).catch(() => null);
      if (!stats) continue;
      bytes += sizeOnDisk(stats);
      if (stats.isDirectory()) folders.push(full);
    }
  }
  return { bytes, whole: true };
}

/** What a file takes on disk, as Finder counts it; a folder's own entry
 *  counts nothing. */
const sizeOnDisk = (stats: Stats) => (stats.isDirectory() ? 0 : stats.size);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
