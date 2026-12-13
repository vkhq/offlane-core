// SPDX-License-Identifier: GPL-3.0-or-later
// Split and Join: a list for one file, offering to split it into parts of
// 25 MB, 100 MB or 1 GB beside it, or for a first part, to join every part
// into the file again. Each is asked twice, only for a press in the panel,
// and only once the disk is seen to have room. One runs at a time, with
// the panel still open; hiding the panel stops it, and what it made is
// taken away. Reading and writing are passed in, with no default, so a
// test never touches a file it didn't make. No Electron import, so unit
// tests load it.
import type { RunResult } from '../../../shared/launcher/types';
import {
  joinPlan,
  PART_SIZES,
  partSizeText,
  roomFor,
  splitPlan,
} from '../../../shared/system/splitFiles';
import { lastPart, parentOf } from '../../../shared/system/terminalHere';
import {
  type ListRead,
  type ListRow,
  note,
  type ReadList,
} from '../system/readList';

export interface SplitJoinDeps {
  /** A file's size, and whether it is a file; it rejects where it isn't
   *  there. */
  stat: (path: string) => Promise<{ size: number; file: boolean }>;
  /** The names in a folder. */
  names: (folder: string) => Promise<string[]>;
  /** The bytes free on the disk a folder is on. */
  free: (folder: string) => Promise<number>;
  /** Splits a file into parts beside it. No default: a test must give a
   *  fake. */
  split: (
    file: string,
    size: number,
    partBytes: number,
    signal: AbortSignal,
  ) => Promise<string[]>;
  /** Joins parts into a file that isn't there. No default. */
  join: (
    parts: readonly string[],
    target: string,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Shows files in Finder, and the panel goes. */
  reveal: (paths: string[]) => RunResult;
  list: Pick<ReadList, 'open' | 'refresh' | 'clear'>;
}

/** The split or join under way. */
interface Job {
  path: string;
  stop: AbortController;
  doing: string;
}

/** How one ended, for its list to say. */
interface Ended {
  said: string;
  made: string[];
}

export class SplitJoin {
  private job: Job | null = null;
  private readonly ended = new Map<string, Ended>();

  constructor(private readonly deps: SplitJoinDeps) {}

  /** Whether a split or join is under way, for tests. */
  busy(): boolean {
    return this.job !== null;
  }

  /** Opens the list for splitting a file. */
  openSplit(path: string): RunResult {
    return this.deps.list.open(
      {
        title: `Split ${lastPart(path)}`,
        label: '',
        reading: 'Reading the file…',
        failed: 'The file couldn’t be read',
      },
      () => this.readSplit(path),
    );
  }

  /** Opens the list for joining the parts a first part begins. */
  openJoin(first: string): RunResult {
    return this.deps.list.open(
      {
        title: 'Join Parts',
        label: '',
        reading: 'Looking for the parts…',
        failed: 'The parts couldn’t be read',
      },
      () => this.readJoin(first),
    );
  }

  /** What the list says while one runs, or once it has ended. */
  private news(path: string): ListRow[] {
    if (this.job?.path === path) {
      return [
        {
          title: this.job.doing,
          subtitle: 'Hiding the panel stops it',
          offers: [],
        },
      ];
    }
    const ended = this.ended.get(path);
    if (!ended) return [];
    return [
      {
        title: ended.said,
        offers:
          ended.made.length > 0
            ? [
                {
                  action: 'reveal',
                  title: 'Show in Finder',
                  run: () => this.deps.reveal(ended.made),
                },
              ]
            : [],
      },
    ];
  }

  private async readSplit(path: string): Promise<ListRead> {
    const { size, file } = await this.deps.stat(path);
    if (!file) return { sections: [], empty: 'Only a file can be split' };
    const name = lastPart(path);
    const there = new Set(await this.deps.names(parentOf(path)));
    const rows = PART_SIZES.map(({ bytes, label }): ListRow => {
      const title = `In Parts of ${label}`;
      const plan = splitPlan(name, size, bytes, there);
      switch (plan.kind) {
        case 'small':
          return { title, dimmed: 'It’s no bigger than that', offers: [] };
        case 'too-many':
          return { title, dimmed: 'That would be too many parts', offers: [] };
        case 'taken':
          return { title, dimmed: `${plan.name} is there already`, offers: [] };
        case 'ok':
          return {
            title,
            subtitle: `${plan.parts} parts, beside it`,
            offers: [
              {
                action: 'run',
                title: 'Split',
                asks: `Press ↵ again to split ${name} into ${plan.parts} parts`,
                run: () => this.startSplit(path, size, bytes, plan.parts),
              },
            ],
          };
      }
    });
    return {
      sections: [
        { rows: this.news(path) },
        { title: `${name}, ${partSizeText(size)}`, rows },
      ],
      empty: 'It couldn’t be read',
    };
  }

  private async readJoin(first: string): Promise<ListRead> {
    const folder = parentOf(first);
    const plan = joinPlan(lastPart(first), await this.deps.names(folder));
    if (!plan) return { sections: [], empty: 'That isn’t a first part' };
    const title = `Join into ${plan.target}`;
    const row = ((): ListRow => {
      switch (plan.kind) {
        case 'missing':
          return {
            title,
            dimmed: `Part ${String(plan.place).padStart(3, '0')} is missing`,
            offers: [],
          };
        case 'taken':
          return {
            title,
            dimmed: `${plan.target} is there already`,
            offers: [],
          };
        case 'ok':
          return {
            title,
            subtitle: `${plan.parts.length} parts, beside them`,
            offers: [
              {
                action: 'run',
                title: 'Join',
                asks: `Press ↵ again to join ${plan.parts.length} parts into ${plan.target}`,
                run: () =>
                  this.startJoin(
                    first,
                    plan.parts.map((part) => `${folder}/${part}`),
                    `${folder}/${plan.target}`,
                  ),
              },
            ],
          };
      }
    })();
    return {
      sections: [{ rows: this.news(first) }, { title: 'Parts', rows: [row] }],
      empty: 'The parts couldn’t be read',
    };
  }

  /** Starts a split, once the disk is seen to have room. */
  private async startSplit(
    path: string,
    size: number,
    bytes: number,
    parts: number,
  ): Promise<RunResult> {
    if (this.job) return note('A file is being split or joined already');
    if (!roomFor(size, await this.deps.free(parentOf(path)))) {
      return note('There isn’t room on the disk for the parts', true);
    }
    const name = lastPart(path);
    return this.start(
      path,
      `Splitting ${name} into ${parts} parts…`,
      async (signal) => {
        const made = await this.deps.split(path, size, bytes, signal);
        return { said: `Split into ${made.length} parts`, made };
      },
      `${name} couldn’t be split. Nothing was left behind`,
    );
  }

  /** Starts a join, once the disk is seen to have room. */
  private async startJoin(
    first: string,
    parts: string[],
    target: string,
  ): Promise<RunResult> {
    if (this.job) return note('A file is being split or joined already');
    let size = 0;
    for (const part of parts) size += (await this.deps.stat(part)).size;
    if (!roomFor(size, await this.deps.free(parentOf(target)))) {
      return note('There isn’t room on the disk for the file', true);
    }
    const name = lastPart(target);
    return this.start(
      first,
      `Joining ${parts.length} parts into ${name}…`,
      async (signal) => {
        await this.deps.join(parts, target, signal);
        return { said: `Joined into ${name}`, made: [target] };
      },
      `${name} couldn’t be made. Nothing was left behind`,
    );
  }

  /** Runs a job with the panel open, and shows how it ended. */
  private start(
    path: string,
    doing: string,
    work: (signal: AbortSignal) => Promise<Ended>,
    failed: string,
  ): RunResult {
    const job: Job = { path, stop: new AbortController(), doing };
    this.job = job;
    this.ended.delete(path);
    const refresh = () =>
      this.deps.list.refresh().catch((error: unknown) => {
        console.error('[launcher] A list couldn’t be shown again:', error);
      });
    work(job.stop.signal)
      .then(
        (ended) => {
          if (!job.stop.signal.aborted) this.ended.set(path, ended);
        },
        (error: unknown) => {
          if (job.stop.signal.aborted) return;
          console.error(
            '[launcher] A file couldn’t be split or joined:',
            error,
          );
          this.ended.set(path, { said: failed, made: [] });
        },
      )
      .finally(() => {
        if (this.job === job) this.job = null;
        if (!job.stop.signal.aborted) void refresh();
      })
      .catch(() => undefined);
    void refresh();
    return note(doing);
  }

  /** The panel has hidden: what runs is stopped, and what it made taken
   *  away; no row runs again. */
  clear(): void {
    this.job?.stop.abort();
    this.job = null;
    this.ended.clear();
    this.deps.list.clear();
  }
}
