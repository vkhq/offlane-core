// Toolkits: the native programs and libraries tools depend on (FFmpeg, the
// Office document converter, and later PDF, OCR and AI ones). The app
// doesn't ship them; they are
// downloaded on demand, in groups, from pinned sources (see
// src/toolkits). yt-dlp is never one: the app neither ships nor
// downloads it, and uses one only if the person installed it themselves
// (see ./externalTools.ts). A tool's manifest lists the toolkits it needs in
// `requires`, and the tool can't be used until they are installed; those
// it needs only for some files, in `requiresFor`, are asked for only when
// one of those files is run on.
//
// No Electron, Node or React import: both processes use this file.

export const toolkitIds = ['media', 'documents', 'pdf', 'ocr', 'ai'] as const;

export type ToolkitId = (typeof toolkitIds)[number];

/** Each toolkit's name, for messages that name one. */
export const toolkitNames: Record<ToolkitId, string> = {
  media: 'Media',
  documents: 'Documents',
  pdf: 'PDF',
  ocr: 'Text Recognition',
  ai: 'AI',
};

export const isToolkitId = (value: unknown): value is ToolkitId =>
  toolkitIds.includes(value as ToolkitId);

/**
 * Toolkits a tool needs only for some files, by their extensions (lower
 * case, without the dot), as its manifest's `requiresFor` gives them.
 */
export type FileToolkits = Partial<Record<ToolkitId, readonly string[]>>;

/** A file's extension from its name or path, lower case; '' for none. */
const extensionOf = (name: string) =>
  /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';

/**
 * The toolkits the files called `names` need, of those `requiresFor`
 * names for some files alone, in the order toolkits are listed: none for
 * files that need none, or for no files at all, so a tool's page opens
 * without them.
 */
export function toolkitsForFiles(
  requiresFor: FileToolkits | undefined,
  names: readonly string[],
): ToolkitId[] {
  if (!requiresFor) return [];
  const extensions = new Set(names.map(extensionOf));
  return toolkitIds.filter((id) =>
    (requiresFor[id] ?? []).some((ext) => extensions.has(ext)),
  );
}

/** How an install, update or removal of one toolkit is going. */
export type ToolkitInstallState =
  | { state: 'idle' }
  | { state: 'downloading'; received: number; total: number | null }
  | { state: 'verifying' }
  | { state: 'extracting' }
  | { state: 'checking' }
  | { state: 'error'; message: string };

/** A build of a toolkit offered for this computer. */
export type ToolkitVariantOffer = {
  id: string;
  /** "Standard", "All Codecs". */
  name: string;
  /** One line on what sets it apart, shown under its name. */
  note: string;
  version: string;
  /** Download size in bytes, all its archives together. */
  size: number;
  /** Where it comes from, shown before downloading: "github.com/BtbN". */
  host: string;
  /** A licence the person should see before choosing it, if any. */
  license?: { name: string; url: string };
  /** Installed when no variant is named. */
  default: boolean;
  /**
   * What of `size` is a program the toolkit can do without, which comes
   * with it on some Macs (LibRaw, the camera RAW reader, in the Media
   * toolkit on Apple silicon): each by name, in bytes.
   */
  extras?: { name: string; size: number }[];
};

/** One toolkit, as Settings, the splash screen and the tool pages show it. */
export type ToolkitStatus = {
  id: ToolkitId;
  name: string;
  description: string;
  /** What it contains: "FFmpeg", "FFprobe". */
  contents: string[];
  /** Not offered yet on any computer: its contents are still being chosen. */
  planned: boolean;
  /** What is installed, or null. */
  installed: {
    variant: string;
    version: string;
    /** Bytes on disk, when known. */
    size: number | null;
    /**
     * `user`: downloaded into the app's data folder. `development`: the
     * vendor/ folder of a development checkout, which can't be removed here.
     */
    source: 'user' | 'development';
  } | null;
  /** The builds offered for this computer; empty if none is. */
  offers: ToolkitVariantOffer[];
  /** The installed variant has a newer version on offer, or the build on
   *  offer has a program the installed one lacks. */
  updateAvailable: boolean;
  /**
   * While an update is available: what it downloads, in bytes, and what it
   * adds that the installed build lacks, by name ("LibRaw"). An update that
   * only adds a program downloads only that program.
   */
  update?: { size: number; adds: string[] };
  install: ToolkitInstallState;
};

/** What the preload exposes to the page as `window.toolkits`. */
export type ToolkitsApi = {
  list(): Promise<ToolkitStatus[]>;
  /**
   * Downloads, checks and switches to a toolkit: its default variant, or
   * `variant`. Also how an installed toolkit is updated or changes variant.
   */
  install(id: ToolkitId, variant?: string): Promise<ToolkitStatus[]>;
  cancel(id: ToolkitId): Promise<void>;
  remove(id: ToolkitId): Promise<ToolkitStatus[]>;
  /** Fetches the signed toolkit feed, if the app has one, for updates. */
  checkForUpdates(): Promise<ToolkitStatus[]>;
  onChanged(cb: (list: ToolkitStatus[]) => void): () => void;
};

/** The toolkits in `required` that `list` says aren't installed. */
export const missingToolkits = (
  required: readonly ToolkitId[] | undefined,
  list: readonly ToolkitStatus[],
): ToolkitStatus[] =>
  (required ?? []).flatMap((id) => {
    const status = list.find((toolkit) => toolkit.id === id);
    return status && !status.installed ? [status] : [];
  });

/** Whether `status` is downloading, checking or unpacking right now. */
export const isInstalling = (status: ToolkitStatus) =>
  status.install.state !== 'idle' && status.install.state !== 'error';
