// SPDX-License-Identifier: GPL-3.0-or-later
// Installs an app from a disk image, when the person has turned that on in
// Settings › Launcher: as a .dmg's volume mounts with one app in it, a
// notification offers to copy the app to Applications. Its button copies
// it there, asking first, in that notification, where it replaces an older
// copy, which is quit; then the image is ejected and moved to the Trash.
// Images with a licence agreement, installer packages and volumes with
// several apps are left to the system. Which are offered, and what is said,
// is decided in shared/launcher/diskImages.ts. The one owner of the watch on
// /Volumes and of the offers made. No Electron import, so unit tests can
// load it; the programs it runs are macOS's own, passed in.
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type AttachedImage,
  appNameOf,
  type BundleFacts,
  type InstallPlan,
  installedText,
  isAppName,
  isDiskImageFile,
  offerText,
  pickVolumeApp,
  planInstall,
  readAttachedImages,
  readBundleFacts,
  readHasLicence,
  REFUSAL_TEXT,
  samePlan,
  type VolumeEntry,
} from '../../../shared/launcher/diskImages';
import { parsePlist } from '../../../shared/launcher/plist';
import type { LauncherNative } from '../../native/launcher';
import type { NoteWindow } from '../notify';

/** How long a change in /Volumes is let settle before the images are
 *  looked at: a volume is listed before hdiutil and its files are ready. */
export const VOLUMES_SETTLE_MS = 1500;

/** How often an app asked to quit is looked at again, and for how long,
 *  before it is left as it is and not replaced. */
const QUIT_POLL_MS = 250;
export const QUIT_WAIT_MS = 15_000;

/** What the feature needs of macOS: the programs and folders it uses. */
export interface DiskImageSystem {
  /** Calls `changed` whenever /Volumes changes; what it gives back stops
   *  that. */
  watchVolumes: (changed: () => void) => () => void;
  /** The disk images attached now. */
  attached: () => Promise<AttachedImage[]>;
  /** Whether an image has a licence agreement; null if it can't be told. */
  hasLicence: (image: string) => Promise<boolean | null>;
  /** The entries at the top of a volume. */
  listVolume: (mount: string) => Promise<VolumeEntry[]>;
  /** An Info.plist's top-level keys. */
  readPlist: (file: string) => Promise<unknown>;
  /** Whether something is at a path, without following a link. */
  exists: (file: string) => Promise<boolean>;
  /** Copies an app bundle whole, with its signature and attributes. */
  copy: (from: string, to: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  remove: (file: string) => Promise<void>;
  /** Ejects a volume. */
  detach: (mount: string) => Promise<void>;
}

export interface DiskImageDeps {
  system: DiskImageSystem;
  /** Whether the person has turned it on. */
  on: () => boolean;
  /** The tests' hidden mode: nothing is watched, offered or installed. */
  hidden: boolean;
  /** Where apps are installed: /Applications. */
  applications: string;
  /** Offlane's own bundle id: it updates itself, and is never replaced. */
  ownBundleId: string;
  /** The apps that run, to quit the copy being replaced. */
  native: () => Pick<LauncherNative, 'runningApps' | 'quitApp'> | null;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** A notification with buttons. */
  offer: (options: {
    title: string;
    body: string;
    buttons: readonly string[];
  }) => NoteWindow;
  /** A notification; clicked, it shows `file` in Finder. */
  tell: (title: string, body: string, file?: string) => void;
  /** Runs `fn` after `ms`; what it gives back stops the wait. */
  later?: (fn: () => void, ms: number) => () => void;
  /** Waits; the clock's, unless a test passes its own. */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** An offer shown, until it is pressed, it is turned off or its volume
 *  goes. */
interface Offer {
  image: string;
  mount: string;
  app: string;
  plan: Exclude<InstallPlan, { kind: 'refused' }>;
  note: NoteWindow;
}

/** What an offer would do now, looked at afresh. */
type Look =
  | {
      app: string;
      found: BundleFacts;
      plan: Exclude<InstallPlan, { kind: 'refused' }>;
    }
  | { app: string; refused: string }
  | null;

export class DiskImageInstaller {
  /** Stops the watch on /Volumes, while there is one. */
  private unwatch: (() => void) | null = null;
  /** Stops the wait for /Volumes to settle. */
  private settling: (() => void) | null = null;
  /** The volumes of disk images already seen, by mount point: each is
   *  looked at once, as it mounts, and those there before it was turned
   *  on are never offered. */
  private readonly seen = new Set<string>();
  /** The offers shown, by mount point. One collected as garbage can't be
   *  clicked, so each is held here. */
  private readonly offers = new Map<string, Offer>();
  /** The volumes whose app is being installed now. */
  private readonly installing = new Set<string>();
  /** Counts each start and stop: what was looked at for an earlier one is
   *  dropped. */
  private round = 0;
  /** A look at the images is under way, and another is wanted after it. */
  private looking: Promise<void> | null = null;
  private again = false;

  constructor(private readonly deps: DiskImageDeps) {}

  /** Starts or stops watching as the setting now says. Turned off, nothing
   *  is left: no watch, and no offer that would still install. */
  sync(): void {
    const wanted = this.deps.on() && !this.deps.hidden;
    if (wanted && !this.unwatch) this.start();
    else if (!wanted && this.unwatch) this.stop();
  }

  /** The core is ending, or it was turned off: nothing is watched or
   *  offered from here on. An install under way finishes. */
  stop(): void {
    this.round += 1;
    this.unwatch?.();
    this.unwatch = null;
    this.settling?.();
    this.settling = null;
    this.seen.clear();
    this.offers.clear();
    this.again = false;
  }

  private start(): void {
    const round = ++this.round;
    try {
      this.unwatch = this.deps.system.watchVolumes(() => this.changed());
    } catch (error) {
      console.warn('[launcher] Volumes can’t be watched:', error);
      this.unwatch = () => {};
    }
    // What is mounted already was opened before this was on: it is noted,
    // and never offered.
    this.deps.system
      .attached()
      .then((images) => {
        if (round !== this.round) return;
        for (const { mounts } of images) {
          for (const mount of mounts) this.seen.add(mount);
        }
      })
      .catch((error) =>
        console.warn('[launcher] Disk images couldn’t be listed:', error),
      );
  }

  /** /Volumes changed: looked at once it settles. */
  private changed(): void {
    if (!this.unwatch) return;
    const later = this.deps.later ?? wait;
    this.settling?.();
    this.settling = later(() => {
      this.settling = null;
      this.lookNow();
    }, VOLUMES_SETTLE_MS);
  }

  /** Looks at the images attached, one look at a time. */
  private lookNow(): void {
    if (this.looking) {
      this.again = true;
      return;
    }
    const round = this.round;
    this.looking = this.lookAtImages(round)
      .catch((error) =>
        console.warn('[launcher] Disk images couldn’t be looked at:', error),
      )
      .finally(() => {
        this.looking = null;
        if (this.again && round === this.round) {
          this.again = false;
          this.lookNow();
        }
      });
  }

  /** Waits for any look under way; for tests. */
  async settled(): Promise<void> {
    while (this.looking) await this.looking;
  }

  private async lookAtImages(round: number): Promise<void> {
    const images = await this.deps.system.attached();
    if (round !== this.round) return;
    const mounted = new Set(images.flatMap(({ mounts }) => mounts));
    // Volumes that went are forgotten, and so is what was offered for them.
    // Deleting while going through a set or map is safe.
    for (const mount of this.seen) {
      if (!mounted.has(mount)) this.seen.delete(mount);
    }
    for (const mount of this.offers.keys()) {
      if (!mounted.has(mount)) this.offers.delete(mount);
    }
    for (const { image, mounts } of images) {
      for (const mount of mounts) {
        if (this.seen.has(mount)) continue;
        this.seen.add(mount);
        if (!isDiskImageFile(image)) continue;
        await this.consider(image, mount, round);
        if (round !== this.round) return;
      }
    }
  }

  /** A volume new from a .dmg: its app is offered, if it is one to offer. */
  private async consider(
    image: string,
    mount: string,
    round: number,
  ): Promise<void> {
    try {
      // An image with a licence agreement is the system's, as is one that
      // can't be told about.
      if ((await this.deps.system.hasLicence(image)) !== false) return;
      const look = await this.look(mount);
      if (round !== this.round || !look || 'refused' in look) return;
      this.show({ image, mount, ...look });
    } catch (error) {
      console.warn('[launcher] A disk image couldn’t be looked at:', error);
    }
  }

  /** What installing a volume's app would do now, with its facts; null if
   *  the volume has no one app to offer. */
  private async look(mount: string): Promise<Look> {
    const { system } = this.deps;
    const picked = pickVolumeApp(await system.listVolume(mount));
    if ('refused' in picked) return null;
    const { app } = picked;
    const found = readBundleFacts(
      await system
        .readPlist(infoPlist(path.join(mount, app)))
        .catch(() => null),
    );
    const target = path.join(this.deps.applications, app);
    const installed = (await system.exists(target))
      ? readBundleFacts(
          await system.readPlist(infoPlist(target)).catch(() => null),
        )
      : null;
    const plan = planInstall(found, installed, this.deps.ownBundleId);
    if (plan.kind === 'refused')
      return { app, refused: REFUSAL_TEXT[plan.why] };
    return { app, found, plan };
  }

  /** Shows the offer: its button installs. */
  private show({
    image,
    mount,
    app,
    found,
    plan,
  }: Omit<Offer, 'note'> & { found: BundleFacts }): void {
    const running =
      plan.kind === 'replace' &&
      this.runningPids(path.join(this.deps.applications, app), found).length >
        0;
    const text = offerText(app, found, plan, running);
    const note = this.deps.offer({
      title: text.title,
      body: text.body,
      buttons: [text.button],
    });
    const offer: Offer = { image, mount, app, plan, note };
    this.offers.set(mount, offer);
    const gone = () => {
      if (this.offers.get(mount) === offer) this.offers.delete(mount);
    };
    note.on('action', ({ actionIndex }) => {
      if (actionIndex !== 0) return;
      this.install(offer).catch((error) =>
        console.error('[launcher] An app couldn’t be installed:', error),
      );
    });
    // Only its button installs. Closed, it is still held: it can be pressed
    // in Notification Center until its volume goes.
    note.on('failed', (_event, error) => {
      gone();
      console.warn('[launcher] An install couldn’t be offered:', error);
    });
    note.show();
  }

  /** The pids of the installed copy, where it runs. */
  private runningPids(target: string, found: BundleFacts): number[] {
    let running: unknown = [];
    try {
      running = this.deps.native()?.runningApps?.() ?? [];
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
    }
    if (!Array.isArray(running)) return [];
    return running.flatMap((one: unknown) => {
      if (!one || typeof one !== 'object') return [];
      const { pid, bundleId, path: where } = one as Record<string, unknown>;
      if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return [];
      const same =
        where === target ||
        (typeof where === 'string' && where.startsWith(`${target}/`)) ||
        (bundleId === found.bundleId &&
          typeof where === 'string' &&
          where.startsWith(`${this.deps.applications}/`));
      return same ? [pid as number] : [];
    });
  }

  /**
   * The offer's button was pressed. It is carried out only while this is
   * on, and only as offered: what changed meanwhile is offered again, or
   * said. Nothing is left half done: a copy that fails is removed.
   */
  private async install(offer: Offer): Promise<void> {
    const { mount, image } = offer;
    if (
      !this.deps.on() ||
      this.offers.get(mount) !== offer ||
      this.installing.has(mount)
    ) {
      return;
    }
    this.offers.delete(mount);
    this.installing.add(mount);
    const name = appNameOf(offer.app);
    try {
      const attached = await this.deps.system.attached();
      const still = attached.some(
        (one) => one.image === image && one.mounts.includes(mount),
      );
      const look = still ? await this.look(mount) : null;
      if (!look || look.app !== offer.app) {
        this.deps.tell(
          `${name} Wasn’t Installed`,
          still
            ? 'The disk image has changed.'
            : 'The disk image is no longer open.',
        );
        return;
      }
      if ('refused' in look) {
        this.deps.tell(`${name} Wasn’t Installed`, look.refused);
        return;
      }
      if (!samePlan(look.plan, offer.plan)) {
        // It changed since it was offered: asked again, as it is now.
        if (this.unwatch) this.show({ image, mount, ...look });
        return;
      }
      const target = path.join(this.deps.applications, offer.app);
      if (look.plan.kind === 'replace' && !(await this.quit(target, look))) {
        this.deps.tell(
          `${name} Wasn’t Replaced`,
          `${name} hasn’t quit. It may be asking about unsaved changes.`,
        );
        return;
      }
      await this.copyIn(path.join(mount, offer.app), target, look.plan);
      const ejected = await this.deps.system.detach(mount).then(
        () => true,
        (error) => {
          console.warn('[launcher] A disk image couldn’t be ejected:', error);
          return false;
        },
      );
      const trashed =
        ejected &&
        (await this.deps.trash(image).then(
          () => true,
          (error) => {
            console.warn('[launcher] A disk image couldn’t be trashed:', error);
            return false;
          },
        ));
      const said = installedText(offer.app, ejected, trashed);
      this.deps.tell(said.title, said.body, target);
    } catch (error) {
      console.error('[launcher] An app couldn’t be installed:', error);
      this.deps.tell(
        `${name} Wasn’t Installed`,
        'It couldn’t be copied to Applications.',
      );
    } finally {
      this.installing.delete(mount);
    }
  }

  /** Quits the installed copy, if it runs; whether it has gone. */
  private async quit(
    target: string,
    look: { found: BundleFacts },
  ): Promise<boolean> {
    const { now = Date.now, wait: pause = sleep } = this.deps;
    const pids = this.runningPids(target, look.found);
    if (pids.length === 0) return true;
    const native = this.deps.native();
    for (const pid of pids) native?.quitApp?.(pid, false);
    const asked = new Set(pids);
    const until = now() + QUIT_WAIT_MS;
    for (;;) {
      const left = this.runningPids(target, look.found);
      if (!left.some((pid) => asked.has(pid))) return true;
      if (now() >= until) return false;
      await pause(QUIT_POLL_MS);
    }
  }

  /**
   * Copies the app in beside where it goes, under a hidden name, and only
   * then swaps it in: the older copy is moved aside, the new one into its
   * place, and the older one to the Trash. A copy cut short, or a swap that
   * fails, leaves the older one where it was, and no half app.
   */
  private async copyIn(
    from: string,
    target: string,
    plan: Exclude<InstallPlan, { kind: 'refused' }>,
  ): Promise<void> {
    const { system } = this.deps;
    const hidden = (what: string) =>
      path.join(
        path.dirname(target),
        `.${path.basename(target)}.${(this.deps.now ?? Date.now)()}.${what}`,
      );
    const staged = hidden('part');
    const aside = hidden('old');
    try {
      await system.copy(from, staged);
      const there = await system.exists(target);
      // One that appeared since it was looked at is the person's.
      if (there && plan.kind !== 'replace') {
        throw new Error('An app with that name appeared in Applications');
      }
      if (there) await system.rename(target, aside);
      try {
        await system.rename(staged, target);
      } catch (error) {
        if (there) await system.rename(aside, target);
        throw error;
      }
      if (there) {
        await this.deps.trash(aside).catch(async (error) => {
          // Not left hidden beside the new one: it goes for good.
          console.warn('[launcher] An older copy couldn’t be trashed:', error);
          await system.remove(aside);
        });
      }
    } finally {
      if (await system.exists(staged)) {
        await system
          .remove(staged)
          .catch((error) =>
            console.warn('[launcher] A part copy couldn’t be removed:', error),
          );
      }
    }
  }
}

const infoPlist = (bundle: string) =>
  path.join(bundle, 'Contents', 'Info.plist');

const wait = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one of macOS's programs (by absolute path, no shell); its output. */
function run(file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // Nothing is typed to it: an image that wants a password fails at once
    // rather than waiting for one.
    child.stdin?.end();
  });
}

/** The real thing, on this Mac: hdiutil, ditto and /Volumes. */
export function macDiskImageSystem(
  readPlist: (file: string) => Promise<unknown>,
): DiskImageSystem {
  return {
    watchVolumes: (changed) => {
      const watcher = watch('/Volumes', { persistent: false }, () => changed());
      watcher.on('error', (error) =>
        console.warn('[launcher] Volumes can’t be watched:', error),
      );
      return () => watcher.close();
    },
    attached: async () =>
      readAttachedImages(
        parsePlist(await run('/usr/bin/hdiutil', ['info', '-plist'], 10_000)),
      ),
    hasLicence: async (image) =>
      readHasLicence(
        parsePlist(
          await run(
            '/usr/bin/hdiutil',
            ['imageinfo', '-plist', image],
            30_000,
          ).catch(() => null),
        ),
      ),
    listVolume: async (mount) =>
      (await readdir(mount, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        kind: entry.isSymbolicLink()
          ? 'link'
          : entry.isDirectory()
            ? 'folder'
            : 'file',
      })),
    readPlist,
    exists: (file) =>
      lstat(file).then(
        () => true,
        () => false,
      ),
    copy: async (from, to) => {
      if (!isAppName(path.basename(from))) throw new Error('Not an app');
      await run('/usr/bin/ditto', [from, to], 10 * 60_000);
    },
    rename: (from, to) => rename(from, to),
    remove: (file) => rm(file, { recursive: true, force: true }),
    detach: async (mount) => {
      await run('/usr/bin/hdiutil', ['detach', mount], 60_000);
    },
  };
}
