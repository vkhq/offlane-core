// SPDX-License-Identifier: GPL-3.0-or-later
// Downloading and keeping the downloaded engines, as the person sees it:
// the sheet shown before anything downloads, how a download is going, and
// Settings › Engines. What each says is worked out here, as plain logic, so
// main and the page agree and tests need no window. Main alone knows what
// is installed and where; the page is told names, sizes and states, never
// a path. No Electron, Node or React imports.

import {
  type DownloadPart,
  type EngineArea,
  type EngineDefinition,
  type EngineOffer,
  ENGINES,
  engineSize,
} from './engines';
import {
  type EngineLanguage,
  addWords,
  needsLanguage,
} from './engineLanguages';
import type { Reason } from './helper/reasons';
import type { ToolkitInstallState } from './toolkits';

/** A downloaded engine that comes in parts (not a toolkit), by area and
 *  id; undefined for macOS's, a toolkit's, or one never known. */
export function partsEngine(
  area: unknown,
  id: unknown,
): (EngineDefinition & { parts: readonly string[] }) | undefined {
  const found = ENGINES.find(
    (engine) =>
      engine.area === area &&
      engine.id === id &&
      engine.kind === 'download' &&
      (engine.parts?.length ?? 0) > 0,
  );
  return found as (EngineDefinition & { parts: readonly string[] }) | undefined;
}

/** What the person does with an engine of each area, as the sheet's
 *  title says it: "Download Whisper Small to transcribe on this Mac". */
const AREA_DOING: Record<EngineArea, string> = {
  media: 'work with video and sound',
  subject: 'remove backgrounds',
  text: 'read text in pictures',
  speech: 'transcribe',
  translation: 'translate',
  model: 'summarize',
  document: 'convert documents',
};

/** The sheet's title for `engine`. */
export const sheetTitle = (engine: Pick<EngineDefinition, 'name' | 'area'>) =>
  `Download ${engine.name} to ${AREA_DOING[engine.area]} on this Mac`;

/** The free memory an engine needs while it runs, in GB, where that
 *  matters; the others need too little to mention. */
const MEMORY_GB: Record<string, number> = {
  'whisper-small': 1,
  'qwen3.5-4b': 4,
};

/** "Needs about 1 GB of free memory when it runs.", or null. */
export function memoryNote(engineId: string): string | null {
  const gb = MEMORY_GB[engineId];
  return gb ? `Needs about ${gb} GB of free memory when it runs.` : null;
}

/**
 * The parts downloading `engine` would fetch: each of its parts not
 * installed, in its order (program first). Null when one of them isn't
 * offered for this Mac, as the engine can't be downloaded here then. The
 * same list the sheet shows and the download asks the installer for, so
 * nothing already there is listed or fetched again.
 */
export function partsToFetch(
  engine: { parts?: readonly string[] },
  installed: (id: string) => boolean,
  part: (id: string) => DownloadPart | null,
): DownloadPart[] | null {
  const missing: DownloadPart[] = [];
  for (const id of engine.parts ?? []) {
    if (installed(id)) continue;
    const found = part(id);
    if (!found) return null;
    missing.push(found);
  }
  return missing;
}

/** What the sheet shows for one engine: every file a download would fetch,
 *  and what it needs. */
export interface EngineSheet {
  engine: { id: string; area: EngineArea; name: string };
  /** The language it is for, by its code, when one language of the
   *  engine is being added. */
  language?: string;
  /** What will be downloaded, program first; empty if all is there. */
  parts: DownloadPart[];
  /** All of it, in bytes. */
  bytes: number;
  /** Where it is downloaded from: "github.com/vkhq/offlane-toolkits". */
  host: string;
  /** What the disk needs free (the download, room to unpack, and a
   *  gigabyte to spare) and what it has, in bytes. */
  space: { needed: number; free: number };
  /** Its download is already under way. */
  busy: boolean;
}

/** Whether the disk has room for the sheet's download. */
export const enoughSpace = (space: EngineSheet['space']) =>
  space.free >= space.needed;

/** Why Download is off when it lacks room, in words. */
export const spaceWords = (space: EngineSheet['space']) =>
  `There isn’t enough space on this Mac: this needs ${engineSize(space.needed)} free, and there is ${engineSize(space.free)}.`;

/** A size as a screen reader says it: "470 megabytes", "2.6 gigabytes". */
export function spokenSize(bytes: number): string {
  const shown = engineSize(bytes);
  const [amount, unit] = shown.split(' ');
  return `${amount} ${unit === 'GB' ? 'gigabytes' : 'megabytes'}`;
}

/** The Download button's accessible name, with what it comes to:
 *  "Download, 470 megabytes". */
export const downloadName = (bytes: number) => `Download, ${spokenSize(bytes)}`;

/** What each part is, as the sheet's rows say it. */
export const ROLE_WORDS: Record<DownloadPart['role'], string> = {
  program: 'Program',
  model: 'Model',
  language: 'Language',
};

/** The licences of `parts`, each once, with the parts under it, for the
 *  sheet's Licences…. */
export function licencesOf(
  parts: readonly DownloadPart[],
): { name: string; url: string; parts: string[] }[] {
  const found: { name: string; url: string; parts: string[] }[] = [];
  for (const part of parts) {
    const same = found.find(
      (one) => one.name === part.licence.name && one.url === part.licence.url,
    );
    if (same) same.parts.push(part.name);
    else found.push({ ...part.licence, parts: [part.name] });
  }
  return found;
}

// How a download is going.

/** One part, as an engine's progress counts it. */
export type PartProgress = {
  bytes: number;
  installed: boolean;
  busy: boolean;
  state: ToolkitInstallState;
};

/** How an engine's download is going, as its card and Settings say it. */
export type EngineDownload =
  | { state: 'downloading'; received: number; total: number }
  | { state: 'checking' }
  | { state: 'error'; message: string };

/**
 * How downloading `parts` (those a download fetches, in order) is going:
 * bytes come in for each in turn, a part done counts whole, and once all
 * have come in and one is being checked or unpacked, "checking". An error
 * of any of them is the download's, once none is busy; null when none is
 * busy and none failed.
 */
export function downloadProgress(
  parts: readonly PartProgress[],
): EngineDownload | null {
  const busy = parts.filter((part) => part.busy);
  if (busy.length === 0) {
    const failed = parts.find((part) => part.state.state === 'error');
    return failed?.state.state === 'error'
      ? { state: 'error', message: failed.state.message }
      : null;
  }
  let received = 0;
  let total = 0;
  let downloading = false;
  for (const part of parts) {
    total += part.bytes;
    if (part.busy && part.state.state === 'downloading') {
      downloading = true;
      received += Math.min(part.state.received, part.bytes);
    } else if (part.installed || part.busy) {
      // Done, or past its download and being checked.
      received += part.bytes;
    }
  }
  if (!downloading && received >= total) return { state: 'checking' };
  return { state: 'downloading', received, total };
}

/** A download's progress, 0–100; null while it hasn't a size. */
export const downloadPercent = (download: EngineDownload): number | null =>
  download.state === 'downloading'
    ? download.total > 0
      ? (download.received / download.total) * 100
      : null
    : download.state === 'checking'
      ? 100
      : null;

/** "120 MB of 470 MB", "Checking the download…", or why it stopped. */
export function downloadLine(download: EngineDownload): string {
  switch (download.state) {
    case 'downloading':
      return `${engineSize(download.received)} of ${engineSize(download.total)}`;
    case 'checking':
      return 'Checking the download…';
    default:
      return download.message;
  }
}

/** Whether a download is still going (not stopped by an error). */
export const isGoing = (download: EngineDownload | null | undefined) =>
  !!download && download.state !== 'error';

// A tool that can't run on macOS's engine.

/**
 * The second engine a tool's reason card offers, beside its reason:
 * one already downloaded, to use, else the first that can be downloaded
 * in parts, in the menu's order. Null when there is none, or when only a
 * toolkit could do it (Settings › Toolkits installs those).
 */
export function secondEngine(
  offers: readonly EngineOffer[],
  partsOf: (offer: EngineOffer) => boolean = (offer) =>
    !!partsEngine(offer.area, offer.id),
): EngineOffer | null {
  const others = offers.filter(
    (offer) => offer.kind === 'download' && partsOf(offer),
  );
  return (
    others.find((offer) => offer.ready) ??
    others.find((offer) => (offer.download?.parts.length ?? 0) > 0) ??
    null
  );
}

/** The words on the reason card's second button, as shown and as a screen
 *  reader says them: "Download Whisper Small · 470 MB". */
export function secondEngineLabel(offer: EngineOffer): {
  shown: string;
  spoken: string;
} {
  if (offer.ready || !offer.download) {
    const shown = `Use ${offer.name}`;
    return { shown, spoken: shown };
  }
  // What it comes to isn't known until a language is chosen.
  if (needsLanguage(offer.area, offer.id)) {
    const shown = `Download ${offer.name}…`;
    return { shown, spoken: shown };
  }
  return {
    shown: `Download ${offer.name} · ${engineSize(offer.download.bytes)}`,
    spoken: `Download ${offer.name}, ${spokenSize(offer.download.bytes)}`,
  };
}

// Settings › Engines.

/** The downloaded engines, grouped as Settings lists them: one row per
 *  program, with the engines and languages it runs. */
const FAMILIES: readonly { program: string; name: string; short: string }[] = [
  { program: 'whisper-cpp', name: 'Whisper (whisper.cpp)', short: 'Whisper ' },
  { program: 'tesseract', name: 'Tesseract', short: '' },
  { program: 'onnxruntime', name: 'BiRefNet Lite', short: '' },
  { program: 'translation-engine', name: 'Mozilla Translation', short: '' },
  { program: 'llama-cpp', name: 'Qwen3.5 4B (llama.cpp)', short: '' },
  { program: 'pandoc', name: 'Document Converter (pandoc)', short: '' },
];

/** The engines whose program is `program`, in the menu's order. */
export const familyEngines = (program: string) =>
  ENGINES.filter(
    (engine) => engine.kind === 'download' && engine.parts?.[0] === program,
  );

/** One installed part, as a row expanded in Settings shows it. */
export type InstalledPartRow = DownloadPart & {
  /** The version installed, which an update would replace. */
  installedVersion: string;
  /** Bytes it keeps on disk. */
  onDisk: number;
  /** A newer pinned version is published. */
  update: boolean;
};

/** One row of Settings › Engines: a program and what it runs. */
export interface EngineFamily {
  /** Its program's part id. */
  id: string;
  name: string;
  /** The tools that can run on it: "Transcribe, Burn In Subtitles". */
  tools: string[];
  /** What it can run, each ticked once downloaded: its engines' models
   *  ("Small ✓"), then any other language installed. */
  items: { name: string; downloaded: boolean }[];
  /** The engines it offers, to download from here. */
  engines: { id: string; area: EngineArea; name: string; ready: boolean }[];
  /** Its engine whose languages are downloaded one by one, with the
   *  words that open their sheet; null for a family without one. */
  adds: { id: string; area: EngineArea; words: string } | null;
  /** Every part installed, program first. */
  parts: InstalledPartRow[];
  /** Bytes it keeps on disk. */
  bytes: number;
  /** Its program can be downloaded for this Mac. */
  offered: boolean;
  /** How a download or update of it is going. */
  download: EngineDownload | null;
}

/** macOS's own engine, as Settings' first row shows it. */
export interface MacosEngineRow {
  tools: string[];
  /** The tools macOS's engine can't run here, each with why. */
  blocked: { tool: string; area: EngineArea; reason: Reason }[];
}

/** What Settings › Engines shows, and how each engine's download is
 *  going, for tool pages: by engine id, and a language's by its
 *  languageKey. */
export interface EngineDownloadsView {
  macos: MacosEngineRow;
  families: EngineFamily[];
  downloads: Record<string, EngineDownload>;
}

/** What main knows of the parts, for `engineFamilies`. */
export type FamilySources = {
  /** Every part published, by id, with the program it belongs to. */
  catalog: readonly { id: string; program: string | null }[];
  /** The part as published for this Mac; null if it isn't. */
  part: (id: string) => DownloadPart | null;
  /** The part as installed; null if it isn't. */
  installed: (
    id: string,
  ) => { version: string; bytes: number; update: boolean } | null;
  /** How its install is going. */
  progress: (id: string) => PartProgress;
  /** The tools with an Engine option for each area, by name. */
  tools: (area: EngineArea) => string[];
  /** A part as it was installed, for one no longer published here (its
   *  name and licence are kept from the catalog). */
  published?: (id: string) => DownloadPart | null;
};

/** The name a part is listed by inside its family: "Small" under
 *  Whisper. */
const shortName = (name: string, short: string) =>
  short && name.startsWith(short) ? name.slice(short.length) : name;

/** Every row of Settings › Engines but macOS's. */
export function engineFamilies(sources: FamilySources): EngineFamily[] {
  return FAMILIES.map(({ program, name, short }) => {
    const engines = familyEngines(program);
    const ids = sources.catalog
      .filter((part) => part.id === program || part.program === program)
      .map((part) => part.id);
    const parts: InstalledPartRow[] = [];
    for (const id of ids) {
      const installed = sources.installed(id);
      const published = sources.part(id) ?? sources.published?.(id) ?? null;
      if (!installed || !published) continue;
      parts.push({
        ...published,
        installedVersion: installed.version,
        onDisk: installed.bytes,
        update: installed.update,
      });
    }
    const has = (id: string) => parts.some((part) => part.id === id);
    // Its engines' own models, then other languages it has.
    const items: EngineFamily['items'] = [];
    for (const engine of engines) {
      const model = engine.parts?.[1];
      const named = model ? (sources.part(model) ?? null) : null;
      if (!model || !named) continue;
      items.push({
        name: shortName(named.name, short),
        downloaded: has(model),
      });
    }
    const listed = new Set(engines.flatMap((engine) => engine.parts ?? []));
    for (const part of parts) {
      if (part.role === 'program' || listed.has(part.id)) continue;
      items.push({ name: shortName(part.name, short), downloaded: true });
    }
    const areas = [...new Set(engines.map((engine) => engine.area))];
    const adder = engines.find((engine) => engine.addsLanguages);
    // A download counts the parts under way, or those that failed.
    const download = downloadProgress(
      ids
        .map((id) => sources.progress(id))
        .filter((one) => one.busy || one.state.state === 'error'),
    );
    return {
      id: program,
      name,
      tools: areas.flatMap((area) => sources.tools(area)),
      items,
      engines: engines.map((engine) => ({
        id: engine.id,
        area: engine.area,
        name: engine.name,
        ready: (engine.parts ?? []).every(has),
      })),
      adds: adder
        ? { id: adder.id, area: adder.area, words: addWords(adder.id) }
        : null,
      parts,
      bytes: parts.reduce((sum, part) => sum + part.onDisk, 0),
      offered: sources.part(program) !== null,
      download,
    };
  });
}

/** What Settings says a family holds: "Base · Small ✓ · Large v3 Turbo",
 *  or "Not downloaded". */
export function familyState(family: EngineFamily): string {
  if (!family.offered && family.parts.length === 0) {
    return 'Needs a Mac with Apple silicon';
  }
  if (family.parts.length === 0) return 'Not downloaded';
  const items = family.items.map(
    (item) => `${item.name}${item.downloaded ? ' ✓' : ''}`,
  );
  return items.length > 0 ? items.join(' · ') : 'Downloaded';
}

/** The parts of `family` a newer pinned version is published for, with
 *  what changes and what it comes to; null when none is. */
export function familyUpdate(family: EngineFamily): {
  ids: string[];
  changes: string;
  bytes: number;
} | null {
  const parts = family.parts.filter((part) => part.update);
  if (parts.length === 0) return null;
  return {
    ids: parts.map((part) => part.id),
    changes: parts
      .map((part) => `${part.name} ${part.installedVersion} → ${part.version}`)
      .join(', '),
    bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
  };
}

/**
 * What a family's row offers beside Remove, when no update is: its
 * language sheet, for a family whose languages come one by one once its
 * program is here (or at once, for one with no language of its own, as
 * its program alone does nothing); else the first of its engines not on
 * this Mac, to download; else nothing.
 */
export function familyAction(
  family: EngineFamily,
):
  | { kind: 'languages'; id: string; area: EngineArea; words: string }
  | { kind: 'download'; id: string; area: EngineArea }
  | null {
  if (!family.offered) return null;
  const installed = family.parts.some((part) => part.id === family.id);
  if (
    family.adds &&
    (installed || needsLanguage(family.adds.area, family.adds.id))
  ) {
    return { kind: 'languages', ...family.adds };
  }
  const next = family.engines.find((engine) => !engine.ready);
  return next ? { kind: 'download', id: next.id, area: next.area } : null;
}

/**
 * The download of `family` under way, to stop from its row: one of its
 * engines', else one of its languages' started here (by languageKey);
 * null when none is going.
 */
export function familyDownload(
  family: Pick<EngineFamily, 'engines' | 'adds'>,
  downloads: Readonly<Record<string, EngineDownload>>,
): { area: EngineArea; id: string; language?: string } | null {
  const engine = family.engines.find((one) => isGoing(downloads[one.id]));
  if (engine) return { area: engine.area, id: engine.id };
  const adds = family.adds;
  if (!adds) return null;
  const key = Object.keys(downloads).find(
    (one) => one.startsWith(`${adds.id}/`) && isGoing(downloads[one]),
  );
  return key
    ? { area: adds.area, id: adds.id, language: key.slice(adds.id.length + 1) }
    : null;
}

/** Everything downloaded engines keep on disk. */
export const enginesOnDisk = (families: readonly EngineFamily[]) =>
  families.reduce((sum, family) => sum + family.bytes, 0);

// What the page is given.

export const ENGINE_DOWNLOADS_IPC = {
  /** page → main: the EngineDownloadsView now. */
  view: 'engine-downloads:view',
  /** page → main: the languages an engine offers (area, id). */
  languages: 'engine-downloads:languages',
  /** page → main: the sheet for an engine (area, id), or for one of its
   *  languages (area, id, language). */
  sheet: 'engine-downloads:sheet',
  /** page → main: download what the sheet listed (area, id, language?). */
  start: 'engine-downloads:start',
  /** page → main: stop an engine's download (area, id, language?). */
  cancel: 'engine-downloads:cancel',
  /** page → main: remove a part, and for a program what it runs (id). */
  remove: 'engine-downloads:remove',
  /** page → main: update the parts of a family a newer version is
   *  published for (program id). */
  update: 'engine-downloads:update',
  /** main → page: the EngineDownloadsView has changed. */
  changed: 'engine-downloads:changed',
} as const;

/** What the main window's preload exposes as `window.engineDownloads`. */
export interface EngineDownloadsApi {
  view(): Promise<EngineDownloadsView>;
  languages(area: EngineArea, id: string): Promise<EngineLanguages>;
  sheet(area: EngineArea, id: string, language?: string): Promise<EngineSheet>;
  start(area: EngineArea, id: string, language?: string): Promise<void>;
  cancel(area: EngineArea, id: string, language?: string): Promise<void>;
  remove(id: string): Promise<void>;
  update(program: string): Promise<void>;
  onChanged(listener: (view: EngineDownloadsView) => void): () => void;
}

/** What the language sheet lists for an engine. */
export interface EngineLanguages {
  engine: { id: string; area: EngineArea; name: string };
  languages: EngineLanguage[];
}

/** The longest part or program id a page may send. */
export const MAX_PART_ID = 80;
