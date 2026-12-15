// SPDX-License-Identifier: GPL-3.0-or-later
// This Mac's catalogue of the Offlane folder: for each kind, the count of
// changes its working copy had when it was last in step with the folder,
// and a digest of the items both sides held then. The folder's owner asks
// it, once both sides of a kind are listed, whether the kind can be passed
// by; the part that keeps the search lists in step (./inStep.ts) says when
// each kind was in step. The decisions are in shared/folder/inStep.ts.
//
// It is kept in the core's notes folder, never in the Offlane folder, and
// can be thrown away: without it every kind is compared, and it is made
// again. No Electron import.
import { createHash } from 'node:crypto';

import {
  type Catalogue,
  catalogueFile,
  type InStep,
  passesBy,
  readCatalogue,
} from '../../shared/folder/inStep';
import { isKind, type Kind } from '../../shared/folder/kinds';
import { readNote, removeNote, writeNote } from './noteFile';
import type { KindsInStep } from './saver';

/** The catalogue's file, in the notes folder. */
export const CATALOGUE_FILE = 'catalogue.json';
const MAX_CATALOGUE_BYTES = 64 * 1024;

/** A digest of a list of ids, whatever their order. */
export function digestOf(ids: Iterable<string>): string {
  const hash = createHash('sha256');
  for (const id of [...ids].sort()) hash.update(`${id}\n`);
  return hash.digest('hex');
}

/** One kind as its sides were listed for a comparison. */
interface Seen {
  folder: string;
}

export class FolderCatalogue implements KindsInStep {
  readonly #notes: string;
  readonly #log: (line: string) => void;
  #catalogue: Catalogue | null = null;
  /** Each kind's count of changes, as taken before the comparison. */
  #counts = new Map<Kind, number | null>();
  /** Whether every kind is compared, whatever the catalogue says. */
  #full = false;
  /** The kinds whose two sides were listed since `begin`. */
  readonly #seen = new Map<Kind, Seen>();

  constructor(notes: string, log: (line: string) => void = () => {}) {
    this.#notes = notes;
    this.#log = log;
  }

  /** Reads the catalogue from this Mac. One that is damaged is as none. */
  async load(): Promise<void> {
    const text = await readNote(
      this.#notes,
      CATALOGUE_FILE,
      MAX_CATALOGUE_BYTES,
    );
    let raw: unknown = null;
    if (text !== null) {
      try {
        raw = JSON.parse(text);
      } catch {
        this.#log('This Mac’s catalogue of the Offlane folder isn’t whole.');
      }
    }
    this.#catalogue = readCatalogue(raw, isKind);
  }

  /** A comparison is about to start, with each kind's count of changes
   *  as it is now; `full` compares every kind. */
  begin(counts: ReadonlyMap<Kind, number | null>, full: boolean): void {
    this.#counts = new Map(counts);
    this.#full = full;
    this.#seen.clear();
  }

  /** The comparison is over: what joins later is compared. */
  end(): void {
    this.#full = false;
    this.#counts.clear();
  }

  passBy(
    kind: Kind,
    folder: string,
    sides: { working: ReadonlySet<string>; support: readonly string[] },
  ): boolean {
    this.#seen.set(kind, { folder });
    if (this.#full) return false;
    const catalogue = this.#catalogue;
    if (!catalogue || catalogue.folder !== folder) return false;
    const recorded: InStep | undefined = Object.hasOwn(catalogue.kinds, kind)
      ? catalogue.kinds[kind]
      : undefined;
    return passesBy({
      recorded,
      count: this.#counts.get(kind) ?? null,
      working: digestOf(sides.working),
      support: digestOf(new Set(sides.support)),
    });
  }

  /** The kinds whose two sides were listed since `begin`, and the folder
   *  they were listed in. */
  seen(): ReadonlyMap<Kind, Seen> {
    return this.#seen;
  }

  /**
   * Writes the catalogue again: `inStep` holds each kind found in step
   * with folder `folder`. A kind left out is compared next time. Throws
   * when the note can't be written; it is only ever a shortcut, so the
   * caller logs it.
   */
  async record(
    folder: string,
    inStep: ReadonlyMap<Kind, { count: number; ids: Iterable<string> }>,
  ): Promise<void> {
    const kinds: Record<string, InStep> = {};
    for (const [kind, each] of inStep) {
      kinds[kind] = { count: each.count, ids: digestOf(each.ids) };
    }
    const catalogue = { folder, kinds };
    // Kept in memory only once it is on the disk, so the two never differ.
    await writeNote(
      this.#notes,
      CATALOGUE_FILE,
      JSON.stringify(catalogueFile(catalogue)),
    );
    this.#catalogue = catalogue;
  }

  /** Forgets the catalogue, here and on the disk. */
  async forget(): Promise<void> {
    this.#catalogue = null;
    await removeNote(this.#notes, CATALOGUE_FILE);
  }
}
