// Runs tools' handlers: one job per input file or link (or one for all of
// them, for a tool that combines its inputs), a few at a time.
// Each job gets a context with what it needs (its input, its checked option
// values, FFmpeg, a place for its output and a way to report progress), so a
// handler is only the work itself. A job that fails or is cancelled has its
// unfinished outputs deleted.
//
// What a run under way is writing is noted on disk as it is claimed (see
// UNDER_WAY_FILE), so a core that was killed mid-run, and so never deleted
// them, deletes those half-made files when it next starts.
//
// No Electron import, so it can be driven by plain Node in tests.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  LOCAL_CONNECTION,
  isOwnerKey,
  onConnection,
  type OwnerKey,
  ownerKey,
} from '../../shared/core/owner';
import type { Principal } from '../../shared/core/principal';
import {
  type ListShown,
  type OptionValues,
  type Options,
  type ToolJob,
  engineChoiceProblem,
  engineOption,
  isShown,
  macChoiceProblem,
  onEngines,
  onlyTickets,
  parseValues,
} from '../../shared/tools';
import type { MacChoices, Reason } from '../../shared/helper/reasons';
import {
  type EngineArea,
  type EngineOffer,
  engineForRun,
} from '../../shared/engines';
import {
  type EngineFiles,
  offersForFiles,
  runToolkits,
} from '../../shared/media/engines';
import { isTimed, playsSource, textKindOf } from '../../shared/textResult';
import { validateUrl } from '../engine/args';
import { run } from '../engine/runner';
import { isFile } from '../files';
import {
  isJournal,
  journalFiles,
  type JournalEntry,
  undoRenames,
} from './journal';
import { undoWords } from '../../shared/rename/run';
import type { ToolkitId } from '../../shared/toolkits';
import type { ResolvedFfmpeg } from '../engine/binaries';
import { ToolkitMissingError } from '../toolkits/store';
import { openKeptSync } from '../storage/kept';
import {
  lookSaved,
  readSavedPrint,
  type SavedPrint,
  type SavedRecord,
} from '../storage/savedFiles';
import { plainFileError } from './output';
import { savedPlaceOf } from './saveWhy';
import {
  canWrite,
  type ChosenFolder,
  isSavePlace,
  outputFolder,
  realFolder,
  type SavedAway,
  type SavePlace,
} from './outputFolder';

/** Where a run's results would go, for one of its inputs (see savesTo):
 *  beside it, or in the save folder; and why not beside it, or that its
 *  tool changes it where it is. */
export type SavesTo = {
  input: string;
  to: 'beside' | 'download-folder';
  why?: SavedAway | 'in-place';
};

export type HandlerContext<V> = {
  /** An absolute file path, or an http(s) link: the first of `inputs`. */
  input: string;
  /** Every input of this job, in the order given: just `input`, unless the
   *  handler `combines` its inputs. */
  inputs: string[];
  values: V;
  /** Aborted when the job is cancelled; pass it to `run`. */
  signal: AbortSignal;
  /** Reports 0–100, or null while it cannot tell. */
  progress: (percent: number | null) => void;
  /** A short line shown with the finished job, for something the person
   *  should know about it ("This video had no sound."). The last one wins. */
  note: (text: string) => void;
  /** What the job has made so far, shown on its card while it runs (a
   *  transcript's words as they are heard). The last one wins; it goes
   *  when the job ends. A preview has none. */
  partial?: (text: string) => void;
  /** Says the job has found work that can take a few minutes (a scan's
   *  pages to recognize), for its card to say so while it runs. A preview
   *  has none. */
  slow?: () => void;
  /** Says what the job is doing while its progress can't move, for a step
   *  that can take a while with nothing to count ("Getting text
   *  recognition ready…"), for its card to say; null once it has passed.
   *  It goes when the job ends. A preview has none. */
  step?: (text: string | null) => void;
  /**
   * A new path in the output folder, named after the input with `suffix`
   * and the extension `ext`, never one that exists or that another job is
   * to write. It counts as the job's output once the job succeeds, and is
   * deleted if it does not.
   */
  outputPath: (suffix: string, ext: string) => string;
  /** A path `outputPath` gave won't be used: whatever is there is not the
   *  job's, so it is neither listed nor deleted. */
  unusedPath?: (file: string) => void;
  /**
   * As `outputPath`, but named `name` rather than after the input: a name
   * the person chose, which the handler has already made safe. In `folder`
   * if given, which must be one `outputFolder` made for this job.
   */
  namedPath?: (name: string, ext: string, folder?: string) => string;
  /**
   * A new, empty folder in the output folder, named `name` ("Lease pages",
   * or "Lease pages (2)" if that is there), for a job that makes several
   * files. If the job fails or is cancelled, it is deleted with the job's
   * outputs, unless something else was put in it meanwhile.
   */
  outputFolder?: (name: string) => string;
  /**
   * Claims `folder`, which the handler has just made beside one of the
   * job's outputs and has written nothing into yet, as the job's own, with
   * all it will hold: a work folder, or the folder an HTML page's pictures
   * go in. From then on the queue owns it: it is listed with the job's
   * folders and taken whole if the job fails or is cancelled, or by the
   * next start if the core is killed first. Throws for anything else.
   */
  claimFolder?: (folder: string) => void;
  /** The FFmpeg in use; throws if there is none. */
  ffmpeg: () => { ffmpeg: string; ffprobe: string };
  /** The path of a toolkit's program, as `ToolHandler.programs` named it;
   *  throws, as the run's check did, if it isn't there now. Absent only
   *  in tests that build a context of their own. */
  program?: (toolkit: ToolkitId, name: string) => string;
  /** Runs a program with an argv array, never a shell (engine/runner.ts). */
  run: typeof run;
  /** What the tool's list showed of its inputs, in their order, when it was
   *  run from its page (see ListShown); none otherwise. */
  shown?: ListShown;
  /** Keeps what the job renamed in place, for Undo (see journal.ts): for
   *  a handler that changes its inputs rather than making files. */
  journal?: (entries: JournalEntry[]) => void;
};

/** A tool's back end: its handler.ts exports one as its default. */
export type ToolHandler<O extends Options = Options> = {
  /** The tool's options.ts, which the page's values are checked against. */
  options: O;
  /** What the tool works on. Files by default. */
  accepts?: 'files' | 'links' | 'both';
  /** Takes all its inputs in one job, in order (as Merge does), instead of
   *  one job each. */
  combines?: boolean;
  /** Takes folders as well as files (Batch Rename renames them). */
  folders?: boolean;
  /** Changes its inputs where they are and saves nothing: no save folder
   *  is looked for, so nothing is said of one. */
  inPlace?: boolean;
  /**
   * The toolkit programs a run with these values on these files needs,
   * beyond its tool's toolkits: Convert Images' Camera's Preview needs the
   * Media toolkit's offlane-raw, and only for RAW files. Checked as the
   * run is added, so a missing one is offered as a missing toolkit is, and
   * held while it runs, so the toolkit isn't removed under it.
   */
  programs?: (
    values: OptionValues<O>,
    inputs: readonly string[],
  ) => readonly { toolkit: ToolkitId; name: string }[];
  /** Can be run as a preview (see ToolQueue.preview): its page shows what
   *  it will make before it is run, as Video to GIF does. */
  previews?: boolean;
  /** What its preview makes, where that is less than a run: one frame of
   *  the video with its subtitles, not the whole video. A run's own work
   *  if none. */
  preview?: (context: HandlerContext<OptionValues<O>>) => Promise<void>;
  run: (context: HandlerContext<OptionValues<O>>) => Promise<void>;
};

/**
 * The toolkits a run of `handler` on the files called `names` needs for
 * the programs it runs (see ToolHandler.programs), with the values a run
 * starts from: what the launcher's rows say is missing before anything is
 * run, as the queue would refuse it.
 */
export function programToolkits(
  handler: Pick<ToolHandler, 'options' | 'programs'>,
  names: readonly string[],
): ToolkitId[] {
  if (!handler.programs) return [];
  const needs = handler.programs(parseValues(handler.options, {}), names);
  return [...new Set(needs.map(({ toolkit }) => toolkit))];
}

/** Why a tool that changes files where they are refused a run. */
export const LEFT_ALONE =
  'The Offlane folder is left as it is. Only results in its data folder can be changed.';

export type QueueDeps = {
  handlers: Map<string, ToolHandler>;
  getFfmpeg: () => ResolvedFfmpeg | null;
  /** The toolkits each tool needs, from its manifest's `requires`. A tool
   *  with an Engine option needs them only on an engine that uses them
   *  (see runToolkits): macOS's media engine needs no FFmpeg. */
  requirements?: Map<string, readonly ToolkitId[]>;
  /** Throws ToolkitMissingError for the first of `ids` not installed. */
  assertToolkits?: (ids: readonly ToolkitId[]) => void;
  /** The path of a toolkit's program; throws ToolkitMissingError, or why
   *  in words, if there is none (see Toolkits.program). Without this, no
   *  run that names one can be added. */
  program?: (toolkit: ToolkitId, name: string) => string;
  /** Where outputs are saved: the app's save folder. */
  getOutputDir: () => string;
  /** Where results go unless a run says: the save folder, or beside the
   *  file run on, as the person chose. The save folder without this. */
  savePlace?: () => SavePlace;
  /** Whether a folder is one of Offlane's own for the moment (pasted,
   *  recorded): never saved beside. */
  temporary?: (dir: string) => boolean;
  /** Whether a folder is one Offlane deletes files from by itself (its
   *  captures): never saved beside, and the job says so. */
  cleared?: (dir: string) => boolean;
  /** Whether results can be written in a folder; a fake in tests. */
  canWrite?: (dir: string) => boolean;
  /** Whether a tool that changes files where they are (Batch Rename) must
   *  leave a file or folder alone, as it is the Offlane folder, in its own
   *  part of it, or holds it. None is without it. */
  leftAlone?: (file: string) => boolean;
  /** How many jobs run at once. */
  concurrency?: number;
  /** Where finished runs are kept, so they are still listed after the app
   *  restarts (as downloads are). None keeps them in memory only. */
  file?: string;
  /** Why this Mac can't run a tool now (see shared/helper/reasons.ts);
   *  null when it can. */
  macReason?: (toolId: string) => Reason | null;
  /** This Mac's lists, which a language option's value must be one of.
   *  Without this, a value need only look like a language code. */
  macChoices?: () => MacChoices;
  /** The engines a tool with an Engine option offers now (see
   *  main/engines). Without this, such a tool can't run. */
  engineOffers?: (toolId: string) => EngineOffer[];
  /** The engine `area`'s work runs on for a tool whose Engine option is
   *  for other work, or that has none (see firstEngineFor): what hears
   *  Burn In Subtitles' speech. */
  areaEngine?: (toolId: string, area: EngineArea) => EngineOffer | null;
};

/** A finished run as it is kept on disk. */
type SavedRun = {
  job: ToolJob;
  inputs: string[];
  outputs: string[];
  /** What each of `outputs` was as the run ended, in the same order; none
   *  in a run kept from before this was noted. */
  prints?: (SavedPrint | null)[];
  journal?: KeptJournal;
  /** Whom it belongs to, and who started it; a run kept before these were
   *  noted has neither, and is read as the app's. */
  owner?: OwnerKey;
  by?: Principal;
};

/**
 * A file a recipe's run saved, kept in the same list as the finished runs:
 * its steps' jobs are the recipe's and leave the list as they end, so what
 * it saved is noted on its own. An older Offlane passes over one, as it
 * has no job.
 */
type SavedResult = {
  /** Its full path. */
  saved: string;
  /** What it was as it was saved. */
  print: SavedPrint;
  /** When its run was asked for (ms). */
  since: number;
};

/** The owner of a run that no page or connection started: one the app
 *  started itself, or one kept from before runs had owners. */
export const APP_ITSELF: OwnerKey = ownerKey(LOCAL_CONNECTION, 'app');

/** Who started a run, and whom it belongs to. */
export type RunBy = { owner: OwnerKey; by: Principal };

/** A run that has ended, for whoever counts runs: its tool, how it ended
 *  and how long it worked. Nothing of what it ran on or made, why it
 *  failed, or which caller started it. */
export type RunEnded = {
  toolId: string;
  status: 'done' | 'failed' | 'cancelled';
  /** How long its work took, in milliseconds: none for a run cancelled
   *  while it still waited its turn. */
  ms: number;
  /** The kind of caller that started it. */
  by: Principal['kind'];
  /** The app itself started it, and no page or connection. */
  own: boolean;
};

/** Whom a run belongs to, as the queue knows it. */
export type RunOwner = RunBy & {
  /** Whether the connection it was started on is still open. Every
   *  connection from before a restart is closed, so a kept run is held by
   *  none, and a connection's runs are let go of when it closes. */
  held: boolean;
};

/** A principal read back from disk; anything not well formed is the app. */
function keptPrincipal(value: unknown): Principal {
  const { kind, grant, name } = (value ?? {}) as Record<string, unknown>;
  if (kind === 'launcher') return { kind };
  if (
    kind === 'grant' &&
    typeof grant === 'string' &&
    grant.length <= 128 &&
    typeof name === 'string' &&
    name.length <= 256
  ) {
    return { kind, grant, name };
  }
  return { kind: 'app' };
}

/** What a run renamed in place, and whether Undo has renamed it back. */
type KeptJournal = { entries: JournalEntry[]; undone: boolean };

/** The file beside the kept runs that names what runs under way are
 *  writing, their outputs and the folders made for them, one JSON line
 *  each: a claim is added at its end, so a run claiming thousands of pages
 *  doesn't write the whole list each time. */
export const UNDER_WAY_FILE = 'under-way.json';

/** One output or folder of a run under way, when it was claimed, and the
 *  real path of the folder it is in then. */
type UnderWay = {
  path: string;
  since: number;
  in: string;
  folder?: true;
  /** A folder that is the run's whole, with all it holds (see
   *  HandlerContext.claimFolder). */
  whole?: true;
};

/** The real path of the folder `file` is in, or null if it can't be found. */
function realParent(file: string): string | null {
  try {
    return realpathSync(path.dirname(file));
  } catch {
    return null;
  }
}

/** Whether `item` names a path in the very folder it was claimed in: not
 *  one reached now through a link put in that folder's place. */
const stillIn = (item: Partial<UnderWay>): item is UnderWay =>
  typeof item.path === 'string' &&
  path.isAbsolute(item.path) &&
  typeof item.since === 'number' &&
  typeof item.in === 'string' &&
  realParent(item.path) === item.in;

/** How far a file's time may be before its claim and still be the run's:
 *  some disks keep times to the second only. */
const clockSlackMs = 2000;

/**
 * Deletes a file a run claimed, half made or not wanted any more. Only a
 * file, never a link, and only one changed since it was claimed: a file put
 * there later with an older time, as a copy keeps, is the person's.
 */
function removeClaimedFile(item: Partial<UnderWay>) {
  if (!stillIn(item)) return;
  try {
    const stat = lstatSync(item.path);
    if (stat.isFile() && stat.mtimeMs >= item.since - clockSlackMs) {
      rmSync(item.path, { force: true });
    }
  } catch {
    // Gone already.
  }
}

/**
 * Deletes a folder a run claimed whole, with all it holds. Only a real
 * folder, not a link, and one made since it was claimed, so one put there
 * later, which keeps its older time, is the person's.
 */
function removeClaimedFolder(item: Partial<UnderWay>) {
  if (!stillIn(item)) return;
  try {
    const stat = lstatSync(item.path);
    const made = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs;
    if (stat.isDirectory() && made >= item.since - clockSlackMs) {
      rmSync(item.path, { recursive: true, force: true });
    }
  } catch {
    // Gone already.
  }
}

/**
 * Deletes what runs under way had made when the core was stopped without
 * deleting it (killed, or the Mac lost power), as `file` lists it, then
 * the list. A folder made for files goes only once nothing is left in it.
 * What `ours` names is a run's under way in this process, and stays.
 */
export function clearUnderWay(
  file: string,
  ours: (file: string) => boolean = () => false,
): void {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  // A line cut short by the kill was a claim nothing was written to yet.
  const items: Partial<UnderWay>[] = [];
  for (const line of text.split('\n')) {
    try {
      const item: unknown = JSON.parse(line);
      if (typeof item === 'object' && item !== null) items.push(item);
    } catch {
      // Not a whole line.
    }
  }
  const files = items.filter((item) => !item?.folder && !item?.whole);
  const folders = items.filter((item) => item?.folder);
  const wholes = items.filter((item) => item?.whole);
  const notOurs = ({ path: at }: Partial<UnderWay>) =>
    typeof at !== 'string' || !ours(at);
  for (const item of files.filter(notOurs)) removeClaimedFile(item);
  for (const item of wholes.filter(notOurs)) removeClaimedFolder(item);
  for (const item of folders) {
    if (stillIn(item) && !ours(item.path)) {
      removeMadeFolder(item.path);
    }
  }
  rmSync(file, { force: true });
}

/** How many finished runs are kept; the oldest go first. */
const keptRuns = 500;

/**
 * How many files recipes saved are kept; the oldest go first. Counted apart
 * from the runs, so many small results never take a tool's run off the list,
 * nor the other way round. Each is looked at as the launcher shows its
 * recent results, and written each time the list is, which is what keeps
 * this from being far larger.
 */
export const KEPT_RESULTS = 5_000;

/** How long a file a recipe saved may wait to be written down: a run saves
 *  many in a row. */
const RESULTS_WAIT_MS = 1_000;

/** A recipe's result read back from disk; null for one not well formed, as
 *  only its name would be left to know it by. */
function readSavedResult(value: unknown): SavedResult | null {
  const { saved, print, since } = (value ?? {}) as Record<string, unknown>;
  if (typeof saved !== 'string' || !path.isAbsolute(saved)) return null;
  if (saved.includes('\0') || typeof since !== 'number') return null;
  const was = readSavedPrint(print);
  return was?.file ? { saved, print: was, since } : null;
}

/** Whether a file has surely gone: its folder is there without it. One on a
 *  disk that isn't connected, or that can't be looked at now, may be back. */
function hasGone(file: string): boolean {
  try {
    return (
      !lstatSync(file, { throwIfNoEntry: false }) &&
      existsSync(path.dirname(file))
    );
  } catch {
    return false;
  }
}

const finished = (status: ToolJob['status']) =>
  status === 'done' || status === 'failed' || status === 'cancelled';

type Entry = {
  job: ToolJob;
  /** The full paths or links, which the page never sees. */
  inputs: string[];
  handler: ToolHandler;
  values: OptionValues<Options>;
  controller: AbortController;
  /** Full paths of what it wrote, or is writing. */
  outputs: string[];
  /** What each of them was as it ended (see SavedRun). */
  prints?: (SavedPrint | null)[];
  /** Folders it made for its outputs. */
  folders: string[];
  /** Folders it claimed as its own whole (see HandlerContext.claimFolder),
   *  which go with all they hold. */
  owned?: string[];
  /** Each of its outputs and folders as claimed, by path. */
  claimed?: Map<string, UnderWay>;
  /** Its work has ended: what it made is no longer under way. */
  settled?: boolean;
  /** Where it was asked to save, for this run alone. */
  place?: SavePlace;
  /** The folder its outputs go in, already chosen, in place of the save
   *  folder and `place`: an AI app's own results folder. */
  saveDir?: string;
  /** What its tool's list showed when it was run. */
  shown?: ListShown;
  /** It is a step of a recipe's run: never written down. */
  step?: boolean;
  /** Its first input is a file a download saved. */
  download?: boolean;
  /** What it renamed in place, once done. */
  journal?: KeptJournal;
  /** Whom it belongs to and who started it (see RunOwner). */
  owner: RunOwner;
  /** When its work began; not set while it waits its turn. */
  startedAt?: number;
};

export class ToolQueue extends EventEmitter<{
  'job-updated': [ToolJob];
  'job-removed': [string];
  'run-ended': [RunEnded];
}> {
  private entries = new Map<string, Entry>();
  /** The files recipes saved, oldest first. */
  private results: SavedResult[] = [];
  /** Set as those read back include some of files that have gone, which are
   *  still written in the list. */
  private forgot = false;
  /** Set while some of those wait to be written down. */
  private resultsWait: NodeJS.Timeout | null = null;
  /** Set once everything was stopped, for quitting: nothing waits then. */
  private stopped = false;
  private running = 0;
  /** Whether what an earlier core left under way has been cleared. */
  private cleared = false;
  /** Each run under way, until it has ended and cleaned up after itself. */
  private starts = new Set<Promise<void>>();
  /** Where what runs under way are writing is noted, if runs are kept. */
  private readonly underWayFile: string | null;
  /** Set when the kept list is to be left as it is: it is never written. */
  private held = false;
  /** Holds on new runs, as while the save folder moves: none starts while
   *  there is one. */
  private holds = 0;

  constructor(private deps: QueueDeps) {
    super();
    this.underWayFile = deps.file
      ? path.join(path.dirname(deps.file), UNDER_WAY_FILE)
      : null;
    this.load();
  }

  /**
   * Takes back the runs kept from before: finished ones whose outputs are
   * all still there, and failed or cancelled ones. A run that was under way
   * when the app quit was stopped then, so none is kept.
   */
  private load() {
    if (!this.deps.file) return;
    // A list in a newer form is left as it is, and none of this run's
    // results are written over it; one that can't be read is set aside.
    const opened = openKeptSync(this.deps.file, { shape: 'list' });
    if (opened.state === 'held') this.held = true;
    if (opened.state !== 'read') return;
    const saved = opened.value as SavedRun[];
    for (const run of saved) {
      const result = readSavedResult(run);
      if (result) {
        if (hasGone(result.saved)) this.forgot = true;
        else this.keepResult(result);
        continue;
      }
      const { job, inputs, outputs, prints, journal, owner, by } = run ?? {};
      if (!job?.id || !finished(job.status) || !Array.isArray(outputs)) {
        continue;
      }
      if (job.status === 'done' && !outputs.every((file) => existsSync(file))) {
        continue;
      }
      // A journal that doesn't read back can't be undone, and says so.
      const kept =
        job.status === 'done' &&
        journal &&
        isJournal(journal.entries) &&
        typeof journal.undone === 'boolean'
          ? { entries: journal.entries, undone: journal.undone }
          : undefined;
      this.entries.set(job.id, {
        job: { ...job, canUndo: !!kept && !kept.undone },
        ...(kept && { journal: kept }),
        inputs: Array.isArray(inputs) ? inputs : [],
        // It won't run again; only its record and outputs are used.
        handler: this.deps.handlers.get(job.toolId) ?? {
          options: {},
          run: async () => {},
        },
        values: {} as OptionValues<Options>,
        controller: new AbortController(),
        outputs,
        // One that doesn't read back is of a file that can't be told.
        ...(prints !== undefined && {
          prints: outputs.map((_, at) =>
            readSavedPrint(Array.isArray(prints) ? prints[at] : null),
          ),
        }),
        folders: [],
        owner: {
          owner: isOwnerKey(owner) ? owner : APP_ITSELF,
          by: keptPrincipal(by),
          held: false,
        },
      });
    }
  }

  /** Writes the finished runs down, newest first, then what recipes saved,
   *  by way of a temporary file, so a crash mid-write never leaves half a
   *  list. */
  private save() {
    if (this.resultsWait) clearTimeout(this.resultsWait);
    this.resultsWait = null;
    const { file } = this.deps;
    if (!file || this.held) return;
    const runs: SavedRun[] = [...this.entries.values()]
      .filter((entry) => finished(entry.job.status) && !entry.step)
      .sort((a, b) => b.job.createdAt - a.job.createdAt)
      .slice(0, keptRuns)
      .map(({ job, inputs, outputs, prints, journal, owner }) => ({
        job,
        inputs,
        outputs,
        ...(prints && { prints }),
        ...(journal && { journal }),
        owner: owner.owner,
        by: owner.by,
      }));
    const partial = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(partial, JSON.stringify([...runs, ...this.results]));
      renameSync(partial, file);
    } catch (error) {
      // A disk too full for the whole list leaves the last one, and not
      // half of this one beside it.
      rmSync(partial, { force: true });
      console.error('Could not keep the tool runs:', error);
    }
  }

  /**
   * The page's values for `handler`, checked: refused if this Mac can't run
   * the tool or a language option names one it doesn't have, else as
   * parseValues takes them, with a password option holding only a ticket.
   * `files` names what the run works on, which an engine may not read.
   * For a tool with an Engine option, refused too, in the words it always
   * was, when a toolkit the engine it runs on uses isn't installed. Where
   * no engine can run and another is offered, its toolkit comes first, as
   * installing it is the way on.
   */
  private checkedValues(
    toolId: string,
    handler: ToolHandler,
    raw: unknown,
    files: EngineFiles,
  ): Record<string, unknown> {
    // A tool with an Engine option runs on the engine it resolves to, which
    // must be able to run; macOS's reason holds back only that engine.
    const withEngine = engineOption(handler.options);
    const requires = this.deps.requirements?.get(toolId) ?? [];
    const sent =
      typeof raw === 'object' && raw !== null
        ? (raw as Record<string, unknown>)
        : {};
    const offers = withEngine
      ? offersForFiles(toolId, this.deps.engineOffers?.(toolId) ?? [], files)
      : [];
    const chosen = withEngine
      ? engineForRun(withEngine[1].area, offers, sent[withEngine[0]])
      : null;
    if (chosen && 'problem' in chosen) {
      // Another engine is the way on: its toolkit first, if it has one.
      if (offers.length > 1) this.deps.assertToolkits?.(requires);
      throw new Error(chosen.problem);
    }
    // A tool with no Engine option has had its toolkits checked already.
    if (chosen) {
      this.deps.assertToolkits?.(runToolkits(requires, chosen.offer, files));
    }
    const reason = withEngine ? null : this.deps.macReason?.(toolId);
    if (reason) throw new Error(reason.words);
    const mac = this.deps.macChoices?.();
    // Each language option is checked against the languages of the engine
    // that does its work: a downloaded one has its own.
    const seen = mac
      ? onEngines(handler.options, mac, raw, (area) =>
          chosen && chosen.offer.area === area
            ? chosen.offer
            : (this.deps.areaEngine?.(toolId, area) ?? null),
        )
      : null;
    const options = seen?.options ?? handler.options;
    const choices = seen?.choices;
    const given = seen ? seen.raw : raw;
    const problem = choices && macChoiceProblem(options, given, choices);
    if (problem) throw new Error(problem);
    const values = parseValues(options, given, choices) as Record<
      string,
      unknown
    >;
    if (withEngine && chosen) {
      // The handler, History and the summary get the engine that runs.
      values[withEngine[0]] = chosen.offer.id;
      const unfit = engineChoiceProblem(handler.options, values, chosen.offer);
      if (unfit) throw new Error(unfit);
    }
    return onlyTickets(handler.options, values);
  }

  /** The ids of the tools that have a handler. */
  connected(): string[] {
    return [...this.deps.handlers.keys()];
  }

  /** Whether a tool's runs take files, links or both. */
  takes(toolId: string): NonNullable<ToolHandler['accepts']> {
    return this.deps.handlers.get(toolId)?.accepts ?? 'files';
  }

  /** A tool's options; none, if it has no handler. */
  optionsOf(toolId: string): Options | undefined {
    return this.deps.handlers.get(toolId)?.options;
  }

  list(): ToolJob[] {
    return [...this.entries.values()].map((entry) => entry.job);
  }

  /**
   * The runs queued or running, each with the engine its Engine option
   * resolved to (none for a tool without one), so what they use isn't
   * removed under them.
   */
  underWay(): {
    job: ToolJob;
    engine: { area: EngineArea; id: string } | null;
    toolkits: ToolkitId[];
  }[] {
    return [...this.entries.values()].flatMap((entry) => {
      if (finished(entry.job.status)) return [];
      const option = engineOption(entry.handler.options);
      const id = option && entry.values[option[0]];
      // The toolkits of the programs it runs, besides its tool's.
      const programs =
        entry.handler.programs?.(entry.values, entry.inputs) ?? [];
      return [
        {
          job: entry.job,
          engine:
            option && typeof id === 'string'
              ? { area: option[1].area, id }
              : null,
          toolkits: [...new Set(programs.map((need) => need.toolkit))],
        },
      ];
    });
  }

  /** Whom a run belongs to, or undefined for one not listed. */
  ownerOf(id: string): RunOwner | undefined {
    const owner = this.entries.get(id)?.owner;
    return owner && { ...owner };
  }

  /**
   * Lets go of the runs started on `connection`, which has closed. They
   * carry on, as work the person started does, but belong to no page now,
   * as a run whose window closed does.
   */
  releaseConnection(connection: string) {
    for (const entry of this.entries.values()) {
      if (onConnection(entry.owner.owner, connection)) {
        entry.owner.held = false;
      }
    }
  }

  /**
   * The tool a finished job ran and the values it ran with, for what to
   * offer next for what it made. A run kept from before the core last
   * started has no values: they aren't written down.
   */
  ranWith(
    id: string,
  ): { toolId: string; values: Readonly<Record<string, unknown>> } | undefined {
    const entry = this.entries.get(id);
    if (entry?.job.status !== 'done') return undefined;
    return { toolId: entry.job.toolId, values: { ...entry.values } };
  }

  /** Full paths of a finished job's outputs. */
  outputsOf(id: string): string[] {
    const entry = this.entries.get(id);
    return entry?.job.status === 'done' ? entry.outputs : [];
  }

  /**
   * Notes a file a recipe's run has just saved, as it is now, with what
   * tools' own runs saved: known from this moment, so no rule takes it while
   * the run goes on, and written down soon after. One that has gone already
   * isn't noted.
   */
  noteSaved(file: string, since: number): void {
    const print = lookSaved(file);
    if (!print?.file) return;
    this.keepResult({ saved: file, print, since });
    if (this.stopped) return this.save();
    if (this.resultsWait || !this.deps.file) return;
    this.resultsWait = setTimeout(() => this.save(), RESULTS_WAIT_MS);
    // Stopping writes what still waits.
    this.resultsWait.unref();
  }

  /** Adds a recipe's result, letting go of the oldest past the limit. */
  private keepResult(result: SavedResult): void {
    this.results.push(result);
    if (this.results.length > KEPT_RESULTS) this.results.shift();
  }

  /** What finished jobs and recipes saved, as each file was then. */
  savedRecords(): SavedRecord[] {
    const runs = [...this.entries.keys()].flatMap(
      (id) => this.savedRecordOf(id) ?? [],
    );
    const results = this.results.map(
      ({ saved, print, since }): SavedRecord => ({
        files: [saved],
        prints: [print],
        since,
      }),
    );
    return [...runs, ...results];
  }

  /** What one finished job saved; undefined for one that saved nothing, or
   *  isn't listed. */
  savedRecordOf(id: string): SavedRecord | undefined {
    const entry = this.entries.get(id);
    if (entry?.job.status !== 'done' || entry.outputs.length === 0) {
      return undefined;
    }
    const { job, outputs, prints } = entry;
    return {
      files: outputs,
      ...(prints && { prints }),
      since: job.createdAt,
      ...(job.outputSize !== undefined && { size: job.outputSize }),
    };
  }

  /** Whether a job ended done having saved nothing, as a file already as
   *  small as it gets does. Never one that works in place, which changes
   *  files without saving new ones. */
  savedNothing(id: string): boolean {
    const entry = this.entries.get(id);
    return (
      entry?.job.status === 'done' &&
      entry.outputs.length === 0 &&
      !entry.handler.inPlace
    );
  }

  /** What Show in Finder shows of a finished job: its outputs, or for one
   *  that renamed in place, the files it renamed, where they are now. */
  shownFiles(id: string): string[] {
    const entry = this.entries.get(id);
    if (entry?.job.status !== 'done') return [];
    if (!entry.journal) return entry.outputs;
    return journalFiles(entry.journal.entries, entry.journal.undone);
  }

  /**
   * Renames back what a finished run renamed in place, as far as it can,
   * and says what it did: once, so a second Undo, however quick, finds
   * nothing to do. What it did is the run's note from then on.
   */
  undo(id: string): string {
    const entry = this.entries.get(id);
    const journal = entry?.job.status === 'done' ? entry.journal : undefined;
    if (!entry || !journal || journal.undone)
      return undoWords({ back: 0, moved: [], taken: [], failed: [] });
    journal.undone = true;
    const words = undoWords(
      undoRenames(journal.entries, randomUUID().slice(0, 4)),
    );
    this.update(entry, { canUndo: false, note: words });
    this.save();
    return words;
  }

  /** The files and links a job runs on, as given: for those in the core
   *  that follow runs on a file, never for a page. */
  inputsOf(id: string): string[] {
    return [...(this.entries.get(id)?.inputs ?? [])];
  }

  /** Folders a finished job made for its outputs, as `outputFolder` gave
   *  them, and those it claimed whole: none for one that saved its files
   *  directly. */
  foldersOf(id: string): string[] {
    const entry = this.entries.get(id);
    return entry?.job.status === 'done'
      ? [...entry.folders, ...(entry.owned ?? [])]
      : [];
  }

  /** Folders a finished job claimed as its own whole (see
   *  HandlerContext.claimFolder): they go with its outputs, whatever they
   *  hold. */
  ownedFoldersOf(id: string): string[] {
    const entry = this.entries.get(id);
    return entry?.job.status === 'done' ? [...(entry.owned ?? [])] : [];
  }

  /** What a finished job's output `file` was made from: its first input. */
  inputOf(file: string): string | undefined {
    for (const entry of this.entries.values()) {
      if (entry.job.status === 'done' && entry.outputs.includes(file)) {
        return entry.inputs[0];
      }
    }
    return undefined;
  }

  /**
   * The file a finished transcript was made from, to play from its times:
   * only for a run of a tool whose times are its source's (see
   * playsSource), that made one subtitle file, from a file rather than a
   * link. Undefined for anything else.
   */
  sourceOf(id: string): string | undefined {
    const entry = this.entries.get(id);
    if (entry?.job.status !== 'done' || !playsSource(entry.job.toolId)) {
      return undefined;
    }
    const [output] = entry.outputs;
    const kind = entry.outputs.length === 1 ? textKindOf(output) : null;
    const [source] = entry.inputs;
    if (!kind || !isTimed(kind) || !source || !path.isAbsolute(source)) {
      return undefined;
    }
    return source;
  }

  /**
   * Starts one job per input. Everything is checked first, so a bad input
   * starts nothing: files must exist, links must be http(s), and the tool
   * must take that kind of input. A file option's value is the path of the
   * file sent for it in `attachments` (checked the same way), or '' if none
   * was: never what the page put in `values`.
   */
  run(
    toolId: string,
    request: {
      files: string[];
      links: string[];
      values: unknown;
      attachments?: Record<string, string>;
      /** Where to save, this once, instead of where Settings says. */
      place?: SavePlace;
      /** The folder to save in, already chosen and made, in place of the
       *  save folder and `place`. */
      saveDir?: string;
      /** What the tool's list showed (see ListShown), already checked. */
      shown?: ListShown;
      /** Where in `files` those a download saved are, which a finished
       *  job run on one says, as the answer before it did. */
      downloads?: readonly number[];
      /** It is a step of a recipe's run, which takes its jobs off the list
       *  as they end: they are never written down. */
      step?: boolean;
    },
    /** Whom its jobs belong to: the app itself unless said. */
    who: RunBy = { owner: APP_ITSELF, by: { kind: 'app' } },
  ): ToolJob[] {
    const handler = this.deps.handlers.get(toolId);
    if (!handler) throw new Error(`This tool isn't connected yet.`);
    // Checked here as well as on the page, so a page can't skip it: first,
    // for a tool with no Engine option; for one with, once the engine its
    // files resolve to is known (see checkedValues).
    if (!engineOption(handler.options)) {
      this.deps.assertToolkits?.(this.deps.requirements?.get(toolId) ?? []);
    }
    const accepts = handler.accepts ?? 'files';
    if (request.files.length > 0 && accepts === 'links') {
      throw new Error('This tool works on links, not files.');
    }
    if (request.links.length > 0 && accepts === 'files') {
      throw new Error('This tool works on files, not links.');
    }
    const checkFile = (file: string) => {
      if (!path.isAbsolute(file) || !isFile(file)) {
        throw new Error(`Can't read ${path.basename(file) || 'that file'}.`);
      }
      return file;
    };
    // A tool that takes folders takes anything that is there.
    const checkInput = (file: string) =>
      handler.folders && path.isAbsolute(file) && existsSync(file)
        ? file
        : checkFile(file);
    const files = request.files.map(checkInput);
    if (handler.inPlace && files.some((file) => this.deps.leftAlone?.(file))) {
      throw new Error(LEFT_ALONE);
    }
    const links = request.links.map(validateUrl);
    const inputs = [...files, ...links];
    if (inputs.length === 0) throw new Error('Nothing to work on.');
    // A password option holds a ticket, never the password itself.
    const values = this.checkedValues(
      toolId,
      handler,
      request.values,
      engineFiles(files, handler.options, request.attachments, request.values),
    );
    for (const [key, setting] of Object.entries(handler.options)) {
      if (setting.kind !== 'file') continue;
      const attached = request.attachments?.[key];
      values[key] =
        attached && isShown(handler.options, key, values)
          ? checkFile(attached)
          : '';
    }

    this.checkPrograms(handler, values, files);

    const groups = handler.combines ? [inputs] : inputs.map((one) => [one]);
    const jobs = groups.map((group, at): ToolJob => {
      const names = group.map((input) =>
        files.includes(input) ? path.basename(input) : input,
      );
      const sizes = group.map((input) =>
        files.includes(input) ? sizeOf(input) : undefined,
      );
      const job: ToolJob = {
        id: randomUUID(),
        toolId,
        input:
          names.length > 1
            ? `${names[0]} and ${names.length - 1} more`
            : names[0],
        ...(sizes.every((size) => size !== undefined) && {
          inputSize: sizes.reduce<number>(
            (total, size) => total + (size ?? 0),
            0,
          ),
        }),
        status: 'queued',
        progress: null,
        outputs: [],
        createdAt: Date.now(),
      };
      this.entries.set(job.id, {
        job,
        inputs: group,
        handler,
        values: values as OptionValues<Options>,
        controller: new AbortController(),
        outputs: [],
        folders: [],
        ...(isSavePlace(request.place) && { place: request.place }),
        ...(request.saveDir !== undefined &&
          path.isAbsolute(request.saveDir) && { saveDir: request.saveDir }),
        ...(request.shown && { shown: request.shown }),
        // A group is one input, in order, or all of them from the first.
        ...(request.downloads?.includes(handler.combines ? 0 : at) && {
          download: true,
        }),
        ...(request.step && { step: true }),
        // A run the app started itself is held by no page.
        owner: { ...who, held: who.owner !== APP_ITSELF },
      });
      this.emit('job-updated', job);
      return job;
    });
    this.pump();
    return jobs;
  }

  /** Throws, as Toolkits.program does, for the first program a run of
   *  `handler` with `values` on `files` needs that isn't there. */
  private checkPrograms(
    handler: ToolHandler,
    values: Record<string, unknown>,
    files: readonly string[],
  ) {
    for (const need of handler.programs?.(
      values as OptionValues<Options>,
      files,
    ) ?? []) {
      this.programPath(need.toolkit, need.name);
    }
  }

  private programPath(toolkit: ToolkitId, name: string): string {
    if (!this.deps.program) throw new ToolkitMissingError(toolkit);
    return this.deps.program(toolkit, name);
  }

  /**
   * Runs a tool's handler on one file just as `run` would, as a preview:
   * no job is listed or kept, and what it writes goes in `dir` (under a
   * name of its own), for the caller to show and then delete. Only a tool
   * whose handler `previews` can. Stopped by `signal`; anything written is
   * deleted if it fails or is stopped, and every output but the first once
   * it is done. A file option's value is the path sent for it in
   * `attachments`, checked as `run` checks it, or '' if none was.
   */
  async preview(
    toolId: string,
    request: {
      file: string;
      values: unknown;
      attachments?: Record<string, string>;
    },
    {
      dir,
      signal,
      onProgress,
    }: {
      dir: string;
      signal: AbortSignal;
      onProgress?: (percent: number | null) => void;
    },
  ): Promise<{ output: string; note?: string }> {
    const handler = this.deps.handlers.get(toolId);
    if (!handler?.previews) throw new Error("This tool can't be previewed.");
    // A preview is FFmpeg's on any engine (one frame, which macOS's engine
    // has no way to give), so it needs every toolkit the tool names.
    this.deps.assertToolkits?.(this.deps.requirements?.get(toolId) ?? []);
    const checkFile = (file: string) => {
      if (!path.isAbsolute(file) || !isFile(file)) {
        throw new Error(`Can't read ${path.basename(file) || 'that file'}.`);
      }
      return file;
    };
    const file = checkFile(request.file);
    // A password option holds a ticket, never the password itself.
    const values = this.checkedValues(
      toolId,
      handler,
      request.values,
      engineFiles([file], handler.options, request.attachments, request.values),
    );
    for (const [key, setting] of Object.entries(handler.options)) {
      if (setting.kind !== 'file') continue;
      const attached = request.attachments?.[key];
      values[key] =
        attached && isShown(handler.options, key, values)
          ? checkFile(attached)
          : '';
    }
    this.checkPrograms(handler, values, [file]);
    mkdirSync(dir, { recursive: true });
    const outputs: string[] = [];
    const name = baseName(file);
    const prefix = randomUUID().slice(0, 8);
    let note: string | undefined;
    let lastProgress = 0;
    const context: HandlerContext<OptionValues<Options>> = {
      input: file,
      inputs: [file],
      values: values as OptionValues<Options>,
      signal,
      progress: (percent) => {
        const now = Date.now();
        if (percent !== null && now - lastProgress < 250) return;
        lastProgress = now;
        onProgress?.(
          percent === null ? null : Math.min(Math.max(percent, 0), 100),
        );
      },
      note: (text) => {
        note = text;
      },
      outputPath: (suffix, ext) => {
        const output = path.join(
          dir,
          `${prefix}-${name}${suffix}${outputs.length || ''}.${ext}`,
        );
        outputs.push(output);
        return output;
      },
      unusedPath: (file) => {
        const at = outputs.indexOf(file);
        if (at !== -1) outputs.splice(at, 1);
      },
      ffmpeg: () => {
        const found = this.deps.getFfmpeg();
        if (!found) throw new ToolkitMissingError('media');
        return { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe };
      },
      program: (toolkit, name) => this.programPath(toolkit, name),
      run,
    };
    try {
      await (handler.preview ?? handler.run)(context);
      if (signal.aborted) throw new Error('Cancelled');
      const [output, ...rest] = outputs;
      if (!output || !existsSync(output)) {
        throw new Error('The preview made nothing.');
      }
      for (const extra of rest) rmSync(extra, { force: true });
      return { output, ...(note && { note }) };
    } catch (error) {
      for (const output of outputs) rmSync(output, { force: true });
      throw signal.aborted ? new Error('Cancelled') : error;
    }
  }

  cancel(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.job.status === 'queued')
      this.update(entry, { status: 'cancelled' });
    else if (entry.job.status === 'running') entry.controller.abort();
  }

  /** Takes a finished, failed or cancelled job off the list. */
  remove(id: string) {
    const entry = this.entries.get(id);
    if (
      !entry ||
      entry.job.status === 'queued' ||
      entry.job.status === 'running'
    )
      return;
    this.entries.delete(id);
    this.emit('job-removed', id);
    if (!entry.step) this.save();
  }

  /** Takes every finished, failed and cancelled run off the list, and what
   *  recipes saved (their files stay), for Settings › Storage. */
  clearFinished() {
    for (const [id, entry] of this.entries) {
      if (!finished(entry.job.status)) continue;
      this.entries.delete(id);
      this.emit('job-removed', id);
    }
    this.results = [];
    this.save();
  }

  /**
   * Deletes what runs under way in an earlier core had half made when it
   * was killed. Called as the core's work starts, once it is the one core:
   * not when it is put together, as a second core that then finds another
   * running would delete what the running one is writing. Runs already
   * under way here keep theirs. The list is written without the recipes'
   * results that have gone, so no path of one stays on the disk.
   */
  clearLeftovers() {
    if (this.forgot) this.save();
    this.forgot = false;
    const file = this.underWayFile;
    if (!file || this.cleared) return;
    this.cleared = true;
    const ours = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.job.status !== 'running' || entry.settled) continue;
      for (const claimed of entry.claimed?.keys() ?? []) ours.add(claimed);
    }
    try {
      clearUnderWay(file, (one) => ours.has(one));
    } catch (error) {
      console.error('Could not clear unfinished results:', error);
    }
    if (ours.size > 0) this.noteUnderWay();
  }

  /**
   * Holds back runs that haven't started, and waits for those under way to
   * end, so nothing is written in the save folder while it is moved. What
   * it gives back lets runs start again; once is enough.
   */
  async holdForMove(): Promise<() => void> {
    this.holds += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      this.pump();
    };
    try {
      await Promise.allSettled([...this.starts]);
    } catch {
      // allSettled never rejects; here so the hold is never kept by one.
    }
    return release;
  }

  /**
   * The save folder moved from `from` to `to`, with the Offlane folder it
   * was in: a run not yet started whose folder was chosen under `from`, as
   * an AI app's results folder is, saves under `to` instead. One that uses
   * the save folder takes it as it starts, so it needs nothing.
   */
  followFolder(from: string, to: string): void {
    if (!path.isAbsolute(from) || !path.isAbsolute(to) || from === to) return;
    for (const entry of this.entries.values()) {
      if (entry.job.status !== 'queued' || entry.saveDir === undefined) {
        continue;
      }
      const within = path.relative(from, entry.saveDir);
      if (within.startsWith('..') || path.isAbsolute(within)) continue;
      entry.saveDir = path.join(to, within);
    }
  }

  /** Cancels everything, for quitting; resolves once every run that was
   *  under way has ended and deleted what it had half made. */
  stopAll(): Promise<void> {
    this.stopped = true;
    if (this.resultsWait) this.save();
    for (const entry of this.entries.values()) this.cancel(entry.job.id);
    return Promise.allSettled(this.starts).then(() => {});
  }

  /**
   * Writes down anew what runs under way are writing, whole, so a core
   * killed before they end can delete it next time; when a run ends or lets
   * go of a path. A disk too full to say so is logged; the run goes on.
   */
  private noteUnderWay() {
    const file = this.underWayFile;
    if (!file) return;
    const items: UnderWay[] = [];
    for (const entry of this.entries.values()) {
      if (entry.job.status !== 'running' || entry.settled || !entry.claimed) {
        continue;
      }
      for (const made of [
        ...entry.outputs,
        ...entry.folders,
        ...(entry.owned ?? []),
      ]) {
        const item = entry.claimed.get(made);
        if (item) items.push(item);
      }
    }
    try {
      if (items.length === 0) {
        rmSync(file, { force: true });
        return;
      }
      mkdirSync(path.dirname(file), { recursive: true });
      const partial = `${file}.${process.pid}.tmp`;
      try {
        writeFileSync(
          partial,
          items.map((item) => `${JSON.stringify(item)}\n`).join(''),
        );
        renameSync(partial, file);
      } catch (error) {
        rmSync(partial, { force: true });
        throw error;
      }
    } catch (error) {
      console.error('Could not note the results under way:', error);
    }
  }

  private update(entry: Entry, patch: Partial<ToolJob>) {
    entry.job = { ...entry.job, ...patch };
    // What it had made so far, and that it can take a while, are only for
    // while it runs.
    if (patch.status && finished(patch.status)) {
      delete entry.job.partial;
      delete entry.job.slow;
      delete entry.job.step;
    }
    // A step that has passed is gone, not kept as nothing.
    if ('step' in patch && patch.step === undefined) delete entry.job.step;
    this.emit('job-updated', entry.job);
    // Kept once it has finished, one way or another.
    if (patch.status && finished(patch.status)) {
      if (!entry.step) this.save();
      this.tellEnded(entry, patch.status);
    }
  }

  /** Tells whoever counts runs that one ended. A listener that fails
   *  changes nothing of how the run ended or what it keeps. */
  private tellEnded(entry: Entry, status: RunEnded['status']) {
    try {
      this.emit('run-ended', {
        toolId: entry.job.toolId,
        status,
        ms: entry.startedAt === undefined ? 0 : Date.now() - entry.startedAt,
        by: entry.owner.by.kind,
        own: entry.owner.owner === APP_ITSELF,
      });
    } catch (error) {
      console.error('Could not tell that a run ended:', error);
    }
  }

  private pump() {
    if (this.holds > 0) return;
    const limit = this.deps.concurrency ?? 2;
    for (const entry of this.entries.values()) {
      if (this.running >= limit) return;
      if (entry.job.status !== 'queued') continue;
      this.running += 1;
      const started: Promise<void> = this.start(entry).finally(() => {
        this.starts.delete(started);
        this.running -= 1;
        this.pump();
      });
      this.starts.add(started);
    }
  }

  /**
   * The folder a job's outputs go in, as it starts, and why not beside its
   * files if they don't go there: where `place` says, or Settings does
   * when it says nothing. One choice, whether a job is starting or a
   * caller only asks (see savesTo).
   */
  private folderFor(
    inputs: readonly string[],
    { place, saveDir }: { place?: SavePlace; saveDir: string },
  ): ChosenFolder {
    return outputFolder({
      inputs,
      isFile: (one) => path.isAbsolute(one),
      place: place ?? this.deps.savePlace?.() ?? 'folder',
      saveDir,
      temporary: this.deps.temporary ?? (() => false),
      cleared: this.deps.cleared,
      writable: this.deps.canWrite ?? canWrite,
      real: realFolder,
    });
  }

  /**
   * Where a run of `toolId` on `inputs` (paths of files, or links) would
   * save its results, for each input in order, chosen as each of its jobs
   * chooses as it starts: inputs a tool combines together, the others one
   * by one, as `run` makes its jobs. Without a tool, each input is one
   * job's. `place` is the one a run would be started with, where it says
   * other than Settings, as ⌘K's saving the other way once does. Only
   * folders are looked at: nothing is made or written, and whether a run
   * would be refused is not asked.
   */
  savesTo(
    inputs: readonly string[],
    toolId?: string,
    { place }: { place?: SavePlace } = {},
  ): SavesTo[] {
    const handler =
      toolId === undefined ? undefined : this.deps.handlers.get(toolId);
    if (toolId !== undefined && !handler) {
      throw new Error(`This tool isn't connected yet.`);
    }
    const saveDir = this.deps.getOutputDir();
    const groups = handler?.combines
      ? [[...inputs]]
      : inputs.map((one) => [one]);
    return groups.flatMap((group): SavesTo[] => {
      const { to, why } = this.placeFor(group, handler, { place, saveDir });
      return group.map((input) => ({ input, to, ...(why && { why }) }));
    });
  }

  /**
   * The folder a job's outputs go in and where that is, said as savesTo
   * says it: one answer for a job starting and a caller only asking, so
   * what is said before a run and of it once done always agree. A tool
   * that changes its files where they are saves nothing anywhere else.
   */
  private placeFor(
    inputs: readonly string[],
    handler: Pick<ToolHandler, 'inPlace'> | undefined,
    { place, saveDir }: { place?: SavePlace; saveDir: string },
  ): Omit<ChosenFolder, 'why'> & Pick<SavesTo, 'to' | 'why'> {
    if (handler?.inPlace) {
      return { dir: saveDir, to: 'beside', why: 'in-place' };
    }
    const chosen = this.folderFor(inputs, { place, saveDir });
    // A file beside which is the save folder itself has its results there.
    let saveReal = saveDir;
    try {
      saveReal = realFolder(saveDir);
    } catch {
      // Not there yet: none of the inputs can be in it.
    }
    const { dir } = chosen;
    return {
      ...chosen,
      to: dir === saveDir || dir === saveReal ? 'download-folder' : 'beside',
    };
  }

  /** A new path for one of `entry`'s outputs in `dir`, named `stem` with
   *  `ext`, never one that exists or that another job is to write. */
  private claim(entry: Entry, dir: string, stem: string, ext: string) {
    let candidate = path.join(dir, `${stem}.${ext}`);
    for (let n = 2; existsSync(candidate) || this.taken(candidate); n += 1) {
      candidate = path.join(dir, `${stem} (${n}).${ext}`);
    }
    entry.outputs.push(candidate);
    this.markClaimed(entry, candidate);
    return candidate;
  }

  /** Notes `file` as claimed by `entry` now, and writes that down before
   *  the handler can write to it. */
  private markClaimed(
    entry: Entry,
    file: string,
    folder: false | 'folder' | 'whole' = false,
  ) {
    const item: UnderWay = {
      path: file,
      since: Date.now(),
      in: realParent(file) ?? '',
      ...(folder === 'folder' && { folder: true as const }),
      ...(folder === 'whole' && { whole: true as const }),
    };
    entry.claimed ??= new Map();
    entry.claimed.set(file, item);
    if (!this.underWayFile) return;
    try {
      mkdirSync(path.dirname(this.underWayFile), { recursive: true });
      appendFileSync(this.underWayFile, `${JSON.stringify(item)}\n`);
    } catch (error) {
      console.error('Could not note a result under way:', error);
    }
  }

  /** Whether a job under way is to write this file. Names that differ only
   *  in case are one file on most disks. */
  private taken(file: string) {
    const same = (a: string) => a.normalize().toLowerCase();
    const wanted = same(file);
    for (const { job, outputs } of this.entries.values()) {
      if (
        job.status === 'running' &&
        outputs.some((output) => same(output) === wanted)
      ) {
        return true;
      }
    }
    return false;
  }

  private async start(entry: Entry) {
    entry.startedAt = Date.now();
    this.update(entry, { status: 'running', progress: null });
    const [input] = entry.inputs;
    const name = baseName(input);
    let lastProgress = 0;
    let lastPartial = 0;
    let note: string | undefined;
    // The folder chosen for this run, or the save folder; never both, so
    // an AI app's results never fall back to the person's own folder.
    const saveDir = entry.saveDir ?? this.deps.getOutputDir();
    // Decided once, as it starts: every output of the job goes there.
    const where = this.placeFor(entry.inputs, entry.handler, {
      place: entry.saveDir ? 'folder' : entry.place,
      saveDir,
    });
    // Said of it once done, as it was said of its first input before it
    // started. Not of one saving in a folder chosen for it, an AI app's,
    // which is neither beside its files nor the person's save folder.
    const saved =
      entry.saveDir === undefined
        ? savedPlaceOf(where, input, { download: entry.download })
        : undefined;
    const context: HandlerContext<OptionValues<Options>> = {
      input,
      inputs: [...entry.inputs],
      values: entry.values,
      signal: entry.controller.signal,
      progress: (percent) => {
        // At most a few updates a second reach the page.
        const now = Date.now();
        if (percent !== null && now - lastProgress < 250) return;
        lastProgress = now;
        this.update(entry, {
          progress:
            percent === null ? null : Math.min(Math.max(percent, 0), 100),
        });
      },
      note: (text) => {
        note = text;
      },
      // As progress, at most a few times a second, and only while it runs.
      partial: (text) => {
        const now = Date.now();
        if (now - lastPartial < 250 || entry.job.status !== 'running') return;
        lastPartial = now;
        this.update(entry, { partial: text });
      },
      // Said once, and only while it runs.
      slow: () => {
        if (entry.job.status !== 'running' || entry.job.slow) return;
        this.update(entry, { slow: true });
      },
      // Only while it runs, and only told when it changes.
      step: (text) => {
        if (entry.job.status !== 'running') return;
        if ((entry.job.step ?? null) === text) return;
        this.update(entry, { step: text ?? undefined });
      },
      // Beside the original, the folder is looked at again: one swapped
      // for a link since the job started isn't followed.
      outputPath: (suffix, ext) =>
        this.claim(
          entry,
          stillThere(where.dir, saveDir),
          `${name}${suffix}`,
          ext,
        ),
      unusedPath: (file) => {
        entry.outputs = entry.outputs.filter((output) => output !== file);
        entry.claimed?.delete(file);
        this.noteUnderWay();
      },
      namedPath: (named, ext, folder) => {
        if (!plainName(named) || !plainName(`x.${ext}`)) {
          throw new Error('That name can’t be used for a file.');
        }
        if (folder === undefined) {
          return this.claim(entry, stillThere(where.dir, saveDir), named, ext);
        }
        // Only a folder this job made, and still a folder, not a link put
        // in its place.
        if (!entry.folders.includes(folder) || !isFolder(folder)) {
          throw new Error('The folder for the results isn’t there any more.');
        }
        return this.claim(entry, folder, named, ext);
      },
      outputFolder: (named) => {
        if (!plainName(named)) {
          throw new Error('That name can’t be used for a folder.');
        }
        const dir = stillThere(where.dir, saveDir);
        for (let n = 1; ; n += 1) {
          const candidate = path.join(dir, n === 1 ? named : `${named} (${n})`);
          try {
            // Made, not found: one that is there already is someone else's.
            mkdirSync(candidate);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST' && n < 1000) continue;
            throw plainFileError(error);
          }
          entry.folders.push(candidate);
          this.markClaimed(entry, candidate, 'folder');
          return candidate;
        }
      },
      claimFolder: (folder) => {
        // Only a real folder, by a plain name, beside one of the job's own
        // outputs while it runs, and claimed once.
        if (
          entry.settled ||
          typeof folder !== 'string' ||
          !path.isAbsolute(folder) ||
          path.normalize(folder) !== folder ||
          folder.includes('\0') ||
          !entry.outputs.some(
            (output) => path.dirname(output) === path.dirname(folder),
          ) ||
          entry.outputs.includes(folder) ||
          entry.owned?.includes(folder) ||
          !isFolder(folder)
        ) {
          throw new Error('That folder can’t be kept with the results.');
        }
        entry.owned ??= [];
        entry.owned.push(folder);
        this.markClaimed(entry, folder, 'whole');
      },
      ffmpeg: () => {
        const found = this.deps.getFfmpeg();
        if (!found) throw new ToolkitMissingError('media');
        return { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe };
      },
      program: (toolkit, name) => this.programPath(toolkit, name),
      run,
      ...(entry.shown && { shown: entry.shown }),
      ...(entry.handler.inPlace && {
        journal: (entries: JournalEntry[]) => {
          journal = entries;
        },
      }),
    };
    // Its handler has it now: not kept for as long as the run is listed.
    entry.shown = undefined;

    let journal: JournalEntry[] | undefined;
    try {
      await entry.handler.run(context);
      if (entry.controller.signal.aborted) throw new Error('Cancelled');
      // A name asked for but never written isn't an output: a job can end
      // done with none, as a picture already as small as it gets does.
      entry.outputs = entry.outputs.filter((output) => existsSync(output));
      entry.prints = entry.outputs.map(lookSaved);
      // A folder made for files that never came isn't kept; one that holds
      // them is remembered, so undoing the run can take it too once empty.
      for (const folder of entry.folders) removeMadeFolder(folder);
      entry.folders = entry.folders.filter((folder) => isFolder(folder));
      // A folder claimed whole that the handler took away again isn't kept.
      if (entry.owned) {
        entry.owned = entry.owned.filter((folder) => isFolder(folder));
      }
      // Why it isn't beside its file, if it was to be, before the tool's own.
      const said = [where.note, note].filter(Boolean).join(' ');
      // The folder it made and put all its files in, by name as they are,
      // so a card for several files can be titled after what is on disk.
      const holders = new Set(
        entry.outputs.map((output) => path.dirname(output)),
      );
      const [holder] = holders;
      const folder =
        holders.size === 1 && entry.folders.includes(holder)
          ? path.basename(holder)
          : undefined;
      if (journal && journal.length > 0) {
        entry.journal = { entries: journal, undone: false };
      }
      // Whole now: no longer listed as under way, before it is kept as
      // done, so a core killed between the two never deletes a result it
      // was about to keep.
      entry.settled = true;
      this.noteUnderWay();
      this.update(entry, {
        ...(entry.journal && {
          renamed: entry.journal.entries.length,
          canUndo: true,
        }),
        status: 'done',
        progress: 100,
        ...(said && { note: said }),
        ...saved,
        outputs: entry.outputs.map((output) => path.basename(output)),
        ...(folder && { folder }),
        ...(entry.outputs.length > 0 && {
          outputSize: entry.outputs.reduce(
            (total, output) => total + (sizeOf(output) ?? 0),
            0,
          ),
        }),
      });
    } catch (error) {
      // By its claim, not its name alone: another file may have taken the
      // name of one it had finished.
      const claims = (made: readonly string[]) =>
        made.flatMap((one) => entry.claimed?.get(one) ?? []);
      for (const item of claims(entry.outputs)) removeClaimedFile(item);
      entry.outputs = [];
      entry.prints = undefined;
      for (const folder of entry.folders) removeMadeFolder(folder);
      entry.folders = [];
      // What it claimed whole is its own, with all it holds.
      for (const item of claims(entry.owned ?? [])) removeClaimedFolder(item);
      entry.owned = [];
      entry.settled = true;
      this.noteUnderWay();
      if (entry.controller.signal.aborted) {
        this.update(entry, { status: 'cancelled' });
      } else {
        this.update(entry, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/** Whether `name` is one file's name: no folder parts, nothing hidden at
 *  its start, nothing a disk refuses, and short enough for one. */
const plainName = (name: string) =>
  name.length > 0 &&
  !/[/\0]/.test(name) &&
  !name.startsWith('.') &&
  Buffer.byteLength(name) <= 255;

/** Whether `dir` is a folder itself, not a link to one. */
function isFolder(dir: string) {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Deletes a folder a job made, once its outputs are gone or were never
 * there: only if nothing is left in it but what Finder puts in any folder
 * it shows, so nothing the person put there meanwhile goes with it.
 */
function removeMadeFolder(dir: string) {
  try {
    if (!isFolder(dir)) return;
    if (readdirSync(dir).every((name) => name === '.DS_Store')) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Left as it is: it is only an empty folder.
  }
}

/** `dir` if it is still the folder it was, not a link to another: else the
 *  save folder. The save folder itself is used as it is. */
function stillThere(dir: string, saveDir: string): string {
  if (dir === saveDir) return dir;
  try {
    return realFolder(dir) === dir ? dir : saveDir;
  } catch {
    return saveDir;
  }
}

/**
 * The names of a run's files, as an engine is asked whether it can read
 * them: the files it runs on, and the file sent for each file option shown
 * with the page's `values` (one hidden isn't used, so it can't hold an
 * engine back). Names only; the files themselves are checked where they
 * are used.
 */
function engineFiles(
  files: readonly string[],
  options: Options,
  attachments: Record<string, string> | undefined,
  values: unknown,
): EngineFiles {
  const named: Record<string, string> = {};
  const parsed = parseValues(options, values) as Record<string, unknown>;
  for (const [key, setting] of Object.entries(options)) {
    const attached = attachments?.[key];
    if (
      setting.kind === 'file' &&
      typeof attached === 'string' &&
      attached &&
      isShown(options, key, parsed)
    ) {
      named[key] = path.basename(attached);
    }
  }
  return {
    inputs: files.map((file) => path.basename(file)),
    attachments: named,
  };
}

/** A file's size in bytes, or undefined if it can't be read. */
function sizeOf(file: string) {
  try {
    return statSync(file).size;
  } catch {
    return undefined;
  }
}

/** The input's name without its folder or extension, for naming outputs. */
function baseName(input: string) {
  if (/^https?:\/\//.test(input)) {
    const last = new URL(input).pathname.split('/').filter(Boolean).pop();
    return last?.replace(/\.[^.]+$/, '') || 'download';
  }
  return path.basename(input, path.extname(input));
}
