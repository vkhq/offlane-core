// SPDX-License-Identifier: GPL-3.0-or-later
// The parts of the Offlane folder that are one file each, at the top of
// `support`: settings that go everywhere, aliases and the like, learnt
// ranking, and this Mac's own settings. Each says, as an item's file does,
// the form it was written in, the oldest form a reader must know, and when
// it changed; it grows by the same rules (./forms.ts), and keys a later
// Offlane added are kept. Every file is read as untrusted. No Electron,
// Node or React imports.
import { type Fields, isFields, isForm, withinDepth } from './envelope';
import { type FormChain, mergeValue, upgrade } from './forms';
import { SUPPORT, SUPPORT_FILES } from './layout';

/** Each part that is one file, by the name it is known by in the code:
 *  its file's name, and whether it is locked with the folder's key. */
export const ONE_FILES = {
  settings: { name: SUPPORT_FILES.settings, locked: false },
  shortcuts: { name: SUPPORT_FILES.shortcuts, locked: false },
  learnt: { name: SUPPORT_FILES.learnt, locked: true },
  thisMac: { name: SUPPORT_FILES.thisMac, locked: false },
} as const satisfies Record<string, { name: string; locked: boolean }>;

export type OneFile = keyof typeof ONE_FILES;

export const isOneFile = (value: unknown): value is OneFile =>
  typeof value === 'string' && Object.hasOwn(ONE_FILES, value);

/** The id a one-file part has where an item's id is asked for: the whole
 *  file is its one item. */
export const WHOLE = 'whole';

/** What a locked one-file part is sealed as: tied to its own place, so it
 *  can't be swapped with an item's file or another part's. */
export const sealedName = (file: OneFile) => ({ kind: 'file', id: file });

/** Where a part's file is, from the Offlane folder. */
export const oneFilePath = (file: OneFile): string =>
  `${SUPPORT}/${ONE_FILES[file].name}`;

/** A part's forms, as an item kind's are. */
export type OneFileChain = Omit<FormChain, 'kind'> & { file: OneFile };

const FIRST = { current: 1, needs: 1, steps: {} } as const;

/** Each part's chain, as this Offlane knows it. A step added here is never
 *  deleted. */
export const FILE_CHAINS: Readonly<Record<OneFile, OneFileChain>> = {
  settings: { file: 'settings', ...FIRST },
  shortcuts: { file: 'shortcuts', ...FIRST },
  learnt: { file: 'learnt', ...FIRST },
  thisMac: { file: 'thisMac', ...FIRST },
};

/** The keys of a part's file this Offlane knows. */
const OWN_KEYS = new Set(['file', 'format', 'needs', 'changed', 'value']);

/** A part's file as it was read. */
export interface ReadOneFile {
  format: number;
  needs: number;
  changed: number;
  /** The value as it was on the disk. */
  onDisk: Fields;
  /** The value brought up to this Offlane's form, still to be checked by
   *  the part that owns it. */
  value: Fields;
  /** The file's keys beside these, kept as they were. */
  extra: Fields;
}

export type OneFileRead =
  | { status: 'ok'; read: ReadOneFile }
  | { status: 'newer'; needs: number }
  | { status: 'bad' };

/** A part's file read as untrusted. It must say it is the part its place
 *  names, so one can't be put in another's place. */
export function readOneFile(
  raw: unknown,
  file: OneFile,
  chain: OneFileChain = FILE_CHAINS[file],
): OneFileRead {
  if (!isFields(raw) || raw.file !== file || chain.file !== file) {
    return { status: 'bad' };
  }
  const { format, needs, changed, value } = raw;
  if (!isForm(format) || !isForm(needs) || needs > format) {
    return { status: 'bad' };
  }
  if (needs > chain.current) return { status: 'newer', needs };
  if (
    typeof changed !== 'number' ||
    !Number.isSafeInteger(changed) ||
    changed < 0 ||
    !isFields(value) ||
    !withinDepth(raw)
  ) {
    return { status: 'bad' };
  }
  let upgraded: Fields;
  try {
    upgraded = upgrade(value, format, chain);
  } catch {
    return { status: 'bad' };
  }
  return {
    status: 'ok',
    read: {
      format,
      needs,
      changed,
      onDisk: value,
      value: upgraded,
      extra: Object.fromEntries(
        Object.entries(raw).filter(([key]) => !OWN_KEYS.has(key)),
      ),
    },
  };
}

/**
 * The file to write for a part whose value is now `next.value`: a new one
 * where there was none, or the one read with only what changed changed, as
 * an item's is (see itemToWrite in ./forms.ts). Null where this Offlane
 * can't use the form it is in.
 */
export function oneFileToWrite(
  before: { read: ReadOneFile; understood: Readonly<Fields> } | null,
  next: { file: OneFile; value: Fields; changed: number },
  chain: OneFileChain = FILE_CHAINS[next.file],
): Fields | null {
  if (chain.file !== next.file) return null;
  if (!before) {
    return {
      file: next.file,
      format: chain.current,
      needs: chain.needs,
      changed: next.changed,
      value: next.value,
    };
  }
  const { read } = before;
  if (read.needs > chain.current) return null;
  return {
    file: next.file,
    format: Math.max(read.format, chain.current),
    needs: Math.max(read.needs, chain.needs),
    changed: next.changed,
    value: mergeValue(read.onDisk, before.understood, next.value),
    ...Object.fromEntries(
      Object.entries(read.extra).filter(([key]) => !OWN_KEYS.has(key)),
    ),
  };
}
