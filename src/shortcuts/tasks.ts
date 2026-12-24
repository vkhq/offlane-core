// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's actions in Shortcuts, as tasks: the one owner of the folder the
// files handed over and the results made for Shortcuts are kept in. A task
// is begun, given its files piece by piece, started (a kept recipe, one
// tool, or Extract Text), waited on, read back, and ended. Its run is an
// ordinary recipe run, so the queue, free uses and History treat it as any
// other.
//
// Closing the extension's connection cancels its waiting, never its run:
// a run outlives the action that started it, and its task is cleared once
// nothing has asked about it for a while. Everything in the folder is the
// core's own, so a task is removed whole; results a kept recipe saved in a
// folder chosen for it are the person's, and are only ever read. A recipe
// with no folder of its own saves nowhere else: Shortcuts is handed what it
// made, and a copy left in Downloads would be one nobody asked for.
//
// No Electron import, so unit tests run it on a temporary folder.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RecipeRunView } from '../../shared/recipes/run';
import type { Recipe, Values } from '../../shared/recipes/types';
import {
  isTaskId,
  joinTexts,
  MAX_SHORTCUT_FILE_BYTES,
  MAX_SHORTCUT_FILES,
  MAX_SHORTCUT_TASKS,
  READ_PIECE_BYTES,
  SHORTCUT_IDLE_MS,
  SHORTCUT_WAIT_MS,
  shortcutFileName,
  TEXT_TOOL,
  TEXT_VALUES,
  toolRecipe,
  WRITE_PIECE_BYTES,
} from '../../shared/shortcuts/files';
import type { RecipeRunner, RecipeStart } from '../recipes/runner';
import type { RecipeStore } from '../recipes/store';

export interface ShortcutTasksDeps {
  /** The folder tasks are kept in, which nothing else writes. */
  dir: string;
  runs: Pick<RecipeRunner, 'start' | 'get' | 'cancel' | 'on' | 'off'>;
  recipes: Pick<RecipeStore, 'runnable' | 'noteUsed'>;
  now?: () => number;
  /** For tests: how long one wait is held. */
  waitMs?: number;
}

/** A file handed over, as far as it has come. */
interface Given {
  name: string;
  file: string;
  size: number;
  written: number;
}

interface Task {
  id: string;
  dir: string;
  given: Given[];
  /** What it ran, once started. */
  kind?: 'recipe' | 'tool' | 'text';
  run?: string;
  /** Last asked about. */
  at: number;
  /** Ended by Shortcuts: removed as soon as its run has. */
  ending: boolean;
}

/** One result, as Shortcuts is told of it. */
export interface ShortcutResult {
  name: string;
  size: number;
}

/** How a task's run stands, as `wait` answers. */
export interface ShortcutState {
  state: 'waiting' | RecipeRunView['state'];
  /** From 0 to 100. */
  progress: number;
  /** Once ended: what it made, in order, read back by their place here. */
  results?: ShortcutResult[];
  /** Once ended: each file that failed, by its name, and why. */
  failed?: { file: string; error: string }[];
  /** Get Text from File, once done: the text, and whether it was cut. */
  text?: string;
  cut?: boolean;
}

const ended = (state: RecipeRunView['state']) => state !== 'running';

export class ShortcutTasks {
  private readonly tasks = new Map<string, Task>();
  private readonly listener = (run: RecipeRunView) => this.updated(run);
  private readonly waiters = new Map<string, Set<() => void>>();
  private ready: Promise<void>;

  constructor(private readonly deps: ShortcutTasksDeps) {
    // Whatever a core that stopped left behind is nobody's now: no task
    // outlives the core that made it.
    this.ready = rm(deps.dir, { recursive: true, force: true })
      .then(() => mkdir(deps.dir, { recursive: true, mode: 0o700 }))
      .then(() => {})
      .catch((error: unknown) => {
        console.error('[shortcuts] The folder couldn’t be made ready:', error);
      });
    deps.runs.on('run-updated', this.listener);
  }

  /** Stops following runs, as the core stops. */
  stop(): void {
    this.deps.runs.off('run-updated', this.listener);
    for (const waiters of this.waiters.values()) {
      for (const wake of waiters) wake();
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Begins a task: a folder of its own, for files to be given to. */
  async begin(): Promise<string> {
    await this.ready;
    await this.sweep();
    if (this.tasks.size >= MAX_SHORTCUT_TASKS) {
      throw new Error('Too many Shortcuts actions are running');
    }
    const id = randomBytes(16).toString('hex');
    const dir = path.join(this.deps.dir, id);
    await mkdir(dir, { mode: 0o700 });
    this.tasks.set(id, { id, dir, given: [], at: this.now(), ending: false });
    return id;
  }

  /** A task that is there, touched as it is asked about. */
  private task(id: string): Task {
    const task = isTaskId(id) ? this.tasks.get(id) : undefined;
    if (!task || task.ending) {
      throw new Error('That Shortcuts action has ended');
    }
    task.at = this.now();
    return task;
  }

  /** Makes room for a file of `size` bytes called `name`; its place. */
  async give(id: string, name: string, size: number): Promise<number> {
    const task = this.task(id);
    if (task.run) throw new Error('That Shortcuts action has started');
    if (task.given.length >= MAX_SHORTCUT_FILES) {
      throw new Error(`An action takes ${MAX_SHORTCUT_FILES} files at most`);
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('Invalid request');
    }
    if (size > MAX_SHORTCUT_FILE_BYTES)
      throw new Error('That file is too large');
    const at = task.given.length;
    // Each in a folder of its own, so two of one name keep it.
    const folder = path.join(task.dir, 'in', String(at));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, shortcutFileName(name));
    await writeFile(file, new Uint8Array(0), { flag: 'wx', mode: 0o600 });
    task.given.push({ name: path.basename(file), file, size, written: 0 });
    return at;
  }

  /** Writes the next piece of a file given: pieces come in order, and
   *  never past the size it was given with. */
  async write(
    id: string,
    at: number,
    offset: number,
    bytes: Uint8Array,
  ): Promise<void> {
    const task = this.task(id);
    if (task.run) throw new Error('That Shortcuts action has started');
    const given = task.given[at];
    if (!given) throw new Error('Invalid request');
    if (bytes.byteLength === 0 || bytes.byteLength > WRITE_PIECE_BYTES) {
      throw new Error('Invalid request');
    }
    if (offset !== given.written) {
      throw new Error('That piece isn’t the next one');
    }
    if (given.written + bytes.byteLength > given.size) {
      throw new Error('That file is larger than was said');
    }
    // Counted before it is written, so a second piece sent at once for the
    // same place is refused rather than written over this one.
    given.written += bytes.byteLength;
    try {
      const handle = await open(
        given.file,
        constants.O_WRONLY | constants.O_NOFOLLOW,
      );
      try {
        await handle.write(bytes, 0, bytes.byteLength, offset);
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      given.written = offset;
      throw new Error('That piece couldn’t be kept');
    }
  }

  /** The files given, each whole. */
  private paths(task: Task): string[] {
    if (task.run) throw new Error('That Shortcuts action has started');
    if (task.given.length === 0) throw new Error('Nothing to work on.');
    if (task.given.some(({ size, written }) => size !== written)) {
      throw new Error('A file wasn’t handed over whole');
    }
    return task.given.map(({ file }) => file);
  }

  private start(
    task: Task,
    kind: NonNullable<Task['kind']>,
    recipe: Recipe,
    start: RecipeStart,
  ): void {
    // Asked twice at once, both got here before either had started: one
    // task is one run, so the second is refused rather than lost sight of.
    if (task.run) throw new Error('That Shortcuts action has started');
    task.run = this.deps.runs.start(recipe, start);
    task.kind = kind;
  }

  /** Runs a kept recipe on the files given, with the values it asks for
   *  at each run. What it makes goes in its own folder if it has one, and
   *  is otherwise kept in the task, for Shortcuts alone. */
  async runRecipe(
    id: string,
    recipeId: string,
    asked: readonly (Values | undefined)[],
  ): Promise<void> {
    const task = this.task(id);
    const paths = this.paths(task);
    const kept = await this.deps.recipes.runnable(recipeId);
    let recipe = kept;
    const forCaller = typeof kept.end.save !== 'object';
    if (forCaller) {
      const out = path.join(task.dir, 'out');
      await mkdir(out, { recursive: true, mode: 0o700 });
      recipe = { ...kept, end: { ...kept.end, save: { folder: out } } };
    }
    // Looked at again: the task may have been started or ended meanwhile.
    this.task(id);
    this.start(task, 'recipe', recipe, {
      paths,
      asked,
      recipeId,
      forCaller,
    });
    this.deps.recipes
      .noteUsed(recipeId)
      .catch((error) =>
        console.error('[shortcuts] A recipe’s use wasn’t noted:', error),
      );
  }

  /** Runs one tool with these values on the files given; what it makes
   *  is kept in the task, for Shortcuts alone. */
  async runTool(id: string, toolId: string, values: Values): Promise<void> {
    await this.runOne(id, 'tool', toolId, values);
  }

  /** Reads the text out of the pictures and PDFs given. */
  async getText(id: string): Promise<void> {
    await this.runOne(id, 'text', TEXT_TOOL, TEXT_VALUES);
  }

  private async runOne(
    id: string,
    kind: 'tool' | 'text',
    toolId: string,
    values: Values,
  ): Promise<void> {
    const task = this.task(id);
    const paths = this.paths(task);
    const out = path.join(task.dir, 'out');
    await mkdir(out, { recursive: true, mode: 0o700 });
    this.task(id);
    this.start(task, kind, toolRecipe(toolId, values, out), {
      paths,
      forCaller: true,
    });
  }

  /**
   * How the task's run stands: answered as soon as it has ended, or once it
   * has run on for a while, when Shortcuts asks again. A wait that is
   * cancelled (the connection closed) stops waiting; the run goes on.
   */
  async wait(id: string, signal?: AbortSignal): Promise<ShortcutState> {
    let task = this.task(id);
    if (!task.run) return { state: 'waiting', progress: 0 };
    const run = task.run;
    const view = this.deps.runs.get(run);
    if (view && !ended(view.state)) {
      await this.until(run, signal);
      task = this.task(id);
    }
    return this.stateOf(task);
  }

  /** Waits until the run has ended, the wait is over, or it is cancelled. */
  private until(run: string, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.waiters.get(run) ?? new Set<() => void>();
      this.waiters.set(run, waiters);
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', wake);
        waiters.delete(wake);
        if (waiters.size === 0) this.waiters.delete(run);
        resolve();
      };
      const timer = setTimeout(wake, this.deps.waitMs ?? SHORTCUT_WAIT_MS);
      waiters.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
      if (signal?.aborted) wake();
    });
  }

  private updated(run: RecipeRunView): void {
    if (!ended(run.state)) return;
    for (const wake of Array.from(this.waiters.get(run.id) ?? [])) wake();
    for (const task of this.tasks.values()) {
      if (task.run === run.id && task.ending) {
        this.remove(task).catch(() => {});
      }
    }
  }

  private async stateOf(task: Task): Promise<ShortcutState> {
    const view = task.run ? this.deps.runs.get(task.run) : null;
    if (!view) {
      // Ended so long ago the runner no longer keeps it.
      return { state: 'failed', progress: 100, results: [], failed: [] };
    }
    if (!ended(view.state)) {
      return { state: view.state, progress: view.progress };
    }
    const results: ShortcutResult[] = [];
    for (const file of view.results) {
      const info = await lstat(file).catch(() => null);
      results.push({
        name: path.basename(file),
        size: info?.isFile() ? info.size : 0,
      });
    }
    const answer: ShortcutState = {
      state: view.state,
      progress: view.progress,
      results,
      failed: view.failed.map(({ file, error }) => ({ file, error })),
    };
    if (task.kind === 'text' && view.state === 'done') {
      const texts: string[] = [];
      for (const file of view.results) {
        if (path.extname(file).toLowerCase() !== '.txt') continue;
        const text = await this.readSmall(file);
        if (text !== null) texts.push(text);
      }
      Object.assign(answer, joinTexts(texts));
    }
    return answer;
  }

  /** A text result, as far as the answer can hold. */
  private async readSmall(file: string): Promise<string | null> {
    try {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const buffer = Buffer.alloc(READ_PIECE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      return null;
    }
  }

  /**
   * A piece of one of the task's results, by its place in the list `wait`
   * gave: up to READ_PIECE_BYTES from `start`, and the whole file's size.
   * Only a plain file the run made, never reached through a link.
   */
  async read(
    id: string,
    at: number,
    start: number,
    length: number,
  ): Promise<{ bytes: Uint8Array; size: number }> {
    const task = this.task(id);
    const view = task.run ? this.deps.runs.get(task.run) : null;
    if (!view || !ended(view.state)) {
      throw new Error('That Shortcuts action hasn’t finished');
    }
    const file = view.results[at];
    if (!file) throw new Error('Invalid request');
    const want = Math.min(length, READ_PIECE_BYTES);
    try {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new Error('Not a file');
        const size = info.size;
        const take = Math.max(0, Math.min(want, size - start));
        const bytes = new Uint8Array(take);
        let done = 0;
        while (done < take) {
          const { bytesRead } = await handle.read(
            bytes,
            done,
            take - done,
            start + done,
          );
          if (bytesRead === 0) break;
          done += bytesRead;
        }
        return { bytes: bytes.subarray(0, done), size };
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      throw new Error('That result is no longer where it was saved');
    }
  }

  /**
   * Ends a task, as Shortcuts is done with it or stopped it: a run still
   * going is cancelled (the person stopped the shortcut), and its files go
   * once it has stopped.
   */
  async end(id: string): Promise<void> {
    const task = isTaskId(id) ? this.tasks.get(id) : undefined;
    if (!task) return;
    task.ending = true;
    const view = task.run ? this.deps.runs.get(task.run) : null;
    if (task.run && view && !ended(view.state)) {
      this.deps.runs.cancel(task.run);
      // Removed when the run says it has ended (see `updated`).
      return;
    }
    await this.remove(task);
  }

  private async remove(task: Task): Promise<void> {
    this.tasks.delete(task.id);
    await rm(task.dir, { recursive: true, force: true });
  }

  /** Clears tasks nothing has asked about for a while, once not running. */
  private async sweep(): Promise<void> {
    const now = this.now();
    for (const task of Array.from(this.tasks.values())) {
      if (now - task.at < SHORTCUT_IDLE_MS) continue;
      const view = task.run ? this.deps.runs.get(task.run) : null;
      if (view && !ended(view.state)) continue;
      await this.remove(task).catch(() => {});
    }
  }
}
