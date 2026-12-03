// Script commands: the person's own scripts, in one folder, as launcher
// commands. This runs programs, so it is strict about which: only regular
// files directly in that folder, the person's own, executable by them and
// writable by nobody else, of at most 1 MB, in a folder nobody else can
// change. Each runs only once the person has approved what is in it now: it
// is read and hashed again just before it starts, and a file that is new or
// has changed is asked about first. It runs as itself (no shell), with its
// arguments as separate entries, a small fixed environment, in a process
// group of its own that is killed after 30 seconds, when script commands are
// turned off, and as the app quits. The page names one only by a keyed hash
// of where it is. Nothing is ever downloaded, and no script is shipped.
// No Electron import, so unit tests can load it.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { constants, type FSWatcher, watch as watchFolder } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open as openFile,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import type { CheckedRun } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import { rankScored } from '../../../shared/launcher/rank';
import {
  checkScriptArgs,
  cleanOutput,
  interpreterOf,
  lastLine,
  MAX_SCRIPT_BYTES,
  MAX_SCRIPT_OUTPUT,
  MAX_SCRIPTS,
  parseScriptMeta,
  SCRIPT_HEAD_BYTES,
  SCRIPT_TIMEOUT_MS,
  scriptItemId,
  WHOLE_ESCAPE,
  type ScriptMeta,
} from '../../../shared/launcher/scripts';
import type {
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { DetailView, FormField } from '../../../shared/launcher/views';
import type { Learnt } from '../search';
import type { Views } from '../views';
import { stopChild } from '../../signal';

/** The only programs a script finds by name, wherever it is run from. */
export const SCRIPT_PATH =
  '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

/** How long after the folder changes it is read again. */
const SETTLE_MS = 300;
/** How much of its errors is kept, to say the last line. */
const ERRORS_KEPT = 4096;
/** How often what a script writes is sent to its view, at most. */
const STREAM_MS = 50;
/** After it ends, how long what it wrote last has to arrive. */
const DRAIN_MS = 200;
/** The most a partial escape code is held back to be whole. */
const HELD_BACK = 256;

/**
 * How a script is opened: never through a link (it was found where it
 * really is, and one put in its place since isn't followed), and without
 * waiting, so a named pipe put in the folder can't hold the launcher up.
 */
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** A file's name, as it is shown when asking whether to trust it: one line,
 *  with nothing in it that changes how the rest is shown, and not too long. */
function shownName(name: string): string {
  const plain = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > 60 ? `${plain.slice(0, 59)}…` : plain;
}

/** A script that is listed. */
interface Script {
  id: string;
  /** Its real path, inside the folder. */
  file: string;
  /** Its file name, to say which it is. */
  name: string;
  meta: ScriptMeta;
  /** The program its first line names, if any. */
  interpreter: string | null;
}

/** What is there now, read and hashed, through one handle. */
interface Read {
  hash: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** How a run ended. */
type Ending =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }
  | { kind: 'timeout' }
  | { kind: 'spawn'; code: string };

export interface ScriptDeps {
  /** The folder its scripts are in; null while script commands are off. */
  folder: () => string | null;
  /** The key a script's id is a keyed hash of its path with. */
  key: () => string;
  /** The SHA-256 of what was approved of the script at a path, if any. */
  approved: (file: string) => string | undefined;
  approve: (file: string, hash: string) => void;
  views: Pick<Views, 'push' | 'pushForm' | 'patch'>;
  /** What the launcher learnt from use, with aliases, for ranking. */
  learnt: () => Learnt;
  recordUse: (itemId: string, query: string) => void;
  hidePanel: () => Promise<void>;
  /** Whether the panel is showing, to say something in it. */
  visible: () => boolean;
  /** Says something with the panel hidden. */
  tell: (title: string, body: string) => void;
  /** The person's user id: only their own files are run. */
  uid?: () => number;
  now?: () => number;
  /** For tests: how long a run may take, and the folder's watcher. */
  timeoutMs?: number;
  watch?: typeof watchFolder;
}

export class ScriptCommands {
  private readonly scripts = new Map<string, Script>();
  /** The folder as it really is, once read. */
  private folderReal: string | null = null;
  /** Why nothing in the folder can be listed, if so. */
  private problem: string | null = null;
  private watcher: FSWatcher | null = null;
  /** Read again on the next show: watching failed, or it isn't watched. */
  private stale = true;
  private settle: ReturnType<typeof setTimeout> | null = null;
  /** Rises with each reading, and when turned off: an older one is dropped. */
  private reading = 0;
  private scanning: Promise<void> | null = null;
  /** Rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();
  /** What is running, by script. */
  private readonly running = new Map<string, ChildProcess>();
  /** Scripts being checked just before they start: taken at once, so two
   *  asks at the same moment can't both start one. */
  private readonly starting = new Set<string>();
  /** Rises each time everything running is stopped: a script still being
   *  checked then never starts, so none slips past a quit or turning off. */
  private stops = 0;
  private readonly confirm: Confirm;

  constructor(private readonly deps: ScriptDeps) {
    this.confirm = new Confirm(deps.now);
  }

  private uid(): number {
    return (this.deps.uid ?? (() => process.getuid?.() ?? -1))();
  }

  // ---- The folder

  /** Watches the folder as it is set now, and reads it; or, with none, lets
   *  everything go. */
  async sync(): Promise<void> {
    this.unwatch();
    const folder = this.deps.folder();
    if (!folder) {
      this.stop();
      return;
    }
    try {
      this.watcher = (this.deps.watch ?? watchFolder)(
        folder,
        { persistent: false },
        () => this.changed(),
      );
      this.watcher.on('error', (error) => {
        console.warn('[launcher] The scripts folder isn’t watched:', error);
        this.unwatch();
        this.stale = true;
      });
      this.stale = false;
    } catch {
      // Read again each time the launcher shows instead.
      this.watcher = null;
      this.stale = true;
    }
    await this.scan();
  }

  /** Something in the folder changed: it is read again once that settles. */
  private changed(): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = null;
      this.scan().catch((error) =>
        console.error('[launcher] The scripts folder couldn’t be read:', error),
      );
    }, SETTLE_MS);
    this.settle.unref?.();
  }

  /** The panel shows: the folder is read again if it isn't watched. */
  refresh(): void {
    if (!this.stale || !this.deps.folder()) return;
    this.scan().catch((error) =>
      console.error('[launcher] The scripts folder couldn’t be read:', error),
    );
  }

  private unwatch(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
  }

  /** Turned off: no watching, nothing listed, and nothing left running. */
  stop(): void {
    this.unwatch();
    this.reading += 1;
    this.scripts.clear();
    this.handed.clear();
    this.folderReal = null;
    this.problem = null;
    this.stale = true;
    this.killAll();
  }

  /** Reads the folder: which of its files are commands. If it is read again
   *  meanwhile, done when that is, as only the last reading is kept. */
  scan(): Promise<void> {
    const reading = ++this.reading;
    const scanning: Promise<void> = this.scanNow(reading)
      .then(() => {
        const latest = this.scanning;
        return latest !== scanning ? (latest ?? undefined) : undefined;
      })
      .finally(() => {
        if (this.scanning === scanning) this.scanning = null;
      });
    this.scanning = scanning;
    return scanning;
  }

  private async scanNow(reading: number): Promise<void> {
    const folder = this.deps.folder();
    const found = new Map<string, Script>();
    let real: string | null = null;
    let problem: string | null = null;
    if (folder) {
      try {
        real = await realpath(folder);
        problem = this.folderProblem(await stat(real));
      } catch {
        problem =
          'The scripts folder isn’t there. Choose another in Settings › Launcher.';
      }
      if (real && !problem) {
        for (const script of await this.list(real)) {
          if (found.size >= MAX_SCRIPTS) break;
          found.set(script.id, script);
        }
      }
    }
    // Turned off, or read again, meanwhile.
    if (reading !== this.reading) return;
    this.folderReal = problem ? null : real;
    this.problem = problem;
    this.scripts.clear();
    for (const [id, script] of found) this.scripts.set(id, script);
  }

  /** Why nothing in a folder is run, if so: it isn't one, or someone else
   *  could change what is in it. */
  private folderProblem(info: {
    isDirectory(): boolean;
    uid: number;
    mode: number;
  }): string | null {
    if (!info.isDirectory()) {
      return 'The scripts folder isn’t a folder. Choose another in Settings › Launcher.';
    }
    if (info.uid !== this.uid() || (info.mode & 0o022) !== 0) {
      return 'Others can change what is in the scripts folder, so nothing in it is run. Choose a folder only you can change.';
    }
    return null;
  }

  /** The commands in a folder, by name: its own files only, each checked. */
  private async list(folder: string): Promise<Script[]> {
    const names = (await readdir(folder).catch(() => [] as string[]))
      .filter((name) => !name.startsWith('.'))
      .sort();
    const seen = new Set<string>();
    const scripts: Script[] = [];
    for (const name of names) {
      if (scripts.length >= MAX_SCRIPTS) break;
      const script = await this.check(folder, name).catch(() => null);
      if (!script || seen.has(script.file)) continue;
      seen.add(script.file);
      scripts.push(script);
    }
    return scripts;
  }

  /** One of the folder's files, if it is a command: where it really is is
   *  still directly in the folder, and it passes fileProblem. */
  private async check(folder: string, name: string): Promise<Script | null> {
    const file = await realpath(path.join(folder, name));
    if (path.dirname(file) !== folder) return null;
    const handle = await openFile(file, OPEN_FLAGS);
    try {
      const info = await handle.stat();
      if (this.fileProblem(info)) return null;
      const head = Buffer.alloc(SCRIPT_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const text = head.subarray(0, bytesRead).toString('utf8');
      const meta = parseScriptMeta(text);
      if (!meta) return null;
      return {
        id: this.idOf(file),
        file,
        name: shownName(path.basename(file)),
        meta,
        interpreter: interpreterOf(text),
      };
    } finally {
      await handle.close();
    }
  }

  /** Why a file isn't run, if it isn't: not a regular file, not the
   *  person's, not executable by them, writable by others, or too big. */
  private fileProblem(info: {
    isFile(): boolean;
    uid: number;
    mode: number;
    size: number;
  }): string | null {
    if (!info.isFile()) return 'It isn’t a file';
    if (info.uid !== this.uid()) return 'It isn’t yours';
    if ((info.mode & 0o100) === 0)
      return 'It can’t be run: it isn’t executable';
    if ((info.mode & 0o022) !== 0) return 'Others can change it';
    if (info.size > MAX_SCRIPT_BYTES) return 'It is over 1 MB';
    return null;
  }

  /** A keyed hash of where it is: the same each launch, and nothing the page
   *  could act on. */
  private idOf(file: string): string {
    return createHmac('sha256', this.deps.key())
      .update(file)
      .digest('hex')
      .slice(0, 32);
  }

  // ---- Finding

  /** How many are listed, and why none can be, if so: for Settings. */
  status(): { count: number; problem?: string } {
    return {
      count: this.scripts.size,
      ...(this.problem && { problem: this.problem }),
    };
  }

  /** Scripts matching what is typed in the launcher, ranked as the rest. */
  search(text: string): ScoredItem[] {
    if (!text.trim() || this.scripts.size === 0) return [];
    const items = [...this.scripts.values()].map((script) => this.item(script));
    const learnt = this.deps.learnt();
    const found = rankScored(
      text,
      items,
      { ...learnt, now: (this.deps.now ?? Date.now)() },
      MAX_SCRIPTS,
    );
    for (const { item } of found) this.handed.add(item.id);
    return found;
  }

  private item(script: Script): LauncherItem {
    return {
      id: scriptItemId(script.id),
      source: 'script',
      title: script.meta.title,
      subtitle: 'Script',
      ...(script.meta.icon && { symbol: script.meta.icon }),
      actions: [...ITEM_ACTIONS.script],
    };
  }

  /** Whether the page was handed this row this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId) && this.byItem(itemId) !== undefined;
  }

  /** Lets a script's hotkey act on it as on one handed out. */
  admit(itemId: string): void {
    if (this.byItem(itemId)) this.handed.add(itemId);
  }

  /** A listed script's title, for its alias and hotkey. */
  titleOf(itemId: string): string | null {
    return this.byItem(itemId)?.meta.title ?? null;
  }

  private byItem(itemId: string): Script | undefined {
    return this.scripts.get(itemId.slice('script:'.length));
  }

  /** The panel has hidden: what was handed out is forgotten. */
  clear(): void {
    this.handed.clear();
  }

  // ---- Running

  /**
   * Runs one the page or a hotkey asked for. One that is new or has changed
   * since it was approved is asked about first, by its file's name: the
   * second ↵ approves what was shown, and runs it. A hotkey runs only one
   * that is approved. One that asks for arguments has them filled in first.
   */
  async run(
    run: Extract<CheckedRun, { kind: 'script' }>,
    { hotkey = false }: { hotkey?: boolean } = {},
  ): Promise<RunResult> {
    const script = this.need(run.id);
    const { title } = script.meta;
    if (this.busy(script.id)) throw new Error(`${title} is still running`);
    // Asked before everything is stopped (a quit), it never starts after.
    const stops = this.stops;
    const now = await this.read(script);
    const before = this.deps.approved(script.file);
    if (before !== now.hash) {
      if (hotkey) {
        throw new Error(`Run ${title} from the launcher first, to approve it`);
      }
      if (!this.confirm.ask(`${script.id} ${now.hash}`)) {
        return {
          kind: 'done',
          hide: false,
          confirm: true,
          toast: `“${script.name}” ${before ? 'has changed' : 'is new'}: press ↵ again to trust it and run it`,
        };
      }
      this.deps.approve(script.file, now.hash);
    }
    if (script.meta.arguments.length === 0) {
      return this.start(script, [], run.query, stops);
    }
    return this.ask(script, run.query);
  }

  private busy(id: string): boolean {
    return this.running.has(id) || this.starting.has(id);
  }

  private need(id: string): Script {
    const script = this.scripts.get(id);
    if (!script) throw new Error('That script isn’t there any more');
    return script;
  }

  private ask(script: Script, query: string): RunResult {
    const wanted = script.meta.arguments;
    const fields = wanted.map(
      (argument, index): FormField => ({
        id: `arg${index}`,
        kind: 'text',
        label: argument.placeholder,
        value: '',
        required: !argument.optional,
      }),
    );
    return this.deps.views.pushForm(
      { type: 'form', title: script.meta.title, fields, submit: 'Run Script' },
      (values) => {
        const args = checkScriptArgs(
          wanted.map((_, index) => values[`arg${index}`]),
          wanted,
        );
        if (!args) {
          return {
            kind: 'errors',
            errors: Object.fromEntries(
              wanted.flatMap((argument, index) =>
                !argument.optional && !values[`arg${index}`]
                  ? [[`arg${index}`, 'Required']]
                  : [],
              ),
            ),
          };
        }
        return this.start(this.need(script.id), args, query);
      },
    );
  }

  /**
   * Reads what is at its path now, through one handle, and hashes it: what
   * is checked is what is hashed. Throws if it isn't a command any more.
   */
  private async read(script: Script): Promise<Read> {
    let handle: FileHandle;
    try {
      if ((await realpath(script.file)) !== script.file)
        throw new Error('moved');
      handle = await openFile(script.file, OPEN_FLAGS);
    } catch {
      throw new Error(`${script.meta.title} isn’t there any more`);
    }
    try {
      const info = await handle.stat();
      const problem = this.fileProblem(info);
      if (problem)
        throw new Error(`${script.meta.title} can’t be run. ${problem}.`);
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(64 * 1024);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_SCRIPT_BYTES) {
          throw new Error(
            `${script.meta.title} can’t be run. It is over 1 MB.`,
          );
        }
        hash.update(chunk.subarray(0, bytesRead));
      }
      return {
        hash: hash.digest('hex'),
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
      };
    } finally {
      await handle.close();
    }
  }

  /**
   * Starts one, read and hashed again just before: what runs must be what
   * was approved, still the same file at the same place.
   */
  private async start(
    script: Script,
    args: string[],
    query: string,
    stops = this.stops,
  ): Promise<RunResult> {
    const { title, mode } = script.meta;
    if (this.busy(script.id)) throw new Error(`${title} is still running`);
    this.starting.add(script.id);
    try {
      await this.verify(script);
    } catch (error) {
      this.starting.delete(script.id);
      throw error;
    }
    this.deps.recordUse(scriptItemId(script.id), query);
    const folder = this.folderReal ?? '';
    if (mode === 'full') return this.runInView(script, args, folder, stops);
    if (mode === 'silent') {
      await this.deps.hidePanel();
      // Turned off while the panel went.
      if (this.folderReal !== folder) {
        this.starting.delete(script.id);
        throw new Error('Script commands were turned off');
      }
    }
    const { output, ending, errors, dropped } = await this.launch(
      script,
      args,
      folder,
      stops,
    );
    const problem = this.whatWentWrong(script, ending, errors);
    const said = problem ?? (lastLine(output) || null);
    const note = dropped && !problem ? ' (output past 1 MB was dropped)' : '';
    if (mode === 'silent' || !this.deps.visible()) {
      if (said) this.deps.tell(title, `${said}${note}`);
      return { kind: 'done', hide: mode === 'silent' };
    }
    return {
      kind: 'done',
      hide: false,
      toast: said ? `${said}${note}` : `${title} is done`,
    };
  }

  /** What runs must be what was approved, still the same file at the same
   *  place in the folder: read and hashed again, just before. */
  private async verify(script: Script): Promise<void> {
    const { title } = script.meta;
    const read = await this.read(script);
    if (this.deps.approved(script.file) !== read.hash) {
      throw new Error(`${title} has changed. Run it again to approve it.`);
    }
    const folder = this.folderReal;
    if (!folder || path.dirname(script.file) !== folder) {
      throw new Error(`${title} isn’t in the scripts folder any more`);
    }
    // Swapped since it was read: not the same file.
    const now = await lstat(script.file);
    if (
      !now.isFile() ||
      now.dev !== read.dev ||
      now.ino !== read.ino ||
      now.size !== read.size ||
      now.mtimeMs !== read.mtimeMs
    ) {
      throw new Error(`${title} changed as it was about to run. Run it again.`);
    }
  }

  /** Full output: a view, its text streamed into it. Leaving it doesn't stop
   *  the script, but nothing more is said. */
  private runInView(
    script: Script,
    args: string[],
    folder: string,
    stops: number,
  ): RunResult {
    const view: DetailView = {
      type: 'detail',
      title: script.meta.title,
      markdown: '',
      text: '',
      metadata: [
        { label: 'Script', value: script.name },
        { label: 'Status', value: 'Running' },
      ],
    };
    const pushed = this.deps.views.push(view);
    let open = true;
    let pending = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (!open || !pending) return;
      open = this.deps.views.patch(pushed.viewId, {
        op: 'append-text',
        payload: pending,
      });
      pending = '';
    };
    this.launch(script, args, folder, stops, (text) => {
      if (!open) return;
      pending += text;
      timer ??= setTimeout(flush, STREAM_MS);
    })
      .then(({ output, ending, errors, dropped }) => {
        if (timer) clearTimeout(timer);
        flush();
        if (!open) return;
        const problem = this.whatWentWrong(script, ending, errors);
        this.deps.views.patch(pushed.viewId, {
          op: 'replace',
          payload: {
            ...view,
            text: output,
            metadata: [
              { label: 'Script', value: script.name },
              { label: 'Status', value: problem ?? 'Finished' },
              ...(dropped
                ? [
                    {
                      label: 'Output',
                      value: 'Past 1 MB, the rest was dropped',
                    },
                  ]
                : []),
            ],
          },
        });
      })
      .catch((error) =>
        console.error('[launcher] A script’s view failed:', error),
      );
    return pushed;
  }

  /**
   * Runs one: its real path, with no shell, its arguments as separate
   * entries, in the folder, in a process group of its own, with only PATH,
   * HOME and LANG. Its output (and errors) as text, at most 1 MB; the last
   * of its errors on their own, to say what went wrong.
   */
  private launch(
    script: Script,
    args: string[],
    folder: string,
    stops: number,
    onText?: (text: string) => void,
  ): Promise<{
    output: string;
    ending: Ending;
    errors: string;
    dropped: boolean;
  }> {
    return new Promise((resolve) => {
      let output = '';
      let errors = '';
      let bytes = 0;
      let dropped = false;
      let held = '';
      let ending: Ending | null = null;
      let timedOut = false;
      let finished = false;
      const decoders = {
        out: new StringDecoder('utf8'),
        err: new StringDecoder('utf8'),
      };
      /** Shows text as it comes, but an escape code cut in two only once it
       *  is whole, so none of it is shown as text. */
      const show = (text: string, last = false) => {
        let all = held + text;
        held = '';
        const escape = all.lastIndexOf('\x1b');
        if (!last && escape >= 0 && all.length - escape < HELD_BACK) {
          const tail = all.slice(escape);
          if (!WHOLE_ESCAPE.test(tail)) {
            held = tail;
            all = all.slice(0, escape);
          }
        }
        const clean = cleanOutput(all);
        output += clean;
        if (clean) onText?.(clean);
      };
      const take = (chunk: Buffer, stream: 'out' | 'err') => {
        if (stream === 'err') {
          errors = (errors + chunk.toString('utf8')).slice(-ERRORS_KEPT);
        }
        if (bytes >= MAX_SCRIPT_OUTPUT) {
          dropped = true;
          return;
        }
        const piece = chunk.subarray(0, MAX_SCRIPT_OUTPUT - bytes);
        if (piece.length < chunk.length) dropped = true;
        bytes += piece.length;
        show(decoders[stream].write(piece));
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.running.delete(script.id);
        show(decoders.out.end() + decoders.err.end(), true);
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        // What it started and left running goes with it: nothing of a
        // script's is left that quitting or turning this off couldn't stop.
        if (child) killGroup(child, false);
        resolve({
          output,
          ending: timedOut
            ? { kind: 'timeout' }
            : (ending ?? { kind: 'exit', code: 0 }),
          errors,
          dropped,
        });
      };
      let child: ChildProcess | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child) killGroup(child);
      }, this.deps.timeoutMs ?? SCRIPT_TIMEOUT_MS);
      // Everything was stopped while it was being checked: it never starts.
      if (stops !== this.stops) {
        this.starting.delete(script.id);
        ending = { kind: 'signal', signal: 'SIGKILL' };
        finish();
        return;
      }
      try {
        child = spawn(script.file, args, {
          cwd: folder,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: SCRIPT_PATH,
            HOME: homedir(),
            LANG: process.env.LANG || 'en_US.UTF-8',
          },
        });
      } catch (error) {
        this.starting.delete(script.id);
        ending = { kind: 'spawn', code: codeOf(error) };
        finish();
        return;
      }
      this.running.set(script.id, child);
      this.starting.delete(script.id);
      child.stdout?.on('data', (chunk: Buffer) => take(chunk, 'out'));
      child.stderr?.on('data', (chunk: Buffer) => take(chunk, 'err'));
      child.on('error', (error) => {
        ending = { kind: 'spawn', code: codeOf(error) };
        finish();
      });
      child.on('exit', (code, signal) => {
        ending =
          signal !== null
            ? { kind: 'signal', signal }
            : { kind: 'exit', code: code ?? 0 };
        // Whatever it wrote last is still on its way; and something it left
        // behind may hold its output open, which isn't waited for.
        setTimeout(finish, DRAIN_MS).unref?.();
      });
      child.on('close', finish);
    });
  }

  /** What went wrong, in plain words, with the last line of its errors;
   *  null if nothing did. */
  private whatWentWrong(
    script: Script,
    ending: Ending,
    errors: string,
  ): string | null {
    const { title } = script.meta;
    const said = lastLine(errors, 160);
    const tail = said ? `: ${said}` : '';
    switch (ending.kind) {
      case 'exit':
        return ending.code === 0
          ? null
          : `${title} failed (exit code ${ending.code})${tail}`;
      case 'signal':
        return `${title} was stopped (${ending.signal})${tail}`;
      case 'timeout':
        return `${title} took over ${Math.round((this.deps.timeoutMs ?? SCRIPT_TIMEOUT_MS) / 1000)} seconds, so it and what it started were stopped`;
      case 'spawn':
        if (ending.code === 'ENOENT') {
          return script.interpreter
            ? `${title} can’t start: the program its first line names, ${script.interpreter}, isn’t there`
            : `${title} isn’t there any more`;
        }
        if (ending.code === 'EACCES') {
          return `${title} can’t start: it, or the program its first line names, isn’t allowed to run`;
        }
        if (ending.code === 'ENOEXEC') {
          return `${title} can’t start: its first line should name the program to run it with, such as #!/bin/sh`;
        }
        return `${title} can’t start (${ending.code})`;
    }
  }

  /** Stops everything running, and what each started: on quit, and when
   *  script commands are turned off. */
  killAll(): void {
    this.stops += 1;
    for (const child of this.running.values()) killGroup(child);
  }

  /** Whether one is running: for tests. */
  isRunning(): boolean {
    return this.running.size > 0;
  }

  /** Once a reading under way is done: for tests. */
  async idle(): Promise<void> {
    await this.scanning;
  }
}

/** Kills a script's process group: it, and what it started. With `self`,
 *  the script too if its group is somehow gone. */
function killGroup(child: ChildProcess, self = true): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is gone: nothing of it is left but, perhaps, the script.
    if (self && child.exitCode === null) stopChild(child, 'SIGKILL');
  }
}

const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error
    ? String((error as { code: unknown }).code).slice(0, 20)
    : 'unknown';

/** What a run that ended returns, for the hotkey's own tests. */
export type ScriptRunDone = RunDone;
