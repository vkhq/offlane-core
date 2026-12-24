// SPDX-License-Identifier: GPL-3.0-or-later
// What recipes save is known as what tools save is: no folder rule takes it,
// left alone, edited, dated or renamed, and Settings › Storage counts it. On
// real files, with the tools' own queue, the recipe runner and the folder
// rules as the core puts them together, and only the rules' clock moved by
// hand.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  connectionOf,
  LOCAL_CONNECTION,
  localOwner,
} from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';
import type { Recipe } from '../../../shared/recipes/types';
import type { FolderRule } from '../../../shared/rules/types';
import type { StorageReport } from '../../../shared/storage';
import type { CallContext } from '../../../src/api/method';
import { composeCore } from '../../../src/compose';
import type { CoreElectron } from '../../../src/electron/types';
import { RecipeRunner } from '../../../src/recipes/runner';
import { emptyState, type RulesState } from '../../../src/rules/file';
import { FolderRules } from '../../../src/rules/watcher';
import { lookSaved, SavedFiles } from '../../../src/storage/savedFiles';
import {
  KEPT_RESULTS,
  type ToolHandler,
  ToolQueue,
} from '../../../src/tools/queue';
import { realTools } from './tools';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'recipe-saved-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

/** Long enough for a file made next to have a time of its own. */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 30));

async function until(ready: () => unknown, what: string): Promise<void> {
  for (let tries = 0; tries < 1_000; tries += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`${what} never came`);
}

/** A tool that writes one file for each it is given. */
const adds = (suffix: string): ToolHandler => ({
  options: {},
  run: async ({ input, outputPath }) =>
    writeFileSync(
      outputPath(suffix, 'mov'),
      `${suffix} ${readFileSync(input, 'utf8')}`,
    ),
});

const queueAt = (file: string, out: string) =>
  new ToolQueue({
    handlers: new Map([
      ['mute-video', adds('-muted')],
      ['compress-video', adds('-small')],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => out,
    file,
  });

const recipeOf = (
  id: string,
  toolId: string,
  save: Recipe['end']['save'],
): Recipe => ({
  v: 1,
  id: id.repeat(32),
  name: 'Clips',
  accepts: ['video'],
  steps: [{ toolId, values: {} }],
  end: { save },
});

/** A folder with a rule on it, `original` as it says, and a recipe that
 *  saves in that folder and that no rule runs. */
async function setUp(original: 'keep' | 'move', kept?: RulesState) {
  const home = folder();
  const at = (name: string) => path.join(home, name);
  const watched = at('Watched');
  const out = at('Out');
  const done = at('Done');
  const inbox = at('Inbox');
  for (const dir of [watched, out, done, inbox]) mkdirSync(dir);
  const file = at('jobs.json');
  const byHand = recipeOf('a', 'mute-video', { folder: watched });
  const ofRule = recipeOf('b', 'compress-video', { folder: out });
  // Saves wherever Settings says, for a rule whose results come to land in
  // a watched folder.
  const anywhere = recipeOf('c', 'mute-video', 'settings');
  const recipes = new Map(
    [byHand, ofRule, anywhere].map((one) => [one.id, one]),
  );
  const saveTo = { dir: out };
  let now = Date.now() + 86_400_000;
  /** When files were made, by name, where the disk is to say otherwise. */
  const born = new Map<string, number>();
  const state = { rules: kept ?? emptyState() };

  /** The core's parts, as they are each time it starts. */
  const start = () => {
    const queue = queueAt(file, out);
    const saved = new SavedFiles(() => queue.savedRecords());
    const runner = new RecipeRunner({
      queue,
      tools: realTools,
      workDir: at('work'),
      saveDir: () => saveTo.dir,
      noteSaved: (one, since) => queue.noteSaved(one, since),
    });
    const rules = new FolderRules({
      file: {
        read: async () => structuredClone(state.rules),
        write: async (next) => {
          state.rules = structuredClone(next);
        },
      },
      recipes: { runnable: async (id) => recipes.get(id)! },
      runs: runner,
      tools: realTools,
      home,
      saveDir: () => saveTo.dir,
      watch: () => () => {},
      madeElsewhere: () => saved.known(),
      statFile: async (one) => {
        const info = await lstat(one);
        const birthtimeMs = born.get(path.basename(one)) ?? info.birthtimeMs;
        return Object.assign(info, { birthtimeMs });
      },
      now: () => now,
      timer: () => () => {},
    });
    return { queue, saved, runner, rules };
  };
  const core = { ...start() };
  await core.rules.start();
  const rule = async (more: Partial<FolderRule> = {}) => {
    const said = await core.rules.save({
      v: 1,
      on: true,
      folder: watched,
      match: { kinds: ['video'] },
      recipeId: ofRule.id,
      original: original === 'keep' ? 'keep' : { moveTo: done },
      ...more,
    });
    assert.ok(said.ok, JSON.stringify(said));
    await core.rules.idle();
    return said.rule;
  };
  await rule();

  /** Time enough for the rule to take what it would, and for what it runs
   *  to end. */
  const look = async () => {
    for (let times = 0; times < 3; times += 1) {
      core.rules.lookAgain();
      await core.rules.idle();
      now += 6_000;
    }
    await until(
      () => core.runner.list().every(({ endedAt }) => endedAt !== undefined),
      'the end of the runs',
    );
    await core.rules.idle();
  };
  /** The names of the files rules have run on. */
  const taken = async () =>
    (await core.rules.log()).actions
      .map((action) => path.basename(action.file))
      .toSorted();
  /** Runs a recipe on a new file, and gives the file it saved. */
  const run = async (recipe = byHand, name = 'pond.mov') => {
    const input = path.join(inbox, name);
    writeFileSync(input, 'video');
    const id = core.runner.start(recipe, { paths: [input] });
    await core.runner.ended(id);
    // The rules note it by itself as it is now, before it is changed: else
    // they would note the file as the test had left it.
    await core.rules.idle();
    const [result] = core.runner.get(id)!.results;
    assert.ok(existsSync(result));
    return result;
  };
  /** Saves over a file as an editor on macOS does: a new file is put in its
   *  place, which keeps when the first was made. */
  const edit = async (one: string, body = 'edited') => {
    const name = path.basename(one);
    const first = born.get(name) ?? (await lstat(one)).birthtimeMs;
    await aMoment();
    writeFileSync(`${one}.new`, body);
    renameSync(`${one}.new`, one);
    born.set(name, first);
  };
  /** The file is deleted, and the person's own put under its name. */
  const replace = async (one: string) => {
    rmSync(one);
    born.delete(path.basename(one));
    await aMoment();
    writeFileSync(one, 'their own video');
  };
  /** The core stops, and starts again with what it kept. */
  const restart = async (change: () => void = () => {}) => {
    await core.rules.stop();
    await core.queue.stopAll();
    change();
    Object.assign(core, start());
    await core.rules.start();
    await core.rules.idle();
  };
  return {
    core,
    born,
    file,
    watched,
    out,
    done,
    inbox,
    saveTo,
    anywhere,
    byHand,
    rule,
    look,
    taken,
    run,
    edit,
    replace,
    restart,
  };
}

for (const original of ['keep', 'move'] as const) {
  const which = original === 'keep' ? 'keeps' : 'moves';
  describe(`a rule that ${which} its originals`, () => {
    test('never takes what a recipe run by hand saved, left alone or edited', async () => {
      const t = await setUp(original);
      const result = await t.run();
      await t.look();
      // Twice, as an editor saves more than once, with a look between.
      for (const body of ['edited', 'edited again']) {
        await t.edit(result, body);
        await t.look();
      }
      // And with the core stopped as it is edited.
      await t.restart();
      await t.edit(result, 'edited later');
      await t.look();
      assert.deepEqual(await t.taken(), []);
      assert.equal(readFileSync(result, 'utf8'), 'edited later');
      assert.deepEqual(readdirSync(t.done), []);
    });

    test('nor one edited before the rule first looked, or the core started again', async () => {
      const t = await setUp(original);
      const result = await t.run();
      await t.restart();
      await t.edit(result);
      await t.look();
      assert.deepEqual(await t.taken(), []);
      assert.ok(existsSync(result));
    });

    test('nor one given another date, or renamed where it is', async () => {
      const t = await setUp(original);
      const result = await t.run();
      const older = new Date('2025-01-01T01:01:00');
      utimesSync(result, older, older);
      // macOS then says it was made at that time too.
      t.born.set(path.basename(result), older.getTime());
      await t.look();
      const renamed = path.join(t.watched, 'Renamed.mov');
      renameSync(result, renamed);
      t.born.set(path.basename(renamed), older.getTime());
      await t.look();
      assert.deepEqual(await t.taken(), []);
      assert.ok(existsSync(renamed));
    });

    test('nor what another rule’s recipe saved there', async () => {
      const t = await setUp(original);
      await t.rule({ folder: t.inbox, recipeId: t.anywhere.id });
      // As if Settings changed since: its results now land in the folder
      // the first rule watches.
      t.saveTo.dir = t.watched;
      writeFileSync(path.join(t.inbox, 'lake.mov'), 'video');
      await t.look();
      assert.deepEqual(await t.taken(), ['lake.mov']);
      const result = path.join(t.watched, 'lake-muted.mov');
      assert.ok(existsSync(result));
      await t.edit(result);
      await t.look();
      assert.deepEqual(await t.taken(), ['lake.mov']);
      assert.ok(existsSync(result));
    });

    test('takes a person’s own file put under a result’s name', async () => {
      for (const stopped of [false, true]) {
        const t = await setUp(original);
        const result = await t.run();
        await t.look();
        if (stopped) await t.restart();
        await t.replace(result);
        await t.look();
        assert.deepEqual(await t.taken(), ['pond-muted.mov']);
        assert.equal(existsSync(result), original === 'keep');
        assert.deepEqual(
          readdirSync(t.done),
          original === 'keep' ? [] : ['pond-muted.mov'],
        );
      }
    });

    test('knows a result saved before results were noted only by itself', async () => {
      const t = await setUp(original);
      const result = await t.run();
      await t.look();
      await t.core.rules.flush();
      // The runs as an older Offlane kept them.
      await t.restart(() => writeFileSync(t.file, '[]'));
      await t.look();
      assert.deepEqual(await t.taken(), []);
      // Nothing says the file is Offlane's but its own number, so it isn't
      // counted, nor moved to the Trash.
      assert.deepEqual(t.core.saved.untouched(), []);
      assert.ok(existsSync(result));
      // Replaced by an editor, there is nothing left to tell it by.
      await t.edit(result);
      await t.look();
      assert.deepEqual(await t.taken(), ['pond-muted.mov']);
    });
  });
}

describe('the list what recipes saved is kept in', () => {
  /** A queue that keeps its runs, and files as recipes would save them. */
  const listed = () => {
    const out = folder();
    const file = path.join(out, 'kept', 'jobs.json');
    const save = (queue: ToolQueue, name: string) => {
      const one = path.join(out, name);
      writeFileSync(one, name);
      queue.noteSaved(one, Date.now());
      return one;
    };
    return { out, file, save, queue: queueAt(file, out) };
  };
  const untouched = (queue: ToolQueue) =>
    new SavedFiles(() => queue.savedRecords()).untouched();

  test('holds each file as it is saved, before its run has ended', async () => {
    const { queue, out, file } = listed();
    const work = folder();
    let placed = 0;
    const known: string[][] = [];
    const runner = new RecipeRunner({
      queue,
      tools: realTools,
      workDir: work,
      saveDir: () => out,
      place: async (from, to) => {
        known.push(untouched(queue));
        placed += 1;
        // The second can't be saved: the first is Offlane's all the same.
        if (placed === 2) throw new Error('No');
        renameSync(from, to);
      },
      noteSaved: (one, since) => queue.noteSaved(one, since),
    });
    const inbox = folder();
    const paths = ['a.mov', 'b.mov'].map((name) => path.join(inbox, name));
    for (const one of paths) writeFileSync(one, 'video');
    const id = runner.start(recipeOf('a', 'mute-video', 'settings'), { paths });
    await runner.ended(id);
    const { results } = runner.get(id)!;
    assert.equal(results.length, 1);
    assert.deepEqual(known[1], results);
    assert.deepEqual(untouched(queue), results);
    // Its steps' jobs aren't listed as tools' runs, nor ever written.
    await aMoment();
    assert.deepEqual(queue.list(), []);
    assert.ok(!existsSync(file));
    await queue.stopAll();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1);
  });

  test('is written as the core stops, and for what is saved after', async () => {
    const { queue, file, save, out } = listed();
    const one = save(queue, 'one.mov');
    await queue.stopAll();
    assert.deepEqual(untouched(queueAt(file, out)), [one]);
    const two = save(queue, 'two.mov');
    assert.deepEqual(untouched(queueAt(file, out)), [one, two]);
  });

  test('lets go of files that have gone, not of a disk that has', async () => {
    const { queue, file, save, out } = listed();
    const disk = path.join(out, 'Disk');
    mkdirSync(disk);
    const away = save(queue, 'Disk/away.mov');
    const gone = save(queue, 'gone.mov');
    await queue.stopAll();
    rmSync(gone);
    renameSync(disk, `${disk}-off`);
    const next = queueAt(file, out);
    // Off the disk too, once this is the one core.
    assert.ok(readFileSync(file, 'utf8').includes('gone.mov'));
    next.clearLeftovers();
    assert.ok(!readFileSync(file, 'utf8').includes('gone.mov'));
    assert.deepEqual(
      next.savedRecords().flatMap(({ files }) => files),
      [away],
    );
    assert.deepEqual(untouched(next), []);
    renameSync(`${disk}-off`, disk);
    assert.deepEqual(untouched(next), [away]);
  });

  test('passes over what doesn’t read back, never guessing', async () => {
    const { queue, file, save, out } = listed();
    save(queue, 'one.mov');
    await queue.stopAll();
    const [kept] = JSON.parse(readFileSync(file, 'utf8'));
    for (const bad of [
      { ...kept, print: null },
      { ...kept, print: { ...kept.print, ino: '1' } },
      { ...kept, print: { ...kept.print, file: false } },
      { ...kept, saved: 'one.mov' },
      { ...kept, saved: `${kept.saved}\0` },
      { ...kept, since: null },
      null,
      7,
    ]) {
      writeFileSync(file, JSON.stringify([bad]));
      assert.deepEqual(queueAt(file, out).savedRecords(), []);
    }
  });

  test('is emptied with the tools’ results, and the files stay', async () => {
    const { queue, file, save, out } = listed();
    const one = save(queue, 'one.mov');
    queue.clearFinished();
    assert.deepEqual(queue.savedRecords(), []);
    assert.deepEqual(readFileSync(file, 'utf8'), '[]');
    assert.deepEqual(queueAt(file, out).savedRecords(), []);
    assert.ok(existsSync(one));
  });

  test('many small results push out only the oldest of their own', async () => {
    const { queue, file, save, out } = listed();
    const input = path.join(folder(), 'pond.mov');
    writeFileSync(input, 'video');
    const [job] = queue.run('mute-video', {
      files: [input],
      links: [],
      values: {},
    });
    await until(() => queue.outputsOf(job.id).length > 0, 'the tool’s result');
    const [tools] = queue.outputsOf(job.id);
    const names = Array.from({ length: KEPT_RESULTS + 2 }, (_, at) =>
      save(queue, `${at}.mov`),
    );
    await queue.stopAll();
    for (const each of [queue, queueAt(file, out)]) {
      // The tool's run is still listed, and its result still known.
      assert.deepEqual(
        each.list().map(({ id }) => id),
        [job.id],
      );
      const saved = new SavedFiles(() => each.savedRecords());
      const known = saved.known();
      assert.ok(known(tools, lookSaved(tools)!));
      assert.deepEqual(saved.untouched(), [tools, ...names.slice(2)]);
      // One pushed out isn't guessed at.
      assert.ok(!known(names[1], lookSaved(names[1])!));
      assert.ok(known(names[2], lookSaved(names[2])!));
    }
  });
});

test('a rule still leaves an untouched result pushed out of the list', async () => {
  const t = await setUp('move');
  const result = await t.run();
  await t.core.rules.idle();
  await t.core.rules.flush();
  const later = folder();
  for (let at = 0; at < KEPT_RESULTS; at += 1) {
    const one = path.join(later, `${at}.mov`);
    writeFileSync(one, '');
    t.core.queue.noteSaved(one, Date.now());
  }
  assert.ok(!t.core.saved.known()(result, lookSaved(result)!));
  await t.look();
  assert.deepEqual(await t.taken(), []);
  assert.ok(existsSync(result));
  await t.core.queue.stopAll();
});

test('Settings › Storage counts what recipes saved, and moves only that to the Trash', async () => {
  const unused = () => {
    throw new Error('Not part of this test.');
  };
  const home = folder();
  const out = path.join(home, 'Downloads');
  const inbox = path.join(home, 'Inbox');
  mkdirSync(out);
  mkdirSync(inbox);
  const trashed: string[] = [];
  const electron: CoreElectron = {
    app: {
      version: () => '1.2.3',
      home,
      downloads: out,
      logs: path.join(home, 'logs'),
      appPath: home,
      resourcesPath: home,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.4.1',
      appForLink: unused,
      quit: () => {},
    },
    keychain: {
      available: async () => true,
      encrypt: async (text: string) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data: Buffer) =>
        Buffer.from(data).reverse().toString('utf8'),
    },
    fork: unused as unknown as CoreElectron['fork'],
    shell: {
      trashItem: async (file: string) => {
        trashed.push(file);
        rmSync(file);
      },
    } as CoreElectron['shell'],
    notifier: { show: () => {}, make: unused },
    clipboard: {} as CoreElectron['clipboard'],
    images: {} as CoreElectron['images'],
    onWake: () => {},
  };
  const core = composeCore({
    dataRoot: path.join(home, 'userData'),
    isPackaged: true,
    target: 'darwin-arm64',
    electron,
    tools: {
      handlers: new Map([['mute-video', adds('-muted')]]),
      options: new Map(),
      names: new Map([['mute-video', 'Mute Video']]),
      groups: new Map(),
      accepts: new Map(),
      needs: new Map(),
      requirements: new Map(),
      readiness: [],
      launches: new Map(),
    },
    launcher: true,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: home,
    feed: null,
    env: {},
  });
  try {
    const app: CallContext = {
      principal: { kind: 'app' },
      scopes: scopesFor({ kind: 'app' }, []),
      owner: localOwner(1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    const call = async <T>(name: string, params: unknown = {}) => {
      const outcome = await core.registry.call(name, app, params);
      assert.ok('result' in outcome, JSON.stringify(outcome));
      return outcome.result as T;
    };
    const { recipeRuns } = core.launcher!.service;
    const paths = ['kept', 'edited', 'replaced'].map((name) =>
      path.join(inbox, `${name}.mov`),
    );
    for (const file of paths) writeFileSync(file, 'video');
    const id = recipeRuns.start(recipeOf('a', 'mute-video', 'settings'), {
      paths,
    });
    await recipeRuns.ended(id);
    const [kept, edited, replaced] = recipeRuns.get(id)!.results;
    const counted = async () => {
      const { items } = await call<StorageReport>('storage.report');
      return items.find((item) => item.id === 'saved-files')!;
    };
    assert.equal((await counted()).files, 3);
    await aMoment();
    writeFileSync(edited, 'edited since');
    rmSync(replaced);
    writeFileSync(replaced, 'their own');
    const { files, size } = await counted();
    assert.deepEqual(
      { files, size },
      { files: 1, size: readFileSync(kept).length },
    );
    await call('storage.clear', { id: 'saved-files' });
    assert.deepEqual(trashed, [kept]);
    assert.equal(readFileSync(edited, 'utf8'), 'edited since');
    assert.equal(readFileSync(replaced, 'utf8'), 'their own');
    assert.equal((await counted()).files, 0);
    for (const file of paths) assert.ok(existsSync(file));
  } finally {
    await core.shutdown();
  }
});
