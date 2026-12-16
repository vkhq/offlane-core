// SPDX-License-Identifier: GPL-3.0-or-later
// An older Offlane opening a folder a newer one made: it must use what it
// knows, and leave every byte of the rest. This version plays the older
// one. The folder is the newest kept sample with made-up later additions
// (fields, a form, a kind, a file and a support version it doesn't know),
// or, where OFFLANE_NEWER_FOLDER names one, the folder a newer version
// made: the checks run this file from the last release against the sample
// of the version being checked. Either is opened from a copy in a
// temporary folder, by the folder's real owner.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { type Fields, isFields } from '../../../shared/folder/envelope';
import type { Kind } from '../../../shared/folder/kinds';
import { SUPPORT } from '../../../shared/folder/layout';
import type { OneFile } from '../../../shared/folder/oneFiles';
import { QUIT_SAVE_MS } from '../../../shared/folder/saving';
import {
  decideVersion,
  readVersionFile,
  SUPPORT_NEEDS,
  SUPPORT_VERSION,
} from '../../../shared/folder/version';
import {
  describeForms,
  type FormsDescription,
  keptForms,
  SAMPLE_DIR,
} from '../../../scripts/folder-forms';
import { SAMPLE_MAC } from '../../../scripts/folder-sample';
import type { Schema } from '../../../scripts/api-schema';
import {
  type FolderKind,
  type FolderOneFile,
  FolderSaver,
  type WorkingItem,
} from '../../../src/folder/saver';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import {
  bytesUnder,
  copyFolder,
  readFolder,
  type ReadFile,
  sealingOf,
  unlockSample,
} from './formSamples';

const root = path.resolve(__dirname, '..', '..', '..');
const given = process.env.OFFLANE_NEWER_FOLDER;

const made: string[] = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2027, 0, 5, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
  advance(ms: number) {
    this.at += ms;
    for (const timer of Array.from(this.timers)) {
      if (timer.due > this.at) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

/** A file as the folder's owner writes it. */
const textOf = (fields: Fields, locked: boolean) =>
  locked ? JSON.stringify(fields) : `${JSON.stringify(fields, null, 2)}\n`;

/** The items given a form this version can't use: left whole. */
const UNUSABLE = new Set([
  'support/quicklinks/ql-movies.json',
  'support/snippets/sn/sn-plain.locked',
]);

/**
 * The folder at `copy` as a later Offlane might leave it: every item and
 * part in a later form, with a field and a key beside its envelope this
 * version doesn't know; two in a form it can't use; a kind and a file it
 * has never heard of; and a later support version it may still write.
 */
async function makeLater(copy: string, key: Buffer): Promise<void> {
  const writer = folderOps(copy);
  for (const file of await readFolder(copy, key)) {
    if (file.status !== 'ok' || !file.raw) continue;
    if (file.place.of === 'item' || file.place.of === 'part') {
      const raw = file.raw;
      const format = (raw.format as number) + 1;
      const needs = UNUSABLE.has(file.relative)
        ? format
        : (raw.needs as number);
      const later: Fields = {
        ...raw,
        format,
        needs,
        value: { ...(raw.value as Fields), later: { note: 'kept' } },
        laterKey: 1,
      };
      const sealing = file.place.locked
        ? sealingOf(file.place, key)
        : undefined;
      await writer.save(
        file.relative,
        textOf(later, file.place.locked),
        sealing && { ...sealing, format, needs },
      );
    }
  }
  await writer.close();
  const support = path.join(copy, SUPPORT);
  await mkdir(path.join(support, 'gadgets'), { recursive: true });
  await writeFile(
    path.join(support, 'gadgets', 'ab12cd.json'),
    '{ "kind": "gadget" }\n',
  );
  await writeFile(path.join(support, 'later.json'), '{ "later": true }\n');
  const version = path.join(support, 'version.json');
  const was = JSON.parse(await readFile(version, 'utf8')) as Fields;
  await writeFile(
    version,
    `${JSON.stringify(
      {
        ...was,
        version: SUPPORT_VERSION + 1,
        needs: SUPPORT_NEEDS,
        writtenBy: '99.0.0',
        laterKey: 1,
      },
      null,
      2,
    )}\n`,
  );
  const contents = path.join(support, 'contents.json');
  const counts = JSON.parse(await readFile(contents, 'utf8')) as Fields;
  await writeFile(
    contents,
    `${JSON.stringify(
      {
        ...counts,
        parts: { ...(counts.parts as Fields), gadgets: 1 },
        laterKey: 1,
      },
      null,
      2,
    )}\n`,
  );
}

/** The fields this version knows of a form: what its description names at
 *  the top of the value. Null where any field is known. */
function knownFields(
  description: FormsDescription,
  form: string,
): Set<string> | null {
  const names = new Set<string>();
  const walk = (schema: Schema | undefined, depth: number): boolean => {
    if (!schema || depth > 16) return false;
    if (schema.$ref) {
      return walk(
        description.$defs[schema.$ref.replace(/^#\/\$defs\//, '')],
        depth + 1,
      );
    }
    if (schema.anyOf) {
      return schema.anyOf.some((each) => walk(each, depth + 1));
    }
    if (schema.additionalProperties !== undefined) return true;
    for (const name of Object.keys(schema.properties ?? {})) names.add(name);
    return false;
  };
  return walk(description.forms[form]?.schema, 0) ? null : names;
}

/** What this version makes of a value: only the fields it knows. */
function understood(
  description: FormsDescription,
  form: string,
  value: Fields,
): Fields {
  const known = knownFields(description, form);
  if (!known) return structuredClone(value);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => known.has(name))
      .map(([name, each]) => [name, structuredClone(each)]),
  );
}

/** A kind whose working copy is what was read from the folder, as this
 *  version understood it. */
class ReadKind implements FolderKind {
  readonly items = new Map<string, WorkingItem>();
  constructor(
    readonly kind: Kind,
    private readonly description: FormsDescription,
  ) {}
  async list() {
    return [...this.items.keys()];
  }
  async read(id: string) {
    return this.items.get(id) ?? null;
  }
  check(_id: string, value: Readonly<Fields>): Fields | null {
    return understood(this.description, this.kind, value as Fields);
  }
  async takeIn(id: string, value: Fields, changed: number) {
    this.items.set(id, { value, changed });
  }
}

class ReadPart implements FolderOneFile {
  item: WorkingItem | null = null;
  constructor(
    readonly file: OneFile,
    private readonly description: FormsDescription,
  ) {}
  async read() {
    return this.item;
  }
  check(value: Readonly<Fields>): Fields | null {
    return understood(this.description, this.file, value as Fields);
  }
  async takeIn(value: Fields, changed: number) {
    this.item = { value, changed };
  }
}

/** Opens the folder at `copy` with the folder's real owner, its working
 *  copy what was read there, and lets `change` make changes in it first. */
async function openWithOwner(
  copy: string,
  key: Buffer,
  folderId: string,
  files: ReadFile[],
  change: (kinds: Map<Kind, ReadKind>) => Kind | null = () => null,
): Promise<FolderSaver> {
  const description = describeForms(root);
  const kinds = new Map<Kind, ReadKind>();
  const parts = new Map<OneFile, ReadPart>();
  for (const file of files) {
    if (file.status !== 'ok' || !file.value || !file.raw) continue;
    const changed = file.raw.changed as number;
    if (file.place.of === 'item') {
      const { kind, id } = file.place;
      const part = kinds.get(kind) ?? new ReadKind(kind, description);
      kinds.set(kind, part);
      part.items.set(id, {
        value: understood(description, kind, file.value),
        changed,
      });
    }
    if (file.place.of === 'part') {
      const part = new ReadPart(file.place.file, description);
      part.item = {
        value: understood(description, file.place.file, file.value),
        changed,
      };
      parts.set(file.place.file, part);
    }
  }
  const clock = new FakeClock();
  const saver = new FolderSaver({
    root: copy,
    notes: path.join(path.dirname(copy), 'notes'),
    writer: folderOps(copy),
    macId: async () => SAMPLE_MAC,
    macKey: { read: async (id) => (id === folderId ? key : null) },
    sealer,
    clock,
    log: () => {},
  });
  for (const part of kinds.values()) saver.join(part);
  for (const part of parts.values()) saver.join(part);
  await saver.start();
  const kind = change(kinds);
  if (kind) {
    for (const id of kinds.get(kind)!.items.keys()) saver.changed(kind, id);
  }
  clock.advance(16 * 60_000);
  await saver.idle();
  await saver.saveNow();
  const stopping = saver.stop();
  clock.advance(QUIT_SAVE_MS);
  await stopping;
  return saver;
}

/** The folder to open: the one given, or the newest kept sample. */
function folderToOpen(): string {
  if (given) return path.resolve(given);
  const newest = keptForms(root).at(-1);
  assert.ok(newest, 'a sample is kept');
  return path.join(newest.dir, SAMPLE_DIR);
}

describe(
  'an older Offlane opening a newer folder',
  { timeout: 120_000 },
  () => {
    /** A copy of the folder to open, later where none was given. */
    async function newer() {
      const { base, root: copy } = await copyFolder(folderToOpen());
      made.push(base);
      const { id, key } = await unlockSample(copy);
      if (!given) await makeLater(copy, key);
      return { copy, id, key };
    }

    test('uses what it knows, and leaves every byte as it was', async () => {
      const { copy, id, key } = await newer();
      const before = await bytesUnder(copy);
      const version = readVersionFile(
        JSON.parse(
          await readFile(path.join(copy, SUPPORT, 'version.json'), 'utf8'),
        ),
      );
      assert.ok(version, 'its version file reads');
      const decision = decideVersion(version);
      assert.notEqual(decision.action, 'work-out');
      assert.notEqual(decision.action, 'migrate');

      const files = await readFolder(copy, key);
      for (const file of files) {
        assert.notEqual(file.status, 'bad', file.relative);
        if (!given && file.place.of !== 'other' && file.place.of !== 'own') {
          assert.equal(
            file.status,
            UNUSABLE.has(file.relative) ? 'newer' : 'ok',
            file.relative,
          );
        }
      }
      const saver = await openWithOwner(copy, key, id, files);
      const status = saver.status();
      if (decision.action === 'newer') {
        assert.equal(status.state, 'newer');
      } else {
        assert.equal(status.state, 'ready');
        assert.equal(status.damaged, 0);
        if (!given) assert.equal(status.newer, UNUSABLE.size);
      }
      assert.deepEqual(await bytesUnder(copy), before);
    });

    test('a change it makes keeps what a newer one added', async (t) => {
      if (given) {
        t.skip('the folder given has nothing added to look for');
        return;
      }
      const { copy, id, key } = await newer();
      const files = await readFolder(copy, key);
      const before = await bytesUnder(copy);
      await openWithOwner(copy, key, id, files, (kinds) => {
        const snippets = kinds.get('snippet')!;
        for (const item of snippets.items.values()) {
          item.value = { ...item.value, name: 'Renamed' };
          item.changed += 1;
        }
        return 'snippet';
      });
      const after = await readFolder(copy, key);
      const address = after.find(
        (file) => file.relative === 'support/snippets/sn/sn-address.locked',
      );
      assert.ok(address?.raw && isFields(address.raw.value));
      assert.equal(address.raw.value.name, 'Renamed');
      assert.deepEqual(address.raw.value.later, { note: 'kept' });
      assert.equal(address.raw.laterKey, 1);
      assert.equal(address.raw.format, 2);
      // The file it can't use, and everything else, is as it was.
      const now = await bytesUnder(copy);
      for (const [file, bytes] of before) {
        if (file === 'support/snippets/sn/sn-address.locked') continue;
        if (file === 'support/contents.json') continue;
        assert.equal(now.get(file), bytes, file);
      }
    });
  },
);
