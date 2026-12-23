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
import { existsSync, lstatSync, statSync } from 'node:fs';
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
  savedPrintOf,
  type SavedPrint,
  type SavedRecord,
  stillSaved,
  TIME_SLACK_MS,
} from '../storage/savedFiles';
import { moveNew } from '../tools/output';
import { type MoveNew, placeUnder } from './place';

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

/** A job as jobs.json keeps it: with what its file was as it was saved, and
 *  whether it is a live recording the person stopped that isn't in the save
 *  folder yet. Neither is ever told to a page. */
type KeptJob = Job & { print?: SavedPrint | null; stopped?: boolean };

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
  /** yt-dlp found a finished file under the name in the save folder, and
   *  used that. */
  wasThere: boolean;
  /** It was stopped, as the finished file is, or no longer is, in the save
   *  folder, and yt-dlp must run the other way. */
  otherWay: boolean;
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
  /** Recent yt-dlp output per job, for "Copy debug info". */
  private logs = new Map<string, string[]>();
  /** Live recordings the person stopped that aren't in the save folder yet:
   *  a new run of one only moves it, and never records over it. */
  private stopped = new Set<string>();
  private lastEmit = new Map<string, number>();
  /** Jobs running as their save folder moved: where it was and is now, so
   *  what yt-dlp still saves where it was is put where it is. */
  private followed = new Map<string, { from: string; to: string }>();
  private retryTimer: NodeJS.Timeout | null = null;
  private store: JsonFile<KeptJob[]>;
  private shuttingDown = false;

  constructor(private readonly deps: ManagerDeps) {
    super();
    this.store = new JsonFile(path.join(deps.workDir, 'jobs.json'), 1000, {
      shape: 'list',
    });
    for (const { print, stopped, ...job } of this.store.read([])) {
      if (stopped === true) this.stopped.add(job.id);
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
      const job = this.jobs.get(id);
      if (!job || job.status === 'completed' || job.status === 'canceled') {
        await fs
          .rm(this.tempDirFor(id), { recursive: true, force: true })
          .catch(() => {});
      }
    }
  }

  /** Takes every finished, failed or cancelled download off the list. */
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

  /** Where yt-dlp puts a job's finished files, to be moved from there into
   *  the save folder: yt-dlp's own move replaces a file that is there. */
  private doneDirFor(id: string) {
    return path.join(this.tempDirFor(id), 'done');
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
      return [
        {
          files: [job.outputPath],
          ...(print !== undefined && { prints: [print] }),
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
    // A live recording that is paused, or waiting for its turn, keeps what
    // was recorded, as a running one does.
    if (job.status !== 'failed' && (job.isLive || this.stopped.has(id))) {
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

  /** Cancels a job that isn't running, deleting its partial files. */
  private async discard(job: Job): Promise<void> {
    // Noted first, so a stop meanwhile doesn't try to save a recording that
    // is being deleted. Said once no files are left.
    job.status = 'canceled';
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
      if (job.status === 'completed') {
        const file = job.outputPath && movedPath(job.outputPath, from, to);
        if (!file || !existsSync(file)) continue;
        this.followPrint(job.id, job.outputPath!, file);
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

  /** A finished file is in a new place: where it was copied there, the copy
   *  is what was saved from now on. Known by the first being as it was
   *  saved, and the copy as large. Of one edited since, the copy is known
   *  only by where it is: rules leave it, and so does the Trash. */
  private followPrint(id: string, from: string, to: string): void {
    const was = this.prints.get(id);
    const first = lookSaved(from);
    if (!was || !first || !stillSaved(was, first)) return;
    const now = lookSaved(to);
    const same = unchanged(was, first) && now?.file && now.size === was.size;
    this.prints.set(id, same ? now : null);
  }

  /** Removes the job from the list. Never deletes a finished download. */
  remove(id: string): void {
    if (this.running.has(id)) this.cancel(id);
    else void this.cleanupTemp(id);
    this.jobs.delete(id);
    this.jobInfo.delete(id);
    this.prints.delete(id);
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
          }
        }
        this.pump();
      });
  }

  private async execute(job: Job, running: Running): Promise<void> {
    const { signal } = running.controller;
    const startedAt = Date.now();
    delete job.error;
    delete job.retryAt;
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
          this.remove(job.id);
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
        return this.fail(
          job,
          error instanceof ProbeError
            ? error.jobError
            : engineStartError(error),
        );
      }
    }

    const tempDir = this.tempDirFor(job.id);
    const doneDir = this.doneDirFor(job.id);
    await fs.mkdir(doneDir, { recursive: true });
    // Said now rather than once everything has been downloaded.
    try {
      await fs.mkdir(job.outputDir, { recursive: true });
    } catch (error) {
      return this.fail(job, saveError(error));
    }

    const argsFor = (inPlace: boolean) =>
      buildDownloadArgs({
        bin,
        settings,
        quality: job.quality,
        subtitles: job.subtitles,
        subtitleLanguage: job.subtitleLanguage,
        subtitleAuto: job.subtitleAuto,
        audio: { language: job.audioLanguage, original: job.originalLanguage },
        outputDir: inPlace ? job.outputDir : doneDir,
        ...(inPlace && { subtitlesDir: doneDir }),
        tempDir,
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

    // yt-dlp works in the job's own folder, unless the finished file turns
    // out to be in the save folder already: then it runs there, to use that
    // one. Should that go before yt-dlp gets to it, it is downloaded after
    // all, and not looked for again. Nor is it when an earlier run finished
    // the file, which only has to be moved.
    let look = (await fs.readdir(doneDir)).length === 0;
    let inPlace = false;
    let turn: Turn;
    try {
      for (;;) {
        turn = await this.engineTurn(job, signal, {
          bin,
          args: argsFor(inPlace),
          keepLog,
          inPlace,
          look,
        });
        if (running.reason) return this.afterStop(job, running.reason);
        if (!turn.otherWay) break;
        look = false;
        inPlace = !inPlace;
      }
    } catch (error) {
      return this.fail(job, engineStartError(error));
    }

    const { result, tracker, wasThere } = turn;
    if (result.code === 0 && turn.outputPath) {
      let outputPath = turn.outputPath;
      if (path.dirname(outputPath) === doneDir) {
        try {
          const saved = await this.saveDone(job, running, outputPath, keepLog);
          if (!saved) return this.afterStop(job, 'cancel');
          outputPath = saved.file;
          this.prints.set(job.id, saved.print);
        } catch (error) {
          if (running.reason === 'cancel' && !job.isLive) {
            return this.afterStop(job, 'cancel');
          }
          // Kept in the job's folder, for when it is tried again. A live
          // recording can't be made again, so that only moves it.
          if (job.isLive) this.stopped.add(job.id);
          return this.fail(job, saveError(error));
        }
      } else {
        await this.saveSubtitles(doneDir, path.dirname(outputPath), keepLog);
        outputPath = await this.whereFollowed(job.id, outputPath);
        this.prints.set(
          job.id,
          wasThere ? null : savedSince(outputPath, startedAt),
        );
      }
      job.outputPath = outputPath;
      job.progress = { ...tracker.snapshot(), percent: 100 };
      job.fileSize = await sizeOf(outputPath);
      job.aspect = await this.aspectOf(outputPath);
      await this.cleanupTemp(job.id);
      this.setStatus(job, 'completed');
      return;
    }
    const error = classifyError(result.stderrTail);
    // A site refusing the links an earlier lookup saved (YouTube's, when
    // they were made without their challenge solved, or have gone stale):
    // once, looked up again and retried straight away, from where the
    // .part files left off.
    if (!lookedUp && /HTTP Error 403/i.test(error.raw)) {
      this.forgetLookup(info.path);
      this.setStatus(job, 'queued');
      return;
    }
    this.fail(job, error);
  }

  /**
   * Runs yt-dlp once for a job. With `look`, it is stopped as soon as it
   * says the name it will download under, if the finished file is in the
   * save folder already; with `inPlace`, once it downloads after all.
   */
  private async engineTurn(
    job: Job,
    signal: AbortSignal,
    turn: {
      bin: Binaries;
      args: string[];
      keepLog: (line: string) => void;
      inPlace: boolean;
      look: boolean;
    },
  ): Promise<Turn> {
    const { bin, keepLog } = turn;
    const tempDir = this.tempDirFor(job.id);
    const tracker = new ProgressTracker(job.isLive === true);
    const stop = new AbortController();
    let outputPath: string | null = null;
    let wasThere = false;
    let otherWay = false;
    /** Past its subtitles, which report progress of their own. */
    let begun = false;
    const goOtherWay = () => {
      otherWay = true;
      stop.abort();
    };
    // A demo link runs its predefined flow instead (see ../engine/demo).
    const runner = isDemo(job.url)
      ? (_: string, demoArgs: string[], opts: RunOptions) =>
          runDemo(job.url, demoArgs, opts, bin.ffmpegDir)
      : run;
    const result = await runner(bin.ytdlp, turn.args, {
      signal: AbortSignal.any([signal, stop.signal]),
      prependPath: [...(bin.ffmpegDir ? [bin.ffmpegDir] : []), ...bin.pathDirs],
      onStdout: (line) => {
        if (otherWay) return;
        const parsed = parseLine(line);
        if (parsed.type === 'other') keepLog(line);
        if (
          line.includes(ALREADY_THERE) &&
          !line.startsWith(`[download] ${tempDir}${path.sep}`)
        ) {
          wasThere = true;
        }
        if (parsed.type === 'name') {
          if (turn.look && usableThere(job, path.basename(parsed.path))) {
            goOtherWay();
          }
          return;
        }
        if (parsed.type === 'formats') begun = true;
        if (turn.inPlace && begun && !wasThere && parsed.type === 'progress') {
          goOtherWay();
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
        if (!otherWay) keepLog(line);
      },
    });
    return { result, tracker, outputPath, wasThere, otherWay };
  }

  /**
   * Moves what yt-dlp finished in the job's folder into the save folder,
   * never over a file there: `finished`, and any subtitles beside it, which
   * keep the video's name so players find them. Says where `finished` went
   * and what it is there; null if it was cancelled meanwhile, as a copy to
   * another drive takes its time. Throws if it can't be moved.
   */
  private async saveDone(
    job: Job,
    running: Running,
    finished: string,
    keepLog: (line: string) => void,
  ): Promise<{ file: string; print: SavedPrint | null } | null> {
    const doneDir = path.dirname(finished);
    const name = path.basename(finished);
    // Where the save folder is now; a move of it from here on is followed.
    this.followed.delete(job.id);
    const dir = job.outputDir;
    await fs.mkdir(dir, { recursive: true });
    // Without FFmpeg, yt-dlp names a file it couldn't merge, and leaves its
    // streams, which are then all there is to save.
    const merged = existsSync(finished);
    const file = merged
      ? await this.whereFollowed(
          job.id,
          await placeUnder(finished, dir, name, this.deps.move),
        )
      : path.join(dir, name);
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
    for (const other of await fs.readdir(doneDir)) {
      if (other === name) continue;
      const wanted = other.startsWith(stem)
        ? `${newStem}${other.slice(stem.length)}`
        : other;
      try {
        await placeUnder(
          path.join(doneDir, other),
          path.dirname(file),
          wanted,
          this.deps.move,
        );
      } catch (error) {
        if (!merged) throw error;
        // The video is saved, with its subtitles in it too.
        keepLog(saveError(error).raw);
      }
    }
    return { file, print };
  }

  /**
   * Moves the subtitles of a video that was in the save folder already
   * beside it. Any that are there too are left, and used as the video is.
   */
  private async saveSubtitles(
    doneDir: string,
    dir: string,
    keepLog: (line: string) => void,
  ): Promise<void> {
    for (const name of await fs.readdir(doneDir)) {
      try {
        await (this.deps.move ?? moveNew)(
          path.join(doneDir, name),
          path.join(dir, name),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          keepLog(saveError(error).raw);
        }
      }
    }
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
   * --hls-use-mpegts the .part file is a playable .ts stream already. One
   * that can't be moved stays there, and the job says so: trying again
   * moves it.
   */
  private async finalizeLive(job: Job): Promise<void> {
    // Noted first, so a quit before it is moved doesn't record over it.
    this.stopped.add(job.id);
    this.persist();
    let target: string | null = null;
    try {
      const biggest = await this.biggestRecorded(job.id);
      if (biggest) {
        // Where the save folder is now; a move of it from here on is
        // followed.
        this.followed.delete(job.id);
        const dir = job.outputDir;
        await fs.mkdir(dir, { recursive: true });
        const name = path.basename(biggest).replace(/\.part$/, '');
        target = await placeUnder(biggest, dir, name, this.deps.move);
      }
    } catch (error) {
      return this.fail(job, saveError(error));
    }
    this.stopped.delete(job.id);
    if (target) {
      target = await this.whereFollowed(job.id, target);
      job.outputPath = target;
      this.prints.set(job.id, lookSaved(target));
      job.fileSize = await sizeOf(target);
      job.aspect = await this.aspectOf(target);
      this.setStatus(job, 'completed');
    } else {
      this.setStatus(job, 'canceled');
    }
    await this.cleanupTemp(job.id);
  }

  /** The biggest file a live job recorded, or null: one still being written
   *  as it was stopped, or one yt-dlp had just finished. An empty one, made
   *  before anything had come in, is nothing recorded. */
  private async biggestRecorded(id: string): Promise<string | null> {
    let biggest: { file: string; size: number } | null = null;
    for (const dir of [this.tempDirFor(id), this.doneDirFor(id)]) {
      const names = existsSync(dir) ? await fs.readdir(dir) : [];
      for (const name of names) {
        if (name.endsWith('.ytdl')) continue;
        const file = path.join(dir, name);
        const info = await fs.lstat(file);
        if (!info.isFile() || info.size === 0) continue;
        if (!biggest || info.size > biggest.size) {
          biggest = { file, size: info.size };
        }
      }
    }
    return biggest?.file ?? null;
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
        return {
          ...job,
          progress: undefined,
          ...(print !== undefined && { print }),
          ...(this.stopped.has(job.id) && { stopped: true }),
        };
      }),
    );
  }
}

/** What yt-dlp says of a file it doesn't download again, as one by that name
 *  is there. It may be the person's own, and yt-dlp still writes its details
 *  into it, so its times don't tell. In the job's own temp folder, it is only
 *  a part this job had finished before. */
const ALREADY_THERE = 'has already been downloaded';

/** What yt-dlp leaves as it is when asked for sound alone. */
const SOUND = /\.(aiff|alac|flac|m4a|mka|mp3|ogg|opus|wav|wma)$/i;

/**
 * Whether a job's finished file is in the save folder already, for yt-dlp to
 * use as it is. Asked for sound alone, it takes the sound out of a video it
 * finds there and deletes the video, which may be the person's: a video is
 * never used so.
 */
function usableThere(job: Job, name: string): boolean {
  if (job.quality === 'audio' && !SOUND.test(name)) return false;
  try {
    return statSync(path.join(job.outputDir, name)).isFile();
  } catch {
    return false;
  }
}

/** What a file saved since `startedAt` is; null for one that was there
 *  already, untouched, which yt-dlp names as if it had saved it: that may
 *  be the person's own. Told by when it was last put or changed
 *  there, as it may be given its site's older time. */
function savedSince(file: string, startedAt: number): SavedPrint | null {
  try {
    const info = lstatSync(file);
    return info.ctimeMs >= startedAt - TIME_SLACK_MS
      ? savedPrintOf(info)
      : null;
  } catch {
    return null;
  }
}

/** A finished file's size in bytes, or undefined if it can't be read. */
function sizeOf(file: string): Promise<number | undefined> {
  return fs.stat(file).then(
    (stat) => stat.size,
    () => undefined,
  );
}
