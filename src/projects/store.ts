// SPDX-License-Identifier: GPL-3.0-or-later
// The projects the person keeps: one file beside the launcher's database,
// sealed with its key (see launcher/db.ts), as a project's files, links and
// windows say what the person works on. The one owner of that file: only
// this writes it, every change is made in turn, read from the file and
// written back whole, and the database's erase takes it too. Every project
// going in is checked as untrusted, from a face, a backup or the file
// itself. Projects written by a later version of Offlane are kept as they
// are, and never offered or lost.
//
// It also keeps which browsers the person has let Save as Project read the
// tabs of: none until they choose one.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isBundleId } from '../../shared/launcher/clipboard';
import { browserFor } from '../../shared/launcher/browserTab';
import {
  portableProject,
  projectNameProblem,
  readProject,
} from '../../shared/projects/read';
import {
  isProjectId,
  MAX_PROJECT_BYTES,
  MAX_PROJECTS,
  type Project,
  type ProjectFile,
} from '../../shared/projects/types';
import {
  HELD_CHANGE,
  judgeSealed,
  noteNewer,
  sealedNewer,
  setAside,
} from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';
import type { LauncherDatabase } from '../launcher/database';
import { PROJECTS_FILE } from '../launcher/db';

/** Its name as a user of the database. */
const USER = 'projects';
/** The format of the file, apart from each project's own. */
const FILE_VERSION = 1;

export const PROJECT_MISSING = 'That project isn’t there any more';
const UNREADABLE =
  'Projects couldn’t be decrypted, as the launcher’s key couldn’t be read';
const UNKEPT =
  'The project couldn’t be saved, as the launcher’s key couldn’t be read';

/** What restoring projects from a backup came to. */
export interface ProjectRestore {
  added: number;
  replaced: number;
  same: number;
  kept: number;
  leftOut: number;
  refused: number;
}

/** All the file holds. */
interface Kept {
  projects: Project[];
  /** Projects of a later version, as they were. */
  later: unknown[];
  /** Browsers whose tabs Save as Project may read, by bundle id. */
  browsers: string[];
}

const EMPTY: Kept = { projects: [], later: [], browsers: [] };

export interface ProjectStoreDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  newId?: () => string;
}

const newProjectId = () => randomBytes(16).toString('hex');

/** The file's text, read as untrusted. */
function readKept(value: unknown): Kept {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return EMPTY;
  const { v, projects, browsers } = value as Record<string, unknown>;
  if (v !== FILE_VERSION) return EMPTY;
  const kept: Kept = { projects: [], later: [], browsers: [] };
  const names = new Set<string>();
  for (const one of Array.isArray(projects) ? (projects as unknown[]) : []) {
    const read = readProject(one);
    if (!read.ok) {
      if (read.later) kept.later.push(one);
      continue;
    }
    const { project } = read;
    const name = project.name.toLowerCase();
    if (
      kept.projects.length >= MAX_PROJECTS ||
      names.has(name) ||
      kept.projects.some(({ id }) => id === project.id)
    ) {
      continue;
    }
    names.add(name);
    kept.projects.push(project);
  }
  kept.browsers = [
    ...new Set(
      (Array.isArray(browsers) ? (browsers as unknown[]) : []).filter(
        (id): id is string => isBundleId(id) && browserFor(id) !== null,
      ),
    ),
  ];
  return kept;
}

export class ProjectStore {
  /** Every change waits for the one before, so two never overlap. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  /** Set when the file is a newer Offlane's: it is left as it is, and
   *  nothing is written over it until Offlane is updated. */
  private held = false;

  constructor(private readonly deps: ProjectStoreDeps) {
    deps.database.onErase(() => {
      // What was left as it was went with the rest.
      this.held = false;
      this.changed();
    });
  }

  /** Calls `listener` whenever the projects kept change; what it returns
   *  stops that. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error('[projects] A change wasn’t told:', error);
      }
    }
  }

  private get file(): string {
    return path.join(this.deps.dir, PROJECTS_FILE);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.turn);
  }

  /** What the file holds; nothing where there is none. Throws only when
   *  the key couldn't be read, which may pass, so the file is kept. One
   *  that can't be read with the key there is now never could be. */
  private async read(): Promise<Kept> {
    let sealed: Buffer;
    try {
      sealed = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
      throw error;
    }
    if (sealedNewer(sealed)) return this.hold();
    const db = await this.deps.database.open(USER, { create: false });
    try {
      if (!db) {
        if (this.deps.database.state().state === 'failed') {
          throw new Error(UNREADABLE);
        }
        await this.removeFile();
        return EMPTY;
      }
      const judged = judgeSealed(sealed, (data) => db.unseal(data), {
        marker: 'v',
        known: FILE_VERSION,
      });
      if (judged.state === 'newer') return this.hold();
      if (judged.state === 'read') return readKept(judged.value);
      console.warn('[projects] The projects couldn’t be read.');
      await setAside(this.file);
      return EMPTY;
    } finally {
      this.deps.database.release(USER);
    }
  }

  private async write(kept: Kept): Promise<void> {
    // Read again before each change, so nothing could be kept for this run
    // alone: a change is refused instead.
    if (this.held) throw new Error(HELD_CHANGE);
    const db = await this.deps.database.open(USER, { create: true });
    try {
      if (!db) throw new Error(UNKEPT);
      const text = JSON.stringify({
        v: FILE_VERSION,
        projects: [...kept.projects, ...kept.later],
        browsers: kept.browsers,
      });
      const half = `${this.file}.tmp`;
      await writeFile(half, db.seal(text), { mode: 0o600 });
      await rename(half, this.file);
    } finally {
      this.deps.database.release(USER);
    }
    this.changed();
  }

  private hold(): Kept {
    noteNewer(this.file);
    this.held = true;
    return EMPTY;
  }

  private async removeFile(): Promise<void> {
    if (this.held) return;
    await rm(`${this.file}.tmp`, { force: true });
    await rm(this.file, { force: true });
  }

  // ---- Reading

  /** Every project, by name. */
  async list(): Promise<Project[]> {
    const { projects } = await this.inTurn(() => this.read());
    return [...projects].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One project; throws if it isn't kept. */
  async get(id: unknown): Promise<Project> {
    const { projects } = await this.inTurn(() => this.read());
    const found = isProjectId(id)
      ? projects.find((one) => one.id === id)
      : undefined;
    if (!found) throw new Error(PROJECT_MISSING);
    return found;
  }

  /** Every project, for a backup: files by where they were only, as who
   *  they are on this disk means nothing on another. */
  async all(): Promise<Project[]> {
    return (await this.list()).map(portableProject);
  }

  /** The browsers whose tabs may be read, by bundle id. */
  async browsers(): Promise<string[]> {
    return (await this.inTurn(() => this.read())).browsers;
  }

  // ---- Changing

  /**
   * Checks a project and keeps it: a new one, with a new id, if it has
   * none; else in place of the one with its id, which must be here.
   * Throws, in plain words, for one that isn't sound.
   */
  save(raw: unknown): Promise<Project> {
    return this.inTurn(async () => {
      const given =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      if (!given) throw new Error('That isn’t a project');
      const kept = await this.read();
      const id = given.id === undefined || given.id === '' ? null : given.id;
      if (id !== null && !kept.projects.some((one) => one.id === id)) {
        throw new Error(PROJECT_MISSING);
      }
      if (id === null && kept.projects.length >= MAX_PROJECTS) {
        throw new Error(`There can be ${MAX_PROJECTS} projects at most`);
      }
      const name = typeof given.name === 'string' ? given.name.trim() : '';
      const problem = projectNameProblem(
        name,
        kept.projects.filter((one) => one.id !== id).map((one) => one.name),
      );
      if (problem) throw new Error(problem);
      const read = readProject({
        ...given,
        v: 1,
        id: id ?? (this.deps.newId ?? newProjectId)(),
        name,
      });
      if (!read.ok) throw new Error('That isn’t a project');
      const { project } = read;
      if (Buffer.byteLength(JSON.stringify(project)) > MAX_PROJECT_BYTES) {
        throw new Error('That project is too large to keep');
      }
      const place = kept.projects.findIndex((one) => one.id === project.id);
      const projects = [...kept.projects];
      if (place >= 0) projects[place] = project;
      else projects.push(project);
      await this.write({ ...kept, projects });
      return project;
    });
  }

  /** Deletes a project for good. Its apps, files and links are left alone. */
  remove(id: unknown): Promise<void> {
    return this.inTurn(async () => {
      const kept = await this.read();
      if (!isProjectId(id) || !kept.projects.some((one) => one.id === id)) {
        throw new Error(PROJECT_MISSING);
      }
      await this.write({
        ...kept,
        projects: kept.projects.filter((one) => one.id !== id),
      });
    });
  }

  /** Notes where a project's files and notes file are now, once they were
   *  looked for and some had moved; `notes` is absent where it is gone.
   *  One deleted meanwhile is no matter. */
  updateFiles(
    id: string,
    files: readonly ProjectFile[],
    notes?: ProjectFile,
  ): Promise<void> {
    return this.inTurn(async () => {
      const kept = await this.read();
      const place = kept.projects.findIndex((one) => one.id === id);
      if (place < 0) return;
      const read = readProject({
        ...kept.projects[place],
        files,
        ...(notes ? { notes } : { notes: undefined }),
      });
      if (!read.ok) return;
      const projects = [...kept.projects];
      projects[place] = read.project;
      await this.write({ ...kept, projects });
    });
  }

  /** Lets Save as Project read a browser's tabs, or stops it. Only a
   *  browser that can be asked may be allowed. */
  allowBrowser(bundleId: unknown, allowed: boolean): Promise<string[]> {
    return this.inTurn(async () => {
      if (!isBundleId(bundleId) || browserFor(bundleId) === null) {
        throw new Error('That isn’t a browser Offlane can read');
      }
      const kept = await this.read();
      const browsers = allowed
        ? [...new Set([...kept.browsers, bundleId])]
        : kept.browsers.filter((one) => one !== bundleId);
      await this.write({ ...kept, browsers });
      return browsers;
    });
  }

  /**
   * Restores projects from a backup, each checked as untrusted: one whose
   * id is here already stays as it is (`keep`) or takes the backup's
   * (`replace`); one that isn't sound, whose name is another's here, or
   * past the most kept, is left out.
   */
  restore(
    raw: readonly unknown[],
    choice: 'keep' | 'replace',
  ): Promise<ProjectRestore> {
    return this.inTurn(async () => {
      const said: ProjectRestore = {
        added: 0,
        replaced: 0,
        same: 0,
        kept: 0,
        leftOut: 0,
        refused: 0,
      };
      if (raw.length === 0) return said;
      const kept = await this.read();
      const projects = [...kept.projects];
      for (const one of raw) {
        const read = readProject(one);
        if (!read.ok) {
          said.refused += 1;
          continue;
        }
        const project = portableProject(read.project);
        const place = projects.findIndex(({ id }) => id === project.id);
        const clash = projects.some(
          ({ id, name }) =>
            id !== project.id &&
            name.toLowerCase() === project.name.toLowerCase(),
        );
        if (place >= 0) {
          const here = JSON.stringify(portableProject(projects[place]));
          if (here === JSON.stringify(project)) {
            said.same += 1;
          } else if (choice === 'keep' || clash) said.kept += 1;
          else {
            projects[place] = project;
            said.replaced += 1;
          }
          continue;
        }
        if (clash) {
          said.refused += 1;
          continue;
        }
        if (projects.length >= MAX_PROJECTS) {
          said.leftOut += 1;
          continue;
        }
        projects.push(project);
        said.added += 1;
      }
      if (said.added + said.replaced > 0) {
        await this.write({ ...kept, projects });
      }
      return said;
    });
  }
}
