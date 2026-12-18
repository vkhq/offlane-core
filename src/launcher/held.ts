// What the launcher holds: files from Finder's selection or any other way
// in, kept here by their paths, and the rows offered for them. The page is
// told names, kinds and rows (HeldState), never a path, and names a row by
// an id that is good for this hold only. No Electron import, so unit tests
// can load it.
import { randomBytes } from 'node:crypto';
import { stat as statFile } from 'node:fs/promises';
import path from 'node:path';

import { type FileKind, fileKindOf } from '../../shared/fileKinds';
import type { ToolInfo } from '../../shared/launcher/fileTools';
import {
  countedRows,
  type FolderDeep,
  folderRows,
} from '../../shared/launcher/folderRows';
import {
  AGAIN_KEY,
  commonKind,
  displayName,
  EMPTY_FOLDER_NOTE,
  FOLDER_NOTE,
  goneNote,
  heldFileKey,
  heldFileTitle,
  heldKindOf,
  type HeldFacts,
  type HeldFileAction,
  heldNote,
  type HeldOrigin,
  type HeldRow,
  heldRecipeKey,
  heldRowId,
  type HeldState,
  isPackage,
  MAX_HELD,
  PERMISSION_NOTE,
  selectionLabel,
} from '../../shared/launcher/held';
import {
  dimRows,
  leadRows,
  macDim,
  namedFacts,
  startRow,
  typedRunsFor,
} from '../../shared/launcher/heldRows';
import type { CantRun } from '../../shared/launcher/cantRun';
import { rowsForFiles } from '../../shared/launcher/fileRows';
import type { Launch, Values } from '../../shared/launcher/launch';
import { type Typed, typedKey } from '../../shared/launcher/params';
import { asWebLink, hostOf } from '../../shared/launcher/urls';
import type { Described } from './facts';
import type { FolderFile, FolderScan } from './folders';

export interface HeldDeps {
  /** The ready tools that take files of all these kinds. */
  toolsFor: (kinds: FileKind[], names: readonly string[]) => ToolInfo[];
  /** A tool's launch, by id; none for a tool that only opens. */
  launchOf?: (toolId: string) => Launch | undefined;
  /** How much each tool, and each of its choices, was used for files of a
   *  kind, by tool id ("convert-audio:wav" for a choice). */
  usedFor?: (kind: FileKind) => Record<string, number>;
  /** What was done last to a file of a kind, the same way. */
  lastFor?: (kind: FileKind) => string | undefined;
  /** What a tool's row says it will do: "quality 80". */
  detailOf?: (toolId: string) => string | undefined;
  /** The toolkit a tool needs that isn't installed, by name, or null:
   *  for a run on the files called `names`, as an engine may need none. */
  missingToolkit?: (toolId: string, names?: readonly string[]) => string | null;
  /** Why this Mac can't run a tool now, or null (cantRun.ts). */
  cantRun?: (toolId: string) => CantRun | null;
  /** Reads what is typed as settings for files of a kind (params.ts). */
  readTyped?: (
    text: string,
    kind: FileKind,
    facts: HeldFacts | undefined,
    count: number,
  ) => Typed;
  /** What two runs done one after the other are offered as again for
   *  files of this kind, if they are: "Do the same again: …". */
  againFor?: (kind: FileKind, paths: readonly string[]) => string | null;
  /** The kept recipes that take files of all these kinds, the most used
   *  first: those past the first few only once something is typed. */
  recipesFor?: (
    kinds: FileKind[],
  ) => { id: string; name: string; detail: string; typed: boolean }[];
  /** The tool a held link goes to, if it is on: Download Video. */
  linkTool?: () => { id: string; name: string } | null;
  /** Tells the page what is held now, or that nothing is. */
  push: (state: HeldState | null) => void;
  /**
   * Looks at what is held once the page has been told, and tells what it
   * finds (`tell`) as it finds it, until `signal` aborts: when what is held
   * changes, is let go, or the panel hides.
   */
  look?: (
    files: readonly { path: string; kind: FileKind; folder?: true }[],
    signal: AbortSignal,
    tell: (found: Described) => void,
  ) => void;
  /** What is held was let go of entirely. */
  released?: () => void;
  /** A row was used on what is held. */
  used?: () => void;
  /** Looks in a folder held on its own and its subfolders, until `signal`
   *  aborts, as `look` does. */
  scanDeep?: (folder: string, signal: AbortSignal) => Promise<FolderScan>;
  /** Looks a file up again as it is used; a fake in tests. */
  stat?: (file: string) => Promise<unknown>;
  /** A new hold's id; random, so one can't be guessed from another. */
  newId?: () => string;
  /** Timers, a fake in tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** How long what is held is kept after the panel hides. */
export const KEEP_MS = 60_000;

/** One file held, the kind it was taken to be, and which time it was
 *  added: ⌫ takes off those added last together, as one chip. */
interface HeldFile {
  path: string;
  kind: FileKind;
  batch: number;
  /** A folder: held as it is, with only the file actions. */
  folder?: true;
  /** For a folder, what was found directly inside it as it was given. */
  inside?: FolderScan;
}

/** What is known of the files given, in the same order. */
export interface Given {
  kinds?: FileKind[];
  /** Those of them that are folders. */
  folders?: ReadonlySet<string>;
  /** What was found directly inside each folder, by its path. */
  inside?: ReadonlyMap<string, FolderScan>;
}

/** The longest path taken: macOS's own limit. */
const MAX_PATH = 1024;

const randomId = () => randomBytes(9).toString('base64url');

/** A path given to hold, checked: main found it, but it is checked anyway,
 *  as it is about to be opened. */
function checkPath(file: unknown): string {
  if (
    typeof file !== 'string' ||
    !path.isAbsolute(file) ||
    file.length > MAX_PATH ||
    file.includes('\0')
  ) {
    throw new Error('Not a file Offlane can hold');
  }
  return path.normalize(file);
}

const tooMany = () =>
  new Error(
    `Offlane takes at most ${MAX_HELD.toLocaleString('en-US')} files at once`,
  );

/**
 * The files behind rows main handed the page (files found, and Offlane's
 * outputs), by their ids; throws for any it didn't, and for a folder, which
 * isn't held yet.
 */
export function pathsToHold(
  ids: readonly string[],
  lookup: (itemId: string) => { path: string; folder: boolean } | undefined,
): string[] {
  return ids.map((id) => {
    const file =
      id.startsWith('file:') || id.startsWith('output:')
        ? lookup(id)
        : undefined;
    if (!file) throw new Error('That can’t be held');
    if (file.folder) throw new Error('Folders can’t be held yet');
    return file.path;
  });
}

export class Held {
  private files: HeldFile[] = [];
  private link: string | null = null;
  private origin: HeldOrigin = 'finder';
  private current: HeldState | null = null;
  /** A row was used: nothing is kept once the panel hides. */
  private spent = false;
  /** Kept while the panel is hidden, until this goes off. */
  private keeping: unknown = null;
  /** Stops looking at what is held. */
  private looking: AbortController | null = null;
  /** What was learnt of each file held, for what is offered later. */
  private known: HeldFacts[] = [];
  /** macOS wouldn't let Offlane read one of them. */
  private refused = false;
  /** A row is being done: no other is, until it is. */
  private busy = false;
  /** The rows for settings typed, for the latest text only, with the
   *  values main read: the page never sends values. */
  private typedRows: {
    text: string;
    rows: HeldRow[];
    /** By row id; `length` for one that waits for the file's length. */
    values: Map<string, Values | 'length'>;
  } | null = null;
  /** Waiting for what is learnt of the files held. */
  private waiters: (() => void)[] = [];
  /** How many times typed text was read: in each row's id. */
  private typedTurn = 0;
  /** For a folder held on its own, what is in its subfolders too, as far
   *  as it has been counted. */
  private deep: { scan: FolderScan | null; files: FolderFile[] } | null = null;

  constructor(private readonly deps: HeldDeps) {}

  /** Holds these files instead of what was held. The same file twice is
   *  held once. Throws for more than MAX_HELD, holding nothing new. */
  hold(paths: readonly string[], origin: HeldOrigin, given: Given = {}): void {
    const files = this.merge([], paths, given);
    if (files.length === 0) return this.release();
    this.files = files;
    this.link = null;
    this.origin = origin;
    this.spent = false;
    this.refused = false;
    this.publish();
  }

  /** Adds files to those held; one already held isn't added again. */
  add(paths: readonly string[], given: Given = {}): void {
    if (this.files.length === 0) throw new Error('Nothing is held to add to');
    const files = this.merge(this.files, paths, given);
    if (files.length === this.files.length) return;
    this.files = files;
    this.publish();
  }

  /** Holds a web link instead of what was held. */
  holdLink(url: string, origin: HeldOrigin = 'paste'): void {
    const link = asWebLink(url);
    if (!link) throw new Error('Not a web link');
    this.files = [];
    this.link = link;
    this.origin = origin;
    this.spent = false;
    this.refused = false;
    this.publish();
  }

  /** The link held, if one is. */
  heldLink(): string | null {
    return this.link;
  }

  /** Lets go of the files added last, together (Finder's selection is
   *  one lot, as is each added); of the only ones, of everything. */
  dropLast(): void {
    const last = this.files.at(-1)?.batch;
    const left = this.files.filter((file) => file.batch !== last);
    if (left.length === 0) return this.release();
    this.files = left;
    this.publish();
  }

  /** Lets go of everything; the page is told. */
  release(): void {
    const had = this.current !== null;
    this.stopLooking();
    this.known = [];
    this.deep = null;
    this.typedRows = null;
    this.stopKeeping();
    this.spent = false;
    this.files = [];
    this.link = null;
    this.current = null;
    if (had) {
      this.deps.push(null);
      this.deps.released?.();
    }
  }

  /**
   * What this Mac can do, or what is downloaded, has changed: the rows of
   * tools it can't run now are dimmed, and those it can again are not, in
   * place, under the same ids, and the page is told if any changed.
   */
  redim(): void {
    const cantRun = this.deps.cantRun;
    const launchOf = this.deps.launchOf;
    const state = this.current;
    if (!cantRun || !launchOf || !state || this.keeping) return;
    const rows = macDim(state.rows, this.factsKnown(), launchOf, cantRun);
    if (rows.every((row, at) => row === state.rows[at])) return;
    this.current = this.started({ ...state, rows });
    this.deps.push(this.current);
  }

  /** What was learnt of the files held, as far as it was read. */
  facts(): readonly HeldFacts[] {
    return this.known;
  }

  /** What is known of each file held: what was learnt of it, or at least
   *  its name. */
  factsKnown(): HeldFacts[] {
    return this.files.map(
      (file, at) =>
        this.known[at] ?? namedFacts(path.basename(file.path), file.kind),
    );
  }

  private stopLooking(): void {
    this.looking?.abort();
    this.looking = null;
  }

  paths(): readonly string[] {
    return this.files.map((file) => file.path);
  }

  /** The kind each file held was taken to be, in the same order. */
  kinds(): FileKind[] {
    return this.files.map((file) => file.kind);
  }

  /**
   * Looks at the files again, as one is about to be used: they may have
   * moved, or macOS may not let Offlane read them. Those gone are let go,
   * the rest stay held, and what to say is given; nothing should run until
   * ↵ is pressed again. Null when all is well.
   */
  async recheck(): Promise<string | null> {
    if (this.files.length === 0) return null;
    const stat = this.deps.stat ?? statFile;
    const checked = await Promise.all(
      this.files.map(async (file) => {
        try {
          await stat(file.path);
          return 'there';
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          return code === 'EPERM' || code === 'EACCES' ? 'refused' : 'gone';
        }
      }),
    );
    const gone = this.files.filter((_, i) => checked[i] === 'gone');
    const refused = checked.includes('refused');
    if (gone.length === 0 && refused === this.refused) {
      return refused ? PERMISSION_NOTE : null;
    }
    this.refused = refused;
    const left = this.files.filter((_, i) => checked[i] !== 'gone');
    const note = gone.length
      ? goneNote(gone.map((file) => path.basename(file.path)))
      : PERMISSION_NOTE;
    if (left.length === 0) {
      this.release();
      return note;
    }
    this.files = left;
    this.publish();
    return note;
  }

  /** A row was used: what is held isn't kept once the panel hides. */
  used(): void {
    this.spent = true;
    this.deps.used?.();
    // The panel hid as it was used (opening a tool hides it first).
    if (this.keeping) this.release();
  }

  /**
   * The panel has hidden and its page has cleared itself. What was held is
   * kept a minute, in case the person only looked away, but nothing the
   * page was handed can be run meanwhile. Not Finder's selection, which is
   * asked again, nor what a row was used on.
   */
  suspend(): void {
    if (!this.current || this.keeping) return;
    if (this.origin === 'finder' || this.spent) return this.release();
    this.stopLooking();
    this.typedRows = null;
    const set = this.deps.setTimer ?? setTimeout;
    this.keeping = set(() => {
      this.keeping = null;
      this.release();
    }, KEEP_MS);
    // Not told to a page that is cleared already: it learns of it again
    // when it shows.
    this.current = this.started({ ...this.current, rows: [] });
  }

  /** The panel shows again within the minute: what was kept is held again,
   *  with new row ids, and the page is told. */
  resume(): void {
    if (!this.keeping) return;
    this.stopKeeping();
    this.publish();
  }

  /** Tells the page again what is held: one that has only now loaded wasn't
   *  told, as of files the app was opened with. */
  retell(): void {
    if (this.current && !this.keeping) this.deps.push(this.current);
  }

  /** Whether Finder's selection is to be asked for as the panel shows: not
   *  while what was kept from a moment ago is held again. */
  asksFinder(): boolean {
    return this.current === null;
  }

  private stopKeeping(): void {
    if (this.keeping === null) return;
    (this.deps.clearTimer ?? clearTimeout)(
      this.keeping as ReturnType<typeof setTimeout>,
    );
    this.keeping = null;
  }

  /** What the page was told is held now. */
  state(): HeldState | null {
    return this.current;
  }

  /** The row main handed out for what is held now, to be done, or null
   *  while another is still being done: a second ↵, held down or clicked
   *  twice, doesn't do it twice. `settle` once it is done. */
  claim(rowId: unknown): HeldRow | null {
    if (this.busy) return null;
    const row = this.lookup(rowId);
    if (row) this.busy = true;
    return row;
  }

  /** The row claimed has been done, or couldn't be. */
  settle(): void {
    this.busy = false;
  }

  /** The row main handed out for what is held now, or null: a row of an
   *  earlier hold is refused. */
  lookup(rowId: unknown): HeldRow | null {
    if (typeof rowId !== 'string') return null;
    return (
      this.current?.rows.find((row) => row.id === rowId) ??
      this.typedRows?.rows.find((row) => row.id === rowId) ??
      null
    );
  }

  /**
   * Reads what is typed as settings for the files held, and makes a row
   * of each, good for this hold and this text only: what was offered for
   * older text can't be run. Answers with the rows, each with the row of a
   * choice it says the same as, and why there is none, if that is worth
   * saying.
   */
  typed(text: string): {
    rows: { row: HeldRow; replaces?: string; yields?: string }[];
    note?: string;
  } {
    // The same text read again (as what is learnt of the file comes) keeps
    // its rows' ids, so nothing changes under the selection.
    const again = this.typedRows?.text === text;
    this.typedRows = null;
    const state = this.current;
    const read = this.deps.readTyped;
    if (!state || state.what !== 'files' || this.keeping || !read) {
      return { rows: [] };
    }
    const kind = commonKind(this.kinds());
    if (kind === 'file' || this.loneFolder()) return { rows: [] };
    const facts = this.factsKnown();
    const { settings, note } = read(
      text,
      kind,
      facts.length === 1 ? facts[0] : undefined,
      facts.length,
    );
    const launchOf = this.deps.launchOf ?? (() => undefined);
    const offered = this.deps.toolsFor(
      this.kinds(),
      this.paths().map((file) => path.basename(file)),
    );
    const turn = again ? this.typedTurn : ++this.typedTurn;
    const values = new Map<string, Values | 'length'>();
    // Rows that would do no more than open their tool, by id, with the
    // tool they open.
    const bare = new Map<string, string>();
    const made = settings.flatMap((setting, at): HeldRow[] => {
      const tool = offered.find(({ id }) => id === setting.toolId);
      if (!tool) return [];
      const toolkit = this.deps.missingToolkit?.(
        tool.id,
        facts.map((one) => one.name),
      );
      const id = heldRowId(state.id, typedKey(tool.id, turn, at));
      values.set(id, setting.needsLength ? 'length' : setting.values);
      if (!setting.needsLength && Object.keys(setting.values).length === 0) {
        bare.set(id, tool.id);
      }
      return [
        {
          id,
          toolId: tool.id,
          ...(setting.choice && { choice: setting.choice }),
          title: setting.title,
          // Its values follow from the length, once that is read.
          ...(setting.needsLength && { detail: 'Reading the length…' }),
          section: 'now',
          does:
            !toolkit &&
            (setting.needsLength ||
              typedRunsFor(tool.id, launchOf(tool.id), setting.values, facts))
              ? 'run'
              : 'open',
          setting: true,
          ...(toolkit && {
            blocked: {
              reason: `Needs the ${toolkit} toolkit`,
              fix: 'install-toolkit' as const,
            },
          }),
        },
      ];
    });
    const dimmed = dimRows(made, facts, launchOf);
    const cantRun = this.deps.cantRun;
    // A setting typed for a tool this Mac can't run opens it, saying why.
    const rows = cantRun
      ? dimmed.map((row) => {
          const why = !row.blocked && row.toolId && cantRun(row.toolId);
          return why
            ? {
                ...row,
                does: 'open' as const,
                blocked: {
                  reason: why.words,
                  fix: 'open' as const,
                  mac: true as const,
                  short: why.short,
                },
              }
            : row;
        })
      : dimmed;
    this.typedRows = { text, rows, values };
    return {
      rows: rows.map((row) => {
        const same = state.rows.find(
          (one) =>
            row.choice !== undefined &&
            one.toolId === row.toolId &&
            one.choice === row.choice,
        );
        // One that only opens its tool, with nothing typed for it, says no
        // more than the tool's own row in Open to Adjust, for all the
        // files: it gives way to that, wherever that is listed.
        const toolId = bare.get(row.id);
        const opens =
          toolId !== undefined && row.does === 'open'
            ? state.rows.find(
                (one) =>
                  one.section === 'adjust' &&
                  one.toolId === toolId &&
                  !heldKindOf(one.id),
              )
            : undefined;
        return {
          row,
          ...(same && { replaces: same.id }),
          ...(opens && { yields: opens.id }),
        };
      }),
      ...(note && { note }),
    };
  }

  /** The values main read for a typed setting's row, if it is one of the
   *  latest text's. */
  typedValues(rowId: string): Values | undefined {
    const values = this.typedRows?.values.get(rowId);
    return values === 'length' ? undefined : values;
  }

  /** Whether a typed setting's row waits for the file's length. */
  needsLength(rowId: string): boolean {
    return this.typedRows?.values.get(rowId) === 'length';
  }

  /**
   * The values of a typed setting's row that waits for the file's length,
   * read again once it is known, waiting `ms` at most; or what to say: the
   * length couldn't be read, or the file is shorter than what was typed.
   */
  async readAgain(
    rowId: string,
    ms: number,
  ): Promise<{ values: Values } | { note: string }> {
    const typed = this.typedRows;
    const row = this.lookup(rowId);
    if (!typed || !row?.toolId || !this.needsLength(rowId)) {
      throw new Error('That isn’t offered any more');
    }
    const holdId = this.current?.id;
    await this.whenLength(ms);
    // Held anew, or let go, meanwhile. Rows read again for the same text,
    // as the length came, don't matter: this was the one asked for.
    if (!holdId || this.current?.id !== holdId) {
      throw new Error('That isn’t offered any more');
    }
    const facts = this.factsKnown();
    const name = facts[0]?.name ?? 'the file';
    if (facts.length !== 1 || facts[0].duration === undefined) {
      return { note: `Couldn’t read the length of ${displayName(name)}` };
    }
    const read = this.deps.readTyped?.(
      typed.text,
      commonKind(this.kinds()),
      facts[0],
      1,
    );
    const again = read?.settings.find(
      (setting) => setting.toolId === row.toolId && !setting.needsLength,
    );
    if (!again) return { note: read?.note ?? 'That can’t be done now' };
    return { values: again.values };
  }

  /** Waits until the length of the one file held is known, or `ms`. */
  private whenLength(ms: number): Promise<void> {
    const known = () =>
      this.known.length === 1 && this.known[0].duration !== undefined;
    if (known() || this.files.length !== 1) return Promise.resolve();
    return new Promise((resolve) => {
      const set = this.deps.setTimer ?? setTimeout;
      const clear = this.deps.clearTimer ?? clearTimeout;
      const done = () => {
        clear(timer as ReturnType<typeof setTimeout>);
        this.waiters = this.waiters.filter((one) => one !== done);
        resolve();
      };
      const timer = set(done, ms);
      this.waiters.push(() => {
        if (known()) done();
      });
    });
  }

  private merge(
    before: readonly HeldFile[],
    paths: readonly string[],
    { kinds, folders, inside }: Given,
  ): HeldFile[] {
    if (!Array.isArray(paths)) throw new Error('Not a list of files');
    if (before.length + paths.length > MAX_HELD * 2) throw tooMany();
    const files = [...before];
    const batch = (before.at(-1)?.batch ?? -1) + 1;
    const seen = new Set(before.map((file) => file.path));
    paths.forEach((given, index) => {
      const file = checkPath(given);
      if (seen.has(file)) return;
      seen.add(file);
      files.push({
        path: file,
        kind: kinds?.[index] ?? fileKindOf(path.basename(file)),
        batch,
        ...(folders?.has(given) && { kind: 'file', folder: true }),
        ...(folders?.has(given) &&
          inside?.has(given) && { inside: inside.get(given) }),
      });
    });
    if (files.length > MAX_HELD) throw tooMany();
    return files;
  }

  /** Makes what is held into a state with new row ids, and tells the page;
   *  then, for images, their picture. */
  private publish(): void {
    // Held anew: whatever was being kept, or looked at, is this now.
    this.stopKeeping();
    this.stopLooking();
    this.known = [];
    this.deep = null;
    this.typedRows = null;
    const id = (this.deps.newId ?? randomId)();
    const folder = this.loneFolder();
    // Its subfolders are counted after it is shown, if it has any.
    const counting =
      folder?.inside && folder.inside.subfolders > 0 && this.deps.scanDeep;
    if (counting) this.deep = { scan: null, files: [] };
    this.current = this.link
      ? this.linkState(id, this.link)
      : this.started(this.filesState(id));
    this.deps.push(this.current);
    if (this.files.length === 0) return;
    const looking = new AbortController();
    this.looking = looking;
    if (counting && folder) this.countDeep(id, folder, looking.signal);
    if (!this.deps.look) return;
    // Each part is said as it comes, and never changes the rows.
    this.deps.look(this.files, looking.signal, (found) => {
      if (looking.signal.aborted || this.current?.id !== id) return;
      // What is learnt dims the rows it shows can't help, in place.
      const rows = found.facts
        ? this.learn(found.facts, this.current.rows)
        : this.current.rows;
      // Anything waiting for it, such as the length a setting needs.
      if (found.facts) for (const wake of this.waiters) wake();
      // Where the page starts may change with what is learnt even when
      // the rows don't: a scan's Extract Text may be first already.
      const started = this.started({ ...this.current, rows });
      if (
        rows === this.current.rows &&
        started.startAt === this.current.startAt &&
        found.details === undefined &&
        found.thumbnail === undefined
      ) {
        return;
      }
      this.current = {
        ...started,
        ...(found.details !== undefined && { details: found.details }),
        ...(found.thumbnail !== undefined && { thumbnail: found.thumbnail }),
      };
      this.deps.push(this.current);
    });
  }

  /** The state with the row the page starts on (startAt) as its rows and
   *  what is known of the files now have it; the same state when that is
   *  unchanged. */
  private started(state: HeldState): HeldState {
    const launchOf = this.deps.launchOf;
    const at =
      launchOf && state.what === 'files'
        ? startRow(state.rows, this.factsKnown(), launchOf)
        : undefined;
    if (at === state.startAt) return state;
    const { startAt: _startAt, ...rest } = state;
    return at === undefined ? rest : { ...rest, startAt: at };
  }

  /** The folder held, if one is held on its own, as it was given. */
  private loneFolder(): HeldFile | null {
    const [only, ...more] = this.files;
    return only?.folder && more.length === 0 && !isPackage(only.path)
      ? only
      : null;
  }

  /** Counts what is in a folder's subfolders, and says it in its row, in
   *  place, unless what is held has changed meanwhile. */
  private countDeep(id: string, folder: HeldFile, signal: AbortSignal): void {
    const scanDeep = this.deps.scanDeep;
    if (!scanDeep || !folder.inside) return;
    const top = folder.inside;
    scanDeep(folder.path, signal)
      .then((scan) => {
        if (signal.aborted || this.current?.id !== id || !this.deep) return;
        this.deep = { scan, files: scan.files };
        this.current = {
          ...this.current,
          rows: countedRows(this.current.rows, id, topOf(top), {
            state: 'counted',
            kinds: scan.files.map(({ kind }) => kind),
            more: scan.more,
            stopped: scan.stopped,
          }),
        };
        this.deps.push(this.current);
      })
      .catch((error) => {
        console.warn('[launcher] Couldn’t look in the subfolders:', error);
      });
  }

  /**
   * The files a folder's row holds instead of the folder: those of one
   * kind directly inside it, or everything in it and its subfolders once
   * they are counted; as main found them, never as the page says. Empty
   * for a row of an earlier hold, or before they are counted.
   */
  inside(row: HeldRow): FolderFile[] {
    if (!row.inside || this.lookup(row.id) !== row) return [];
    const folder = this.loneFolder();
    if (!folder?.inside) return [];
    if (row.inside === 'all') return this.deep?.files ?? [];
    return folder.inside.files
      .filter(({ kind }) => kind === row.inside)
      .slice(0, MAX_HELD);
  }

  /** Keeps what was learnt of the files, and gives the rows dimmed where
   *  it shows they can't help, with what they need first moved to the top
   *  (leadRows); the same rows when nothing changed. */
  private learn(facts: HeldFacts[], rows: HeldRow[]): HeldRow[] {
    this.known = facts;
    const launchOf = this.deps.launchOf;
    if (!launchOf) return rows;
    const known = this.factsKnown();
    const learnt = leadRows(dimRows(rows, known, launchOf), known, launchOf);
    return learnt.length === rows.length &&
      learnt.every((row, at) => row === rows[at])
      ? rows
      : [...learnt];
  }

  private filesState(id: string): HeldState {
    const kinds = this.kinds();
    const count = this.files.length;
    // A package (an app, a photo library) is one file no tool takes.
    const folder = this.files.some((file) => file.folder);
    const packaged = this.files.some((file) => isPackage(file.path));
    const usable = !packaged && !folder;
    const kind = commonKind(kinds);
    // The same rows the main window offers for these files.
    const rows: HeldRow[] = usable
      ? rowsForFiles(id, kinds, this.factsKnown(), this.deps)
      : [];
    // A folder on its own: what is inside it, of each kind, and in its
    // subfolders.
    const lone = this.loneFolder();
    const top = lone?.inside;
    if (top) {
      if (top.unreadable > 0) this.refused = true;
      const deep: FolderDeep | null = this.deep ? { state: 'counting' } : null;
      rows.push(...folderRows(id, topOf(top), deep));
    }
    // The person's recipes that take them all, before the tools.
    const recipes =
      usable && !lone ? (this.deps.recipesFor?.(kinds) ?? []) : [];
    rows.unshift(
      ...recipes.map((recipe): HeldRow => ({
        id: heldRowId(id, heldRecipeKey(recipe.id)),
        recipe: recipe.id,
        title: recipe.name,
        detail: recipe.detail,
        section: 'now',
        does: 'run',
        ...(recipe.typed && { typed: true as const }),
      })),
    );
    // Two runs done one after the other, offered again first.
    const again = usable ? this.deps.againFor?.(kind, this.paths()) : null;
    if (again) {
      rows.unshift({
        id: heldRowId(id, AGAIN_KEY),
        again: true,
        title: again,
        section: 'now',
        does: 'run',
      });
    }
    const offered = rows.length > 0;
    const fileActions: HeldFileAction[] = [
      // Where macOS's permission can be given, first.
      ...(this.refused ? (['privacy'] as const) : []),
      ...(count === 1 ? (['open'] as const) : []),
      'reveal',
      'quick-look',
      'copy-file',
      'copy-path',
    ];
    for (const action of fileActions) {
      rows.push({
        id: heldRowId(id, heldFileKey(action)),
        file: action,
        title: heldFileTitle(action, count),
        section: 'file',
        does: 'run',
      });
    }
    return {
      id,
      what: 'files',
      origin: this.origin,
      label: displayName(
        selectionLabel(
          this.files.map((file) => path.basename(file.path)),
          kinds,
        ),
      ),
      kind,
      count,
      rows,
      ...(this.refused
        ? { note: PERMISSION_NOTE }
        : !offered && {
            note:
              !folder || packaged
                ? heldNote(kinds)
                : lone
                  ? EMPTY_FOLDER_NOTE
                  : FOLDER_NOTE,
          }),
    };
  }

  private linkState(id: string, link: string): HeldState {
    const tool = this.deps.linkTool?.() ?? null;
    return {
      id,
      what: 'link',
      origin: this.origin,
      label: displayName(hostOf(link)),
      kind: 'file',
      count: 1,
      rows: [
        ...(tool
          ? [
              {
                id: heldRowId(id, tool.id),
                toolId: tool.id,
                title: tool.name,
                section: 'adjust' as const,
                does: 'open' as const,
              },
            ]
          : []),
        ...(['open-link', 'copy-link'] as const).map((action) => ({
          id: heldRowId(id, heldFileKey(action)),
          file: action,
          title: heldFileTitle(action),
          section: 'file' as const,
          does: 'run' as const,
        })),
      ],
    };
  }
}

/** What a folder's rows need of what was found directly inside it. */
const topOf = (scan: FolderScan) => ({
  kinds: scan.files.map(({ kind }) => kind),
  more: scan.more || scan.stopped,
  subfolders: scan.subfolders,
});
