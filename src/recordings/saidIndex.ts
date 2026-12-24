// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' index: the words of recordings, kept so what was said
// can be found in the launcher. Off until the person turns it on, and only
// then is anything read or kept.
//
// Each recording's words are kept in a file of their own, in a folder
// beside the launcher's database, sealed with its key (see launcher/db.ts),
// as what was said in a meeting is as private as anything copied. A file is
// named by a keyed hash of what it is for, so its name says nothing. That
// a recording's words are a file of their own is what lets them go for
// good: deleting the recording, or its run in History, leaving it out of
// the search, or turning the search off deletes its file, not only a row in
// a table whose old pages a database keeps. A recording left out keeps a
// file with its title and no words, so it stays out and can be put back.
//
// Searching sealed text needs it decrypted, so the full-text table is made
// in memory as the index is first used and never written anywhere. Accents
// don't matter ("cafe" finds "café"), and English endings don't ("meetings"
// finds "meeting").
//
// The one owner of the folder: only this writes it, and the database's own
// erase deletes it. Every change to the disk goes through one chain, so
// turning the search off, which deletes the folder, comes after any write
// already started, and none started after it writes anything.
//
// No Electron import, so unit tests load it.
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_PASSAGES,
  orderHits,
  type Passage,
  readSaidItem,
  type SaidHit,
  type SaidItem,
  type SaidSource,
  SAID_MOST,
  saidTitle,
} from '../../shared/recordings/said';
import type { LauncherDatabase } from '../launcher/database';
import {
  HELD_CHANGE,
  judgeSealed,
  noteNewer,
  openKept,
  sealedNewer,
  setAside,
} from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';
import { type LauncherDb, RECORDING_WORDS_DIR } from '../launcher/db';
import type { WatchFolder } from '../launcher/screenshots/watch';

/** Its name as a user of the database. */
const USER = 'recording-words';

/** What a key is hashed as, apart from anything else in the database. */
const MAC_KIND = 'recording-words';

/** A kept file's name: a keyed hash, in hex. */
const KEPT_NAME = /^[0-9a-f]{64}$/;
/** And one half written. */
const PARTIAL_NAME = /^[0-9a-f]{64}\.tmp$/;

/** Whether the search is on, kept in the folder, so it goes with it. */
const STATE_FILE = 'state.json';

/** Rows of the full-text table to each recording: more than the most
 *  passages one has. */
const ROWS_EACH = 65_536;

/** The most rows a search reads before they are put in order. */
const MAX_FOUND = 20_000;

/** The longest key. */
const MAX_KEY = 2048;

/** How long after a change in the watched folder it is looked at, so a
 *  burst of changes is one look. */
const SETTLE_MS = 2000;

const UNREADABLE =
  'Search Recordings needs the launcher’s key, which couldn’t be read. Settings › Launcher can reset it.';

/** A recording whose words could be kept: one in the Recordings Library
 *  with a transcript beside it, or a file transcribed in History. */
export interface SaidCandidate {
  /** What it is, as its source knows it: never shown, and hashed before
   *  it names anything on disk. */
  key: string;
  source: SaidSource;
  title: string;
  /** What changes when its words do: its files' sizes and times. */
  print: string;
  /** When its words last changed, to list the newest first. */
  modified: number;
  /** Its words are heard only for the search: read by transcribing it,
   *  which is done only while the person has asked for that. */
  transcribed?: true;
  /** Its passages; null where they can't be read now. */
  read(signal: AbortSignal): Promise<Passage[] | null>;
}

/** What there is to keep: the candidates found, and the sources that
 *  couldn't be looked at now, whose words already kept stay as they are. */
export interface SaidLook {
  candidates: SaidCandidate[];
  unread: SaidSource[];
}

export interface SaidSources {
  /** Looks for recordings with words; with `transcribe`, those without
   *  are offered too, to be transcribed. */
  look(transcribe: boolean): Promise<SaidLook>;
}

export interface SaidIndexDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  sources: SaidSources;
  /** The folder whose recordings are searched, watched while the search
   *  is on, so a recording deleted there loses its words at once. */
  watch?: { folder: () => string | null; watch: WatchFolder };
  log?: (message: string) => void;
}

/** Whether the search is on, and whether recordings without words are
 *  transcribed for it. */
export interface SaidSettings {
  on: boolean;
  transcribe: boolean;
}

/** What Settings shows: the switches, how many recordings are searched,
 *  and why it can't search, if it can't. */
export interface SaidState extends SaidSettings {
  recordings: number;
  leftOut: number;
  problem: string | null;
}

/** A recording left out, as Settings lists it, by the name of its file. */
export interface LeftOut {
  id: string;
  title: string;
  source: SaidSource;
}

/** A passage found, with what it is in. */
export interface FoundSaid extends SaidHit {
  key: string;
}

/** One recording as it is known. */
interface Kept {
  name: string;
  key: string;
  print: string;
  leftOut: boolean;
  transcribed: boolean;
  item: SaidItem;
  /** Its number in the full-text table, or null while it has no rows. */
  slot: number | null;
}

/** What a kept file holds, sealed. */
interface KeptFile {
  v: 1;
  key: string;
  print: string;
  leftOut?: true;
  transcribed?: true;
  item: SaidItem;
}

/** A file's first byte, or null if it is empty or can't be read now. */
async function firstByte(file: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, 'r');
    const buffer = Buffer.alloc(1);
    const { bytesRead } = await handle.read(buffer, 0, 1, 0);
    return bytesRead === 1 ? buffer : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Thrown where a change was overtaken: the search was turned off, or its
 *  database erased. */
class Overtaken extends Error {}

export class SaidIndex {
  private db: LauncherDb | null = null;
  private table: DatabaseSync | null = null;
  /** What is kept, by file name, once read from disk. */
  private kept: Map<string, Kept> | null = null;
  private readonly slots = new Map<number, Kept>();
  private nextSlot = 1;
  /** Rises each time the search is turned off or its database erased:
   *  work begun before writes nothing after. */
  private generation = 0;
  /** Every change to the disk, one after another. */
  private chain: Promise<unknown> = Promise.resolve();
  /** A look under way, and whether another is wanted after it. */
  private looking: Promise<void> | null = null;
  private again = false;
  /** Stops a recording being transcribed. */
  private stopper = new AbortController();
  private settings: SaidSettings;
  /** Set when the switch, or the words of any recording, are a newer
   *  Offlane's: the search is off, everything in its folder is left as it
   *  is, and it can't be changed until Offlane is updated. */
  private held = false;
  private problem: string | null = null;
  /** The folder watched, and what stops that. */
  private watching: { folder: string; stop: () => void } | null = null;
  private settle: NodeJS.Timeout | null = null;

  constructor(private readonly deps: SaidIndexDeps) {
    this.settings = { on: false, transcribe: false };
    // Erased with the database: the folder went with it, and nothing read
    // is kept.
    deps.database.onErase(() => {
      this.overtake();
      this.settings = { on: false, transcribe: false };
      // A newer Offlane's files went with the rest.
      this.held = false;
    });
  }

  private get folder(): string {
    return path.join(this.deps.dir, RECORDING_WORDS_DIR);
  }

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[recording search] ${message}`);
  }

  /** Reads whether the search is on, as the core starts; looks at the
   *  recordings if it is. */
  async start(): Promise<void> {
    // A switch in a newer form is left as it is, with the search off and
    // nothing written or deleted until Offlane is updated; one that can't
    // be read is set aside, and the search is off.
    const opened = await openKept(path.join(this.folder, STATE_FILE));
    if (opened.state === 'held') this.held = true;
    if (opened.state === 'read') {
      const raw = opened.value as Record<string, unknown>;
      this.settings = {
        on: raw.on === true,
        transcribe: raw.on === true && raw.transcribe === true,
      };
    } else {
      this.settings = { on: false, transcribe: false };
    }
    if (this.settings.on) this.changed().catch(() => {});
  }

  /** The switches, as they are. */
  get(): SaidSettings {
    return { ...this.settings };
  }

  /** How it stands, for Settings. */
  async state(): Promise<SaidState> {
    let recordings = 0;
    let leftOut = 0;
    if (this.settings.on) {
      try {
        for (const one of (await this.loaded()).values()) {
          if (one.leftOut) leftOut += 1;
          else recordings += 1;
        }
      } catch {
        // Said by `problem`.
      }
    }
    return {
      ...this.settings,
      recordings,
      leftOut,
      problem: this.settings.on ? this.problem : null,
    };
  }

  /**
   * Turns the search on or off, and transcribing for it. Off, every word
   * kept is deleted from the disk, with the folder; transcribing turned
   * off, the words only it heard are deleted.
   */
  async set(change: Partial<SaidSettings>): Promise<SaidState> {
    if (this.held) throw new Error(HELD_CHANGE);
    const on = change.on ?? this.settings.on;
    const transcribe = on && (change.transcribe ?? this.settings.transcribe);
    const was = this.settings;
    // What is kept is read first, whatever the change: words a newer
    // Offlane wrote hold the search before anything is written or deleted.
    // Turning it off goes on if they can't be read for another reason, as
    // off deletes them all; with no folder there is nothing to read.
    try {
      if (on || (await this.folderThere())) await this.loaded();
    } catch (error) {
      if (this.held) throw new Error(HELD_CHANGE);
      if (
        on &&
        !was.on &&
        !(error instanceof Overtaken) &&
        this.problem === null
      ) {
        throw error;
      }
    }
    this.settings = { on, transcribe };
    if (!on) {
      if (was.on || (await this.folderThere())) await this.removeAll();
      return this.state();
    }
    await this.serial(async () => {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(this.folder, STATE_FILE),
        JSON.stringify(this.settings),
        { mode: 0o600 },
      );
    });
    if (was.transcribe && !transcribe) {
      // What is being heard now stops, and what was heard only for this
      // goes.
      this.stopper.abort();
      this.stopper = new AbortController();
      const kept = await this.loaded();
      for (const one of kept.values()) {
        if (one.transcribed && !one.leftOut) await this.drop(one);
      }
    }
    this.changed().catch(() => {});
    return this.state();
  }

  private async folderThere(): Promise<boolean> {
    return readdir(this.folder).then(
      () => true,
      () => false,
    );
  }

  /** Everything kept goes, from the disk and from memory. */
  private async removeAll(): Promise<void> {
    this.overtake();
    await this.serial(async () => {
      // The switch goes first: stopped half-way, what is left is never
      // taken for the search being on.
      await rm(path.join(this.folder, STATE_FILE), { force: true });
      await rm(this.folder, { recursive: true, force: true });
    }, true);
  }

  /** Lets go of what was read and of the database, and stops work under
   *  way: what it was doing writes nothing more. */
  private overtake(): void {
    this.generation += 1;
    this.unwatch();
    this.stopper.abort();
    this.stopper = new AbortController();
    this.closeTable();
    if (this.db) this.deps.database.release(USER);
    this.db = null;
    this.problem = null;
  }

  private closeTable(): void {
    this.table?.close();
    this.table = null;
    this.kept = null;
    this.slots.clear();
  }

  /** Stops, as the core does: what is kept stays. */
  stop(): void {
    this.overtake();
  }

  /** Watches the folder searched now, if it isn't watched already. */
  private rewatch(): void {
    const folder = this.deps.watch?.folder() ?? null;
    if (folder === this.watching?.folder) return;
    this.unwatch();
    if (!folder || !this.deps.watch || !this.settings.on) return;
    const stop = this.deps.watch.watch(folder, () => {
      if (this.settle) clearTimeout(this.settle);
      this.settle = setTimeout(() => {
        this.settle = null;
        this.changed().catch(() => {});
      }, SETTLE_MS);
      this.settle.unref?.();
    });
    this.watching = { folder, stop };
  }

  private unwatch(): void {
    this.watching?.stop();
    this.watching = null;
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
  }

  /** Runs `fn` after every change before it; refused once overtaken. */
  private serial<T>(fn: () => Promise<T>, always = false): Promise<T> {
    const generation = this.generation;
    const run = this.chain.then(() => {
      if (!always && generation !== this.generation) throw new Overtaken();
      return fn();
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.chain);
  }

  // ---- Opening

  private async database(): Promise<LauncherDb> {
    if (this.db) return this.db;
    const generation = this.generation;
    const db = await this.deps.database.open(USER, { create: true });
    if (generation !== this.generation) {
      if (db) this.deps.database.release(USER);
      throw new Overtaken();
    }
    if (!db) {
      const status = this.deps.database.state();
      this.problem =
        status.state === 'failed'
          ? `${status.message} Settings › Launcher can reset it.`
          : UNREADABLE;
      throw new Error(this.problem);
    }
    this.db = db;
    this.problem = null;
    return db;
  }

  /** What is kept, read from disk the first time. A file that can't be
   *  unsealed, or isn't what its name says, is set aside, and one left
   *  half-written is deleted. If any is a newer Offlane's, the whole search
   *  is held instead, and nothing in its folder is touched. */
  private async loaded(): Promise<Map<string, Kept>> {
    if (this.held) throw new Error(HELD_CHANGE);
    if (this.kept) return this.kept;
    const generation = this.generation;
    const names = await readdir(this.folder).catch(() => [] as string[]);
    // A file sealed in a newer way says so in its first byte, which needs
    // no key: the search is held even while the key can't be read.
    const sealedLater: string[] = [];
    for (const name of names) {
      if (!KEPT_NAME.test(name)) continue;
      const first = await firstByte(path.join(this.folder, name));
      if (first && sealedNewer(first)) sealedLater.push(name);
    }
    if (generation !== this.generation) throw new Overtaken();
    if (sealedLater.length > 0) {
      this.hold(sealedLater);
      throw new Error(HELD_CHANGE);
    }
    const db = await this.database();
    const kept = new Map<string, Kept>();
    const partial: string[] = [];
    const unreadable: string[] = [];
    const newer: string[] = [];
    for (const name of names) {
      if (PARTIAL_NAME.test(name)) {
        partial.push(name);
        continue;
      }
      if (!KEPT_NAME.test(name)) continue;
      const one = await this.readKept(db, name);
      if (one === 'newer') newer.push(name);
      else if (one === 'unreadable') unreadable.push(name);
      else if (one) kept.set(name, one);
    }
    if (generation !== this.generation) throw new Overtaken();
    if (newer.length > 0) {
      this.hold(newer);
      throw new Error(HELD_CHANGE);
    }
    if (this.kept) return this.kept;
    this.table = openTable();
    this.kept = kept;
    for (const one of kept.values()) this.index(one);
    if (partial.length > 0 || unreadable.length > 0) {
      await this.serial(async () => {
        for (const name of partial) {
          await rm(path.join(this.folder, name), { force: true });
        }
        for (const name of unreadable) {
          await setAside(path.join(this.folder, name));
        }
      }).catch(() => {});
    }
    return kept;
  }

  /** Holds the whole search, as words a newer Offlane wrote are kept: it
   *  is off, and nothing more is read, written, moved or deleted. */
  private hold(names: string[]): void {
    for (const name of names) noteNewer(path.join(this.folder, name));
    this.held = true;
    this.overtake();
    this.settings = { on: false, transcribe: false };
  }

  /** A recording's words as kept; whether its file is a newer Offlane's or
   *  can't be read; or null if the disk refused it now, which says nothing
   *  of the file, so it is left. */
  private async readKept(
    db: LauncherDb,
    name: string,
  ): Promise<Kept | 'newer' | 'unreadable' | null> {
    let sealed: Buffer;
    try {
      sealed = await readFile(path.join(this.folder, name));
    } catch {
      return null;
    }
    const judged = judgeSealed(sealed, (data) => db.unseal(data), {
      marker: 'v',
    });
    if (judged.state === 'newer') return 'newer';
    if (judged.state === 'unreadable') return 'unreadable';
    try {
      const raw = judged.value as Partial<KeptFile>;
      const item = readSaidItem(raw.item);
      if (
        raw.v !== 1 ||
        typeof raw.key !== 'string' ||
        raw.key.length > MAX_KEY ||
        typeof raw.print !== 'string' ||
        !item ||
        db.mac(MAC_KIND, raw.key) !== name
      ) {
        return 'unreadable';
      }
      return {
        name,
        key: raw.key,
        print: raw.print,
        leftOut: raw.leftOut === true,
        transcribed: raw.transcribed === true,
        item: raw.leftOut === true ? { ...item, passages: [] } : item,
        slot: null,
      };
    } catch {
      return 'unreadable';
    }
  }

  /** Adds a recording's passages to the full-text table. */
  private index(one: Kept): void {
    if (!this.table || one.leftOut || one.item.passages.length === 0) return;
    const slot = this.nextSlot++;
    one.slot = slot;
    this.slots.set(slot, one);
    const insert = this.table.prepare(
      'INSERT INTO said (rowid, text) VALUES (?, ?)',
    );
    this.table.exec('BEGIN');
    try {
      one.item.passages.forEach(({ text }, at) =>
        insert.run(slot * ROWS_EACH + at, text),
      );
      this.table.exec('COMMIT');
    } catch (error) {
      this.table.exec('ROLLBACK');
      throw error;
    }
  }

  private unindex(one: Kept): void {
    if (one.slot === null) return;
    this.table
      ?.prepare('DELETE FROM said WHERE rowid >= ? AND rowid < ?')
      .run(one.slot * ROWS_EACH, (one.slot + 1) * ROWS_EACH);
    this.slots.delete(one.slot);
    one.slot = null;
  }

  // ---- Keeping up with the recordings

  /**
   * Looks at the recordings again soon: as the core starts, as the search
   * opens, and whenever a recording or a run in History may have changed
   * or gone. One look at a time; asked again meanwhile, it looks once more
   * after. Never throws.
   */
  changed(): Promise<void> {
    if (!this.settings.on) return Promise.resolve();
    if (this.looking) {
      this.again = true;
      return this.looking;
    }
    this.looking = (async () => {
      do {
        this.again = false;
        try {
          await this.look();
        } catch (error) {
          // Held, the search is off and the note has been shown already.
          if (!(error instanceof Overtaken) && !this.held) {
            this.log(
              `The recordings couldn’t be looked at: ${describe(error)}`,
            );
          }
        }
      } while (this.again && this.settings.on);
    })().finally(() => {
      this.looking = null;
    });
    return this.looking;
  }

  /** Makes what is kept match the recordings there are now. */
  private async look(): Promise<void> {
    const generation = this.generation;
    const kept = await this.loaded();
    this.rewatch();
    const { candidates, unread } = await this.deps.sources.look(
      this.settings.transcribe,
    );
    if (generation !== this.generation) throw new Overtaken();
    const db = await this.database();
    const there = new Map<string, SaidCandidate>();
    for (const candidate of candidates) {
      if (candidate.key.length > MAX_KEY) continue;
      there.set(db.mac(MAC_KIND, candidate.key), candidate);
    }
    // Recordings that are gone, from a source that could be looked at:
    // their words go, and a left-out one's file with them.
    for (const one of kept.values()) {
      if (there.has(one.name) || unread.includes(one.item.source)) continue;
      await this.drop(one);
    }
    // Those that are new, or whose words changed; transcribing comes
    // last, as it takes longest.
    const order = [...there.entries()].sort(
      ([, a], [, b]) => Number(!!a.transcribed) - Number(!!b.transcribed),
    );
    for (const [name, candidate] of order) {
      if (generation !== this.generation) throw new Overtaken();
      const known = kept.get(name);
      if (known?.leftOut) continue;
      if (known && known.print === candidate.print) continue;
      // A transcript of its own beside it now: what was only heard for
      // the search gives way to it, and so on.
      if (candidate.transcribed && !this.settings.transcribe) continue;
      const signal = this.stopper.signal;
      let passages: Passage[] | null;
      try {
        passages = await candidate.read(signal);
      } catch (error) {
        if (signal.aborted) throw new Overtaken();
        this.log(`A recording’s words couldn’t be read: ${describe(error)}`);
        continue;
      }
      if (signal.aborted || generation !== this.generation) {
        throw new Overtaken();
      }
      if (passages === null) continue;
      await this.keep(name, candidate, passages.slice(0, MAX_PASSAGES));
    }
  }

  /** Keeps a recording's words, in place of any kept before. */
  private async keep(
    name: string,
    candidate: SaidCandidate,
    passages: Passage[],
  ): Promise<void> {
    const item: SaidItem = {
      source: candidate.source,
      title: saidTitle(candidate.title),
      modified: candidate.modified,
      passages,
    };
    const one: Kept = {
      name,
      key: candidate.key,
      print: candidate.print,
      leftOut: false,
      transcribed: candidate.transcribed === true,
      item,
      slot: null,
    };
    await this.write(one);
    const kept = this.kept;
    if (!kept) return;
    const before = kept.get(name);
    if (before) this.unindex(before);
    kept.set(name, one);
    this.index(one);
  }

  /** Writes a recording's file whole, or not at all. */
  private async write(one: Kept): Promise<void> {
    const db = await this.database();
    const file: KeptFile = {
      v: 1,
      key: one.key,
      print: one.print,
      ...(one.leftOut && { leftOut: true }),
      ...(one.transcribed && { transcribed: true }),
      item: one.item,
    };
    const sealed = db.seal(JSON.stringify(file));
    const generation = this.generation;
    await this.serial(async () => {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      const target = path.join(this.folder, one.name);
      try {
        await writeFile(`${target}.tmp`, sealed, { mode: 0o600 });
        // Put in place of the one before, whose words are then gone.
        await rename(`${target}.tmp`, target);
      } finally {
        await rm(`${target}.tmp`, { force: true });
        // The database was erased while this was written: nothing of it
        // is left behind.
        if (generation !== this.generation) {
          await rm(target, { force: true });
        }
      }
      if (generation !== this.generation) throw new Overtaken();
    });
  }

  /** Deletes a recording's file, and forgets its words. */
  private async drop(one: Kept): Promise<void> {
    await this.serial(() =>
      rm(path.join(this.folder, one.name), { force: true }),
    );
    this.unindex(one);
    this.kept?.delete(one.name);
  }

  // ---- Finding

  /**
   * The passages with every word typed, each at the start of one of its
   * words, ignoring accents and English endings: the newest recording
   * first, and each one's in the order said. At most SAID_MOST.
   */
  async find(query: string): Promise<FoundSaid[]> {
    if (!this.settings.on) return [];
    const match = matchOf(query);
    if (match === null) return [];
    await this.loaded();
    const table = this.table;
    if (!table) return [];
    const rows = table
      .prepare('SELECT rowid FROM said WHERE said MATCH ? LIMIT ?')
      .all(match, MAX_FOUND) as { rowid: number }[];
    const found: FoundSaid[] = [];
    for (const { rowid } of rows) {
      const one = this.slots.get(Math.floor(rowid / ROWS_EACH));
      const order = rowid % ROWS_EACH;
      const passage = one?.item.passages[order];
      if (!one || !passage) continue;
      found.push({
        key: one.key,
        title: one.item.title,
        source: one.item.source,
        at: passage.at,
        text: passage.text,
        modified: one.item.modified,
        order,
      });
    }
    return orderHits(found).slice(0, SAID_MOST);
  }

  /** Whether any recording's words are kept, to say so when nothing is. */
  async hasAny(): Promise<boolean> {
    if (!this.settings.on) return false;
    return [...(await this.loaded()).values()].some((one) => !one.leftOut);
  }

  // ---- Leaving out

  /**
   * Leaves a recording out of the search, by its key: its words are
   * deleted from the disk, and a file with only its title stays, so it is
   * never read again until it is put back. Whether it was searched.
   */
  async leaveOut(key: string): Promise<boolean> {
    if (!this.settings.on || key.length > MAX_KEY) return false;
    const kept = await this.loaded();
    const name = (await this.database()).mac(MAC_KIND, key);
    const one = kept.get(name);
    if (!one || one.leftOut) return false;
    const out: Kept = {
      ...one,
      leftOut: true,
      item: { ...one.item, passages: [] },
      slot: null,
    };
    await this.write(out);
    this.unindex(one);
    kept.set(name, out);
    return true;
  }

  /** The recordings left out, for Settings. */
  async leftOut(): Promise<LeftOut[]> {
    if (!this.settings.on) return [];
    return [...(await this.loaded()).values()]
      .filter((one) => one.leftOut)
      .map((one) => ({
        id: one.name,
        title: one.item.title,
        source: one.item.source,
      }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  /** Puts a recording left out back, by the id Settings listed it by; its
   *  words are read again. Whether it was left out. */
  async putBack(id: string): Promise<boolean> {
    if (!this.settings.on || !KEPT_NAME.test(id)) return false;
    const kept = await this.loaded();
    const one = kept.get(id);
    if (!one?.leftOut) return false;
    await this.drop(one);
    this.changed().catch(() => {});
    return true;
  }
}

/** The full-text table, in memory only. */
function openTable(): DatabaseSync {
  const table = new DatabaseSync(':memory:');
  table.exec(
    "CREATE VIRTUAL TABLE said USING fts5(text, tokenize = 'porter unicode61 remove_diacritics 2')",
  );
  return table;
}

/** What was typed as a query of the table: each word a prefix, all of
 *  them needed, each quoted so nothing typed is taken for its syntax. */
export function matchOf(text: string): string | null {
  const words = text
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 16);
  if (words.length === 0) return null;
  return words.map((word) => `"${word}"*`).join(' AND ');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
