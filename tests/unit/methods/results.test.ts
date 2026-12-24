// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addResultMethods } from '../../../src/methods/results';
import {
  lookSaved,
  OLD_RUN_MS,
  recordAmong,
  SavedFiles,
  type SavedPrint,
  type SavedRecord,
} from '../../../src/storage/savedFiles';
import type { RunOwner } from '../../../src/tools/queue';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'result-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const appPrincipal: Principal = { kind: 'app' };
const context = (
  principal: Principal,
  page = 1,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app'
      ? localOwner(page)
      : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context(appPrincipal);
const withoutAll = new Set(
  [...scopesFor(appPrincipal)].filter((scope) => scope !== 'jobs.all'),
);
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  1,
  new Set(scopes),
);

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const file = (name: string) => {
  const made = path.join(dir, `${randomUUID()}-${name}`);
  writeFileSync(made, 'x');
  return made;
};

/** A run of two files page 1 started, and a finished download; the Trash
 *  deletes, and what is forgotten is noted. */
function made() {
  const outputs = [file('one.mp4'), file('two.mp4')];
  const downloaded = file('video.mp4');
  const runId = randomUUID();
  const downloadId = randomUUID();
  const run: RunOwner = { owner: localOwner(1), by: appPrincipal, held: true };
  const trashed: string[] = [];
  const forgotten: string[] = [];
  const registry = new Registry({ hidden: [dir] });
  const recordOf = (files: string[]): SavedRecord => ({
    files,
    prints: files.map(lookSaved),
    since: Date.now(),
  });
  const records = {
    tool: recordOf(outputs),
    download: recordOf([downloaded]),
  };
  addResultMethods(registry, {
    recordOf: (source) => records[source],
    saved: new SavedFiles(() => Object.values(records)),
    queue: {
      outputsOf: (id) => (id === runId ? outputs : []),
      ownerOf: (id) => (id === runId ? run : undefined),
    },
    downloadFile: (id) => (id === downloadId ? downloaded : undefined),
    trash: async (gone) => {
      trashed.push(gone);
      rmSync(gone);
    },
    forget: (source, id) => void forgotten.push(`${source} ${id}`),
  });
  return {
    registry,
    outputs,
    downloaded,
    runId,
    downloadId,
    trashed,
    forgotten,
  };
}

describe('results as methods', () => {
  test('the app gets a result’s files from our own records', async () => {
    const { registry, outputs, downloaded, runId, downloadId } = made();
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'tool',
          id: runId,
        }),
      ),
      outputs,
    );
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'tool',
          id: runId,
          index: 1,
        }),
      ),
      [outputs[1]],
    );
    assert.deepEqual(
      value(
        await registry.call('results.files', app, {
          source: 'download',
          id: downloadId,
        }),
      ),
      [downloaded],
    );
  });

  test('a file that has gone is said to have gone', async () => {
    const { registry, outputs, runId } = made();
    rmSync(outputs[0]);
    const gone = errorOf(
      await registry.call('results.files', app, { source: 'tool', id: runId }),
    );
    assert.equal(gone.message, 'The file is no longer where it was saved.');
    // Its other file is still there, on its own.
    value(
      await registry.call('results.files', app, {
        source: 'tool',
        id: runId,
        index: 1,
      }),
    );
  });

  test('moved to the Trash, it comes off its list once none is left', async () => {
    const {
      registry,
      outputs,
      runId,
      downloadId,
      downloaded,
      trashed,
      forgotten,
    } = made();
    value(
      await registry.call('results.trash', app, {
        source: 'tool',
        id: runId,
        index: 0,
      }),
    );
    assert.deepEqual(trashed, [outputs[0]]);
    assert.deepEqual(forgotten, []);
    value(
      await registry.call('results.trash', app, {
        source: 'tool',
        id: runId,
        index: 1,
      }),
    );
    assert.deepEqual(forgotten, [`tool ${runId}`]);
    value(
      await registry.call('results.trash', app, {
        source: 'download',
        id: downloadId,
      }),
    );
    assert.ok(!existsSync(downloaded));
    assert.deepEqual(forgotten, [`tool ${runId}`, `download ${downloadId}`]);
  });

  test('another page’s run is no result without jobs.all', async () => {
    const { registry, outputs, runId, trashed } = made();
    const other = context(appPrincipal, 2, withoutAll);
    for (const name of ['results.files', 'results.trash']) {
      const refused = errorOf(
        await registry.call(name, other, { source: 'tool', id: runId }),
      );
      assert.equal(
        refused.message,
        'The file is no longer where it was saved.',
      );
    }
    assert.deepEqual(trashed, []);
    assert.ok(outputs.every((output) => existsSync(output)));
    // The page that ran it may.
    value(
      await registry.call(
        'results.files',
        context(appPrincipal, 1, withoutAll),
        {
          source: 'tool',
          id: runId,
        },
      ),
    );
  });

  test('an AI app can neither find nor trash a result', async () => {
    const { registry, runId, downloadId, trashed } = made();
    for (const name of ['results.files', 'results.trash']) {
      for (const ref of [
        { source: 'tool', id: runId },
        { source: 'download', id: downloadId },
      ]) {
        assert.equal(
          errorOf(await registry.call(name, grant, ref)).code,
          errorCodes.forbidden,
        );
      }
    }
    assert.deepEqual(trashed, []);
  });

  test('a path or a bad reference is refused before anything is done', async () => {
    const { registry, trashed } = made();
    for (const ref of [
      { source: 'tool', id: '/etc/passwd' },
      { source: 'file', id: randomUUID() },
      { source: 'tool', id: randomUUID(), index: -1 },
      { source: 'tool', id: randomUUID(), index: 0.5 },
      '/etc/passwd',
      null,
    ]) {
      assert.equal(
        errorOf(await registry.call('results.trash', app, ref)).code,
        errorCodes.badParams,
        JSON.stringify(ref),
      );
    }
    assert.deepEqual(trashed, []);
  });
});

/** One result whose files are `names`, really saved in a folder of its own,
 *  and a Trash that is a folder too. */
function saved(
  names: string[],
  {
    record = {},
    others = () => [],
    look = lookSaved,
  }: {
    record?: Partial<SavedRecord>;
    others?: (files: string[]) => SavedRecord[];
    look?: (file: string) => SavedPrint | null;
  } = {},
) {
  const folder = mkdtempSync(path.join(dir, 'saved-'));
  const bin = path.join(folder, 'bin');
  mkdirSync(bin);
  const files = names.map((name) => path.join(folder, name));
  for (const one of files) writeFileSync(one, 'as saved');
  const own: SavedRecord = {
    files,
    prints: files.map(look),
    since: Date.now(),
    ...record,
  };
  const all = [own, ...others(files)];
  const id = randomUUID();
  const forgotten: string[] = [];
  const registry = new Registry({ hidden: [dir] });
  addResultMethods(registry, {
    queue: {
      outputsOf: () => files,
      ownerOf: () => ({ owner: localOwner(1), by: appPrincipal, held: true }),
    },
    downloadFile: () => files[0],
    recordOf: () => own,
    saved: new SavedFiles(() => all, look),
    trash: async (one) => renameSync(one, path.join(bin, path.basename(one))),
    forget: (_source, gone) => void forgotten.push(gone),
  });
  return {
    files,
    forgotten,
    id,
    inBin: (name: string) => existsSync(path.join(bin, name)),
    /** What is said, or true. */
    trash: async (more: { source?: string; index?: number } = {}) => {
      const outcome = await registry.call('results.trash', app, {
        source: 'tool',
        id,
        ...more,
      });
      return 'error' in outcome ? errorOf(outcome).message : value(outcome);
    },
  };
}

const CHANGED =
  'This file has changed since Offlane saved it, so it was left where it is.';
const UNKNOWN =
  'Offlane can’t tell whether this is the file it saved, so it was left where it is. You can move it to the Trash in Finder.';
const GONE = 'The file is no longer where it was saved.';

describe('Move to Trash takes only the file Offlane saved', () => {
  for (const source of ['tool', 'download']) {
    test(`untouched, it goes, and comes off its list: a ${source}`, async () => {
      const one = saved(['film.mp4']);
      assert.equal(await one.trash({ source }), true);
      assert.ok(one.inBin('film.mp4'));
      assert.deepEqual(one.forgotten, [one.id]);
    });

    test(`another file under its name stays, and doesn’t hold it on its list: a ${source}`, async () => {
      const one = saved(['film.mp4']);
      const [file] = one.files;
      // Kept aside, so the disk can't give its number to the next file.
      renameSync(file, `${file}.moved`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(file, 'the person’s own');
      assert.equal(await one.trash({ source }), CHANGED);
      assert.equal(readFileSync(file, 'utf8'), 'the person’s own');
      assert.deepEqual(one.forgotten, [one.id]);
    });
  }

  test('edited in place, it stays, on its list too', async () => {
    const one = saved(['film.mp4']);
    writeFileSync(one.files[0], 'edited by the person');
    assert.equal(await one.trash(), CHANGED);
    assert.equal(readFileSync(one.files[0], 'utf8'), 'edited by the person');
    assert.deepEqual(one.forgotten, []);
  });

  test('replaced by an editor’s save, it stays, on its list too', async () => {
    // On a Mac an editor that saves a new file in the old one's place gives
    // it the time the old one was made.
    const one = saved(['note.txt'], {
      look: (file) => {
        const now = lookSaved(file);
        return now && { ...now, born: 1_700_000_000_000 };
      },
    });
    const [file] = one.files;
    writeFileSync(`${file}.new`, 'saved again by an editor');
    renameSync(`${file}.new`, file);
    assert.equal(await one.trash(), CHANGED);
    assert.equal(readFileSync(file, 'utf8'), 'saved again by an editor');
    assert.deepEqual(one.forgotten, []);
  });

  test('one a disk gives another number stays, and isn’t said to have changed', async () => {
    let ino = 1;
    const one = saved(['film.mp4'], {
      look: (file) => {
        const now = lookSaved(file);
        return now && { ...now, ino };
      },
    });
    ino = 2;
    assert.equal(await one.trash(), UNKNOWN);
    assert.ok(existsSync(one.files[0]));
    assert.deepEqual(one.forgotten, []);
  });

  test('a link in its place stays', async () => {
    const one = saved(['film.mp4']);
    const [file] = one.files;
    renameSync(file, `${file}.moved`);
    symlinkSync(`${file}.moved`, file);
    assert.equal(await one.trash(), CHANGED);
    assert.ok(existsSync(file));
  });

  test('renamed away, it is said to be gone, and left', async () => {
    const one = saved(['film.mp4']);
    const [file] = one.files;
    renameSync(file, `${file}.mine`);
    assert.equal(await one.trash(), GONE);
    assert.ok(existsSync(`${file}.mine`));
    assert.deepEqual(one.forgotten, []);
  });

  test('of several, those that are Offlane’s go and the rest are counted', async () => {
    const one = saved(['a.png', 'b.png', 'c.png', 'd.png']);
    const [, b, c, d] = one.files;
    writeFileSync(b, 'edited');
    writeFileSync(c, 'edited as well');
    renameSync(d, `${d}.mine`);
    assert.equal(
      await one.trash(),
      '1 moved to the Trash. 2 changed since, so left as they are.',
    );
    assert.ok(one.inBin('a.png'));
    assert.ok(existsSync(b) && existsSync(c));
    assert.deepEqual(one.forgotten, []);
    // Asked again, those that went aren't held against the rest.
    assert.equal(await one.trash(), '2 changed since, so left as they are.');
    // One named by its place is weighed alone.
    assert.equal(await one.trash({ index: 1 }), CHANGED);
  });

  test('from an old record, only what fits it goes', async () => {
    const size = 'as saved'.length;
    const fitting = saved(['film.mp4'], {
      record: { prints: undefined, size },
    });
    assert.equal(await fitting.trash(), true);
    assert.ok(fitting.inBin('film.mp4'));

    for (const record of [
      // Another size than it saved, or none known.
      { prints: undefined, size: 3 },
      { prints: undefined },
      // Asked for long before the file was made.
      { prints: undefined, size, since: Date.now() - 2 * OLD_RUN_MS },
      // Noted, but it couldn't be told.
      { prints: [null] },
    ]) {
      const one = saved(['film.mp4'], { record });
      assert.equal(await one.trash(), UNKNOWN);
      assert.ok(existsSync(one.files[0]));
      assert.deepEqual(one.forgotten, []);
    }
  });

  test('a download that found an earlier one’s file goes by the earlier note', async () => {
    const one = saved(['film.mp4'], {
      record: { prints: [null] },
      others: (files) => [{ files, prints: files.map(lookSaved), since: 1 }],
    });
    assert.equal(await one.trash({ source: 'download' }), true);
    assert.ok(one.inBin('film.mp4'));
  });

  test('a later run’s file under its name isn’t this result’s', async () => {
    const one = saved(['film.mp4'], {
      record: {
        prints: [{ size: 1, mtimeMs: 1, ino: 1, file: true, born: 1 }],
      },
      others: (files) => [{ files, prints: files.map(lookSaved), since: 1 }],
    });
    assert.equal(await one.trash(), CHANGED);
    assert.ok(existsSync(one.files[0]));
    assert.deepEqual(one.forgotten, [one.id]);
  });
});

describe('what Offlane saved, by where it was saved', () => {
  const moved = async (records: SavedRecord[], file: string) => {
    const gone: string[] = [];
    const said = await new SavedFiles(() => records).moveOne(
      file,
      async (one) => void gone.push(one),
    );
    return { ...said, gone };
  };

  test('any run’s note of it counts; without one it stays', async () => {
    const one = file('row.mp4');
    const noted = { files: [one], prints: [lookSaved(one)], since: 1 };
    const stale = {
      files: [one],
      prints: [{ size: 1, mtimeMs: 1, ino: 1, file: true }],
      since: 2,
    };
    assert.deepEqual(await moved([noted, stale], one), {
      moved: 1,
      changed: 0,
      unknown: 0,
      gone: [one],
    });
    assert.deepEqual(await moved([stale], one), {
      moved: 0,
      changed: 1,
      unknown: 0,
      gone: [],
    });
    assert.deepEqual(await moved([{ files: [one], since: 1 }], one), {
      moved: 0,
      changed: 0,
      unknown: 1,
      gone: [],
    });
    rmSync(one);
    assert.deepEqual(await moved([noted], one), {
      moved: 0,
      changed: 0,
      unknown: 0,
      gone: [],
    });
  });

  test('a download’s record is found by its file and times', () => {
    const print = { size: 1, mtimeMs: 1, ino: 1, file: true };
    const record = { files: ['/a'], since: 1, until: 2 };
    const noted = { ...record, prints: [print] };
    const others = [
      { ...record, files: ['/b'] },
      { ...record, since: 3 },
      { ...record, until: 3 },
    ];
    const one = { file: '/a', since: 1, until: 2 };
    assert.equal(recordAmong(others, one), undefined);
    assert.equal(recordAmong([...others, record], one), record);
    assert.equal(
      recordAmong([{ ...record, prints: [null] }, noted], one),
      noted,
    );
  });
});
