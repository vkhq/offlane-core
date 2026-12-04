// SPDX-License-Identifier: GPL-3.0-or-later
//
// Installs one part of a downloaded engine (see ./parts.ts): a program or
// one of its models. The steps, each of which must pass before the next:
//   1. download each file into the part's folder, picking up where an
//      earlier, interrupted download stopped
//   2. check each against its pinned hash; one that doesn't match is
//      deleted, never kept or used
//   3. unpack a program's zip, or move a model's file, into a staging
//      folder, and check everything the part should hold is there
//   4. clear macOS's quarantine flag and run the program's checks
//   5. move the build into place and switch the part's pointer to it
// Until step 5 nothing a tool uses changes, so a failure or cancel leaves
// the part as it was, installed or not.
//
// What a download keeps between tries: its partly downloaded files, beside
// a marker naming the release (<root>/.resume-<id>), only when the app
// quits during it or the connection drops. A cancel, a wrong hash or a
// release that refuses deletes them. Where they are is decided here only.
//
// No Electron import, so tests drive it against a local server.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { ToolkitInstallState } from '../../shared/toolkits';
import { writeTextAtomic } from '../files';
import { InstallCanceled, inside, runCheck, unpack } from './installer';
import {
  type PartFile,
  type PublishedPart,
  partDir,
  pieceAt,
  pieceLength,
  piecesFit,
  releaseUrl,
} from './parts';

/** What <part's folder>/current.json holds. */
export type PartPointer = {
  release: string;
  version: string;
  /** The build's folder, inside the part's. */
  dir: string;
  /** Each file it holds, as a path inside `dir`, with its SHA-256 as it
   *  was installed, to check it again before use. */
  files: Record<string, string>;
  /** Bytes on disk. */
  bytes: number;
};

/** The connection dropped mid-download: what came is kept, to go on from. */
export class DownloadInterrupted extends Error {
  constructor() {
    super('The download stopped. Try again to pick up where it left off.');
    this.name = 'DownloadInterrupted';
  }
}

/** Both hashes a file can be pinned by, in one read. */
export async function hashFile(
  file: string,
): Promise<{ sha256: string; gitSha1: string; size: number }> {
  const { size } = await fs.stat(file);
  const sha256 = createHash('sha256');
  const gitSha1 = createHash('sha1').update(`blob ${size}\0`);
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk);
    gitSha1.update(chunk);
  }
  return { sha256: sha256.digest('hex'), gitSha1: gitSha1.digest('hex'), size };
}

/** Whether `actual` is the file `file` pins. */
export const hashMatches = (
  file: PartFile,
  actual: { sha256: string; gitSha1: string; size: number },
) =>
  actual.size === file.size &&
  ('sha256' in file.hash
    ? actual.sha256 === file.hash.sha256.toLowerCase()
    : actual.gitSha1 === file.hash.gitSha1.toLowerCase());

/** Files and folders the steps above use, by part, under `root`. */
export class PartPlaces {
  constructor(readonly root: string) {}

  /** The part's own folder: its builds, pointer and downloads. */
  dirOf(part: Pick<PublishedPart, 'id' | 'program'>) {
    return path.join(this.root, partDir(part));
  }

  pointerFile(part: Pick<PublishedPart, 'id' | 'program'>) {
    return path.join(this.dirOf(part), 'current.json');
  }

  resumeFile(id: string) {
    return path.join(this.root, `.resume-${id}`);
  }

  /** Where file `index` of `part` downloads to: named by its hash, so a
   *  newer release never goes on from an older one's bytes. */
  partialFile(part: PublishedPart, index: number) {
    const file = part.files[index];
    const pin = 'sha256' in file.hash ? file.hash.sha256 : file.hash.gitSha1;
    // A zip keeps its ending: it is unpacked by it.
    return path.join(
      this.dirOf(part),
      `.download-${index}-${pin.slice(0, 16)}${file.unpack ? '.zip' : ''}`,
    );
  }

  /** Bytes already downloaded of file `index`. */
  async have(part: PublishedPart, index: number): Promise<number> {
    const stat = await fs.stat(this.partialFile(part, index)).catch(() => null);
    return stat?.isFile() ? stat.size : 0;
  }

  /** Deletes every partly downloaded file and staging folder of a part. */
  async clearDownloads(part: PublishedPart) {
    const entries = await fs.readdir(this.dirOf(part)).catch(() => []);
    for (const entry of entries) {
      if (entry.startsWith('.download-') || entry.startsWith('.staging-')) {
        await fs
          .rm(path.join(this.dirOf(part), entry), {
            recursive: true,
            force: true,
          })
          .catch(() => {});
      }
    }
  }
}

export type PartInstallDeps = {
  places: PartPlaces;
  /** Where file `name` of release `release` is downloaded from; tests
   *  point it at a local server. */
  url?: (release: string, name: string) => string;
  onState: (state: ToolkitInstallState) => void;
  /** Whether a queued or running job needs this part: its old build then
   *  stays on disk after an update, for the job to finish with. */
  inUse?: () => boolean;
};

/**
 * Installs `part`; resolves with its pointer once it is in use. A cancel
 * through `signal` rejects with InstallCanceled; `keepOnAbort` (the app
 * quitting) keeps what was downloaded for next time.
 */
export async function installPart(
  part: PublishedPart,
  signal: AbortSignal,
  deps: PartInstallDeps,
  keepOnAbort: () => boolean = () => false,
): Promise<PartPointer> {
  const { places } = deps;
  const url = deps.url ?? releaseUrl;
  const dir = places.dirOf(part);
  await fs.mkdir(dir, { recursive: true });
  // Whole, so a core killed as it writes it still resumes this release.
  await writeTextAtomic(places.resumeFile(part.id), part.release);
  let keep = false;
  const staging = path.join(dir, `.staging-${randomUUID()}`);
  try {
    // 1 and 2: download and check every file.
    const total = part.files.reduce((sum, file) => sum + file.size, 0);
    let received = 0;
    for (const index of part.files.keys()) {
      received += Math.min(
        await places.have(part, index),
        part.files[index].size,
      );
    }
    deps.onState({ state: 'downloading', received, total });
    const hashes: string[] = [];
    for (const [index, file] of part.files.entries()) {
      if (!piecesFit(file)) {
        throw new Error('This download isn’t laid out as expected.');
      }
      const partial = places.partialFile(part, index);
      await downloadFile(
        file,
        (name) => url(part.release, name),
        partial,
        signal,
        (bytes) => {
          received += bytes;
          deps.onState({ state: 'downloading', received, total });
        },
      );
      deps.onState({ state: 'verifying' });
      const actual = await hashFile(partial);
      if (signal.aborted) throw new InstallCanceled();
      if (!hashMatches(file, actual)) {
        await fs.rm(partial, { force: true });
        throw new Error(
          `The download of ${part.name} didn’t match its checksum, so it wasn’t kept.`,
        );
      }
      hashes.push(actual.sha256);
    }

    // 3: lay the build out.
    deps.onState({ state: 'extracting' });
    await fs.mkdir(staging);
    const files: Record<string, string> = {};
    for (const [index, file] of part.files.entries()) {
      if (signal.aborted) throw new InstallCanceled();
      const partial = places.partialFile(part, index);
      if (file.unpack) {
        await unpack(partial, staging);
        await fs.rm(partial, { force: true });
      } else {
        const to = inside(staging, file.as);
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.rename(partial, to);
        files[file.as] = hashes[index];
      }
    }
    for (const relative of part.contents) {
      const full = inside(staging, relative);
      const stat = await fs.lstat(full).catch(() => null);
      if (!stat?.isFile()) {
        throw new Error(`The download of ${part.name} has no ${relative}.`);
      }
      // A program's own files are hashed now, to be checked before use.
      files[relative] ??= (await hashFile(full)).sha256;
    }

    // 4: make its programs runnable and run them.
    for (const relative of Object.values(part.programs ?? {})) {
      await fs.chmod(inside(staging, relative), 0o755);
    }
    if (process.platform === 'darwin') {
      // Only set when a browser saved the file, but cleared anyway: a
      // quarantined program (or library it loads) is refused when spawned.
      spawnSync('xattr', ['-dr', 'com.apple.quarantine', staging]);
    }
    if (part.checks?.length) {
      deps.onState({ state: 'checking' });
      for (const check of part.checks) {
        if (signal.aborted) throw new InstallCanceled();
        await runCheck(check, part.programs ?? {}, staging, signal);
      }
    }
    if (signal.aborted) throw new InstallCanceled();

    // 5: switch to it.
    const folder = `${part.release.replace(/[^\w.-]/g, '_')}-${Date.now()}`;
    await fs.rename(staging, path.join(dir, folder));
    const bytes = await sizeOf(path.join(dir, folder));
    const pointer: PartPointer = {
      release: part.release,
      version: part.version,
      dir: folder,
      files,
      bytes,
    };
    await writePointer(places.pointerFile(part), pointer);
    // Deleted by sweepBuilds once no job uses it.
    if (!deps.inUse?.()) await removeOtherBuilds(dir, folder);
    return pointer;
  } catch (error) {
    if (signal.aborted) {
      keep = keepOnAbort();
      throw new InstallCanceled();
    }
    keep = error instanceof DownloadInterrupted;
    throw error;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    if (!keep) {
      await places.clearDownloads(part);
      await fs.rm(places.resumeFile(part.id), { force: true }).catch(() => {});
      // Folders made for a first install that didn't happen, if empty.
      await fs.rmdir(dir).catch(() => {});
      await fs.rmdir(path.dirname(dir)).catch(() => {});
    }
  }
}

/**
 * Downloads `file` to `dest`, asking only for the bytes not already there
 * (piece by piece for a split file), and never writing more than the file
 * is pinned at. A connection that drops rejects with DownloadInterrupted,
 * the bytes so far kept; a release that refuses rejects in words.
 */
export async function downloadFile(
  file: PartFile,
  urlOf: (name: string) => string,
  dest: string,
  signal: AbortSignal,
  onBytes: (bytes: number) => void,
): Promise<void> {
  const names = file.pieces?.length ? file.pieces : [file.name];
  let have = await fs
    .stat(dest)
    .then((stat) => stat.size)
    .catch(() => 0);
  if (have > file.size) {
    await fs.truncate(dest, 0);
    have = 0;
  }
  // Each round fetches the rest of one piece; a round that brings nothing
  // new ends it, so a host answering short can't keep it going forever.
  for (let rounds = 0; rounds < names.length * 3 + 3; rounds++) {
    const at = pieceAt(file, have);
    if (!at) return;
    const pieceStart = have - at.offset;
    const length = pieceLength(file, at.index);
    let response: Response;
    try {
      response = await fetch(urlOf(names[at.index]), {
        signal,
        redirect: 'follow',
        headers: at.offset > 0 ? { Range: `bytes=${at.offset}-` } : {},
      });
    } catch (error) {
      if (signal.aborted) throw new InstallCanceled();
      throw interrupted(error);
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => {});
      throw new Error('This download isn’t available yet. Try again later.');
    }
    let start = have;
    if (at.offset > 0 && response.status !== 206) {
      // The host sent the whole piece (or can't send part of it): start
      // the piece again.
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {});
        await fs.truncate(dest, pieceStart);
        have = pieceStart;
        continue;
      }
      start = pieceStart;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`The download failed (HTTP ${response.status}).`);
    }
    if (start !== have) {
      await fs.truncate(dest, start);
      // What progress counted of the piece comes again.
      onBytes(start - have);
    }
    const most = pieceStart + length - start;
    let written = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        written += chunk.length;
        if (written > most) {
          done(new Error('The download was longer than expected.'));
          return;
        }
        onBytes(chunk.length);
        done(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(
          response.body as import('node:stream/web').ReadableStream,
        ),
        count,
        createWriteStream(dest, { flags: start === 0 ? 'w' : 'a' }),
        { signal },
      );
    } catch (error) {
      if (signal.aborted) throw new InstallCanceled();
      if (written > most) {
        await fs.rm(dest, { force: true });
        throw error;
      }
      throw interrupted(error);
    }
    const now = start + written;
    if (now <= have && start === have) throw new DownloadInterrupted();
    have = now;
  }
  if (pieceAt(file, have)) throw new DownloadInterrupted();
}

/** A failure of the connection itself, as DownloadInterrupted. */
const interrupted = (error: unknown) =>
  error instanceof InstallCanceled ? error : new DownloadInterrupted();

/** Bytes on disk under `dir`, links counted as themselves. */
async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      total += (await fs.lstat(path.join(entry.parentPath, entry.name))).size;
    }
  }
  return total;
}

/** Writes a pointer whole, so a crash never leaves half of one, and a
 *  disk too full for it leaves no part of one beside it. */
async function writePointer(file: string, pointer: PartPointer) {
  await writeTextAtomic(file, JSON.stringify(pointer));
}

/**
 * Deletes the builds of a part, in `dir`, other than `keep`, the one in
 * use, that an update left for jobs then under way. Its pointer, downloads
 * and staging stay; it stops at once if `busy` says an install started.
 */
export async function sweepBuilds(
  dir: string,
  keep: string,
  busy: () => boolean,
): Promise<void> {
  for (const entry of await fs.readdir(dir).catch(() => [])) {
    if (busy()) return;
    if (
      entry === keep ||
      entry === 'current.json' ||
      entry.startsWith('.download-') ||
      entry.startsWith('.staging-')
    ) {
      continue;
    }
    await fs
      .rm(path.join(dir, entry), { recursive: true, force: true })
      .catch(() => {});
  }
}

/** Deletes the part's builds other than `keep`; its pointer and any
 *  download in progress stay. */
async function removeOtherBuilds(dir: string, keep: string) {
  for (const entry of await fs.readdir(dir).catch(() => [])) {
    if (
      entry === keep ||
      entry === 'current.json' ||
      entry.startsWith('.download-')
    ) {
      continue;
    }
    await fs
      .rm(path.join(dir, entry), { recursive: true, force: true })
      .catch(() => {});
  }
}
