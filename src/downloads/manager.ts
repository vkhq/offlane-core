// The download queue. One yt-dlp process per job, started by this manager,
// which gives:
//   • a global concurrency cap and a per-site cap (avoids rate-limit bans)
//   • pause/resume: stop the process, keep the .part files, restart later
//   • automatic retries with backoff for transient errors
//   • a queue that survives restarts
//   • playlists as one job per item, never one giant yt-dlp run
//
// No Electron import, so the integration tests can drive it with plain Node.
import { isLanguageCode } from '../../shared/languages';
import { unchanged } from '../../shared/launcher/undo';
import { splitExtension } from '../../shared/recipes/run';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  type DownloadRequest,
  type Job,
  type JobError,
  type JobStatus,
  type ProbeResult,
  isQualityPreset,
  type Settings,
} from '../../shared/types';
import { buildDownloadArgs, validateUrl } from '../engine/args';
import { checkBrowserAccess } from '../engine/browsers';
import type { Binaries } from '../engine/binaries';
import { isDemo, runDemo } from '../engine/demo';
import { classifyError, engineStartError, saveError } from '../engine/errors';
import { probe, ProbeError, type ProbeOutcome } from '../engine/probe';
import { fetchThumbnail } from '../engine/thumbnail';
import { parseLine, ProgressTracker } from '../engine/progress';
import { run, type RunOptions, type RunResult } from '../engine/runner';
import { exeName } from '../files';
import { videoAspect } from '../preview';
import { JsonFile } from '../storage/json-file';
import {
  lookSaved,
  readSavedPrint,
  type SavedPrint,
  type SavedRecord,
  stillSaved,
} from '../storage/savedFiles';
import { moveNew } from '../tools/output';
import {
  DONE,
  finishedName,
  joinPieces,
  nextRunDir,
  recordedPieces,
  recordedSubtitles,
} from './pieces';
import { type MoveNew, placeUnder, shownName } from './place';

/** Saved info JSON holds signed media URLs that expire within hours. */
const probeMaxAge = 30 * 60 * 1000;
const maxAutoRetries = 3;
/** Minimum gap between progress events per job. */
const progressEmitMs = 250;

const activeStatuses: JobStatus[] = ['probing', 'downloading', 'processing'];
const isActive = (status: JobStatus) => activeStatuses.includes(status);

/** Where `file` is under `to`, if it is under `from`. */
function movedPath(file: string, from: string, to: string): string | null {
  const within = path.relative(from, file);
  if (within.startsWith('..') || path.isAbsolute(within)) return null;
  return path.join(to, within);
}

/** What a finished download was made from and as, to know the very same one
 *  asked for again, and the subtitles it saved beside its file. */
type Made = { key: string; beside: string[] };

/** One of several files a job saved, what it was then, and the name it was
 *  to have. `whole` is the one file the pieces were joined into. */
type Placed = {
  file: string;
  print: SavedPrint | null;
  name: string;
  whole?: boolean;
};

/** A job as jobs.json keeps it: with what its file was as it was saved, what
 *  that was made from, every file of a recording saved as several, whether
 *  it is a live recording the person stopped that isn't in the save folder
 *  yet, and whether it leaves the list once it is. None is ever told to a
 *  page. */
type KeptJob = Job & {
  print?: SavedPrint | null;
  made?: Made;
  placed?: Placed[];
  stopped?: boolean;
  leaving?: boolean;
};

/** What the last session noted a download was made as, or nothing if it
 *  isn't well formed. */
function readMade(value: unknown): Made | null {
  const { key, beside } = (value ?? {}) as Partial<Made>;
  return typeof key === 'string' &&
    Array.isArray(beside) &&
    beside.every((file) => typeof file === 'string')
    ? { key, beside }
    : null;
}

/** The files the last session noted a recording was saved as. */
function readPlaced(value: unknown): Placed[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((one: Partial<Placed> | null) =>
    typeof one?.file === 'string' && typeof one.name === 'string'
      ? [
          {
            file: one.file,
            print: readSavedPrint(one.print),
            name: path.basename(one.name),
            ...(one.whole === true && { whole: true }),
          },
        ]
      : [],
  );
}

/** Why a running process was stopped; decides what happens once it exits. */
type StopReason = 'cancel' | 'pause' | 'shutdown';

type Running = {
  controller: AbortController;
  reason: StopReason | null;
  done: Promise<void>;
};

export type ManagerDeps = {
  /** Called at the start of every job, so a new FFmpeg is picked up. */
  getBinaries: () => Binaries;
  getSettings: () => Settings;
  /** Root for per-job temp folders, saved probe JSON and jobs.json. */
  workDir: string;
  /** Moves a file only where nothing is. One that fails in tests. */
  move?: MoveNew;
};

/** One run of yt-dlp, and what it came to. */
type Turn = {
  result: RunResult;
  tracker: ProgressTracker;
  outputPath: string | null;
  /** What it makes, once yt-dlp has said (see Made). */
  key: string | null;
  /** It was stopped, as the very same download is in the save folder. */
  saved: boolean;
};

/** Groups jobs by site: "www.youtube.com" and "m.youtube.com" → "youtube.com". */
export function siteOf(url: string): string {
  try {
    const parts = new URL(url).hostname.toLowerCase().split('.');
    // Three labels for "example.co.uk"-style domains, else two. A
    // heuristic; a public-suffix list would be exact.
    const keep =
      parts.length > 2 &&
      parts[parts.length - 2].length <= 3 &&
      parts[parts.length - 1].length === 2
        ? 3
        : 2;
    return parts.slice(-keep).join('.');
  } catch {
    return url;
  }
}

export class DownloadManager extends EventEmitter<{
  'job-updated': [Job];
  'job-removed': [string];
}> {
  private jobs = new Map<string, Job>();
  private running = new Map<string, Running>();
  /** Probe results, keyed by the token the renderer gets back. */
  private probes = new Map<string, ProbeOutcome>();
  /** Saved probe JSON per job. */
  private jobInfo = new Map<string, { path: string; fetchedAt: number }>();
  /** What each finished job's file was as it was saved, by job: null for
   *  one that couldn't be told, and none for one kept from before this was
   *  noted. */
  private prints = new Map<string, SavedPrint | null>();
  /** What each finished job's file was made from and as, where known. */
  private made = new Map<string, Made>();
  /** The files of a recording saved as several, in the order recorded: all
   *  of them once it is finished, and until then those saved so far. */
  private placed = new Map<string, Placed[]>();
  /** Recent yt-dlp output per job, for "Copy debug info". */
  private logs = new Map<string, string[]>();
  /** Live recordings the person stopped that aren't in the save folder yet:
   *  a new run of one only moves it, and never records over it. */
  private stopped = new Set<string>();
  /** Live recordings taken off the list, which stay on it until what they
   *  recorded is in the save folder. */
  private leaving = new Set<string>();
  private lastEmit = new Map<string, number>();
  /** Jobs running as their save folder moved: where it was and is now, so
   *  what yt-dlp still saves where it was is put where it is. */
  private followed = new Map<string, { from: string; to: string }>();
  private retryTimer: NodeJS.Timeout | null = null;
  private store: JsonFile<KeptJob[]>;
  private shuttingDown = false;
  /** Aborted as Offlane quits, for work a stop of its job doesn't end. */
  private quitting = new AbortController();

  constructor(private readonly deps: ManagerDeps) {
    super();
    this.store = new JsonFile(path.join(deps.workDir, 'jobs.json'), 1000, {
      shape: 'list',
    });
    for (const kept of this.store.read([])) {
      const { print, made, placed, stopped, leaving, ...job } = kept;
      const madeAs = readMade(made);
      if (madeAs) this.made.set(job.id, madeAs);
      const files = readPlaced(placed);
      if (files.length > 0) this.placed.set(job.id, files);
      if (stopped === true) this.stopped.add(job.id);
      if (leaving === true) this.leaving.add(job.id);
      if (print !== undefined) this.prints.set(job.id, readSavedPrint(print));
      // Jobs running at quit go back in the queue; their .part files are
      // still in the temp folder, so yt-dlp resumes them.
      if (isActive(job.status)) job.status = 'queued';
      delete job.progress;
      this.jobs.set(job.id, job);
    }
  }

  /** Starts any jobs restored from the last session. */
  start(): void {
    // No job knows a lookup saved before this launch (which ones a job uses
    // isn't kept across launches), so the files left from the last session
    // are only taking up space.
    void this.clearProbeCache();
    // Ended right before Offlane did, with only the list left to leave.
    for (const id of this.leaving) {
      const job = this.jobs.get(id);
      if (job) this.leave(job);
    }
    this.pump();
    void this.fillAspects();
  }

  /**
   * Deletes saved lookups no job is using. Pages holding an older lookup's
   * token still work: their download simply looks the video up again.
   */
  async clearProbeCache(): Promise<void> {
    const inUse = new Set([...this.jobInfo.values()].map((info) => info.path));
    this.probes.clear();
    const files = await fs.readdir(this.probeDir).catch(() => []);
    for (const name of files) {
      const file = path.join(this.probeDir, name);
      if (!inUse.has(file)) await fs.rm(file, { force: true }).catch(() => {});
    }
  }

  /**
   * Cancels every paused or failed download, deleting its partial files,
   * and deletes working folders no job owns any more.
   */
  async discardUnfinished(): Promise<void> {
    for (const job of this.list()) {
      if (
        (job.status === 'paused' || job.status === 'failed') &&
        !this.running.has(job.id)
      ) {
        // Awaited, unlike cancel(), so the space is free when this returns.
        await this.discard(job);
      }
    }
    const dirs = await fs
      .readdir(path.join(this.deps.workDir, 'jobs'))
      .catch(() => []);
    for (const id of dirs) {
      // One taken off the list may still be stopping. It clears up after
      // itself.
      if (this.running.has(id)) continue;
      const job = this.jobs.get(id);
      if (!job || job.status === 'completed' || job.status === 'canceled') {
        await fs
          .rm(this.tempDirFor(id), { recursive: true, force: true })
          .catch(() => {});
      }
    }
  }

  /** Takes every finished, failed or cancelled download off the list, a
   *  recording that isn't saved yet once it is (see remove). */
  clearFinished(): void {
    for (const job of this.list()) {
      if (['completed', 'failed', 'canceled'].includes(job.status)) {
        this.remove(job.id);
      }
    }
  }

  /**
   * The shape of a finished video, for History: an upright reel shows
   * upright there. Undefined for audio, or without ffprobe.
   */
  private async aspectOf(file: string): Promise<number | undefined> {
    let dir: string | null;
    try {
      dir = this.deps.getBinaries().ffmpegDir;
    } catch {
      // Download Video is off, or yt-dlp is gone: the shape can wait.
      return undefined;
    }
    if (!dir) return undefined;
    return videoAspect(path.join(dir, exeName('ffprobe')), file);
  }

  /** Finds the shape of downloads finished before it was recorded. */
  private async fillAspects() {
    for (const job of this.list()) {
      if (job.status !== 'completed' || !job.outputPath) continue;
      if (job.aspect !== undefined || !existsSync(job.outputPath)) continue;
      const aspect = await this.aspectOf(job.outputPath);
      if (aspect === undefined || !this.jobs.has(job.id)) continue;
      job.aspect = aspect;
      this.emitUpdate(job, true);
      this.persist();
    }
  }

  private tempDirFor(id: string) {
    return path.join(this.deps.workDir, 'jobs', id);
  }

  private get probeDir() {
    return path.join(this.deps.workDir, 'probes');
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** What finished downloads saved, as each file was then. */
  savedRecords(): SavedRecord[] {
    return this.list().flatMap((job) => {
      if (job.status !== 'completed' || !job.outputPath) return [];
      const print = this.prints.get(job.id);
      // The first of several is its outputPath.
      const others = (this.placed.get(job.id) ?? []).slice(1);
      return [
        {
          files: [job.outputPath, ...others.map(({ file }) => file)],
          ...(print !== undefined && {
            prints: [print, ...others.map((one) => one.print)],
          }),
          since: job.createdAt,
          until: job.updatedAt,
          ...(job.fileSize !== undefined && { size: job.fileSize }),
        },
      ];
    });
  }

  /** Fetches metadata, cached under a token so enqueue() can reuse it. */
  async probe(url: string): Promise<ProbeResult & { probeToken: string }> {
    const settings = this.deps.getSettings();
    // A demo link never uses a browser's sign-ins, so it never asks.
    const blocked =
      settings.cookiesBrowser && !isDemo(url)
        ? await checkBrowserAccess(settings.cookiesBrowser)
        : null;
    if (blocked) throw new ProbeError(blocked);
    const outcome = await probe({
      url: validateUrl(url),
      bin: this.deps.getBinaries(),
      settings,
      probeDir: this.probeDir,
    });
    this.probes.set(outcome.token, outcome);
    this.pruneProbes();
    const { result } = outcome;
    // The picture for the page's card.
    const fallback = result.kind === 'video' ? result.thumbnailFallback : null;
    const thumbnailImage =
      (await fetchThumbnail(result.thumbnail, settings.proxy)) ??
      (fallback ? await fetchThumbnail(fallback, settings.proxy) : null);
    return {
      ...result,
      thumbnailImage,
      probeToken: outcome.token,
    };
  }

  /** Each fetched playlist video's picture, by lookup and place. */
  private entryImages = new Map<string, Promise<string | null>>();

  /**
   * The thumbnail of video `index` of the playlist lookup `token` found,
   * fetched once. Its address comes from the lookup itself, never from the
   * page, so the page can't have any other address fetched.
   */
  entryThumbnail(token: string, index: number): Promise<string | null> {
    const result = this.probes.get(token)?.result;
    const entry =
      result?.kind === 'playlist' && Number.isInteger(index)
        ? result.entries[index]
        : undefined;
    if (!entry?.thumbnail) return Promise.resolve(null);
    const key = `${token}:${index}`;
    let image = this.entryImages.get(key);
    if (!image) {
      image = fetchThumbnail(entry.thumbnail, this.deps.getSettings().proxy);
      this.entryImages.set(key, image);
    }
    return image;
  }

  /** Adds jobs, validating everything the renderer sent. */
  enqueue(requests: DownloadRequest[]): Job[] {
    const settings = this.deps.getSettings();
    const created: Job[] = [];
    for (const request of requests.slice(0, 1000)) {
      const url = validateUrl(request.url);
      if (!isQualityPreset(request.quality)) {
        throw new Error(`Unknown quality "${request.quality}"`);
      }
      const now = Date.now();
      const job: Job = {
        id: randomUUID(),
        url,
        status: 'queued',
        quality: request.quality,
        subtitles: request.subtitles === true,
        // Codes from the page, checked: they end up in yt-dlp's arguments.
        ...(isLanguageCode(request.subtitleLanguage) && {
          subtitleLanguage: request.subtitleLanguage,
          ...(request.subtitleAuto === true && { subtitleAuto: true }),
        }),
        ...(isLanguageCode(request.audioLanguage) && {
          audioLanguage: request.audioLanguage,
        }),
        ...(isLanguageCode(request.originalLanguage) && {
          originalLanguage: request.originalLanguage,
        }),
        outputDir: request.outputDir || settings.downloadDir,
        createdAt: now,
        updatedAt: now,
        attempts: 0,
        // What a playlist listed for it, until its own lookup says more.
        ...(request.title && { title: request.title }),
        ...(request.thumbnail && { thumbnail: request.thumbnail }),
        ...(request.duration && { duration: request.duration }),
      };

      // Reuse the preview's metadata if this exact item was probed.
      const probed = request.probeToken
        ? this.probes.get(request.probeToken)
        : undefined;
      if (probed?.result.kind === 'video' && probed.infoJsonPath) {
        Object.assign(job, {
          title: probed.result.title,
          thumbnail: probed.result.thumbnail ?? undefined,
          extractor: probed.result.extractor,
          duration: probed.result.duration ?? undefined,
          isLive: probed.result.isLive,
        });
        this.jobInfo.set(job.id, {
          path: probed.infoJsonPath,
          fetchedAt: probed.fetchedAt,
        });
      }
      this.jobs.set(job.id, job);
      created.push(job);
      this.emitUpdate(job, true);
    }
    this.persist();
    this.pump();
    return created;
  }

  cancel(id: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    // Also one whose run is only tidying up after itself.
    if (job.status === 'completed' || job.status === 'canceled') return;
    const running = this.running.get(id);
    if (running) {
      // Noted now, so a quit before the process has stopped doesn't record
      // over what it recorded.
      if (job.isLive) {
        this.stopped.add(id);
        this.persist();
      }
      // The run loop finishes the cleanup.
      running.reason = 'cancel';
      running.controller.abort();
      return;
    }
    // A live recording that is paused, waiting for its turn, or failed keeps
    // what was recorded, as a running one does.
    if (this.mayHoldRecording(job)) {
      this.stopped.add(id);
      // When Offlane is quitting, it is moved at the next start.
      if (this.shuttingDown) this.setStatus(job, 'queued');
      // It only has to be moved, so it doesn't wait for its turn, which
      // could be as long as another recording.
      else this.launch(job);
      return;
    }
    void this.discard(job);
  }

  /** Whether a job may have a recording in its folder that isn't in the save
   *  folder yet. */
  private mayHoldRecording(job: Job): boolean {
    return (
      job.status !== 'completed' &&
      job.status !== 'canceled' &&
      (job.isLive === true || this.stopped.has(job.id)) &&
      (existsSync(this.tempDirFor(job.id)) || this.placed.has(job.id))
    );
  }

  /** Cancels a job that isn't running, deleting its partial files. */
  private async discard(job: Job): Promise<void> {
    // Noted first, so a stop meanwhile doesn't try to save a recording that
    // is being deleted. Said once no files are left.
    job.status = 'canceled';
    this.placed.delete(job.id);
    await this.cleanupTemp(job.id);
    // One tried again meanwhile says itself how it is.
    if (this.jobs.get(job.id)?.status === 'canceled') {
      this.setStatus(job, 'canceled');
    }
  }

  pause(id: string): void {
    const job = this.jobs.get(id);
    // A stopped recording only has to be moved: there is nothing to pause.
    if (!job || this.stopped.has(id)) return;
    const running = this.running.get(id);
    if (running) {
      if (running.reason === 'cancel') return;
      running.reason = 'pause';
      running.controller.abort();
    } else if (job.status === 'queued') {
      this.setStatus(job, 'paused');
    }
  }

  resume(id: string): void {
    const job = this.jobs.get(id);
    if (job?.status !== 'paused') return;
    this.setStatus(job, 'queued');
    this.pump();
  }

  retry(id: string): void {
    const job = this.jobs.get(id);
    if (!job || (job.status !== 'failed' && job.status !== 'canceled')) return;
    job.attempts = 0;
    delete job.error;
    delete job.retryAt;
    this.setStatus(job, 'queued');
    this.pump();
  }

  /**
   * The save folder moved from `from` to `to`, with the Offlane folder it
   * was in: every download not yet finished whose folder was under `from`
   * saves under `to` instead, from its next start or, for one running, as
   * it finishes. One finished whose file is there in the new place too is
   * shown there.
   */
  followFolder(from: string, to: string): void {
    if (!path.isAbsolute(from) || !path.isAbsolute(to) || from === to) return;
    for (const job of this.jobs.values()) {
      const dir = movedPath(job.outputDir, from, to);
      for (const one of this.placed.get(job.id) ?? []) {
        const file = movedPath(one.file, from, to);
        if (!file || !existsSync(file)) continue;
        one.print = one.print && followedPrint(one.print, one.file, file);
        one.file = file;
      }
      if (job.status === 'completed') {
        const file = job.outputPath && movedPath(job.outputPath, from, to);
        if (!file || !existsSync(file)) continue;
        const was = this.prints.get(job.id);
        if (was) {
          this.prints.set(job.id, followedPrint(was, job.outputPath!, file));
        }
        const made = this.made.get(job.id);
        if (made) {
          made.beside = made.beside.map(
            (one) => movedPath(one, from, to) ?? one,
          );
        }
        job.outputPath = file;
        if (dir) job.outputDir = dir;
        this.emitUpdate(job, true);
        continue;
      }
      if (!dir) continue;
      job.outputDir = dir;
      if (this.running.has(job.id)) this.followed.set(job.id, { from, to });
      this.emitUpdate(job, true);
    }
    this.persist();
  }

  /** Removes the job from the list. Never deletes a finished download, nor
   *  what a live one recorded: that is saved first, and the job stays on the
   *  list until it is, or to say that it couldn't be. */
  remove(id: string): void {
    const job = this.jobs.get(id);
    if (job && this.mayHoldRecording(job)) {
      this.leaving.add(id);
      this.persist();
      this.cancel(id);
      return;
    }
    if (this.running.has(id)) this.cancel(id);
    else void this.cleanupTemp(id);
    this.forget(id);
  }

  /** Takes a job off the list, and lets go of all that is known of it. */
  private forget(id: string): void {
    this.leaving.delete(id);
    this.jobs.delete(id);
    this.jobInfo.delete(id);
    this.prints.delete(id);
    this.made.delete(id);
    this.placed.delete(id);
    this.logs.delete(id);
    this.persist();
    this.emit('job-removed', id);
  }

  /** Enough to diagnose a failure without seeing the user's screen. */
  debugInfo(id: string): string {
    const job = this.jobs.get(id);
    if (!job) return '';
    let engine: string;
    try {
      const bin = this.deps.getBinaries();
      const ffmpeg = bin.ffmpeg
        ? `${bin.ffmpeg.variant} ${bin.ffmpeg.version ?? '?'} at ${bin.ffmpeg.dir}`
        : 'none';
      engine = `yt-dlp at ${bin.ytdlp}, ffmpeg: ${ffmpeg}`;
    } catch (error) {
      engine = String(error);
    }
    return [
      `URL: ${job.url}`,
      `Status: ${job.status}  Quality: ${job.quality}  Attempts: ${job.attempts}`,
      `Extractor: ${job.extractor ?? '?'}`,
      `Engine: ${engine}`,
      `Platform: ${process.platform} ${process.arch}`,
      `Error: ${job.error ? `${job.error.category}: ${job.error.raw}` : 'none'}`,
      '--- yt-dlp log (last lines) ---',
      ...(this.logs.get(id) ?? []),
    ].join('\n');
  }

  /** Whether any job is running, which may be using FFmpeg right now. */
  get busy(): boolean {
    return this.running.size > 0;
  }

  /**
   * Stops every process, keeping .part files so they resume next launch,
   * and saves the queue. Await it before quitting.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.quitting.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const running of this.running.values()) {
      // One cancelled right before still ends as cancelled.
      if (running.reason !== 'cancel') running.reason = 'shutdown';
      running.controller.abort();
    }
    await Promise.race([
      Promise.allSettled([...this.running.values()].map((r) => r.done)),
      // Never hold up quitting for long.
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    this.store.flush();
  }

  /** Starts as many queued jobs as the limits allow. Safe to call any time. */
  private pump(): void {
    if (this.shuttingDown) return;
    const { maxConcurrent, perSiteLimit } = this.deps.getSettings();
    const now = Date.now();

    const perSite = new Map<string, number>();
    for (const id of this.running.keys()) {
      const job = this.jobs.get(id);
      if (!job) continue;
      const site = siteOf(job.url);
      perSite.set(site, (perSite.get(site) ?? 0) + 1);
    }

    let nextRetryAt = Infinity;
    for (const job of this.list()) {
      if (this.running.size >= maxConcurrent) break;
      if (job.status !== 'queued') continue;
      // A paused-then-resumed job can be queued while its last process is
      // still winding down; two processes would fight over one .part file.
      if (this.running.has(job.id)) continue;
      if (job.retryAt && job.retryAt > now) {
        nextRetryAt = Math.min(nextRetryAt, job.retryAt);
        continue;
      }
      const site = siteOf(job.url);
      if ((perSite.get(site) ?? 0) >= perSiteLimit) continue;
      perSite.set(site, (perSite.get(site) ?? 0) + 1);
      this.launch(job);
    }

    // Wake again when the earliest backoff ends.
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (Number.isFinite(nextRetryAt)) {
      this.retryTimer = setTimeout(
        () => this.pump(),
        Math.max(0, nextRetryAt - now) + 50,
      );
    }
  }

  private launch(job: Job): void {
    const running: Running = {
      controller: new AbortController(),
      reason: null,
      done: Promise.resolve(),
    };
    this.running.set(job.id, running);
    running.done = this.execute(job, running)
      .catch((error) => {
        job.error = engineStartError(error);
        this.setStatus(job, 'failed');
      })
      .finally(() => {
        // Only our own entry; a newer run for the same job may exist.
        if (this.running.get(job.id) === running) {
          this.running.delete(job.id);
          // A run that ended without its file starts again in its new
          // folder, if it has one.
          this.followed.delete(job.id);
          // Stopped just as it had paused, or gone back in the queue: there
          // was no process left to hear it.
          if (
            running.reason === 'cancel' &&
            (job.status === 'paused' || job.status === 'queued')
          ) {
            this.cancel(job.id);
          } else if (this.leaving.has(job.id)) {
            this.leave(job);
          }
        }
        this.pump();
      });
  }

  /** Ends taking a recording off the list, now that its run is over: it goes
   *  once it is saved, and stays when it couldn't be, or when Offlane quit
   *  first: then it is saved at the next start, and goes. */
  private leave(job: Job): void {
    if (job.status === 'failed') {
      this.leaving.delete(job.id);
      this.persist();
      return;
    }
    if (job.status !== 'completed' && job.status !== 'canceled') return;
    void this.cleanupTemp(job.id);
    this.forget(job.id);
  }

  private async execute(job: Job, running: Running): Promise<void> {
    const { signal } = running.controller;
    delete job.error;
    delete job.retryAt;
    delete job.note;
    if (this.stopped.has(job.id)) {
      this.setStatus(job, 'processing');
      return this.finalizeLive(job);
    }
    // A browser's sign-ins macOS won't let the app read: said plainly,
    // rather than as yt-dlp's "could not find" the cookies.
    const { cookiesBrowser } = this.deps.getSettings();
    const blocked =
      cookiesBrowser && !isDemo(job.url)
        ? await checkBrowserAccess(cookiesBrowser)
        : null;
    if (running.reason) return this.afterStop(job, running.reason);
    if (blocked) return this.fail(job, blocked);
    job.attempts += 1;

    let bin: Binaries;
    try {
      bin = this.deps.getBinaries();
    } catch (error) {
      return this.fail(job, engineStartError(error));
    }
    const settings = this.deps.getSettings();
    const tempDir = this.tempDirFor(job.id);
    // What it recorded before it was paused, or failed: never lost to what
    // comes of this run.
    let recorded: number;
    try {
      recorded = job.isLive ? (await recordedPieces(tempDir)).length : 0;
    } catch (error) {
      return this.fail(job, saveError(error));
    }

    // Metadata, unless a fresh probe is at hand.
    let info = this.jobInfo.get(job.id);
    /** Whether this run looked the video up itself (not the preview's). */
    let lookedUp = false;
    if (
      !info ||
      !existsSync(info.path) ||
      Date.now() - info.fetchedAt > probeMaxAge
    ) {
      lookedUp = true;
      this.setStatus(job, 'probing');
      try {
        const outcome = await probe({
          url: job.url,
          bin,
          settings,
          probeDir: this.probeDir,
          signal,
        });
        if (running.reason) return this.afterStop(job, running.reason);
        // The stream ended while it was paused: what was recorded of it is
        // all there will be.
        if (
          recorded > 0 &&
          (outcome.result.kind === 'playlist' || !outcome.result.isLive)
        ) {
          return this.finalizeLive(job);
        }
        if (outcome.result.kind === 'playlist') {
          // Added without a preview and turned out to be a playlist: one
          // job per entry instead.
          this.enqueue(
            outcome.result.entries.map((entry) => ({
              url: entry.url,
              quality: job.quality,
              subtitles: job.subtitles,
              outputDir: job.outputDir,
            })),
          );
          await this.cleanupTemp(job.id);
          this.forget(job.id);
          return;
        }
        const result = outcome.result;
        Object.assign(job, {
          title: result.title,
          thumbnail: result.thumbnail ?? undefined,
          extractor: result.extractor,
          duration: result.duration ?? undefined,
          isLive: result.isLive,
        });
        info = {
          path: outcome.infoJsonPath ?? '',
          fetchedAt: outcome.fetchedAt,
        };
        this.jobInfo.set(job.id, info);
      } catch (error) {
        if (running.reason) return this.afterStop(job, running.reason);
        const why =
          error instanceof ProbeError
            ? error.jobError
            : engineStartError(error);
        if (recorded > 0 && isOver(why)) return this.finalizeLive(job);
        return this.fail(job, why);
      }
    }

    // yt-dlp works in a folder of the job's own, and what it finishes is
    // moved from there: it writes into a file that is at the name in the
    // save folder, and its own move replaces one. A live recording can't be
    // gone on with, so each run of one has a folder to itself.
    const runDir = job.isLive ? await nextRunDir(tempDir) : tempDir;
    const doneDir = path.join(runDir, DONE);
    await fs.mkdir(doneDir, { recursive: true });
    // Said now rather than once everything has been downloaded.
    try {
      await fs.mkdir(job.outputDir, { recursive: true });
    } catch (error) {
      return this.fail(job, saveError(error));
    }

    const args = buildDownloadArgs({
      bin,
      settings,
      quality: job.quality,
      subtitles: job.subtitles,
      subtitleLanguage: job.subtitleLanguage,
      subtitleAuto: job.subtitleAuto,
      audio: { language: job.audioLanguage, original: job.originalLanguage },
      outputDir: doneDir,
      tempDir: runDir,
      source: { infoJsonPath: info.path },
      isLive: job.isLive,
    });

    const log: string[] = [];
    const keepLog = (line: string) => {
      log.push(line);
      if (log.length > 80) log.shift();
    };
    this.logs.set(job.id, log);
    this.setStatus(job, 'downloading');

    // The very same download, saved before and untouched since, isn't made
    // again. It is not looked for when an earlier run finished this one,
    // which only has to be moved, and no two recordings are the same.
    const video =
      !job.isLive && (await fs.readdir(doneDir)).length === 0
        ? await videoOf(info.path)
        : null;
    const keyOf = (formats: string[], name: string) =>
      video &&
      JSON.stringify([
        video,
        formats,
        name,
        job.quality,
        job.subtitles,
        job.subtitleLanguage ?? null,
        job.subtitleAuto === true,
        job.audioLanguage ?? null,
        job.originalLanguage ?? null,
        settings.embedMetadata === true,
      ]);
    let look = true;
    let turn: Turn;
    try {
      for (;;) {
        turn = await this.engineTurn(job, signal, {
          bin,
          args,
          keepLog,
          keyOf,
          look,
        });
        if (running.reason) return this.afterStop(job, running.reason);
        if (!turn.saved) break;
        // Looked at again, as yt-dlp took a moment to stop: one that has
        // gone or changed meanwhile is downloaded after all.
        const same = this.savedAlready(job, turn.key);
        if (same) return this.useSaved(job, same, turn);
        look = false;
      }
    } catch (error) {
      return this.fail(job, engineStartError(error));
    }

    const { result, tracker } = turn;
    if (result.code === 0 && turn.outputPath) {
      // Its last piece, now that the stream has ended.
      if (recorded > 0) return this.finalizeLive(job);
      const finished = path.join(doneDir, path.basename(turn.outputPath));
      try {
        const saved = await this.saveDone(job, running, finished, keepLog);
        if (!saved) return this.afterStop(job, 'cancel');
        job.outputPath = saved.file;
        this.prints.set(job.id, saved.print);
        if (turn.key && saved.print) {
          this.made.set(job.id, { key: turn.key, beside: saved.beside });
        } else {
          this.made.delete(job.id);
        }
      } catch (error) {
        if (running.reason === 'cancel' && !job.isLive) {
          return this.afterStop(job, 'cancel');
        }
        // Kept in the job's folder, for when it is tried again. A live
        // recording can't be made again, so that only moves it.
        if (job.isLive) this.stopped.add(job.id);
        return this.fail(job, job.isLive ? keptError(error) : saveError(error));
      }
      job.progress = { ...tracker.snapshot(), percent: 100 };
      job.fileSize = await sizeOf(job.outputPath);
      job.aspect = await this.aspectOf(job.outputPath);
      await this.cleanupTemp(job.id);
      this.setStatus(job, 'completed');
      return;
    }
    const error = classifyError(result.stderrTail);
    // A site refusing the links an earlier lookup saved (YouTube's, when
    // they were made without their challenge solved, or have gone stale):
    // once, looked up again and retried straight away, from where the
    // .part files left off. So is a stream that gave nothing more once it was
    // resumed, which may be over.
    const nothingMore =
      recorded > 0 && (await recordedPieces(tempDir)).length === recorded;
    // Stopped as that was looked at.
    if (running.reason) return this.afterStop(job, running.reason);
    if (
      !lookedUp &&
      (/HTTP Error 403/i.test(error.raw) || (nothingMore && isOver(error)))
    ) {
      this.forgetLookup(info.path);
      this.setStatus(job, 'queued');
      return;
    }
    if (nothingMore && isOver(error)) return this.finalizeLive(job);
    this.fail(job, error);
  }

  /**
   * The finished download that is the very same as the one `key` says, if
   * its file is in the save folder and surely the one saved, untouched
   * since, with the subtitles it came with. One that can't be told is the
   * person's own.
   */
  private savedAlready(job: Job, key: string | null): Job | undefined {
    if (!key) return undefined;
    return this.list().find((other) => {
      const made = this.made.get(other.id);
      const print = this.prints.get(other.id);
      return (
        other.id !== job.id &&
        other.status === 'completed' &&
        made?.key === key &&
        !!print &&
        !!other.outputPath &&
        path.dirname(other.outputPath) === path.normalize(job.outputDir) &&
        unchanged(print, lookSaved(other.outputPath)) &&
        made.beside.every((file) => existsSync(file))
      );
    });
  }

  /** Finishes a job with the file an earlier one saved, left as it is. */
  private async useSaved(job: Job, same: Job, turn: Turn): Promise<void> {
    this.followed.delete(job.id);
    const { key, beside } = this.made.get(same.id)!;
    this.made.set(job.id, { key, beside: [...beside] });
    this.prints.set(job.id, this.prints.get(same.id)!);
    job.outputPath = same.outputPath!;
    job.progress = { ...turn.tracker.snapshot(), percent: 100 };
    job.fileSize = same.fileSize;
    job.aspect = same.aspect;
    await this.cleanupTemp(job.id);
    this.setStatus(job, 'completed');
  }

  /**
   * Runs yt-dlp once for a job. With `look`, it is stopped as soon as it
   * says what it will download, if the very same is saved already.
   */
  private async engineTurn(
    job: Job,
    signal: AbortSignal,
    turn: {
      bin: Binaries;
      args: string[];
      keepLog: (line: string) => void;
      /** What a download of these formats, under this name, is known by. */
      keyOf: (formats: string[], name: string) => string | null;
      look: boolean;
    },
  ): Promise<Turn> {
    const { bin, keepLog } = turn;
    const tracker = new ProgressTracker(job.isLive === true);
    const stop = new AbortController();
    let outputPath: string | null = null;
    let formats: string[] = [];
    let key: string | null = null;
    let saved = false;
    // A demo link runs its predefined flow instead (see ../engine/demo).
    const runner = isDemo(job.url)
      ? (_: string, demoArgs: string[], opts: RunOptions) =>
          runDemo(job.url, demoArgs, opts, bin.ffmpegDir)
      : run;
    const result = await runner(bin.ytdlp, turn.args, {
      signal: AbortSignal.any([signal, stop.signal]),
      prependPath: [...(bin.ffmpegDir ? [bin.ffmpegDir] : []), ...bin.pathDirs],
      onStdout: (line) => {
        if (saved) return;
        const parsed = parseLine(line);
        if (parsed.type === 'other') keepLog(line);
        if (parsed.type === 'formats') formats = parsed.formatIds;
        if (parsed.type === 'name') {
          key = formats.length
            ? turn.keyOf(formats, path.basename(parsed.path))
            : null;
          if (turn.look && this.savedAlready(job, key)) {
            saved = true;
            stop.abort();
          }
          return;
        }
        if (parsed.type === 'file') outputPath = parsed.path;
        if (!tracker.feed(parsed)) return;
        job.progress = tracker.snapshot();
        if (tracker.isPostprocessing && job.status !== 'processing') {
          this.setStatus(job, 'processing');
        } else {
          this.emitUpdate(job);
        }
      },
      onStderr: (line) => {
        if (!saved) keepLog(line);
      },
    });
    return { result, tracker, outputPath, key, saved };
  }

  /**
   * Moves what yt-dlp finished in the job's folder into the save folder,
   * never over a file there: `finished`, and any subtitles beside it, which
   * keep the video's name so players find them. Says where `finished` went,
   * what it is there and what went beside it; null if it was cancelled
   * meanwhile, as a copy to another drive takes its time. Throws if it can't
   * be moved.
   */
  private async saveDone(
    job: Job,
    running: Running,
    finished: string,
    keepLog: (line: string) => void,
  ): Promise<{
    file: string;
    print: SavedPrint | null;
    beside: string[];
  } | null> {
    const doneDir = path.dirname(finished);
    const name = path.basename(finished);
    // Where the save folder is now; a move of it from here on is followed.
    this.followed.delete(job.id);
    const dir = job.outputDir;
    await fs.mkdir(dir, { recursive: true });
    // Without FFmpeg, yt-dlp names a file it couldn't merge, and leaves its
    // streams, which are then all there is to save.
    const merged = existsSync(finished);
    let file = merged
      ? await this.whereFollowed(
          job.id,
          await placeUnder(finished, dir, shownName(name), this.deps.move),
        )
      : path.join(dir, shownName(name));
    const print = merged ? lookSaved(file) : null;
    if (running.reason === 'cancel' && !job.isLive) {
      // Only what was put there just now.
      if (print && unchanged(print, lookSaved(file))) {
        await fs.rm(file, { force: true });
      }
      return null;
    }
    const stem = splitExtension(name).stem;
    const newStem = splitExtension(path.basename(file)).stem;
    const besideDir = path.dirname(file);
    const beside: string[] = [];
    let biggest = -1;
    for (const other of await fs.readdir(doneDir)) {
      if (other === name) continue;
      const wanted = other.startsWith(stem)
        ? `${newStem}${other.slice(stem.length)}`
        : shownName(other);
      try {
        const size = (await sizeOf(path.join(doneDir, other))) ?? 0;
        const placed = await placeUnder(
          path.join(doneDir, other),
          besideDir,
          wanted,
          this.deps.move,
        );
        beside.push(placed);
        // Of streams that weren't merged, the biggest is what was saved: a
        // file at the name itself would be the person's.
        if (!merged && size > biggest) {
          biggest = size;
          file = placed;
        }
      } catch (error) {
        if (!merged) throw error;
        // The video is saved, with its subtitles in it too.
        keepLog(saveError(error).raw);
      }
    }
    if (!merged && beside.length === 0) {
      throw Object.assign(new Error('Nothing was made'), { code: 'ENOENT' });
    }
    return { file, print, beside };
  }

  /** What a user's stop means, once the process has exited. */
  private async afterStop(job: Job, reason: StopReason): Promise<void> {
    if (reason === 'pause') {
      // The temp folder stays, so resume continues from the .part file.
      this.setStatus(job, 'paused');
    } else if (reason === 'shutdown') {
      job.status = 'queued';
      this.persist();
    } else if (job.isLive || this.stopped.has(job.id)) {
      // Stopping a live stream keeps what was recorded so far, also when it
      // was found to be over just as it was stopped.
      await this.finalizeLive(job);
    } else {
      // Cleaned up first, so whoever hears "canceled" finds no files left.
      await this.cleanupTemp(job.id);
      this.setStatus(job, 'canceled');
    }
  }

  /** Retries transient errors after 30, 60 then 120 s; otherwise fails. */
  private fail(job: Job, error: JobError): void {
    job.error = error;
    if (
      error.retryable &&
      job.attempts < maxAutoRetries &&
      !this.shuttingDown
    ) {
      job.retryAt = Date.now() + 30_000 * 2 ** (job.attempts - 1);
      this.setStatus(job, 'queued');
      return;
    }
    this.setStatus(job, 'failed');
  }

  /**
   * Moves a stopped live recording out of the temp folder. With
   * --hls-use-mpegts the .part file is a playable .ts stream already. The
   * pieces of one that was paused and resumed are joined first, or else
   * each is saved, and the job says how many files there are. What can't be
   * moved stays there, and the job says so: trying again moves it.
   */
  private async finalizeLive(job: Job): Promise<void> {
    // Noted first, so a quit before it is moved doesn't record over it.
    this.stopped.add(job.id);
    this.persist();
    const tempDir = this.tempDirFor(job.id);
    const joinDir = path.join(tempDir, 'joined');
    const placed = this.placed.get(job.id) ?? [];
    try {
      let pieces = await recordedPieces(tempDir);
      // Saved as one right before Offlane ended: the pieces are in that.
      if (placed[0]?.whole) pieces = [];
      // One name for all, however many files it takes.
      const name =
        placed[0]?.name ??
        (pieces[0] ? shownName(finishedName(pieces[0])) : '');
      let whole = false;
      // Once some are saved on their own, so are the rest.
      if (pieces.length > 1 && placed.length === 0) {
        this.setStatus(job, 'processing');
        const { ext } = splitExtension(name);
        const joined = await this.join(pieces, joinDir, ext);
        // Quitting: joined at the next start.
        if (this.shuttingDown && !joined?.file) {
          job.status = 'queued';
          this.persist();
          return;
        }
        whole = !!joined?.file;
        if (joined) pieces = joined.file ? [joined.file] : joined.pieces;
      }
      for (const piece of pieces) {
        // Where the save folder is now; a move of it from here on is
        // followed.
        this.followed.delete(job.id);
        const dir = job.outputDir;
        await fs.mkdir(dir, { recursive: true });
        const { ext } = splitExtension(finishedName(piece));
        const file = await this.whereFollowed(
          job.id,
          await placeUnder(
            piece,
            dir,
            `${splitExtension(name).stem}${ext}`,
            this.deps.move,
          ),
        );
        placed.push({
          file,
          print: lookSaved(file),
          name,
          ...(whole && { whole }),
        });
        // Kept at once, so a crash before the rest are saved forgets none.
        this.placed.set(job.id, placed);
        this.persist();
        this.store.flush();
      }
      // Beside the recording, under its name, so players find them.
      if (placed[0]) {
        const { file } = placed[0];
        const { stem } = splitExtension(path.basename(file));
        for (const words of await recordedSubtitles(tempDir)) {
          await placeUnder(
            words.file,
            path.dirname(file),
            `${stem}${words.ending}`,
            this.deps.move,
          );
        }
      }
    } catch (error) {
      return this.fail(job, keptError(error));
    } finally {
      await fs.rm(joinDir, { recursive: true, force: true }).catch(() => {});
    }
    this.stopped.delete(job.id);
    this.made.delete(job.id);
    const [first] = placed;
    if (first) {
      job.outputPath = first.file;
      this.prints.set(job.id, first.print);
      if (placed.length > 1) {
        job.note = `Saved as ${placed.length} files, as its pieces couldn’t be joined into one.`;
      } else {
        this.placed.delete(job.id);
      }
      job.fileSize = await sizeOf(first.file);
      job.aspect = await this.aspectOf(first.file);
      this.setStatus(job, 'completed');
    } else {
      this.setStatus(job, 'canceled');
    }
    await this.cleanupTemp(job.id);
  }

  /** The pieces joined into one file in `dir`, where that can be done; null
   *  without FFmpeg. */
  private async join(pieces: string[], dir: string, ext: string) {
    let bin: Binaries;
    try {
      bin = this.deps.getBinaries();
    } catch {
      // Download Video is off, or yt-dlp is gone.
      return null;
    }
    if (!bin.ffmpegDir) return null;
    return joinPieces(
      {
        ffmpeg: path.join(bin.ffmpegDir, exeName('ffmpeg')),
        ffprobe: path.join(bin.ffmpegDir, exeName('ffprobe')),
      },
      pieces,
      dir,
      ext,
      this.quitting.signal,
    );
  }

  /**
   * A file yt-dlp saved where the save folder was before it moved, put in
   * the same place where it is now. Left where it is if that can't be done,
   * or something is there already: never written over.
   */
  private async whereFollowed(id: string, file: string): Promise<string> {
    const followed = this.followed.get(id);
    this.followed.delete(id);
    if (!followed) return file;
    const target = movedPath(file, followed.from, followed.to);
    if (!target) return file;
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await (this.deps.move ?? moveNew)(file, target);
      return target;
    } catch {
      return file;
    }
  }

  private async cleanupTemp(id: string): Promise<void> {
    this.stopped.delete(id);
    await fs
      .rm(this.tempDirFor(id), { recursive: true, force: true })
      .catch(() => {});
    const info = this.jobInfo.get(id);
    if (info) {
      await fs.rm(info.path, { force: true }).catch(() => {});
      this.jobInfo.delete(id);
    }
  }

  /** Drops a saved lookup whose links a site refused: from the jobs and
   *  previews that would use it, and its file. */
  private forgetLookup(file: string): void {
    for (const [id, info] of this.jobInfo) {
      if (info.path === file) this.jobInfo.delete(id);
    }
    for (const [token, outcome] of this.probes) {
      if (outcome.infoJsonPath === file) this.probes.delete(token);
    }
    void fs.rm(file, { force: true }).catch(() => {});
  }

  /** Keeps the 50 latest probes, and their files unless a job needs them. */
  private pruneProbes(): void {
    const inUse = new Set([...this.jobInfo.values()].map((info) => info.path));
    const entries = [...this.probes.entries()].sort(
      (a, b) => b[1].fetchedAt - a[1].fetchedAt,
    );
    for (const [token, outcome] of entries.slice(50)) {
      this.probes.delete(token);
      // Its playlist's pictures go with it.
      for (const key of this.entryImages.keys()) {
        if (key.startsWith(`${token}:`)) this.entryImages.delete(key);
      }
      if (outcome.infoJsonPath && !inUse.has(outcome.infoJsonPath)) {
        void fs.rm(outcome.infoJsonPath, { force: true });
      }
    }
  }

  private setStatus(job: Job, status: JobStatus): void {
    job.status = status;
    this.persist();
    this.emitUpdate(job, true);
  }

  /** Emits job-updated, throttled for progress-only changes. */
  private emitUpdate(job: Job, force = false): void {
    // Removed while its process was winding down.
    if (!this.jobs.has(job.id)) return;
    const now = Date.now();
    if (!force && now - (this.lastEmit.get(job.id) ?? 0) < progressEmitMs) {
      return;
    }
    this.lastEmit.set(job.id, now);
    job.updatedAt = now;
    this.emit('job-updated', { ...job });
  }

  private persist(): void {
    // Progress is recomputed on resume, so it isn't saved.
    this.store.write(
      this.list().map((job) => {
        const print = this.prints.get(job.id);
        const made = this.made.get(job.id);
        const placed = this.placed.get(job.id);
        return {
          ...job,
          progress: undefined,
          ...(print !== undefined && { print }),
          ...(made && { made }),
          ...(placed && { placed }),
          ...(this.stopped.has(job.id) && { stopped: true }),
          ...(this.leaving.has(job.id) && { leaving: true }),
        };
      }),
    );
  }
}

/** A finished file is in a new place: where it was copied there, the copy is
 *  what was saved from now on. Known by the first being as it was saved, and
 *  the copy as large. Of one edited since, the copy is known only by where it
 *  is: rules leave it, and so does the Trash. */
function followedPrint(
  was: SavedPrint,
  from: string,
  to: string,
): SavedPrint | null {
  const first = lookSaved(from);
  if (!first || !stillSaved(was, first)) return was;
  const now = lookSaved(to);
  const same = unchanged(was, first) && now?.file && now.size === was.size;
  return same ? now : null;
}

/** Which video a saved lookup is of, in its site's own words; null if that
 *  can't be told. */
async function videoOf(infoPath: string): Promise<unknown[] | null> {
  try {
    const info = JSON.parse(await fs.readFile(infoPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const { extractor_key: site, id, webpage_url: url, duration } = info;
    if (typeof id !== 'string' || typeof url !== 'string') return null;
    return [site ?? null, id, url, duration ?? null];
  } catch {
    return null;
  }
}

/** Whether an error says there is nothing more of a stream to be had: not
 *  one that may pass, nor one the person can do something about. */
const isOver = ({ category, action, retryable }: JobError) =>
  !retryable && action === 'none' && category !== 'engine_missing';

/** A recording that couldn't be put in the save folder, and is still there
 *  to be. */
function keptError(error: unknown): JobError {
  const said = saveError(error);
  return {
    ...said,
    message: `${said.message} What was recorded is kept: try again to save it.`,
  };
}

/** A finished file's size in bytes, or undefined if it can't be read. */
function sizeOf(file: string): Promise<number | undefined> {
  return fs.stat(file).then(
    (stat) => stat.size,
    () => undefined,
  );
}
