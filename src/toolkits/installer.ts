// Installs a toolkit into the user's data folder, updates it, and removes
// it. The steps, each of which must pass before the next:
//   1. download every archive to a staging folder, with progress and cancel
//   2. check each against its SHA-256
//   3. unpack, and lay the files out as the release says
//   4. clear macOS's quarantine flag, and run the programs: each must start
//      and answer as the release expects (an LGPL FFmpeg must not be GPL)
//   5. move the build into <root>/<id>/ and switch current.json to it
// Until step 5 nothing the jobs use changes, so a failure or cancel at any
// point leaves the toolkit as it was (installed or not) and no staging files
// behind. A release that is gone (404) moves on to the next one listed.
//
// An install stopped by the app quitting is the one exception: it leaves a
// small marker, <root>/.resume-<id>, naming the variant, and the next launch
// starts it again (see `interrupted`). Its partial files are swept then too.
//
// An archive marked optional (offlane-raw, in the Media toolkit) is fetched,
// checked and run on its own, in a folder of its own, and only then put
// with the rest: if any of that fails, the toolkit is installed without it,
// and its state says so in words. A build that lacks only such a program
// can be brought up to date by fetching just that archive (`addPrograms`):
// the build in use is copied into a new folder, never changed where it is.
//
// No Electron import, so the integration tests can use it with plain Node.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import extractZip from 'extract-zip';
import yauzl from 'yauzl';

import type { ToolkitId, ToolkitInstallState } from '../../shared/toolkits';
import { run } from '../engine/runner';
import { writeTextAtomic } from '../files';
import type { ToolkitArchive, ToolkitCheck, ToolkitRelease } from './catalog';
import type { InstalledToolkit, ToolkitStore } from './store';

export class InstallCanceled extends Error {
  constructor() {
    super('Install canceled.');
  }
}

/** A release that no longer exists, so the next one should be tried. */
class SourceGone extends Error {}

const sha256File = async (file: string) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};

/** Finds a file by exact name anywhere under `dir`. */
async function findFile(dir: string, name: string): Promise<string | null> {
  for (const entry of await fs.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name === name) {
      return path.join(entry.parentPath, entry.name);
    }
  }
  return null;
}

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

/** `relative` under `root`, refusing any path that climbs out of it. */
export function inside(root: string, relative: string) {
  const full = path.resolve(root, relative);
  if (
    full !== path.resolve(root) &&
    !full.startsWith(path.resolve(root) + path.sep)
  ) {
    throw new Error(`The toolkit names a file outside its folder: ${relative}`);
  }
  return full;
}

export class ToolkitInstaller extends EventEmitter<{
  state: [ToolkitId, ToolkitInstallState];
}> {
  private states = new Map<ToolkitId, ToolkitInstallState>();
  private controllers = new Map<ToolkitId, AbortController>();
  private lastProgress = new Map<ToolkitId, number>();
  /** Set while the app quits: stopped installs keep their resume marker. */
  private suspending = false;

  constructor(
    private readonly store: ToolkitStore,
    /** Whether a queued or running job needs toolkit `id`: its old build
     *  then stays on disk after an update, for the job to finish with. */
    private readonly inUse: (id: ToolkitId) => boolean = () => false,
  ) {
    super();
  }

  state(id: ToolkitId): ToolkitInstallState {
    return this.states.get(id) ?? { state: 'idle' };
  }

  busy(id: ToolkitId): boolean {
    return this.controllers.has(id);
  }

  cancel(id: ToolkitId): void {
    this.controllers.get(id)?.abort();
  }

  cancelAll(): void {
    for (const controller of this.controllers.values()) controller.abort();
  }

  /**
   * Stops every install because the app is quitting. Unlike a cancel, each
   * keeps its resume marker, so the next launch picks it up again.
   */
  suspendAll(): void {
    this.suspending = true;
    this.cancelAll();
  }

  private resumeFile(id: ToolkitId) {
    return path.join(this.store.root, `.resume-${id}`);
  }

  /**
   * Installs the app quit in the middle of, with the variant each was
   * installing, and clears away what they left half done: every staging
   * folder not in use, and a marker cut off as it was written. Call once at
   * startup, before any install starts.
   */
  async interrupted(
    ids: readonly ToolkitId[],
  ): Promise<{ id: ToolkitId; variant: string }[]> {
    const found: { id: ToolkitId; variant: string }[] = [];
    for (const entry of await fs.readdir(this.store.root).catch(() => [])) {
      if (entry.startsWith('.resume-') && entry.endsWith('.tmp')) {
        await fs.rm(path.join(this.store.root, entry), { force: true });
      }
    }
    for (const id of ids) {
      const entries = await fs.readdir(this.store.dirOf(id)).catch(() => []);
      for (const entry of entries) {
        if (!entry.startsWith('.staging-') || this.controllers.has(id))
          continue;
        await fs
          .rm(path.join(this.store.dirOf(id), entry), {
            recursive: true,
            force: true,
          })
          .catch(() => {});
      }
      const variant = await fs
        .readFile(this.resumeFile(id), 'utf8')
        .then((text) => text.trim())
        .catch(() => '');
      if (variant) found.push({ id, variant });
    }
    return found;
  }

  /** Forgets that an install was interrupted. */
  async forgetInterrupted(id: ToolkitId): Promise<void> {
    await fs.rm(this.resumeFile(id), { force: true });
  }

  /**
   * Installs `variant` of a toolkit from the first of `releases` that
   * answers; resolves with what is now installed. One of its optional
   * programs that couldn't be had is left out, and the state says so.
   */
  async install(
    id: ToolkitId,
    variant: string,
    releases: ToolkitRelease[],
  ): Promise<InstalledToolkit> {
    if (releases.length === 0) {
      throw new Error('This toolkit isn’t offered for this computer.');
    }
    return this.staged(id, variant, (staging, signal) =>
      this.installFrom(id, variant, releases, staging, signal),
    );
  }

  /**
   * Brings the build in use up to `release` by adding the programs it
   * lacks or has an older build of, `missing`, from only the archives that
   * give them: for a build of the same variant and version. An older
   * build's own folder isn't carried over. Anything
   * short of all of them installed is an error, and the build in use is
   * left as it was.
   */
  async addPrograms(
    id: ToolkitId,
    release: ToolkitRelease,
    current: InstalledToolkit,
    missing: readonly string[],
  ): Promise<InstalledToolkit> {
    return this.staged(id, current.variant, async (staging, signal) => {
      const dir = path.join(staging, randomUUID());
      const out = path.join(dir, 'out');
      await fs.mkdir(dir, { recursive: true });
      // A copy of the build in use, cloned where the disk can, so the
      // programs it has aren't downloaded again.
      await fs.cp(current.dir, out, {
        recursive: true,
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
        mode: constants.COPYFILE_FICLONE,
      });
      const archives = release.archives.filter((archive) =>
        archive.provides?.some((name) => missing.includes(name)),
      );
      if (archives.length === 0) throw new Error('There is nothing to add.');
      for (const name of missing) {
        const old = current.binaries[name]?.split('/')[0];
        // Only a folder nothing else is in.
        const shared = Object.entries(current.binaries).some(
          ([other, file]) =>
            !missing.includes(other) && file.split('/')[0] === old,
        );
        if (old && current.binaries[name].includes('/') && !shared) {
          await fs.rm(path.join(out, old), { recursive: true, force: true });
        }
      }
      const fetched = await this.fetchArchives(
        id,
        release,
        archives,
        dir,
        out,
        signal,
      );
      // An update that couldn't add what it was for changes nothing.
      const skipped = fetched.skipped[0];
      if (skipped) throw new Error(addedWords(skipped.archive, skipped.why));
      const added = Object.fromEntries(
        fetched.provided.map((name) => [name, release.binaries[name]]),
      );
      return {
        installed: await this.activate(id, current.variant, release, out, {
          ...current.binaries,
          ...added,
        }),
        left: null,
      };
    });
  }

  /**
   * Runs `work` with a staging folder and a way to cancel it, noted so a
   * quit resumes it, and clears up after it however it ends.
   */
  private async staged(
    id: ToolkitId,
    variant: string,
    work: (
      staging: string,
      signal: AbortSignal,
    ) => Promise<{ installed: InstalledToolkit; left: string | null }>,
  ): Promise<InstalledToolkit> {
    if (this.controllers.has(id)) {
      throw new Error('This toolkit is already being installed.');
    }
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const staging = path.join(this.store.dirOf(id), `.staging-${randomUUID()}`);
    try {
      await fs.mkdir(staging, { recursive: true });
      // Removed again however this ends, unless the app is quitting. Written
      // whole, so a core killed as it writes it still resumes the variant.
      await writeTextAtomic(this.resumeFile(id), variant);
      const { installed, left } = await work(staging, controller.signal);
      this.setState(
        id,
        left ? { state: 'error', message: left } : { state: 'idle' },
      );
      return installed;
    } catch (error) {
      const canceled = controller.signal.aborted;
      this.setState(
        id,
        canceled
          ? { state: 'idle' }
          : {
              state: 'error',
              message: error instanceof Error ? error.message : String(error),
            },
      );
      throw canceled ? new InstallCanceled() : error;
    } finally {
      this.controllers.delete(id);
      if (!this.suspending) await this.forgetInterrupted(id).catch(() => {});
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Deletes every installed build of a toolkit. */
  async remove(id: ToolkitId): Promise<void> {
    if (this.controllers.has(id)) {
      throw new Error('This toolkit is still being installed.');
    }
    await fs.rm(this.store.pointerFile(id), { force: true });
    await this.removeBuilds(id, null);
    this.setState(id, { state: 'idle' });
  }

  private async installFrom(
    id: ToolkitId,
    variant: string,
    releases: ToolkitRelease[],
    staging: string,
    signal: AbortSignal,
  ): Promise<{ installed: InstalledToolkit; left: string | null }> {
    let lastError: unknown = null;
    for (const release of releases) {
      const dir = path.join(staging, randomUUID());
      try {
        const out = path.join(dir, 'out');
        await fs.mkdir(out, { recursive: true });
        const fetched = await this.fetchArchives(
          id,
          release,
          release.archives,
          dir,
          out,
          signal,
        );
        await this.check(id, release, out, signal);
        // A program left out is left out of the pointer too.
        const binaries = Object.fromEntries(
          Object.entries(release.binaries).filter(
            ([name]) => !fetched.leftOut.includes(name),
          ),
        );
        return {
          installed: await this.activate(id, variant, release, out, binaries),
          left: fetched.left,
        };
      } catch (error) {
        if (!(error instanceof SourceGone)) throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error('No download source answered.');
  }

  /**
   * Downloads, checks and unpacks `archives` of a release into `out`, laid
   * out as the toolkit will be. An optional one that can't be had is left
   * out, with the programs it provides (`leftOut`) and the words why
   * (`left`); one that is had is run first, in a folder of its own, and
   * its programs are `provided`.
   */
  private async fetchArchives(
    id: ToolkitId,
    release: ToolkitRelease,
    archives: readonly ToolkitArchive[],
    dir: string,
    out: string,
    signal: AbortSignal,
  ): Promise<{
    leftOut: string[];
    left: string | null;
    provided: string[];
    skipped: { archive: ToolkitArchive; why: Skipped['skipped'] }[];
  }> {
    const downloads = path.join(dir, 'downloads');
    await fs.mkdir(downloads, { recursive: true });

    const total = archives.reduce((sum, item) => sum + item.size, 0);
    let received = 0;
    this.setState(id, { state: 'downloading', received, total });
    /** Each archive's file, or why an optional one was left out. */
    const files: (string | Skipped)[] = [];
    for (const [index, archive] of archives.entries()) {
      const file = path.join(
        downloads,
        `${index}-${path.basename(new URL(archive.url).pathname)}`,
      );
      try {
        await this.download(archive.url, file, signal, (bytes) => {
          received += bytes;
          this.setState(id, { state: 'downloading', received, total });
        });
        files.push(file);
      } catch (error) {
        if (signal.aborted || !archive.optional) throw error;
        console.error('[toolkits] an optional download failed:', error);
        files.push({ skipped: 'download' });
      }
    }

    this.setState(id, { state: 'verifying' });
    for (const [index, archive] of archives.entries()) {
      const file = files[index];
      if (typeof file !== 'string') continue;
      const expected = await this.expectedHash(archive, signal).catch(
        (error: unknown) => {
          if (signal.aborted || !archive.optional) throw error;
          return null;
        },
      );
      const actual = await sha256File(file);
      if (actual === expected) continue;
      if (archive.optional) {
        files[index] = { skipped: 'checksum' };
        continue;
      }
      throw new Error(
        `The download from ${release.host} didn’t match its checksum, so it wasn’t installed.`,
      );
    }

    this.setState(id, { state: 'extracting' });
    const optionalChecks = new Set(
      archives.flatMap((archive) => archive.provides ?? []),
    );
    for (const [index, archive] of archives.entries()) {
      if (signal.aborted) throw new InstallCanceled();
      const file = files[index];
      if (typeof file !== 'string') continue;
      const unpacked = path.join(dir, 'unpacked', String(index));
      await fs.mkdir(unpacked, { recursive: true });
      if (!archive.optional) {
        await unpack(file, unpacked);
        await place(archive, unpacked, out);
        continue;
      }
      // Laid out, made runnable and run in a folder of its own, then put
      // with the rest only if all of that went well.
      const own = path.join(dir, 'own', String(index));
      await fs.mkdir(own, { recursive: true });
      try {
        await unpack(file, unpacked);
        await place(archive, unpacked, own);
        await runnable(release.binaries, archive.provides ?? [], own);
        this.setState(id, { state: 'checking' });
        for (const check of release.checks) {
          if (!archive.provides?.includes(check.binary)) continue;
          await runCheck(check, release.binaries, own, signal);
        }
        await mergeInto(own, out);
      } catch (error) {
        if (signal.aborted) throw new InstallCanceled();
        console.error('[toolkits] an optional program was left out:', error);
        files[index] = { skipped: 'run' };
      }
      this.setState(id, { state: 'extracting' });
    }

    const leftOut: string[] = [];
    const provided: string[] = [];
    const skipped: { archive: ToolkitArchive; why: Skipped['skipped'] }[] = [];
    for (const [index, archive] of archives.entries()) {
      const file = files[index];
      const names = archive.provides ?? [];
      if (typeof file === 'string') {
        provided.push(...names);
        continue;
      }
      leftOut.push(...names);
      skipped.push({ archive, why: file.skipped });
    }
    const left = skipped[0]
      ? leftOutWords(skipped[0].archive, skipped[0].why)
      : null;
    await runnable(
      release.binaries,
      Object.keys(release.binaries).filter(
        (name) =>
          !leftOut.includes(name) &&
          (!optionalChecks.has(name) || provided.includes(name)),
      ),
      out,
    );
    if (process.platform === 'darwin') {
      // Only set when a browser saved the file, but cleared anyway: a
      // quarantined program (or library it loads) is refused when spawned.
      spawnSync('xattr', ['-dr', 'com.apple.quarantine', out]);
    }
    return { leftOut, left, provided, skipped };
  }

  /** Runs each program as the release says, before anything switches: all
   *  but those an optional archive gives, which were run on their own. */
  private async check(
    id: ToolkitId,
    release: ToolkitRelease,
    out: string,
    signal: AbortSignal,
  ) {
    this.setState(id, { state: 'checking' });
    const own = new Set(
      release.archives
        .filter((archive) => archive.optional)
        .flatMap((archive) => archive.provides ?? []),
    );
    for (const check of release.checks) {
      if (own.has(check.binary)) continue;
      if (signal.aborted) throw new InstallCanceled();
      await runCheck(check, release.binaries, out, signal);
    }
  }

  /** Moves the checked build into place and switches jobs over to it, as
   *  having `binaries`. */
  private async activate(
    id: ToolkitId,
    variant: string,
    release: ToolkitRelease,
    out: string,
    binaries: Record<string, string>,
  ): Promise<InstalledToolkit> {
    const folder = `${variant}-${release.version.replace(/[^\w.-]/g, '_')}-${Date.now()}`;
    const target = path.join(this.store.dirOf(id), folder);
    await fs.rename(out, target);
    const size = await sizeOf(target).catch(() => null);
    this.store.writePointer(id, {
      variant,
      version: release.version,
      dir: folder,
      binaries,
      size,
    });
    // A job under way may still be using the old build: it is deleted by
    // sweep once none is.
    if (!this.inUse(id)) await this.removeBuilds(id, folder);
    const installed = this.store.installed(id);
    if (installed?.source !== 'user') {
      throw new Error('The toolkit was installed but can’t be found.');
    }
    return installed;
  }

  /**
   * Deletes the builds of a toolkit other than `keep`, the one in use, that
   * an update left for jobs then under way. Stops at once if an install of
   * it starts meanwhile, as that install's new build isn't in use yet.
   */
  async sweep(id: ToolkitId, keep: string): Promise<void> {
    const dir = this.store.dirOf(id);
    for (const entry of await fs.readdir(dir).catch(() => [])) {
      if (this.controllers.has(id)) return;
      if (
        entry === keep ||
        entry === 'current.json' ||
        entry.startsWith('.staging-')
      ) {
        continue;
      }
      await fs
        .rm(path.join(dir, entry), { recursive: true, force: true })
        .catch(() => {});
    }
  }

  /** Deletes build folders other than `keep`. */
  private async removeBuilds(id: ToolkitId, keep: string | null) {
    const dir = this.store.dirOf(id);
    const entries = await fs.readdir(dir).catch(() => []);
    for (const entry of entries) {
      if (entry === keep || entry === 'current.json') continue;
      if (entry.startsWith('.staging-') && this.controllers.has(id)) continue;
      await fs
        .rm(path.join(dir, entry), { recursive: true, force: true })
        .catch(() => {});
    }
  }

  private async expectedHash(archive: ToolkitArchive, signal: AbortSignal) {
    if (typeof archive.sha256 === 'string') return archive.sha256;
    const { checksumsUrl, name } = archive.sha256;
    const response = await fetch(checksumsUrl, { signal });
    if (!response.ok) {
      throw new Error(`Couldn’t fetch checksums (HTTP ${response.status}).`);
    }
    for (const line of (await response.text()).split('\n')) {
      const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
      if (match?.[2] === name) return match[1].toLowerCase();
    }
    throw new Error(`No published checksum for ${name}.`);
  }

  private async download(
    url: string,
    file: string,
    signal: AbortSignal,
    onBytes: (bytes: number) => void,
  ) {
    const response = await fetch(url, { signal, redirect: 'follow' });
    if (response.status === 404 || response.status === 410) {
      throw new SourceGone(`${url} is no longer available.`);
    }
    if (!response.ok || !response.body) {
      throw new Error(`Download failed (HTTP ${response.status}).`);
    }
    // Streamed to disk: archives run to 200 MB.
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        onBytes(chunk.length);
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(
        response.body as import('node:stream/web').ReadableStream,
      ),
      count,
      createWriteStream(file),
      { signal },
    );
  }

  private setState(id: ToolkitId, state: ToolkitInstallState) {
    this.states.set(id, state);
    // Byte counts arrive per network chunk; a few updates a second is enough.
    if (state.state === 'downloading') {
      const now = Date.now();
      const last = this.lastProgress.get(id) ?? 0;
      if (now - last < 150 && state.received < (state.total ?? 0)) return;
      this.lastProgress.set(id, now);
    }
    this.emit('state', id, state);
  }
}

/** Unpacks a .zip with extract-zip, anything else with the system tar
 *  (Node can't read xz; tar can on macOS, Linux and Windows 10+). A zip is
 *  read whole and judged before anything of it is written (see
 *  `checkZip`); either way, a link in what was unpacked must then lead
 *  somewhere inside `into`, as a second barrier. */
export async function unpack(file: string, into: string) {
  if (file.endsWith('.zip')) {
    await checkZip(file);
    await extractZip(file, { dir: into, onEntry: keepStreamsResumable });
  } else {
    const result = spawnSync('tar', ['-xf', file, '-C', into]);
    if (result.status !== 0) throw new Error('Couldn’t unpack the download.');
  }
  await refuseLinksOut(into);
}

/** The most a link's target may be: the longest path macOS takes. */
const MAX_LINK_BYTES = 1024;

/** How many links one target may pass through before it is taken for a
 *  loop, as macOS takes it. */
const MAX_LINK_HOPS = 32;

/** A zip entry as `checkZip` judges it. */
type ZipEntryFacts = { name: string; link: string | null };

/** A name as the Mac's disk compares it: case and accents written either
 *  way are one name. The disk folds case further than toLowerCase does (a
 *  long s is an s, a final sigma a sigma), so each letter is made capital
 *  first, which brings those to one. That is done twice, as a capital
 *  sharp s only becomes a small one the first time, and the disk takes it
 *  for that. Where this joins two names the disk keeps apart, an archive
 *  is refused that needn't be, or a link it took for another is judged
 *  again once it is on the disk. */
const nameKey = (name: string) =>
  name
    .normalize('NFD')
    .toUpperCase()
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize('NFD');

/**
 * Reads every entry of a zip, links' targets included, and refuses the
 * archive before anything is written if any of them would put a file or a
 * folder outside the folder it is unpacked into. extract-zip makes an
 * entry's folders before it checks where they are, so by the time it would
 * refuse, they are made: a link `out` to `../x` and then `out/a/b` makes
 * `../x/a/b`. Refused are a name that leaves the folder, a name given twice
 * (as the disk compares them), an entry whose path goes through a link in
 * the archive or takes a link's place, and a link that ends outside the
 * folder once its target is followed through the archive's other links.
 * Links that stay inside are kept, as libraries are often found by them.
 */
export async function checkZip(file: string): Promise<void> {
  const entries = await readZipEntries(file);
  const links = new Map<string, ZipEntryFacts>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = nameKey(entry.name);
    if (seen.has(key)) {
      throw new Error(
        `The download has two files called ${path.posix.basename(entry.name)}.`,
      );
    }
    seen.add(key);
    if (entry.link !== null) links.set(key, entry);
  }
  for (const entry of entries) {
    const parts = entry.name.split('/');
    for (let end = 1; end < parts.length; end += 1) {
      if (links.has(nameKey(parts.slice(0, end).join('/')))) {
        throw new Error('The download puts a file inside a link.');
      }
    }
  }
  for (const link of links.values()) {
    if (!staysInside(link, links)) {
      throw new Error('The download has a link to somewhere outside it.');
    }
  }
}

/**
 * Whether a link's target, read from beside it and followed through the
 * archive's other links, stays inside the folder. A `..` that climbs above
 * the folder, an absolute target, or more hops than macOS allows is out.
 */
function staysInside(
  link: ZipEntryFacts,
  links: Map<string, ZipEntryFacts>,
): boolean {
  const at = link.name.split('/').slice(0, -1);
  let left = (link.link ?? '').split('/');
  if ((link.link ?? '').startsWith('/')) return false;
  let hops = 0;
  while (left.length > 0) {
    const part = left[0];
    left = left.slice(1);
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (at.length === 0) return false;
      at.pop();
      continue;
    }
    at.push(part);
    const next = links.get(nameKey(at.join('/')));
    if (next === undefined) continue;
    hops += 1;
    const target = next.link ?? '';
    if (hops > MAX_LINK_HOPS || target.startsWith('/')) return false;
    at.pop();
    left = [...target.split('/'), ...left];
  }
  return true;
}

/**
 * Every entry of a zip, read with yauzl as extract-zip reads it, so that
 * each name is the one it would write; links with their targets. Entries
 * under `__MACOSX/` are left out, as extract-zip writes none of them. A
 * name that leaves the folder is refused here (yauzl refuses most such
 * names itself, which is a refusal all the same).
 */
function readZipEntries(file: string): Promise<ZipEntryFacts[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zipfile) => {
      if (error || !zipfile) {
        reject(new Error('Couldn’t unpack the download.'));
        return;
      }
      keepStreamsResumable(null, zipfile);
      const entries: ZipEntryFacts[] = [];
      let failed = false;
      const fail = (message: string) => {
        if (failed) return;
        failed = true;
        zipfile.close();
        reject(new Error(message));
      };
      zipfile.on('error', () => fail('Couldn’t unpack the download.'));
      zipfile.on('end', () => {
        if (!failed) resolve(entries);
      });
      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (failed) return;
        const raw = entry.fileName;
        if (raw.startsWith('__MACOSX/')) {
          zipfile.readEntry();
          return;
        }
        const name = path.posix.normalize(raw).replace(/\/+$/, '');
        if (raw.startsWith('/') || name === '..' || name.startsWith('../')) {
          fail('The download has a file outside its folder.');
          return;
        }
        if (name === '.') {
          zipfile.readEntry();
          return;
        }
        // As extract-zip reads the kind of an entry: a link by the mode in
        // the top half of its external attributes.
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode !== 0o120000) {
          entries.push({ name, link: null });
          zipfile.readEntry();
          return;
        }
        if (entry.uncompressedSize > MAX_LINK_BYTES) {
          fail('The download has a link that’s too long.');
          return;
        }
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            fail('Couldn’t unpack the download.');
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_LINK_BYTES) {
              stream.destroy();
              fail('The download has a link that’s too long.');
              return;
            }
            chunks.push(chunk);
          });
          stream.on('error', () => fail('Couldn’t unpack the download.'));
          stream.on('end', () => {
            if (failed) return;
            const link = Buffer.concat(chunks).toString('utf8');
            entries.push({ name, link });
            zipfile.readEntry();
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

/**
 * Refuses a link under `dir` that leads outside it, or nowhere: extract-zip
 * and tar both make a link with whatever target the archive gives it, and
 * the files laid out from here would then be read, run or moved through it.
 * Each link is followed to the end, other links included, as a target that
 * looks inside can climb out through a link on its way.
 */
async function refuseLinksOut(dir: string) {
  const root = await fs.realpath(dir);
  for (const entry of await fs.readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isSymbolicLink()) continue;
    const end = await fs
      .realpath(path.join(entry.parentPath, entry.name))
      .catch(() => null);
    if (end === null || (end !== root && !end.startsWith(root + path.sep))) {
      throw new Error('The download has a link to somewhere outside it.');
    }
  }
}

type ZipFile = Parameters<
  NonNullable<NonNullable<Parameters<typeof extractZip>[1]>['onEntry']>
>[1];

/** What a zip file reads its entries through: a file's reader makes one
 *  stream for each entry, which inflating or writing it out then pipes on. */
type ZipReader = {
  createReadStream(options: { start: number; end: number }): Readable;
};

const readersKept = new WeakSet<ZipReader>();

/**
 * The reader extract-zip opens a zip with keeps a flag of its own, named
 * `destroyed`, on each stream it makes, and sets it once the stream has read
 * its entry's last byte. That name is the stream's own state in Node, and
 * since Node 26 a stream marked destroyed is never resumed: if the entry's
 * last bytes were still waiting for the file being written to take them, the
 * entry never ends and the install waits for ever. So each stream gets a flag
 * of its own under that name, which leaves the stream's state to Node and lets
 * the reader keep its flag as it expects.
 */
function keepStreamsResumable(_entry: unknown, zipfile: ZipFile) {
  const reader = (zipfile as unknown as { reader?: ZipReader }).reader;
  if (!reader || readersKept.has(reader)) return;
  readersKept.add(reader);
  const createReadStream = reader.createReadStream.bind(reader);
  reader.createReadStream = (options) => {
    const stream = createReadStream(options);
    let destroyed = false;
    Object.defineProperty(stream, 'destroyed', {
      configurable: true,
      get: () => destroyed,
      set: (value: boolean) => {
        destroyed = value;
      },
    });
    return stream;
  };
}

/** Why an optional archive was left out. */
type Skipped = { skipped: 'download' | 'checksum' | 'run' };

const skippedWhy: Record<Skipped['skipped'], string> = {
  download: 'couldn’t be downloaded',
  checksum: 'didn’t match its checksum when downloaded',
  run: 'doesn’t run on this Mac',
};

/** What an install that left out an optional archive says: it worked, and
 *  what it is without. */
export const leftOutWords = (
  archive: ToolkitArchive,
  why: Skipped['skipped'],
) =>
  `Installed without ${archive.label ?? 'one of its programs'}, which ${skippedWhy[why]}. Everything else works as before.`;

/** What an update that was to add an optional archive's programs says
 *  when it can't: nothing changed. */
export const addedWords = (archive: ToolkitArchive, why: Skipped['skipped']) =>
  `Nothing changed: ${archive.label ?? 'the new program'} ${skippedWhy[why]}.`;

/** Makes the programs `names` of `binaries` runnable in `out`; throws, in
 *  words, if one isn't there. */
async function runnable(
  binaries: Record<string, string>,
  names: readonly string[],
  out: string,
) {
  for (const name of names) {
    const file = binaries[name];
    if (file === undefined) continue;
    const full = inside(out, file);
    try {
      // Only a plain file: a link could point anywhere.
      if (!(await fs.lstat(full)).isFile()) throw new Error('Not a file');
    } catch {
      throw new Error(`The download has no ${path.basename(file)}.`);
    }
    await fs.chmod(full, 0o755);
  }
}

/**
 * Moves everything in `from` into `to`, folder by folder, as one archive's
 * files join the toolkit's (offlane-raw's licences beside FFmpeg's). A file
 * already there is never replaced: if any would be, nothing is moved.
 */
export async function mergeInto(from: string, to: string): Promise<void> {
  const moves: [string, string][] = [];
  const plan = async (source: string, target: string) => {
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      const there = path.join(target, entry.name);
      const existing = await fs.lstat(there).catch(() => null);
      if (!existing) {
        moves.push([path.join(source, entry.name), there]);
      } else if (entry.isDirectory() && existing.isDirectory()) {
        await plan(path.join(source, entry.name), there);
      } else {
        throw new Error(`The download has two files called ${entry.name}.`);
      }
    }
  };
  await plan(from, to);
  for (const [source, target] of moves) await fs.rename(source, target);
}

/** Moves an unpacked archive's files into the toolkit's folder. */
async function place(archive: ToolkitArchive, unpacked: string, out: string) {
  const target = inside(out, archive.into ?? '');
  await fs.mkdir(target, { recursive: true });
  if (archive.pick) {
    for (const pick of archive.pick) {
      const found = await findFile(unpacked, pick.name);
      if (!found) {
        if (pick.optional) continue;
        throw new Error(`The download has no ${pick.name}.`);
      }
      const to = inside(target, pick.as ?? pick.name);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(found, to);
    }
  } else {
    for (const entry of await fs.readdir(unpacked)) {
      await fs.rename(path.join(unpacked, entry), inside(target, entry));
    }
  }
  for (const [from, to] of Object.entries(archive.rename ?? {})) {
    await fs.rename(inside(target, from), inside(target, to));
  }
}

/** Runs one program of a build in `out` as `check` says; throws, in
 *  words, if it doesn't start or doesn't answer as expected. */
export async function runCheck(
  check: ToolkitCheck,
  binaries: Record<string, string>,
  out: string,
  signal: AbortSignal,
) {
  const relative = binaries[check.binary];
  if (!relative) throw new Error(`The toolkit has no ${check.binary}.`);
  const program = inside(out, relative);
  const output: string[] = [];
  const result = await run(program, check.args, {
    onStdout: (line) => output.push(line),
    onStderr: (line) => output.push(line),
    // A first run of a large program can be slow (antivirus scans,
    // Gatekeeper's first check); give it time.
    timeoutMs: 120_000,
    signal,
  }).catch(() => null);
  if (signal.aborted) throw new InstallCanceled();
  const name = path.basename(relative);
  if (result?.code !== 0) {
    throw new Error(`The downloaded ${name} doesn’t run on this computer.`);
  }
  const text = output.join('\n');
  const fails =
    (check.expect && !new RegExp(check.expect, 'm').test(text)) ||
    (check.forbid && new RegExp(check.forbid, 'm').test(text));
  if (fails) {
    throw new Error(
      check.message ?? `The downloaded ${name} isn’t the expected build.`,
    );
  }
}
