// SPDX-License-Identifier: GPL-3.0-or-later
// What a face may ask of Disk Tidy: every method's name, params and result,
// typed in one place, for the view that draws its sections. Every method
// needs the `launcher` scope, which only Offlane's own app holds and no
// grant ever may: the answers name what is in the person's home folder.
// Things found are named by the ids a scan gave them, never by their
// paths. Types and names only: no Electron, Node or React.
import type {
  AppTidyMoved,
  AppTidyPage,
  AppTidyReport,
  AppTidySection,
} from './apps';
import type {
  DuplicateKind,
  DuplicatePage,
  DuplicatePlace,
  DuplicateReport,
} from './duplicates';
import type { TidyMoved, TidyPage, TidyReport, TidyRuleId } from './rules';

/** The last answer of each part, as it is after what was moved since;
 *  null for a part not scanned yet. */
export interface TidyReports {
  disk: TidyReport | null;
  duplicates: DuplicateReport | null;
  apps: AppTidyReport | null;
}

export interface TidyMethods {
  /** The last answer of each part, for a view opened again. */
  'tidy.reports': { params: undefined; result: TidyReports };
  /** Caches, logs, build output, backups, old downloads and the Trash.
   *  `downloadAge` is in days, one of those offered. */
  'tidy.scan': {
    params: { downloadAge?: number };
    result: TidyReport;
  };
  /** A page of what the last scan found, for one rule or for all. */
  'tidy.items': {
    params: { rule?: TidyRuleId; offset?: number; limit?: number };
    result: TidyPage;
  };
  /** Moves what the last scan found, by id, to the Trash. */
  'tidy.trash': { params: { ids: string[] }; result: TidyMoved };
  /** Empties the Trash, as Finder does. */
  'tidy.emptyTrash': { params: undefined; result: void };
  /** Copies and similar pictures in the places chosen. */
  'tidy.duplicates.scan': {
    params: {
      places?: DuplicatePlace[];
      smallest?: number;
      pictures?: boolean;
    };
    result: DuplicateReport;
  };
  /** A page of the last scan's groups, of one kind or both. */
  'tidy.duplicates.groups': {
    params: { kind?: DuplicateKind; offset?: number; limit?: number };
    result: DuplicatePage;
  };
  /** Moves the files named, by id, to the Trash; one of each group always
   *  stays. */
  'tidy.duplicates.trash': {
    params: { ids: string[] };
    result: TidyMoved;
  };
  /** Apps not opened for `months` (one of those offered), what removed
   *  apps left, and login items. */
  'tidy.apps.scan': { params: { months?: number }; result: AppTidyReport };
  /** A page of what the last scan found, for one section or for all. */
  'tidy.apps.items': {
    params: { section?: AppTidySection; offset?: number; limit?: number };
    result: AppTidyPage;
  };
  /** Moves what the last scan found, by id, to the Trash. */
  'tidy.apps.trash': { params: { ids: string[] }; result: AppTidyMoved };
}

export type TidyMethodName = keyof TidyMethods;

/** Every method, written once so the list can't miss one of the types. */
const methodSet: Record<TidyMethodName, true> = {
  'tidy.reports': true,
  'tidy.scan': true,
  'tidy.items': true,
  'tidy.trash': true,
  'tidy.emptyTrash': true,
  'tidy.duplicates.scan': true,
  'tidy.duplicates.groups': true,
  'tidy.duplicates.trash': true,
  'tidy.apps.scan': true,
  'tidy.apps.items': true,
  'tidy.apps.trash': true,
};

export const TIDY_METHODS = Object.keys(methodSet) as TidyMethodName[];
