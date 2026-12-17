// SPDX-License-Identifier: GPL-3.0-or-later
// One Offlane folder in use: its one owner (./saver.ts), the part that keeps
// the search lists in step with it (./inStep.ts), this Mac's catalogue, and
// every part of Offlane that keeps things, joined to it. A session is made
// when a folder comes into use and ended when it is let go of or moved, as
// the owner is tied to one place; the next folder gets a session of its own.
//
// Parts join in the order given, which must be the order the in-step part
// asks for: kinds first, then scripts, then the parts that are one file.
// Each gives back what leaves the folder again, called as the session ends
// and before the owner's last save, so nothing goes on telling a folder that
// is no longer used. A part that fails to join ends the session there: a
// folder half joined would save some things and silently not others.
//
// No Electron import: the writer and everything else are passed in.
import type { ClashChoice } from '../../shared/folder/opening';
import type { KeySealer } from '../launcher/db';
import type { Clock } from '../launcher/scheduler';
import { FolderCatalogue } from './catalogue';
import { type CheckReport, FolderInStep } from './inStep';
import type { MacFolderKey } from './macKey';
import type { Migration } from './migrations';
import { FolderSaver, type FolderStatus } from './saver';
import type { FolderWriter } from './writer';

/** What a part is given as it joins the folder. */
export interface PartJoin {
  inStep: FolderInStep;
  saver: FolderSaver;
  /** The Offlane folder. */
  root: string;
  /** The folder's own id, which never changes when it is moved. */
  folderId: string;
}

/** One part of Offlane that keeps things, as it joins a folder: it gives
 *  back what leaves it again. */
export type FolderPart = (join: PartJoin) => () => void;

export interface FolderSessionDeps {
  root: string;
  /** The folder's own id, as checked before the session was made. */
  folderId: string;
  /** The core's notes folder on this Mac, never in the folder. */
  notes: string;
  writer: FolderWriter;
  macId: () => Promise<string>;
  /** This Mac's name as people see it, for the folder to keep. */
  macName?: () => Promise<string | null>;
  macKey: Pick<MacFolderKey, 'read'>;
  sealer: KeySealer;
  parts: readonly FolderPart[];
  /** This Offlane's version, as an update of the folder records. */
  writtenBy?: string;
  /** The migrations carried, and the support version they come to; for
   *  tests, which make up their own. */
  migrations?: readonly Migration[];
  supportVersion?: number;
  clock?: Clock;
  log?: (line: string) => void;
}

/** A folder in use, as the folder's service sees it. */
export interface FolderSession {
  readonly root: string;
  readonly folderId: string;
  status(): FolderStatus;
  onStatus(listener: (status: FolderStatus) => void): () => void;
  /** Makes the lists and compares the folder; never awaited on the way to
   *  showing the launcher. */
  start(): Promise<void>;
  /** Check Folder. */
  check(): Promise<CheckReport>;
  saveNow(): Promise<void>;
  /** The folder names another Mac, and the person said to use it here. */
  useHere(): Promise<void>;
  /** The folder was in use already, and the person chose how to take it
   *  in here: noted before it is compared. */
  beginOpening(choice: {
    clash: ClashChoice;
    setUpLike: boolean;
  }): Promise<void>;
  /** The folder's key came to this Mac, or went. */
  keyChanged(): Promise<void>;
  /** Try Again, for an update that failed or was put back. */
  updateAgain(): Promise<void>;
  /** Put Back, for the copy from before an update; gives whether it was. */
  putBack(): Promise<boolean>;
  folderFile(): ReturnType<FolderSaver['folderFile']>;
  setKeyLock(lock: Record<string, unknown>): Promise<void>;
  /** Every part leaves, then the owner saves what waits for at most
   *  `budget` ms and stops. Nothing is written after. */
  stop(budget?: number): Promise<void>;
}

/** Makes the session for one folder, with every part joined. */
export function openSession(deps: FolderSessionDeps): FolderSession {
  const log = (line: string) => {
    try {
      deps.log?.(line);
    } catch {
      // A log that fails is never the folder's problem.
    }
  };
  const catalogue = new FolderCatalogue(deps.notes, log);
  const saver = new FolderSaver({
    root: deps.root,
    folderId: deps.folderId,
    notes: deps.notes,
    writer: deps.writer,
    macId: deps.macId,
    ...(deps.macName && { macName: deps.macName }),
    macKey: deps.macKey,
    sealer: deps.sealer,
    inStep: catalogue,
    ...(deps.writtenBy !== undefined && { writtenBy: deps.writtenBy }),
    ...(deps.migrations && { migrations: deps.migrations }),
    ...(deps.supportVersion !== undefined && {
      supportVersion: deps.supportVersion,
    }),
    ...(deps.clock && { clock: deps.clock }),
    log,
  });
  const inStep = new FolderInStep({
    saver,
    catalogue,
    notes: deps.notes,
    log,
  });
  const leaves: (() => void)[] = [];
  const leaveAll = () => {
    // The last joined leaves first, as it may point at those before it.
    for (const leave of leaves.splice(0).reverse()) {
      try {
        leave();
      } catch {
        log('A part couldn’t leave the Offlane folder.');
      }
    }
  };
  const join: PartJoin = {
    inStep,
    saver,
    root: deps.root,
    folderId: deps.folderId,
  };
  try {
    for (const part of deps.parts) leaves.push(part(join));
  } catch (error) {
    leaveAll();
    deps.writer.close().catch(() => {});
    throw error;
  }
  let stopped: Promise<void> | null = null;
  return {
    root: deps.root,
    folderId: deps.folderId,
    status: () => saver.status(),
    onStatus: (listener) => saver.onStatus(listener),
    start: () => inStep.start(),
    check: () => inStep.check(),
    saveNow: () => saver.saveNow(),
    useHere: () => saver.useHere(),
    beginOpening: (choice) => saver.beginOpening(choice),
    keyChanged: () => saver.keyChanged(),
    updateAgain: () => saver.updateAgain(),
    putBack: () => saver.putBack(),
    folderFile: () => saver.folderFile(),
    setKeyLock: (lock) => saver.setKeyLock(deps.folderId, lock),
    stop: (budget) => {
      stopped ??= (async () => {
        leaveAll();
        await inStep.stop(budget);
      })();
      return stopped;
    },
  };
}
