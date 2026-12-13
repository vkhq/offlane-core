// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the Mac's processes: `ps` for each one's number, parent, owner,
// start and program, and for the command lines its scripts are named from,
// and `lsof` for the folders some of them run in, by name only. Each
// program is started by its full path, with its own arguments and no shell,
// in the C locale so what it prints reads the same on every Mac, and is
// stopped if it takes too long or prints too much. Nothing is read until
// asked for, nothing is kept here, and no command line is ever logged: an
// error says which program failed and how, never what it printed.
import { execFile } from 'node:child_process';

import {
  folderArgs,
  LSOF_FILE,
  type ProcessInfo,
  PS_ARGS_ARGS,
  PS_FILE,
  PS_TABLE_ARGS,
  readFolders,
  readProcesses,
} from '../../shared/system/processes';

/** How long `ps` and `lsof` may take. */
export const READ_LIMIT_MS = 5000;
/** The most they may print. A Mac's command lines, all together, are far
 *  less. */
export const READ_MAX_BYTES = 16 * 1024 * 1024;

/** What a program printed, and how it ended. */
export interface ProgramOutput {
  stdout: string;
  /** Its exit status: some, such as `lsof` finding nothing, end with one
   *  that isn't 0 and mean no harm by it. */
  code: number;
}

/** Runs a program to its end. It rejects where the program couldn't be
 *  started, took too long, printed too much or was stopped. */
export type RunProgram = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal },
) => Promise<ProgramOutput>;

/** The only setting a program read here is given: the C locale, so dates
 *  and numbers are printed the same on every Mac. */
const PROGRAM_ENV = {
  LC_ALL: 'C',
  LANG: 'C',
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
};

/** Runs a program by its full path, with its arguments as they are and no
 *  shell, for what it prints. */
export const runProgram: RunProgram = (file, args, options) =>
  new Promise((resolve, reject) => {
    if (!file.startsWith('/')) {
      reject(new Error('A program is only run by its full path'));
      return;
    }
    execFile(
      file,
      [...args],
      {
        shell: false,
        env: PROGRAM_ENV,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBytes,
        signal: options.signal,
      },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout: String(stdout), code: 0 });
          return;
        }
        const code = (error as { code?: unknown }).code;
        const killed = (error as { killed?: boolean }).killed === true;
        // An exit status is an answer; anything else is a failure, said
        // without what was printed.
        if (typeof code === 'number' && !killed) {
          resolve({ stdout: String(stdout), code });
          return;
        }
        reject(
          new Error(`${programOf(file)} didn’t finish (${reasonOf(error)})`),
        );
      },
    );
  });

const programOf = (file: string) => file.split('/').at(-1) ?? file;

function reasonOf(error: unknown): string {
  const { code, killed, name } = error as {
    code?: unknown;
    killed?: boolean;
    name?: string;
  };
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'too much output';
  if (name === 'AbortError') return 'stopped';
  if (killed) return 'too slow';
  return typeof code === 'string' ? code : 'failed';
}

export interface ProcessesDeps {
  run?: RunProgram;
  /** Offlane's own app bundles, whose programs are its own. */
  ownApps?: () => readonly string[];
}

export class Processes {
  readonly #deps: ProcessesDeps;

  constructor(deps: ProcessesDeps = {}) {
    this.#deps = deps;
  }

  #run(file: string, args: readonly string[]): Promise<ProgramOutput> {
    return (this.#deps.run ?? runProgram)(file, args, {
      timeoutMs: READ_LIMIT_MS,
      maxBytes: READ_MAX_BYTES,
    });
  }

  /**
   * Every process now. With `scripts`, the command lines are read too, for
   * the names of the scripts programs run; without, none is. It rejects
   * where `ps` can't be read; a failure to read the command lines only
   * leaves the scripts out.
   */
  async list({ scripts = true }: { scripts?: boolean } = {}): Promise<
    ProcessInfo[]
  > {
    const [table, args] = await Promise.all([
      this.#run(PS_FILE, PS_TABLE_ARGS),
      scripts
        ? this.#run(PS_FILE, PS_ARGS_ARGS).then(
            (out) => (out.code === 0 ? out.stdout : null),
            () => null,
          )
        : Promise.resolve(null),
    ]);
    if (table.code !== 0) throw new Error('The processes couldn’t be read');
    return readProcesses(table.stdout, args, this.#deps.ownApps?.() ?? []);
  }

  /**
   * The working folders of some processes, by name only: `lsof` is asked
   * only where each is, and nothing in it is looked at. Only the person's
   * own processes are seen. None where it can't be read.
   */
  async folders(pids: readonly number[]): Promise<Map<number, string>> {
    if (pids.length === 0) return new Map();
    const out = await this.#run(LSOF_FILE, folderArgs(pids)).catch(() => null);
    // lsof ends with 1 when it found some of them and not others.
    if (!out || (out.code !== 0 && out.code !== 1)) return new Map();
    return readFolders(out.stdout);
  }

  /** The processes, with the folders of those `wanted` says. */
  async withFolders(
    wanted: (process: ProcessInfo) => boolean,
  ): Promise<ProcessInfo[]> {
    const all = await this.list();
    const folders = await this.folders(
      all.filter(wanted).map((one) => one.pid),
    );
    return all.map((one) =>
      folders.has(one.pid)
        ? { ...one, folder: folders.get(one.pid) ?? null }
        : one,
    );
  }
}
