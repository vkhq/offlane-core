// The toolkits as the rest of the app sees them: what is offered for this
// computer, what is installed, and how each install is going, as one
// status per toolkit; and installing, updating and removing them.
//
// No Electron import.
import { EventEmitter } from 'node:events';
import path from 'node:path';

import type {
  ToolkitId,
  ToolkitStatus,
  ToolkitVariantOffer,
} from '../../shared/toolkits';
import {
  type ReleaseOverlay,
  type ToolkitAddition,
  type ToolkitDefinition,
  type ToolkitRelease,
  type ToolkitVariant,
  additionNames,
  buildCatalog,
  rawAddition,
} from './catalog';
import { type FeedSource, fetchFeed } from './feed';
import { ToolkitInstaller } from './installer';
import { published } from './published';
import {
  type InstalledToolkit,
  ToolkitMissingError,
  type ToolkitStore,
} from './store';

export type ToolkitsDeps = {
  store: ToolkitStore;
  /** "<os>-<arch>", as in vendor/. */
  target: string;
  /** The signed feed of newer releases, if the app has one. */
  feed?: FeedSource | null;
  /** Releases besides the pinned ones (./published.ts); for tests. */
  overlays?: ReleaseOverlay[];
  /** Programs that come with a toolkit on some Macs (offlane-raw); for
   *  tests. */
  additions?: readonly ToolkitAddition[];
  /** Why toolkit `id` can't be removed or change variant now, naming the
   *  queued or running jobs that need it; null when none does. */
  inUse?: (id: ToolkitId) => string | null;
};

export class Toolkits extends EventEmitter<{ changed: [ToolkitStatus[]] }> {
  readonly store: ToolkitStore;
  private readonly installer: ToolkitInstaller;
  private catalog: ToolkitDefinition[];
  private feedOverlay: ReleaseOverlay | null = null;
  /** The install under way of each toolkit, with its variant: whoever
   *  asks for the same again is given it rather than an error. */
  private readonly installing = new Map<
    ToolkitId,
    { variant: string; done: Promise<void> }
  >();

  constructor(private readonly deps: ToolkitsDeps) {
    super();
    this.store = deps.store;
    this.installer = new ToolkitInstaller(
      deps.store,
      (id) => !!deps.inUse?.(id),
    );
    this.catalog = this.build();
    this.installer.on('state', () => this.changed());
  }

  private build() {
    // The feed's releases first: they are the newest.
    return buildCatalog(
      [
        ...(this.feedOverlay ? [this.feedOverlay] : []),
        ...(this.deps.overlays ?? [published]),
      ],
      this.additions(),
    );
  }

  private additions() {
    return this.deps.additions ?? [rawAddition];
  }

  /** The release an install of `variant` would come from here, if any. */
  private releaseOf(variant: ToolkitVariant): ToolkitRelease | undefined {
    return variant.targets[this.deps.target]?.[0];
  }

  /**
   * The programs of `release` the installed build lacks, or has an older
   * build of: one given by an archive of its own goes in a folder named for
   * its build, so it is somewhere else once there is a newer one.
   */
  private static behind(
    installed: InstalledToolkit,
    release: ToolkitRelease,
  ): string[] {
    const givenAlone = new Set(
      release.archives.flatMap((archive) => archive.provides ?? []),
    );
    return Object.entries(release.binaries).flatMap(([name, file]) => {
      const has = installed.binaries[name];
      return has === undefined || (has !== file && givenAlone.has(name))
        ? [name]
        : [];
    });
  }

  /**
   * The programs of `release` the installed build is behind by, when that
   * is all that keeps it from being that release: the same variant and
   * version, its other programs where the release has them, and each one
   * behind given by an archive of its own. Null when an update would have
   * to install the release whole, or there is nothing to add.
   */
  private addable(
    installed: InstalledToolkit,
    variant: string,
    release: ToolkitRelease,
  ): string[] | null {
    if (
      installed.source !== 'user' ||
      installed.variant !== variant ||
      installed.version !== release.version
    ) {
      return null;
    }
    const missing = Toolkits.behind(installed, release);
    const givenAlone = new Set(
      release.archives.flatMap((archive) => archive.provides ?? []),
    );
    const same = Object.entries(installed.binaries).every(
      ([name, file]) =>
        missing.includes(name) || release.binaries[name] === file,
    );
    return missing.length > 0 &&
      same &&
      missing.every((name) => givenAlone.has(name))
      ? missing
      : null;
  }

  /** The archives that give `names`, and what they come to in bytes. */
  private static bytesFor(release: ToolkitRelease, names: readonly string[]) {
    return release.archives
      .filter((archive) =>
        archive.provides?.some((name) => names.includes(name)),
      )
      .reduce((sum, archive) => sum + archive.size, 0);
  }

  /**
   * The path of program `name` of toolkit `id`, for a job that needs it.
   * Throws ToolkitMissingError while the toolkit isn't installed, or it is
   * and the build on offer here has the program its build lacks (an
   * update puts it right); else, in words, that this Mac has no build of
   * it.
   */
  program(id: ToolkitId, name: string): string {
    const found = this.store.findBinary(id, name);
    if (found) return found;
    const definition = this.catalog.find((item) => item.id === id);
    const has = (variant: ToolkitVariant) =>
      this.releaseOf(variant)?.binaries[name] !== undefined;
    const installed = this.store.installed(id);
    if (!installed) {
      if (definition?.variants.some(has)) throw new ToolkitMissingError(id);
    } else {
      const variant = definition?.variants.find(
        (one) => one.id === installed.variant,
      );
      if (variant && has(variant)) throw new ToolkitMissingError(id, true);
    }
    // The programs built only for Apple silicon say so.
    if (name === rawAddition.archive.provides?.[0]) {
      throw new Error('Camera’s Preview needs a Mac with Apple silicon.');
    }
    if (id === 'documents') {
      throw new Error('The Documents toolkit needs a Mac with Apple silicon.');
    }
    throw new Error('This isn’t offered for this Mac.');
  }

  /** Tells listeners every toolkit's status. */
  changed() {
    this.emit('changed', this.list());
  }

  isInstalled(id: ToolkitId): boolean {
    return this.store.installed(id) !== null;
  }

  /** Throws ToolkitMissingError for the first of `ids` not installed. */
  assertInstalled(ids: readonly ToolkitId[]) {
    const missing = ids.find((id) => !this.isInstalled(id));
    if (missing) throw new ToolkitMissingError(missing);
  }

  list(): ToolkitStatus[] {
    return this.catalog.map((definition) => this.status(definition));
  }

  private offers(definition: ToolkitDefinition): ToolkitVariantOffer[] {
    return definition.variants.flatMap((variant) => {
      const release = this.releaseOf(variant);
      if (!release) return [];
      const extras = this.additions().flatMap((addition) =>
        addition.toolkit === definition.id &&
        release.archives.includes(addition.archive)
          ? [{ name: addition.name, size: addition.archive.size }]
          : [],
      );
      return [
        {
          id: variant.id,
          name: variant.name,
          note: variant.note,
          version: release.version,
          size: release.archives.reduce((sum, item) => sum + item.size, 0),
          host: release.host,
          ...(variant.license && { license: variant.license }),
          default: variant.default === true,
          ...(extras.length > 0 && { extras }),
        },
      ];
    });
  }

  /** What an update of the installed build would download and add; null
   *  when there is none. A development checkout's vendor/ build never has
   *  one: it is whatever `npm run fetch-binaries` fetched. */
  private update(
    definition: ToolkitDefinition,
    installed: InstalledToolkit | null,
  ): { size: number; adds: string[] } | null {
    if (installed?.source !== 'user') return null;
    const variant = definition.variants.find(
      (one) => one.id === installed.variant,
    );
    const release = variant && this.releaseOf(variant);
    if (!release) return null;
    const additions = this.additions();
    const adds = additionNames(release, additions).filter(
      (name) =>
        !additionNames(
          { ...release, binaries: installed.binaries },
          additions,
        ).includes(name),
    );
    const missing = this.addable(installed, installed.variant, release);
    if (missing) {
      return { size: Toolkits.bytesFor(release, missing), adds };
    }
    // The same version, laid out otherwise, with a program this build
    // is behind by: installed whole again, rather than never offered.
    const lacks = Toolkits.behind(installed, release).length > 0;
    if (release.version === installed.version && !lacks) return null;
    return {
      size: release.archives.reduce((sum, item) => sum + item.size, 0),
      adds,
    };
  }

  private status(definition: ToolkitDefinition): ToolkitStatus {
    const installed = this.store.installed(definition.id);
    const offers = this.offers(definition);
    const offered = definition.variants.flatMap((variant) => {
      const release = this.releaseOf(variant);
      return release ? [release] : [];
    });
    // LibRaw is named among the contents where it comes with the toolkit.
    const added = [
      ...new Set(
        offered.flatMap((release) => additionNames(release, this.additions())),
      ),
    ];
    const update = this.update(definition, installed);
    return {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      contents: [...definition.contents, ...added],
      planned: definition.variants.length === 0,
      installed: installed && {
        variant: installed.variant,
        version: installed.version,
        size: installed.size,
        source: installed.source,
      },
      offers,
      updateAvailable: update !== null,
      ...(update && { update }),
      install: this.installer.state(definition.id),
    };
  }

  private variantOf(id: ToolkitId, variantId?: string): ToolkitVariant {
    const definition = this.catalog.find((item) => item.id === id);
    if (!definition) throw new Error('Unknown toolkit.');
    // With no variant named: the one installed (an update), else the default.
    const wanted =
      variantId ??
      this.store.installed(id)?.variant ??
      definition.variants.find((variant) => variant.default)?.id;
    const variant = definition.variants.find((item) => item.id === wanted);
    if (!variant) throw new Error('This toolkit isn’t offered yet.');
    return variant;
  }

  /**
   * Installs, updates or switches the variant of a toolkit. Asked again
   * while it installs, the same variant is answered with the install under
   * way, and another refused. A switch of variant is refused while a job
   * needs the toolkit; an update isn't, as the job keeps the build it has.
   */
  async install(id: ToolkitId, variantId?: string): Promise<void> {
    // Nothing is awaited before the install is noted, so a second ask in
    // the same moment finds it.
    const variant = this.variantOf(id, variantId);
    const going = this.installing.get(id);
    if (going) {
      if (going.variant !== variant.id) {
        throw new Error('This toolkit is already being installed.');
      }
      return going.done;
    }
    const installed = this.store.installed(id);
    const busy =
      installed && installed.variant !== variant.id
        ? this.deps.inUse?.(id)
        : null;
    if (busy) throw new Error(busy);
    const done = this.installVariant(id, variant).finally(() =>
      this.installing.delete(id),
    );
    this.installing.set(id, { variant: variant.id, done });
    return done;
  }

  private async installVariant(
    id: ToolkitId,
    variant: ToolkitVariant,
  ): Promise<void> {
    try {
      // A build that lacks only a program the one on offer has gets just
      // that program: the rest isn't downloaded again.
      const installed = this.store.installed(id);
      const release = this.releaseOf(variant);
      const missing =
        installed && release
          ? this.addable(installed, variant.id, release)
          : null;
      if (installed && release && missing) {
        await this.installer.addPrograms(id, release, installed, missing);
      } else {
        await this.installer.install(
          id,
          variant.id,
          variant.targets[this.deps.target] ?? [],
        );
      }
    } finally {
      this.changed();
    }
  }

  cancel(id: ToolkitId) {
    this.installer.cancel(id);
  }

  cancelAll() {
    this.installer.cancelAll();
  }

  /** Stops every install as the app quits; the next launch resumes them. */
  suspendAll() {
    this.installer.suspendAll();
  }

  /**
   * Starts again every install the app quit in the middle of, from the
   * beginning, once its leftovers are cleared. One whose toolkit is now
   * installed with that variant, or no longer offered here, is dropped.
   * Call once at startup; progress and errors show in the statuses.
   */
  async resumeInterrupted(): Promise<void> {
    const ids = this.catalog.map((definition) => definition.id);
    for (const { id, variant } of await this.installer.interrupted(ids)) {
      const offered = this.offers(
        this.catalog.find((definition) => definition.id === id)!,
      ).some((offer) => offer.id === variant);
      if (!offered || this.store.installed(id)?.variant === variant) {
        await this.installer.forgetInterrupted(id);
        continue;
      }
      this.install(id, variant).catch((error) =>
        console.error(`[toolkits] resuming ${id} failed:`, error),
      );
    }
  }

  /** Deletes a toolkit; refused while a job needs it, or it installs. */
  async remove(id: ToolkitId): Promise<void> {
    const busy = this.deps.inUse?.(id);
    if (busy) throw new Error(busy);
    try {
      await this.installer.remove(id);
    } finally {
      this.changed();
    }
  }

  /**
   * Deletes the builds updates left for jobs that were using them, once no
   * job needs that toolkit. Call as jobs end.
   */
  async sweep(): Promise<void> {
    for (const { id } of this.catalog) {
      const installed = this.store.installed(id);
      if (
        installed?.source !== 'user' ||
        this.installer.busy(id) ||
        this.deps.inUse?.(id)
      ) {
        continue;
      }
      await this.installer.sweep(id, path.basename(installed.dir));
    }
  }

  /** Fetches the signed feed, if there is one, and offers what it lists. */
  async checkForUpdates(signal?: AbortSignal): Promise<void> {
    if (!this.deps.feed) return;
    this.feedOverlay = await fetchFeed(this.deps.feed, signal);
    this.catalog = this.build();
    this.changed();
  }
}
