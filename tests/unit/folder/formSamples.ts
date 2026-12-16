// SPDX-License-Identifier: GPL-3.0-or-later
// Opening a sample Offlane folder as this version would: copied into a
// temporary folder first, so a kept sample is never touched, its key
// unlocked with the samples' password, and every file in `support` read by
// the folder's own readers. Also what a value must hold to fit the forms'
// description exactly. Shared by the tests of the forms' guard; not a test
// itself.
import { cp, mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { type Fields, isFields } from '../../../shared/folder/envelope';
import { CHAINS, readItem } from '../../../shared/folder/forms';
import { itemAt, KINDS, type Kind } from '../../../shared/folder/kinds';
import { SUPPORT, SUPPORT_FILES } from '../../../shared/folder/layout';
import {
  ONE_FILES,
  type OneFile,
  oneFilePath,
  readOneFile,
  sealedName,
} from '../../../shared/folder/oneFiles';
import { KEY_LOCK } from '../../../shared/folder/saving';
import {
  type ApiSchema,
  type Schema,
  validate,
} from '../../../scripts/api-schema';
import type { FormsDescription } from '../../../scripts/folder-forms';
import { SAMPLE_PASSWORD } from '../../../scripts/folder-sample';
import { unlockFolderKey } from '../../../src/folder/key';
import { filePath } from '../../../src/folder/saver';
import { folderOps } from '../../../src/folder/writer';

/** A copy of the Offlane folder at `from` (one holding `support`), in a
 *  temporary folder of its own: `base` is to be taken away after. */
export async function copyFolder(
  from: string,
): Promise<{ base: string; root: string }> {
  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-forms-')),
  );
  const root = path.join(base, 'Offlane');
  await cp(from, root, { recursive: true });
  return { base, root };
}

/** The folder's id, and its key, unlocked with the samples' password. */
export async function unlockSample(
  root: string,
): Promise<{ id: string; key: Buffer }> {
  const folder = JSON.parse(
    await readFile(path.join(root, SUPPORT, SUPPORT_FILES.folder), 'utf8'),
  ) as Fields;
  const unlocked = await unlockFolderKey(
    folder[KEY_LOCK],
    SAMPLE_PASSWORD,
    folder.id as string,
  );
  if (!unlocked.ok) throw new Error(`The sample's key: ${unlocked.problem}`);
  return { id: folder.id as string, key: unlocked.key };
}

/** Every file under `dir`, from `root`, with `/` between names. */
export async function filesUnder(root: string, dir = root): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    // A sample is never followed out of its folder: a link in one, even one
    // a change put there, is refused rather than read.
    if (entry.isSymbolicLink()) {
      throw new Error('A sample folder holds a link.');
    }
    if (entry.isDirectory()) found.push(...(await filesUnder(root, full)));
    else found.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return found.sort();
}

/** Every file under `dir` with its bytes, by its path from `dir`. */
export async function bytesUnder(dir: string): Promise<Map<string, string>> {
  const bytes = new Map<string, string>();
  for (const file of await filesUnder(dir)) {
    bytes.set(file, (await readFile(path.join(dir, file))).toString('base64'));
  }
  return bytes;
}

/** What one file in `support` is, from its place. */
export type Place =
  | { of: 'item'; kind: Kind; id: string; locked: boolean }
  | { of: 'part'; file: OneFile; locked: boolean }
  | { of: 'own'; name: 'version' | 'folder' | 'contents' }
  | { of: 'other' };

const OWN = {
  [`${SUPPORT}/${SUPPORT_FILES.version}`]: 'version',
  [`${SUPPORT}/${SUPPORT_FILES.folder}`]: 'folder',
  [`${SUPPORT}/${SUPPORT_FILES.contents}`]: 'contents',
} as const;

/** What the file at `relative`, from the Offlane folder, is. */
export function placeOf(relative: string): Place {
  if (Object.hasOwn(OWN, relative)) {
    return { of: 'own', name: OWN[relative as keyof typeof OWN] };
  }
  for (const file of Object.keys(ONE_FILES) as OneFile[]) {
    if (oneFilePath(file) === relative) {
      return { of: 'part', file, locked: ONE_FILES[file].locked };
    }
  }
  if (relative.startsWith(`${SUPPORT}/`)) {
    const item = itemAt(relative.slice(SUPPORT.length + 1));
    if (item && filePath(item.kind, item.id) === relative) {
      return { ...item, of: 'item', locked: KINDS[item.kind].locked };
    }
  }
  return { of: 'other' };
}

/** One file of a folder, as this version read it. */
export interface ReadFile {
  relative: string;
  place: Place;
  status: 'ok' | 'newer' | 'bad';
  /** The form's name in the description. */
  form?: string;
  /** The whole file as it was, parsed. */
  raw?: Fields;
  /** Its value as it was on the disk, and brought up to this version's
   *  form. */
  onDisk?: Fields;
  value?: Fields;
}

/** How a locked file in `place` is opened. */
export function sealingOf(place: Place, key: Buffer) {
  if (place.of === 'item') return { key, kind: place.kind, id: place.id };
  if (place.of === 'part') return { key, ...sealedName(place.file) };
  return undefined;
}

/** Every file in `support` of the folder at `root`, read as this version
 *  reads each, its locked files opened with `key`. */
export async function readFolder(
  root: string,
  key: Buffer,
): Promise<ReadFile[]> {
  const writer = folderOps(root);
  const out: ReadFile[] = [];
  for (const relative of await filesUnder(root, path.join(root, SUPPORT))) {
    const place = placeOf(relative);
    if (place.of === 'other') {
      out.push({ relative, place, status: 'ok' });
      continue;
    }
    const locked = place.of !== 'own' && place.locked;
    const loaded = await writer.load(
      relative,
      locked ? sealingOf(place, key) : undefined,
    );
    if (loaded.status !== 'ok') {
      out.push({
        relative,
        place,
        status: loaded.status === 'newer' ? 'newer' : 'bad',
      });
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(loaded.text);
    } catch {
      out.push({ relative, place, status: 'bad' });
      continue;
    }
    if (!isFields(raw)) {
      out.push({ relative, place, status: 'bad' });
      continue;
    }
    if (place.of === 'own') {
      out.push({
        relative,
        place,
        status: 'ok',
        form: place.name,
        raw,
        onDisk: raw,
        value: raw,
      });
      continue;
    }
    if (place.of === 'part') {
      const read = readOneFile(raw, place.file);
      out.push(
        read.status === 'ok'
          ? {
              relative,
              place,
              status: 'ok',
              form: place.file,
              raw,
              onDisk: read.read.onDisk,
              value: read.read.value,
            }
          : { relative, place, status: read.status, form: place.file, raw },
      );
      continue;
    }
    const read = readItem(
      raw,
      { kind: place.kind, id: place.id },
      CHAINS[place.kind],
    );
    out.push(
      read.status === 'ok'
        ? {
            relative,
            place,
            status: 'ok',
            form: place.kind,
            raw,
            onDisk: read.item.envelope.value,
            value: read.item.value,
          }
        : { relative, place, status: read.status, form: place.kind, raw },
    );
  }
  await writer.close();
  return out;
}

/** The description with every object closed to fields it doesn't name,
 *  so that a value holding a field the description lacks doesn't fit. */
export function strictly(description: FormsDescription): FormsDescription {
  const close = (schema: unknown): unknown => {
    if (Array.isArray(schema)) return schema.map(close);
    if (!isFields(schema)) return schema;
    const out = Object.fromEntries(
      Object.entries(schema).map(([key, value]) =>
        key === 'const' || key === 'enum' ? [key, value] : [key, close(value)],
      ),
    );
    if (out.type === 'object' && out.additionalProperties === undefined) {
      out.additionalProperties = false;
    }
    return out;
  };
  return close(description) as FormsDescription;
}

/** What is wrong with `value` as the form `name` is described. */
export function formMisfits(
  description: FormsDescription,
  name: string,
  value: unknown,
): string[] {
  const form = description.forms[name];
  if (!form) return [`${name}: no such form`];
  return validate(
    description as unknown as ApiSchema,
    form.schema as Schema,
    value,
    name,
  );
}

/** Whether `wider` holds everything `narrower` does, as it was: objects
 *  may have more fields, nothing else may differ. */
export function holdsAll(wider: unknown, narrower: unknown): boolean {
  if (Array.isArray(narrower)) {
    return (
      Array.isArray(wider) &&
      wider.length === narrower.length &&
      narrower.every((each, i) => holdsAll(wider[i], each))
    );
  }
  if (isFields(narrower)) {
    return (
      isFields(wider) &&
      Object.entries(narrower).every(
        ([key, each]) =>
          Object.hasOwn(wider, key) && holdsAll(wider[key], each),
      )
    );
  }
  return Object.is(wider, narrower);
}
