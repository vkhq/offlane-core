// SPDX-License-Identifier: GPL-3.0-or-later
//
// Downloading the engines the person chose, as the download sheet and
// Settings › Engines ask: what an engine's download would fetch and
// whether the disk has room, starting and stopping it, removing a part,
// and updating one. The parts themselves are installed by InstalledEngines,
// the one owner of their folder; this only decides which to ask it for, so
// the sheet lists exactly what is fetched.
//
// The page names an engine by its area and id, or a part by its id, and is
// told names, sizes and states: never a path. Its words are checked here
// against what the app knows, so a page can't have anything else fetched.
//
// No Electron import: tests drive it with a local release.
import { EventEmitter } from 'node:events';

import {
  type EngineArea,
  type EngineOffer,
  isEngineArea,
} from '../../shared/engines';
import {
  type EngineDownload,
  type EngineDownloadsView,
  type EngineSheet,
  MAX_PART_ID,
  type PartProgress,
  downloadProgress,
  engineFamilies,
  enoughSpace,
  partsEngine,
  partsToFetch,
  spaceWords,
} from '../../shared/engineDownloads';
import { ENGINES } from '../../shared/engines';
import { InstallCanceled } from '../toolkits/installer';
import {
  type PublishedPart,
  RELEASES_HOST,
  downloadPart,
  partBytes,
} from '../toolkits/parts';
import type { EngineTool } from './index';
import type { InstalledEngines } from './installed';

/** What this needs of the installed parts. */
export type PartStore = Pick<
  InstalledEngines,
  | 'part'
  | 'installed'
  | 'updateAvailable'
  | 'state'
  | 'busy'
  | 'space'
  | 'install'
  | 'cancel'
  | 'remove'
>;

export type EngineDownloadsDeps = {
  parts: PartStore;
  /** Every published part, for the ones a program runs. */
  catalog: readonly PublishedPart[];
  /** The tools with an Engine option. */
  tools: readonly EngineTool[];
  /** What tool `id` offers now, for why macOS's engine can't run it. */
  offers: (toolId: string) => EngineOffer[];
};

/**
 * Words that may reach the page: a message that names a file or folder (a
 * system error from deep in a download) is said plainly instead, as a page
 * is never given a path.
 */
export function pageMessage(message: string): string {
  return /(^|[\s'"(])(\/|~\/)[^\s'"]*/.test(message)
    ? 'The download couldn’t be finished. Try again.'
    : message;
}

/** The engine a page named, or refused in words. */
function checkedEngine(area: unknown, id: unknown) {
  const engine = isEngineArea(area) ? partsEngine(area, id) : undefined;
  if (!engine) throw new Error('That engine can’t be downloaded here.');
  return engine;
}

export class EngineDownloads extends EventEmitter<{ changed: [] }> {
  /** Downloads started here, by engine id, with the parts each fetches,
   *  so their progress counts all of them, done or not. */
  private readonly started = new Map<string, string[]>();
  /** Engines whose download is being checked for room: a second press
   *  meanwhile starts nothing more. */
  private readonly starting = new Set<string>();
  /** Why an engine's download stopped, when it wasn't one part's own
   *  failure. */
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: EngineDownloadsDeps) {
    super();
  }

  private installed = (id: string) => this.deps.parts.installed(id) !== null;

  private fetchList(engine: { parts: readonly string[] }) {
    const parts = partsToFetch(engine, this.installed, (id) =>
      this.deps.parts.part(id),
    );
    if (!parts) throw new Error('That engine isn’t offered for this Mac.');
    return parts;
  }

  /** What downloading engine `id` of `area` would fetch, and whether
   *  there is room for it. */
  async sheet(area: unknown, id: unknown): Promise<EngineSheet> {
    const engine = checkedEngine(area, id);
    const parts = this.fetchList(engine);
    const space = await this.deps.parts.space(parts.map((part) => part.id));
    return {
      engine: { id: engine.id, area: engine.area, name: engine.name },
      parts,
      bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
      host: RELEASES_HOST,
      space,
      busy: this.going(engine.id, parts),
    };
  }

  /** Whether engine `id`'s download is under way: started here, or every
   *  part it still needs already coming in for another. */
  private going(id: string, parts: readonly { id: string }[]) {
    return (
      this.starting.has(id) ||
      this.started.has(id) ||
      (parts.length > 0 && parts.every((part) => this.deps.parts.busy(part.id)))
    );
  }

  /**
   * Downloads what the sheet for engine `id` listed, in the background:
   * resolves once it has started, or at once if it is already going or
   * there is nothing to fetch; refused, in words, if the disk hasn't room.
   * How it goes is told through the view.
   */
  async start(area: unknown, id: unknown): Promise<void> {
    const engine = checkedEngine(area, id);
    const listed = this.fetchList(engine);
    if (listed.length === 0 || this.going(engine.id, listed)) return;
    const parts = listed.map((part) => part.id);
    // Held before anything is awaited, so a second press does nothing.
    this.starting.add(engine.id);
    let run: Promise<void>;
    try {
      const space = await this.deps.parts.space(parts);
      if (!enoughSpace(space)) throw new Error(spaceWords(space));
      // A part another engine's download is fetching (their shared
      // program) is left to it, and counted here as it comes in.
      run = this.deps.parts.install(
        parts.filter((part) => !this.deps.parts.busy(part)),
      );
      this.errors.delete(engine.id);
      this.started.set(engine.id, parts);
    } finally {
      this.starting.delete(engine.id);
    }
    this.emit('changed');
    run
      .catch((error: unknown) => {
        if (error instanceof InstallCanceled) return;
        this.errors.set(
          engine.id,
          pageMessage(error instanceof Error ? error.message : String(error)),
        );
      })
      .finally(() => {
        this.started.delete(engine.id);
        this.emit('changed');
      });
  }

  /** Stops engine `id`'s download; what it fetched is deleted. */
  cancel(area: unknown, id: unknown): void {
    const engine = checkedEngine(area, id);
    for (const part of this.started.get(engine.id) ?? engine.parts) {
      this.deps.parts.cancel(part);
    }
    this.errors.delete(engine.id);
    this.emit('changed');
  }

  /** Removes part `id` and, for a program, everything it runs. A tool that
   *  had chosen an engine removed turns back to its first engine (see
   *  resolveEngine), so nothing else is needed here. */
  async remove(id: unknown): Promise<void> {
    if (
      typeof id !== 'string' ||
      id.length > MAX_PART_ID ||
      !this.deps.catalog.some((part) => part.id === id)
    ) {
      throw new Error('That isn’t a part of an engine.');
    }
    for (const engine of ENGINES) {
      if (engine.parts?.includes(id)) this.errors.delete(engine.id);
    }
    await this.deps.parts.remove(id);
    this.emit('changed');
  }

  /** Updates each part `program` runs (and the program) that a newer
   *  pinned version is published for, in the background. */
  async update(program: unknown): Promise<void> {
    const family = this.deps.catalog.find(
      (part) => part.id === program && part.program === null,
    );
    if (!family) throw new Error('That isn’t an engine’s program.');
    const ids = this.deps.catalog
      .filter((part) => part.id === family.id || part.program === family.id)
      .map((part) => part.id)
      .filter(
        (id) =>
          this.deps.parts.updateAvailable(id) && !this.deps.parts.busy(id),
      );
    if (ids.length === 0) return;
    const space = await this.deps.parts.space(ids);
    if (!enoughSpace(space)) throw new Error(spaceWords(space));
    // Failures are each part's state, which Settings shows.
    this.deps.parts
      .install(ids)
      .catch((error: unknown) =>
        console.warn('[engines] an update stopped:', error),
      );
    this.emit('changed');
  }

  private progress(id: string): PartProgress {
    const published = this.deps.catalog.find((part) => part.id === id);
    const state = this.deps.parts.state(id);
    return {
      bytes: published ? partBytes(published) : 0,
      installed: this.installed(id),
      busy: this.deps.parts.busy(id),
      state:
        state.state === 'error'
          ? { state: 'error', message: pageMessage(state.message) }
          : state,
    };
  }

  /** How engine `id`'s download is going; null when it isn't, and didn't
   *  fail. */
  private download(engine: {
    id: string;
    parts: readonly string[];
  }): EngineDownload | null {
    const started = this.started.get(engine.id);
    const counted = started
      ? started.map((id) => this.progress(id))
      : engine.parts
          .map((id) => this.progress(id))
          .filter((one) => one.busy || one.state.state === 'error');
    const progress = downloadProgress(counted);
    if (progress) return progress;
    const error = this.errors.get(engine.id);
    return error ? { state: 'error', message: error } : null;
  }

  /** What Settings › Engines and the tool pages are shown. */
  view(): EngineDownloadsView {
    const downloads: Record<string, EngineDownload> = {};
    for (const engine of ENGINES) {
      const checked = partsEngine(engine.area, engine.id);
      const download = checked && this.download(checked);
      if (download) downloads[engine.id] = download;
    }
    const names = (area: EngineArea) => [
      ...new Set(
        this.deps.tools
          .filter((tool) => tool.area === area)
          .map((tool) => tool.name),
      ),
    ];
    const blocked = this.deps.tools.flatMap((tool) => {
      const mac = this.deps
        .offers(tool.id)
        .find((offer) => offer.kind === 'macos');
      return mac?.reason
        ? [{ tool: tool.name, area: tool.area, reason: mac.reason }]
        : [];
    });
    return {
      macos: {
        tools: [...new Set(this.deps.tools.map((tool) => tool.name))],
        blocked,
      },
      families: engineFamilies({
        catalog: this.deps.catalog,
        part: (id) => this.deps.parts.part(id),
        published: (id) => {
          const found = this.deps.catalog.find((part) => part.id === id);
          return found ? downloadPart(found) : null;
        },
        installed: (id) => {
          const found = this.deps.parts.installed(id);
          return found
            ? {
                version: found.version,
                bytes: found.bytes,
                update: this.deps.parts.updateAvailable(id),
              }
            : null;
        },
        progress: (id) => this.progress(id),
        tools: names,
      }),
      downloads,
    };
  }
}
