// SPDX-License-Identifier: GPL-3.0-or-later
// The engines a tool can run on: macOS's own, through the Mac helper, and
// ones the person downloads. Which engines each kind of work has, what each
// would need, and which one a tool runs on are worked out here, so main and
// the page agree; main alone says what this Mac has and what is downloaded.
// No Electron, Node or React imports.

import type { HelperCommand } from './helper/protocol';
import {
  FIRST_MACOS,
  type HelperNeed,
  type MacState,
  type Reason,
  toolReason,
} from './helper/reasons';
import type { MacChoiceSource, MacChoices } from './helper/reasons';
import { LLAMA_CONTEXT, LLAMA_LEAST_MEMORY } from './llama';
import type { ToolkitId } from './toolkits';
import {
  WHISPER_AUTOMATIC,
  WHISPER_LANGUAGES,
  WHISPER_V3_LANGUAGES,
} from './whisper';

export type EngineKind = 'macos' | 'download';

/** The kinds of work engines do; a tool's Engine option names one. */
export type EngineArea =
  | 'media'
  | 'subject'
  | 'text'
  | 'speech'
  | 'translation'
  | 'model'
  | 'document';

export const ENGINE_AREAS: readonly EngineArea[] = [
  'media',
  'subject',
  'text',
  'speech',
  'translation',
  'model',
  'document',
];

export const isEngineArea = (value: unknown): value is EngineArea =>
  ENGINE_AREAS.includes(value as EngineArea);

/** One file a downloaded engine needs: one row of the download sheet. */
export interface DownloadPart {
  id: string;
  name: string;
  role: 'program' | 'model' | 'language';
  version: string;
  bytes: number;
  licence: { name: string; url: string };
  /** Who made it: "OpenAI (model), ggerganov (ggml)". */
  madeBy: string;
  sha256: string;
}

/** An engine as a tool's Engine option lists it. */
export interface EngineOffer {
  /** What the option holds when this engine is chosen: "macos",
   *  "whisper-small". */
  id: string;
  kind: EngineKind;
  area: EngineArea;
  /** "macOS", "Whisper Small". */
  name: string;
  /** It can run now. */
  ready: boolean;
  /** Why it can't, in words, if it can't for a reason other than not being
   *  downloaded. */
  reason: Reason | null;
  /** What downloading it would take, if it isn't downloaded. */
  download: { parts: DownloadPart[]; bytes: number } | null;
  /** What a downloaded engine keeps on this Mac, in bytes, once it is
   *  downloaded; null for macOS's, or when it isn't known. */
  onDisk: number | null;
  /** The languages a downloaded engine works in, in place of the Mac's
   *  list, for its area's Language option: those it has now (Tesseract's
   *  and Mozilla's are those downloaded), else those it is defined with
   *  (Whisper's). Absent where the Mac's list holds. */
  languages?: readonly string[];
}

/** An engine the app knows of: the same for every Mac. */
export type EngineDefinition = {
  id: string;
  kind: EngineKind;
  area: EngineArea;
  name: string;
  /** The files a downloaded engine needs, by part id: its program, then
   *  its model. */
  parts?: readonly string[];
  /** Or the toolkit it comes in, which Settings installs as a whole. */
  toolkit?: ToolkitId;
  /** The languages a downloaded engine always works in, whatever is
   *  downloaded, for its area's Language option; none for macOS's own, or
   *  for one whose languages are downloaded one by one (see
   *  EngineSources.languages). */
  languages?: readonly string[];
  /** Its languages are downloaded one by one, so its Language option ends
   *  with "Add Language…", which opens where they are downloaded. */
  addsLanguages?: boolean;
  /** The words for leaving the language to the engine ("Automatic"),
   *  offered before its list; none if one must be chosen. */
  automatic?: string;
  /** A language model's: how many tokens it reads and writes in one
   *  request. */
  window?: number;
  /** The least memory, in bytes, a Mac needs to run it: on one with less
   *  it isn't offered, and its row says why. */
  memory?: number;
};

/** What the Engine option holds for macOS's own engine, in every area. */
export const MACOS = 'macos';

const macos = (area: EngineArea): EngineDefinition => ({
  id: MACOS,
  kind: 'macos',
  area,
  name: 'macOS',
});

/** Every engine, by area: macOS's first, then the downloads in the order
 *  the menu lists them. Part ids are those the releases publish. */
export const ENGINES: readonly EngineDefinition[] = [
  macos('media'),
  {
    id: 'ffmpeg',
    kind: 'download',
    area: 'media',
    name: 'FFmpeg',
    toolkit: 'media',
  },
  macos('subject'),
  {
    id: 'birefnet-lite',
    kind: 'download',
    area: 'subject',
    name: 'BiRefNet Lite',
    parts: ['onnxruntime', 'birefnet-lite'],
  },
  macos('text'),
  {
    id: 'tesseract',
    kind: 'download',
    area: 'text',
    name: 'Tesseract',
    parts: ['tesseract', 'tessdata-fast-eng'],
    addsLanguages: true,
  },
  macos('speech'),
  {
    id: 'whisper-small',
    kind: 'download',
    area: 'speech',
    name: 'Whisper Small',
    parts: ['whisper-cpp', 'whisper-small'],
    languages: WHISPER_LANGUAGES,
    automatic: WHISPER_AUTOMATIC,
  },
  {
    id: 'whisper-large-v3-turbo',
    kind: 'download',
    area: 'speech',
    name: 'Whisper Large v3 Turbo',
    parts: ['whisper-cpp', 'whisper-large-v3-turbo'],
    languages: WHISPER_V3_LANGUAGES,
    automatic: WHISPER_AUTOMATIC,
  },
  {
    id: 'whisper-base',
    kind: 'download',
    area: 'speech',
    name: 'Whisper Base',
    parts: ['whisper-cpp', 'whisper-base'],
    languages: WHISPER_LANGUAGES,
    automatic: WHISPER_AUTOMATIC,
  },
  macos('translation'),
  {
    id: 'mozilla-translation',
    kind: 'download',
    area: 'translation',
    name: 'Mozilla Translation',
    parts: ['translation-engine'],
    addsLanguages: true,
  },
  // macOS's on-device model says 4,096 tokens.
  { ...macos('model'), window: 4096 },
  {
    id: 'qwen3.5-4b',
    kind: 'download',
    area: 'model',
    name: 'Qwen3.5 4B',
    parts: ['llama-cpp', 'qwen3.5-4b'],
    window: LLAMA_CONTEXT,
    memory: LLAMA_LEAST_MEMORY,
  },
  // Turning documents into each other has no macOS engine: only the
  // document converter, downloaded.
  {
    id: 'pandoc',
    kind: 'download',
    area: 'document',
    name: 'Document Converter',
    parts: ['pandoc'],
  },
];

/** The engines of `area`, in the menu's order. */
export const enginesOf = (area: EngineArea) =>
  ENGINES.filter((engine) => engine.area === area);

/** The engine `id` names in `area`, if there is one. */
export const engineDefinition = (area: EngineArea, id: unknown) =>
  typeof id === 'string'
    ? ENGINES.find((engine) => engine.area === area && engine.id === id)
    : undefined;

/** The helper's commands each area's macOS engine answers. */
export const AREA_COMMANDS: Record<EngineArea, readonly HelperCommand[]> = {
  // Record Audio's conversion is afconvert's, which every Mac has, not
  // the helper's. Measuring a file and taking out its sound for speech
  // are the media engine's too, whichever tool asks.
  media: ['replace-audio', 'burn-subtitles', 'probe-media', 'extract-audio'],
  subject: ['lift-subject'],
  text: ['recognize-text'],
  speech: ['transcribe', 'speech-language'],
  translation: ['translate', 'translation-language'],
  model: ['generate', 'count-tokens'],
  // The document converter is called by its own functions
  // (src/engines/pandoc.ts), never through the helper's commands.
  document: [],
};

/** The area whose engines work in the languages of each list a Language
 *  option takes its choices from. */
export const SOURCE_AREA: Record<MacChoiceSource, EngineArea> = {
  'text-languages': 'text',
  'speech-languages': 'speech',
  'translation-languages': 'translation',
};

/** A Language option's choices: the languages, and the words for leaving
 *  it to the engine, if it can be. */
export type LanguageChoices = {
  /** Undefined while the Mac's list isn't known. */
  list: readonly string[] | undefined;
  automatic?: string;
  /** More languages can be downloaded for the engine: the option ends
   *  with "Add Language…". */
  adds?: true;
};

/**
 * What a Language option whose choices come from `source` offers when
 * `engine` does the work: a downloaded engine's own languages (see
 * EngineOffer.languages), with its own Automatic where it hears the
 * language itself, else the option's; else this Mac's list (`choices`)
 * and the option's own automatic choice, if any. An engine of another
 * area changes nothing. `engine` is undefined while the tool's engine
 * isn't known yet: no list then, so a language only a downloaded engine
 * has isn't let go of for the Mac's list in the meantime.
 */
export function languageChoices(
  source: MacChoiceSource,
  choices: MacChoices,
  engine: Pick<EngineOffer, 'id' | 'area' | 'languages'> | null | undefined,
  automatic?: string,
): LanguageChoices {
  if (engine === undefined) {
    return { list: undefined, ...(automatic && { automatic }) };
  }
  if (engine && engine.area === SOURCE_AREA[source] && engine.languages) {
    const definition = engineDefinition(engine.area, engine.id);
    const words = definition?.automatic ?? automatic;
    return {
      list: engine.languages,
      ...(words && { automatic: words }),
      ...(definition?.addsLanguages && { adds: true as const }),
    };
  }
  return { list: choices[source], ...(automatic && { automatic }) };
}

/** What main knows of a toolkit an engine comes in. */
export type ToolkitSource = {
  /** Bytes on disk, once installed; 0 when that isn't known. */
  installed: number | null;
  /** What its download comes to, if it is offered for this Mac. */
  offered: number | null;
};

/** What main knows of this Mac and its downloads, for `engineOffers`. */
export type EngineSources = {
  mac: MacState;
  /** A part as published for this Mac; null if it isn't. */
  part: (id: string) => DownloadPart | null;
  /** The bytes an installed part keeps on disk; null if it isn't
   *  installed. */
  installed: (id: string) => number | null;
  /** A toolkit an engine comes in; null if it is neither offered here nor
   *  installed. */
  toolkit: (id: ToolkitId) => ToolkitSource | null;
  /** This Mac's memory in bytes, where known. */
  memory?: number;
  /** The languages a downloaded engine, by id, works in now, as what is
   *  downloaded for it says; null where that is the list it is defined
   *  with, or it isn't downloaded. */
  languages?: (id: string) => readonly string[] | null;
};

/** Memory in whole gigabytes, as Macs are sold: "8 GB". */
const memorySize = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

/** Why the engine can't run on this Mac at all, whatever is downloaded:
 *  null if it can, or this Mac's memory isn't known. */
function downloadReason(
  engine: EngineDefinition,
  sources: EngineSources,
): Reason | null {
  if (engine.memory && sources.memory && sources.memory < engine.memory) {
    return {
      code: 'not-enough-memory',
      words: `${engine.name} needs a Mac with at least ${memorySize(engine.memory)} of memory. This Mac has ${memorySize(sources.memory)}.`,
      action: null,
    };
  }
  return null;
}

/** Why macOS's engine can't do `area`'s work for the tool `name`. */
function macosReason(
  name: string,
  area: EngineArea,
  mac: MacState,
): Reason | null {
  // The media work needs nothing of macOS but the helper, which every Mac
  // the app runs on has: only whether the Mac is known yet counts. Until
  // it is, toolReason says so for any need.
  if (area === 'media') {
    return mac.status === 'known' ? null : toolReason(name, ['text'], mac);
  }
  // Converting documents has no macOS engine to ask about (see ENGINES).
  if (area === 'document') return null;
  return toolReason(name, [area], mac);
}

/** A downloaded engine's offer, or null where it isn't offered. */
function downloadOffer(
  engine: EngineDefinition,
  sources: EngineSources,
): EngineOffer | null {
  const base = {
    id: engine.id,
    kind: engine.kind,
    area: engine.area,
    name: engine.name,
    reason: null,
  };
  // Shown, greyed with its reason, so the person knows why it can't be
  // had; never offered to download, nor run if it was downloaded before.
  const reason = downloadReason(engine, sources);
  if (reason) {
    return { ...base, ready: false, reason, download: null, onDisk: null };
  }
  if (engine.toolkit) {
    const toolkit = sources.toolkit(engine.toolkit);
    if (!toolkit) return null;
    if (toolkit.installed !== null) {
      return {
        ...base,
        ready: true,
        download: null,
        onDisk: toolkit.installed || null,
      };
    }
    if (toolkit.offered === null) return null;
    // A toolkit is installed whole, from its own archives, by Settings.
    return {
      ...base,
      ready: false,
      download: { parts: [], bytes: toolkit.offered },
      onDisk: null,
    };
  }
  const ids = engine.parts ?? [];
  if (ids.length === 0) return null;
  const missing: DownloadPart[] = [];
  let onDisk = 0;
  for (const id of ids) {
    const kept = sources.installed(id);
    if (kept !== null) {
      onDisk += kept;
      continue;
    }
    // One that can't be downloaded here leaves the engine out: a row that
    // could never be chosen is no use.
    const part = sources.part(id);
    if (!part) return null;
    missing.push(part);
  }
  if (missing.length === 0) {
    const languages = sources.languages?.(engine.id) ?? engine.languages;
    return {
      ...base,
      ready: true,
      download: null,
      onDisk,
      ...(languages && { languages }),
    };
  }
  return {
    ...base,
    ready: false,
    download: {
      parts: missing,
      bytes: missing.reduce((sum, part) => sum + part.bytes, 0),
    },
    onDisk: null,
  };
}

/**
 * The engines the tool called `name` can offer for `area`'s work on this
 * Mac: macOS's always (with its reason, if it can't run), then each
 * downloaded one that is downloaded or can be.
 */
export function engineOffers(
  area: EngineArea,
  name: string,
  sources: EngineSources,
): EngineOffer[] {
  return enginesOf(area).flatMap((engine): EngineOffer[] => {
    if (engine.kind === 'macos') {
      const reason = macosReason(name, area, sources.mac);
      return [
        {
          id: engine.id,
          kind: engine.kind,
          area,
          name: engine.name,
          ready: reason === null,
          reason,
          download: null,
          onDisk: null,
        },
      ];
    }
    const offer = downloadOffer(engine, sources);
    return offer ? [offer] : [];
  });
}

/**
 * The engine a tool runs on when none is chosen: macOS's if it can run
 * here, else one already downloaded, else macOS's, whose reason then says
 * why and what to do. While the Mac is still being asked, macOS's, so the
 * choice doesn't change under the person once it is known.
 */
export function firstEngine(
  offers: readonly EngineOffer[],
): EngineOffer | null {
  const mac = offers.find((offer) => offer.kind === 'macos');
  if (mac && (mac.ready || mac.reason?.code === 'checking')) return mac;
  return (
    offers.find((offer) => offer.kind !== 'macos' && offer.ready) ??
    mac ??
    offers[0] ??
    null
  );
}

/**
 * The engine a tool runs on, from what its Engine option holds: the one
 * chosen, while it is offered and, if downloaded, still there; else the
 * first (see firstEngine), so removing an engine a tool had chosen never
 * leaves it broken.
 */
export function resolveEngine(
  offers: readonly EngineOffer[],
  chosen: string,
): EngineOffer | null {
  const offer = chosen
    ? offers.find((candidate) => candidate.id === chosen)
    : undefined;
  if (!offer || (offer.kind === 'download' && !offer.ready)) {
    return firstEngine(offers);
  }
  return offer;
}

/**
 * The engine a run uses, from what a page or the launcher sent for the
 * Engine option (untrusted), or why it can't run, in words. An engine this
 * area has never had is refused; one it has but that can't be used now
 * gives way as resolveEngine says, and the run then waits on that one.
 */
export function engineForRun(
  area: EngineArea,
  offers: readonly EngineOffer[],
  sent: unknown,
): { offer: EngineOffer } | { problem: string } {
  if (sent !== undefined && sent !== '' && !engineDefinition(area, sent)) {
    return {
      problem: 'That engine can’t be used here. Choose another under Engine.',
    };
  }
  const offer = resolveEngine(offers, typeof sent === 'string' ? sent : '');
  if (!offer) return { problem: 'No engine can do this on this Mac.' };
  if (!offer.ready) {
    return {
      problem: offer.reason?.words ?? `${offer.name} isn’t downloaded yet.`,
    };
  }
  return { offer };
}

/** Whether a row of the Engine menu can be picked: one that can run, or
 *  one that can be downloaded (which opens the sheet first). macOS's, when
 *  it can't run here, is shown greyed. */
export const canChoose = (offer: EngineOffer) =>
  offer.ready || offer.download !== null;

/** A size as the Engine menu and the sheet say it: "465 MB", "2.6 GB". */
export function engineSize(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  if (mb >= 1000) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(mb))} MB`;
}

/** The short words for why an engine can't run, beside its row. */
export function shortReason(
  area: EngineArea,
  reason: Reason | null,
  engine?: EngineDefinition,
): string {
  switch (reason?.code) {
    case 'not-enough-memory':
      return engine?.memory
        ? `Needs ${memorySize(engine.memory)} of memory`
        : 'Needs more memory';
    case 'checking':
      return 'Checking…';
    case 'unknown':
      return 'Couldn’t check this Mac';
    case 'macos-too-old':
      return area === 'media'
        ? 'Needs a newer macOS'
        : `Needs macOS ${FIRST_MACOS[area as HelperNeed]}`;
    case 'not-enabled':
      return 'Apple Intelligence is off';
    case 'not-eligible':
      return 'Needs Apple silicon';
    case 'model-not-ready':
      return 'Getting ready';
    case 'unreadable-file':
      return 'Can’t read this file';
    default:
      return 'Not on this Mac';
  }
}

/** What a row of the Engine menu says on its right: "On this Mac · no
 *  download", "Downloaded · 465 MB", "Download · 552 MB…" (the ellipsis
 *  as a sheet comes first), or why macOS's can't run, as "Needs macOS
 *  26". */
export function offerState(offer: EngineOffer): string {
  if (offer.kind === 'macos') {
    return offer.ready
      ? 'On this Mac · no download'
      : shortReason(offer.area, offer.reason);
  }
  if (!offer.ready && offer.reason) {
    return shortReason(
      offer.area,
      offer.reason,
      engineDefinition(offer.area, offer.id),
    );
  }
  if (offer.ready) {
    return offer.onDisk
      ? `Downloaded · ${engineSize(offer.onDisk)}`
      : 'Downloaded';
  }
  return offer.download
    ? `Download · ${engineSize(offer.download.bytes)}…`
    : 'Not downloaded';
}

/** How a choice another option can't make with an engine is said, greyed
 *  beside it: "Not with macOS’s engine", "Not with Whisper Small". */
export const notWith = (offer: Pick<EngineOffer, 'kind' | 'name'>) =>
  offer.kind === 'macos' ? 'Not with macOS’s engine' : `Not with ${offer.name}`;

// What the page is given.

/** By tool id, the engines each tool that has an Engine option offers. */
export type EngineView = Record<string, EngineOffer[]>;

export const ENGINE_IPC = {
  /** page → main: the EngineView now. */
  view: 'engines:view',
  /** main → page: the EngineView has changed. */
  changed: 'engines:changed',
} as const;

/** What the main window's preload exposes as `window.engines`. */
export interface EnginesApi {
  view(): Promise<EngineView>;
  onChanged(listener: (view: EngineView) => void): () => void;
}
