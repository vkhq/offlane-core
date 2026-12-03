// SPDX-License-Identifier: GPL-3.0-or-later
//
// Downloading the engines the person chose, as the download sheet and
// Settings › Engines ask: what an engine's download would fetch and
// whether the disk has room, starting and stopping it, removing a part,
// and updating one. The parts themselves are installed by InstalledEngines,
// the one owner of their folder; this only decides which to ask it for, so
// the sheet lists exactly what is fetched.
//
// The page names an engine by its area and id, one of an engine's
// languages by the engine and the language's code, or a part by its id,
// and is told names, sizes and states: never a path. Its words are checked
// here against what the app knows (a language against the parts published
// for that engine's program), so a page can't have anything else fetched.
//
// No Electron import: tests drive it with a local release.
import { EventEmitter } from 'node:events';

import {
  engineLanguages,
  languageEngine,
  languageKey,
  languageParts,
} from '../../shared/engineLanguages';
import {
  type EngineArea,
  type EngineDefinition,
  type EngineOffer,
  isEngineArea,
} from '../../shared/engines';
import {
  type EngineDownload,
  type EngineDownloadsView,
  type EngineLanguages,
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
  removedWith,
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

/** What a page asked to download: an engine, or one of its languages
 *  (with the engine, for whatever of it isn't here yet). */
type Asked = {
  engine: EngineDefinition & { parts: readonly string[] };
  /** The language's code, when one was named. */
  language?: string;
  /** What its download is known by: the engine's id, or languageKey. */
  key: string;
  /** Every part it needs, program first. */
  parts: readonly string[];
  /** The parts that are its own: the engine's, or the language's. */
  own: readonly string[];
};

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

  /** The parts of each language download started here, by its key, while
   *  it is under way or its failure is shown, so the view lists it and the
   *  failure can be put aside once those parts are removed. */
  private readonly languageAsks = new Map<string, readonly string[]>();

  private installed = (id: string) => this.deps.parts.installed(id) !== null;

  /** Whether part `id` is published for this Mac and run by `program`:
   *  the only parts a language of that program's engine may name. */
  private runBy(program: string, id: string) {
    return (
      this.deps.catalog.some(
        (part) => part.id === id && part.program === program,
      ) && this.deps.parts.part(id) !== null
    );
  }

  /** The engine, or language of one, a page named; refused in words. */
  private asked(area: unknown, id: unknown, language?: unknown): Asked {
    const engine = checkedEngine(area, id);
    if (language === undefined) {
      return { engine, key: engine.id, parts: engine.parts, own: engine.parts };
    }
    if (!languageEngine(area, id)) {
      throw new Error('That engine’s languages can’t be downloaded here.');
    }
    const ids = languageParts(engine.id, language, (one) =>
      this.runBy(engine.parts[0], one),
    );
    if (!ids) throw new Error('That language can’t be downloaded here.');
    const code = language as string;
    return {
      engine,
      language: code,
      key: languageKey(engine.id, code),
      parts: [...new Set([...engine.parts, ...ids])],
      own: ids,
    };
  }

  /** The languages engine `id` of `area` offers for this Mac, each with
   *  its size and whether it is here, for the language sheet. */
  languages(area: unknown, id: unknown): EngineLanguages {
    const engine = languageEngine(area, id);
    if (!engine || !partsEngine(area, id)) {
      throw new Error('That engine’s languages can’t be downloaded here.');
    }
    const program = engine.parts[0];
    return {
      engine: { id: engine.id, area: engine.area, name: engine.name },
      languages: engineLanguages(
        engine.id,
        this.deps.catalog
          .filter((part) => part.program === program)
          .map((part) => part.id),
        (one) => (this.runBy(program, one) ? this.deps.parts.part(one) : null),
        this.installed,
      ),
    };
  }

  private fetchList(engine: { parts?: readonly string[] }) {
    const parts = partsToFetch(engine, this.installed, (id) =>
      this.deps.parts.part(id),
    );
    if (!parts) throw new Error('That engine isn’t offered for this Mac.');
    return parts;
  }

  /** What downloading engine `id` of `area`, or its language `language`,
   *  would fetch, and whether there is room for it. */
  async sheet(
    area: unknown,
    id: unknown,
    language?: unknown,
  ): Promise<EngineSheet> {
    const asked = this.asked(area, id, language);
    const { engine } = asked;
    const parts = this.fetchList(asked);
    const space = await this.deps.parts.space(parts.map((part) => part.id));
    return {
      engine: { id: engine.id, area: engine.area, name: engine.name },
      ...(asked.language !== undefined && { language: asked.language }),
      parts,
      bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
      host: RELEASES_HOST,
      space,
      busy: this.going(asked.key, parts),
    };
  }

  /** Whether the download known by `id` is under way: started here, or
   *  every part it still needs already coming in for another. */
  private going(id: string, parts: readonly { id: string }[]) {
    return (
      this.starting.has(id) ||
      this.started.has(id) ||
      (parts.length > 0 && parts.every((part) => this.deps.parts.busy(part.id)))
    );
  }

  /**
   * Downloads what the sheet for engine `id` (or its language `language`)
   * listed, in the background: resolves once it has started, or at once
   * if it is already going or there is nothing to fetch; refused, in
   * words, if the disk hasn't room. How it goes is told through the view.
   */
  async start(area: unknown, id: unknown, language?: unknown): Promise<void> {
    const asked = this.asked(area, id, language);
    const key = asked.key;
    const listed = this.fetchList(asked);
    if (listed.length === 0 || this.going(key, listed)) return;
    const parts = listed.map((part) => part.id);
    // Held before anything is awaited, so a second press does nothing.
    this.starting.add(key);
    let run: Promise<void>;
    try {
      const space = await this.deps.parts.space(parts);
      if (!enoughSpace(space)) throw new Error(spaceWords(space));
      // A part another engine's download is fetching (their shared
      // program) is left to it, and counted here as it comes in.
      run = this.deps.parts.install(
        parts.filter((part) => !this.deps.parts.busy(part)),
      );
      this.errors.delete(key);
      this.started.set(key, parts);
      if (asked.language !== undefined) this.languageAsks.set(key, parts);
    } finally {
      this.starting.delete(key);
    }
    this.emit('changed');
    run
      .catch((error: unknown) => {
        if (error instanceof InstallCanceled) return;
        this.errors.set(
          key,
          pageMessage(error instanceof Error ? error.message : String(error)),
        );
      })
      .finally(() => {
        this.started.delete(key);
        // Kept only while its failure is shown.
        if (!this.errors.has(key)) this.languageAsks.delete(key);
        this.emit('changed');
      });
  }

  /** Stops the download of engine `id` (or its language `language`);
   *  what it fetched is deleted. */
  cancel(area: unknown, id: unknown, language?: unknown): void {
    const asked = this.asked(area, id, language);
    for (const part of this.started.get(asked.key) ?? asked.own) {
      this.deps.parts.cancel(part);
    }
    this.errors.delete(asked.key);
    if (!this.started.has(asked.key)) this.languageAsks.delete(asked.key);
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
    // A language's failure goes with any of its parts, or its program.
    const gone = removedWith(this.deps.catalog, id);
    for (const [key, parts] of this.languageAsks) {
      if (parts.some((part) => gone.includes(part))) {
        this.errors.delete(key);
        if (!this.started.has(key)) this.languageAsks.delete(key);
      }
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

  /** How the download known by `engine.id` (an engine's, or a language's
   *  key) is going; null when it isn't, and didn't fail. */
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
    // Languages: only those started here, under way or failed.
    for (const key of this.languageAsks.keys()) {
      const download = this.download({ id: key, parts: [] });
      if (download) downloads[key] = download;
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
