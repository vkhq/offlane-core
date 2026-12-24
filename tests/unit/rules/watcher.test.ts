// SPDX-License-Identifier: GPL-3.0-or-later
// Folder rules at work, on real temporary folders, with a runner that makes
// a file for each it is given, a clock moved by hand, and the rules' file
// kept in memory: each protection on its own, then rules beside each
// other, a file still being written, many at once, renames, a folder that
// can't be read or is gone, a restart and the log with Undo.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import { RULE_KEPT_OUT } from '../../../shared/folder/keptOut';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { LIMIT_REACHED } from '../../../src/recipes/runner';
import {
  emptyState,
  readState,
  type RulesState,
} from '../../../src/rules/file';
import {
  FolderRules,
  type FolderRulesDeps,
  lookFolder,
  RECIPE_DELETED,
} from '../../../src/rules/watcher';
import { SavedFiles } from '../../../src/storage/savedFiles';
import { ToolQueue } from '../../../src/tools/queue';
import type { RecipeRunView } from '../../../shared/recipes/run';
import type { Recipe } from '../../../shared/recipes/types';
import type { FolderRule, RuleView } from '../../../shared/rules/types';
import { defineOptions } from '../../../shared/tools';
import { realTools } from '../recipes/tools';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const RECIPE = 'b'.repeat(32);

/** A runner that, for each file, saves "<name>-small<ext>" where the
 *  recipe says, a moment later; or fails, or holds, as told. */
function fakeRunner(save: () => string) {
  const events = new EventEmitter();
  const state = {
    started: [] as string[],
    fail: null as null | ((file: string) => string | null),
    hold: false,
    /** Whether runs end well with nothing made. */
    empty: false,
    held: [] as (() => void)[],
    /** The time each result and arriving file is given, for two runs to
     *  leave the very same file. */
    stamp: null as null | Date,
  };
  const runner = {
    state,
    on(event: 'run-updated', listener: (run: RecipeRunView) => void) {
      events.on(event, listener);
      return runner;
    },
    start(recipe: Recipe, { paths }: { paths: readonly string[] }) {
      const id = randomUUID();
      const [file] = paths;
      state.started.push(path.basename(file));
      const end = () => {
        const why = state.fail?.(file) ?? null;
        const { name, ext } = path.parse(file);
        const out = path.join(save(), `${name}-small${ext}`);
        if (!why) {
          writeFileSync(out, 'small');
          if (state.stamp) utimesSync(out, state.stamp, state.stamp);
        }
        events.emit('run-updated', {
          id,
          recipeId: recipe.id,
          name: recipe.name,
          state: why ? 'failed' : 'done',
          progress: 100,
          step: 1,
          steps: 1,
          files: 1,
          results: why || state.empty ? [] : [out],
          failed: why
            ? [{ file: path.basename(file), step: 1, error: why }]
            : [],
          // A list, as a run view holds it.
          // oxlint-disable-next-line unicorn/no-thenable
          then: [],
          startedAt: 0,
          endedAt: 1,
        } satisfies RecipeRunView);
      };
      if (state.hold) state.held.push(end);
      else setImmediate(end);
      return id;
    },
  };
  return runner;
}

function setUp(more: Partial<FolderRulesDeps> = {}) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'rules-')));
  folders.push(home);
  const downloads = path.join(home, 'Downloads');
  const out = path.join(home, 'Out');
  const done = path.join(home, 'Done');
  for (const dir of [downloads, out, done]) mkdirSync(dir);
  let now = 1_800_000_000_000;
  const timers: { at: number; fn: () => void; on: boolean }[] = [];
  const recipe: Recipe = {
    v: 1,
    id: RECIPE,
    name: 'Smaller Videos',
    accepts: ['video'],
    steps: [{ toolId: 'compress-video', values: {} }],
    end: { save: { folder: out } },
  };
  const recipes = new Map([[RECIPE, recipe]]);
  const kept = { state: emptyState() as RulesState, writes: 0 };
  const saveTo = { dir: out };
  const runner = fakeRunner(() => saveTo.dir);
  const trashed: string[] = [];
  const watched: {
    folder: string;
    changed: (name?: string) => void;
    on: boolean;
  }[] = [];
  const told: string[] = [];
  const deps: FolderRulesDeps = {
    file: {
      read: async () => structuredClone(kept.state),
      write: async (state) => {
        kept.state = structuredClone(state);
        kept.writes += 1;
      },
    },
    recipes: {
      runnable: async (id) => {
        const found = recipes.get(id);
        if (!found) throw new Error('That recipe isn’t there any more');
        return found;
      },
    },
    runs: runner,
    tools: realTools,
    home,
    saveDir: () => out,
    watch: (folder, changed) => {
      const one = { folder, changed, on: true };
      watched.push(one);
      return () => {
        one.on = false;
      };
    },
    trash: async (file) => {
      trashed.push(file);
      rmSync(file);
    },
    tell: (_title, body) => told.push(body),
    now: () => now,
    timer: (fn, ms) => {
      const one = { at: now + ms, fn, on: true };
      timers.push(one);
      return () => {
        one.on = false;
      };
    },
    ...more,
  };
  const rules = new FolderRules(deps);
  /** Lets everything under way finish. */
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      await rules.idle();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  /** Moves the clock on, firing what is due, and lets it all finish. */
  const pass = async (ms: number) => {
    const until = now + ms;
    await settle();
    for (;;) {
      const due = timers
        .filter((one) => one.on && one.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.on = false;
      now = Math.max(now, due.at);
      due.fn();
      await settle();
    }
    now = until;
    await settle();
  };
  /** A file arrives, and is still long enough to be taken. */
  const arrive = async (name: string, body = 'video', dir = downloads) => {
    writeFileSync(path.join(dir, name), body);
    const { stamp } = runner.state;
    if (stamp) utimesSync(path.join(dir, name), stamp, stamp);
    rules.lookAgain();
    await settle();
    await pass(6_000);
  };
  const make = (more: Partial<FolderRule> = {}) => ({
    v: 1,
    on: true,
    folder: downloads,
    match: { kinds: ['video'] },
    recipeId: RECIPE,
    original: 'keep',
    ...more,
  });
  const saveRule = async (more: Partial<FolderRule> = {}) => {
    const saved = await rules.save(make(more));
    assert.ok(saved.ok, JSON.stringify(saved));
    await settle();
    return saved.rule;
  };
  const view = async (id: string): Promise<RuleView> =>
    (await rules.list()).rules.find(({ rule }) => rule.id === id)!;
  return {
    rules,
    runner,
    deps,
    kept,
    home,
    downloads,
    out,
    done,
    recipes,
    recipe,
    saveTo,
    trashed,
    watched,
    told,
    settle,
    pass,
    arrive,
    make,
    saveRule,
    view,
    now: () => now,
  };
}

describe('only files that arrive after a rule is turned on', () => {
  test('what is there already is left, and listed for Run on What’s Here', async () => {
    const t = setUp();
    writeFileSync(path.join(t.downloads, 'old.mov'), 'video');
    await t.rules.start();
    const rule = await t.saveRule();
    await t.pass(60_000);
    assert.deepEqual(t.runner.state.started, []);
    await t.arrive('new.mov');
    assert.deepEqual(t.runner.state.started, ['new.mov']);
    assert.ok(existsSync(path.join(t.out, 'new-small.mov')));

    const dry = await t.rules.dryRun(rule);
    assert.ok(dry.ok);
    assert.deepEqual(
      dry.files.map(({ name, will }) => [name, will]),
      [
        ['new.mov', 'run'],
        ['old.mov', 'run'],
      ],
    );
    assert.equal(await t.rules.runHere(rule.id, ['old.mov', 'gone.mov']), 1);
    await t.settle();
    assert.deepEqual(t.runner.state.started, ['new.mov', 'old.mov']);
    const { actions } = await t.rules.log();
    assert.equal(actions[0].byHand, true);
  });

  test('turned off, it forgets what it saw; on again, it starts afresh', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    writeFileSync(path.join(t.downloads, 'a.mov'), 'video');
    t.rules.lookAgain();
    await t.settle();
    const off = await t.rules.save({ ...rule, on: false });
    assert.ok(off.ok);
    await t.rules.flush();
    assert.deepEqual(t.kept.state.rules[0].seen, []);
    assert.equal(
      t.watched.every(({ on }) => !on),
      true,
    );
    await t.pass(60_000);
    assert.deepEqual(t.runner.state.started, []);
    // a.mov was there as it was turned on again: never taken by itself.
    await t.saveRule({ id: rule.id });
    await t.pass(60_000);
    assert.deepEqual(t.runner.state.started, []);
  });
});

describe('a file must be whole and still', () => {
  test('one still being written waits until it hasn’t changed for 5 seconds', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    const file = path.join(t.downloads, 'growing.mov');
    for (let size = 1; size <= 4; size += 1) {
      writeFileSync(file, 'x'.repeat(size));
      t.rules.lookAgain();
      await t.pass(3_000);
    }
    assert.deepEqual(t.runner.state.started, []);
    await t.pass(5_000);
    assert.deepEqual(t.runner.state.started, ['growing.mov']);
  });

  test('a browser’s unfinished download is taken once renamed whole', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    await t.arrive('Unconfirmed 1234.crdownload');
    await t.arrive('clip.mov.download', 'x');
    assert.deepEqual(t.runner.state.started, []);
    renameSync(
      path.join(t.downloads, 'Unconfirmed 1234.crdownload'),
      path.join(t.downloads, 'clip.mov'),
    );
    t.rules.lookAgain();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('the same file renamed twice is run on once', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    await t.arrive('one.mov');
    renameSync(
      path.join(t.downloads, 'one.mov'),
      path.join(t.downloads, 'two.mov'),
    );
    t.rules.lookAgain();
    await t.pass(6_000);
    renameSync(
      path.join(t.downloads, 'two.mov'),
      path.join(t.downloads, 'three.mov'),
    );
    t.rules.lookAgain();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['one.mov']);
  });
});

describe('a rule never takes what Offlane made', () => {
  test('results saved where it watches are refused as it is saved', async () => {
    const t = setUp();
    await t.rules.start();
    t.recipes.set(RECIPE, { ...t.recipe, end: { save: 'beside' } });
    const saved = await t.rules.save(t.make());
    assert.ok(!saved.ok);
    assert.match(saved.problem, /taken again/);
    // Off, it can be kept, and turned on once it saves elsewhere.
    assert.ok((await t.rules.save(t.make({ on: false }))).ok);
  });

  test('a result that lands there all the same is never taken', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    // As if Settings changed since: the results now land in Downloads.
    t.saveTo.dir = t.downloads;
    await t.arrive('clip.mov');
    t.rules.lookAgain();
    await t.pass(60_000);
    assert.ok(existsSync(path.join(t.downloads, 'clip-small.mov')));
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  /** A rule on a folder where a tool saves "<name>-turned.mov", through the
   *  tools' own queue, whose finished runs are kept. */
  const withTool = async (change: (runs: object[]) => void = () => {}) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'rules-tool-')));
    folders.push(dir);
    const file = path.join(dir, 'jobs.json');
    const queueNow = () =>
      new ToolQueue({
        handlers: new Map([
          [
            'turn',
            {
              options: defineOptions({}),
              run: async ({ outputPath }) =>
                writeFileSync(outputPath('-turned', 'mov'), 'turned'),
            },
          ],
        ]),
        getFfmpeg: () => null,
        getOutputDir: () => t.downloads,
        file,
      });
    const made = { queue: queueNow() };
    const t = setUp({
      madeElsewhere: () =>
        new SavedFiles(() => made.queue.savedRecords()).known(),
    });
    await t.rules.start();
    const rule = await t.saveRule();
    const input = path.join(dir, 'pond.mov');
    writeFileSync(input, 'video');
    const [job] = made.queue.run('turn', {
      files: [input],
      links: [],
      values: {},
    });
    for (let tries = 0; tries < 500; tries += 1) {
      if (made.queue.outputsOf(job.id).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const [result] = made.queue.outputsOf(job.id);
    assert.equal(result, path.join(t.downloads, 'pond-turned.mov'));
    /** The core starts again, with the runs it kept. */
    const restart = () => {
      const runs = JSON.parse(readFileSync(file, 'utf8')) as object[];
      change(runs);
      writeFileSync(file, JSON.stringify(runs));
      made.queue = queueNow();
    };
    /** Time enough for the rule to take what it would. */
    const look = async () => {
      t.rules.lookAgain();
      await t.pass(6_000);
    };
    /** The result is deleted, and the person's own file put there. */
    const replace = async () => {
      rmSync(result);
      // So that it has a time of its own.
      await new Promise((resolve) => setTimeout(resolve, 30));
      writeFileSync(result, 'another video');
    };
    const dry = async () => {
      const said = await t.rules.dryRun(rule);
      assert.ok(said.ok);
      return said.files;
    };
    return { ...t, rule, result, restart, look, replace, dry };
  };
  const offlanes = [
    { name: 'pond-turned.mov', will: 'skip', why: 'Offlane made it' },
  ];

  test('nor what tools and downloads saved, in any way it is asked', async () => {
    const t = await withTool();
    for (const again of [false, true]) {
      if (again) t.restart();
      await t.look();
      assert.deepEqual(await t.dry(), offlanes);
      assert.equal(await t.rules.runHere(t.rule.id, ['pond-turned.mov']), 0);
    }
    // Edited where it is, it is still what was saved there.
    writeFileSync(t.result, 'turned, then edited');
    await t.look();
    assert.deepEqual(await t.dry(), offlanes);
    assert.equal(await t.rules.runHere(t.rule.id, ['pond-turned.mov']), 0);
    // Renamed once the rule has seen it, it is still known to it.
    renameSync(t.result, path.join(t.downloads, 'renamed.mov'));
    await t.look();
    assert.deepEqual(t.runner.state.started, []);
  });

  test('a person’s own file put where a tool’s result was is taken', async () => {
    const t = await withTool();
    await t.look();
    await t.replace();
    await t.look();
    assert.deepEqual(t.runner.state.started, ['pond-turned.mov']);
  });

  test('and so it is when it was put there while the core was stopped', async () => {
    const t = await withTool();
    await t.look();
    await t.rules.stop();
    await t.replace();
    t.restart();
    const again = new FolderRules(t.deps);
    await again.start();
    await again.idle();
    await t.pass(6_000);
    await again.idle();
    await t.settle();
    assert.deepEqual(t.runner.state.started, ['pond-turned.mov']);
  });

  test('a dry run says it would run on it, and Run on What’s Here does', async () => {
    const t = await withTool();
    await t.replace();
    assert.deepEqual(await t.dry(), [{ name: 'pond-turned.mov', will: 'run' }]);
    assert.equal(await t.rules.runHere(t.rule.id, ['pond-turned.mov']), 1);
    await t.settle();
    assert.deepEqual(t.runner.state.started, ['pond-turned.mov']);
  });

  test('where a kept run has only its path, any file there is passed over', async () => {
    const t = await withTool((runs) => {
      for (const run of runs as { prints?: unknown }[]) delete run.prints;
    });
    t.restart();
    await t.replace();
    await t.look();
    assert.deepEqual(await t.dry(), offlanes);
    assert.equal(await t.rules.runHere(t.rule.id, ['pond-turned.mov']), 0);
    assert.deepEqual(t.runner.state.started, []);
  });

  test('nor what a recipe run by hand saved in its folder', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    t.saveTo.dir = t.downloads;
    const file = path.join(t.home, 'holiday.mp4');
    writeFileSync(file, 'video');
    // Started by the person, not by a rule.
    t.runner.start(t.recipe, { paths: [file] });
    await t.settle();
    assert.ok(existsSync(path.join(t.downloads, 'holiday-small.mp4')));
    t.rules.lookAgain();
    await t.pass(20 * 60_000);
    assert.deepEqual(t.runner.state.started, ['holiday.mp4']);
  });

  /** A disk that keeps no time a file was made, as some network disks
   *  don't, and gives each file named in `numbers` that number. */
  const timeless = () => {
    const numbers = new Map<string, number>();
    const statFile = async (file: string) => {
      const info = await lstat(file);
      const ino = numbers.get(path.basename(file)) ?? info.ino;
      return Object.assign(info, { ino, birthtimeMs: 0 });
    };
    return { numbers, statFile };
  };

  test('a new file given the number of a result since deleted is taken', async () => {
    const { numbers, statFile } = timeless();
    const t = setUp({ statFile });
    numbers.set('first-small.mov', 7).set('second.mov', 7);
    await t.rules.start();
    const rule = await t.saveRule();
    await t.arrive('first.mov');
    rmSync(path.join(t.out, 'first-small.mov'));
    await t.arrive('second.mov', 'another video');
    assert.deepEqual(t.runner.state.started, ['first.mov', 'second.mov']);
    // Nor is it said to be Offlane's own.
    const dry = await t.rules.dryRun(rule);
    assert.ok(dry.ok);
    assert.deepEqual(
      dry.files.map(({ name, will }) => [name, will]),
      [
        ['first.mov', 'run'],
        ['second.mov', 'run'],
      ],
    );
  });

  test('on such a disk, a result moved in under another name still isn’t', async () => {
    const { numbers, statFile } = timeless();
    const t = setUp({ statFile });
    numbers.set('clip-small.mov', 7).set('moved.mov', 7);
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    renameSync(
      path.join(t.out, 'clip-small.mov'),
      path.join(t.downloads, 'moved.mov'),
    );
    t.rules.lookAgain();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  /** A rule on such a disk that is done with first.mov, whose number the
   *  names given have too. */
  const doneWithFirst = async (
    names: string[],
    more: Partial<FolderRule> = {},
  ) => {
    const { numbers, statFile } = timeless();
    const t = setUp({ statFile });
    for (const name of ['first.mov', ...names]) numbers.set(name, 7);
    await t.rules.start();
    const rule = await t.saveRule(more);
    await t.arrive('first.mov');
    assert.deepEqual(t.runner.state.started, ['first.mov']);
    const at = (name: string) => path.join(t.downloads, name);
    return { ...t, rule, at };
  };

  /** An hour, in which the folder is looked at with no change heard. */
  const HOUR = 60 * 60_000;

  test('a new file given the number of one it is done with is taken', async () => {
    const t = await doneWithFirst(['second.mov']);
    rmSync(t.at('first.mov'));
    writeFileSync(t.at('second.mov'), 'another video');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov', 'second.mov']);
  });

  test('and with the rules stopped meanwhile, and read again', async () => {
    const t = await doneWithFirst(['second.mov']);
    await t.rules.stop();
    rmSync(t.at('first.mov'));
    writeFileSync(t.at('second.mov'), 'another video');
    const again = new FolderRules(t.deps);
    await again.start();
    for (let ms = 0; ms < 20_000; ms += 1_000) {
      await again.idle();
      await t.pass(1_000);
    }
    await again.idle();
    assert.deepEqual(t.runner.state.started, ['first.mov', 'second.mov']);
    await again.stop();
  });

  for (const [how, original] of [
    ['put in the Trash', () => 'trash' as const],
    ['moved on', (done: string) => ({ moveTo: done })],
  ] as const) {
    test(`and whatever its name, where the rule itself ${how} the first`, async () => {
      const { numbers, statFile } = timeless();
      const t = setUp({ statFile });
      numbers.set('first.mov', 7);
      await t.rules.start();
      await t.saveRule({ original: original(t.done) });
      await t.arrive('first.mov');
      const file = path.join(t.downloads, 'first.mov');
      assert.equal(existsSync(file), false);
      // Before any look finds the first one gone.
      writeFileSync(file, 'another video');
      await t.pass(HOUR);
      assert.deepEqual(t.runner.state.started, ['first.mov', 'first.mov']);
    });
  }

  test('one only edited, or only renamed, is still the same file', async () => {
    const t = await doneWithFirst(['renamed.mov']);
    writeFileSync(t.at('first.mov'), 'edited since');
    await t.pass(HOUR);
    renameSync(t.at('first.mov'), t.at('renamed.mov'));
    await t.pass(HOUR);
    // What it is now is what the next look goes by.
    writeFileSync(t.at('renamed.mov'), 'edited once more');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov']);
  });

  test('one both renamed and edited between two looks is taken again', async () => {
    const t = await doneWithFirst(['renamed.mov']);
    writeFileSync(t.at('first.mov'), 'edited since');
    renameSync(t.at('first.mov'), t.at('renamed.mov'));
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov', 'renamed.mov']);
  });

  test('but not where the disk keeps when it was made', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    await t.arrive('first.mov');
    const at = (name: string) => path.join(t.downloads, name);
    writeFileSync(at('first.mov'), 'edited since');
    renameSync(at('first.mov'), at('renamed.mov'));
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov']);
    // Nor is anything more kept of it than its identity.
    await t.rules.flush();
    assert.equal(t.kept.state.rules[0].seen.length, 1);
    assert.equal('seenAs' in t.kept.state.rules[0], false);
  });

  test('one with two names in the folder isn’t taken as it is edited', async () => {
    const t = await doneWithFirst(['a-link.mov', 'z-link.mov']);
    for (const name of ['a-link.mov', 'z-link.mov']) {
      linkSync(t.at('first.mov'), t.at(name));
    }
    await t.pass(HOUR);
    writeFileSync(t.at('first.mov'), 'edited since');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov']);
  });

  test('a new file of the same name is taken once the first was seen to go', async () => {
    const t = await doneWithFirst([]);
    rmSync(t.at('first.mov'));
    t.rules.lookAgain();
    await t.settle();
    await t.arrive('first.mov', 'another video');
    assert.deepEqual(t.runner.state.started, ['first.mov', 'first.mov']);
  });

  test('or heard to go, before the folder is looked at', async () => {
    const t = await doneWithFirst([]);
    const heard = (name: string) => {
      for (const one of t.watched) if (one.on) one.changed(name);
    };
    rmSync(t.at('first.mov'));
    heard('first.mov');
    await t.settle();
    // No time has passed, so only what was heard can have told it.
    writeFileSync(t.at('first.mov'), 'another video');
    heard('first.mov');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov', 'first.mov']);
  });

  test('one heard to go from its name, but only renamed, stays known', async () => {
    const t = await doneWithFirst(['renamed.mov']);
    renameSync(t.at('first.mov'), t.at('renamed.mov'));
    for (const one of t.watched) if (one.on) one.changed('first.mov');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['first.mov']);
  });

  test('several renamed while the folder is read stay known', async () => {
    const { statFile } = timeless();
    // As the folder is first read after a rename is heard, the next file
    // is renamed between being listed and being looked at.
    let between: null | (() => void) = null;
    const t = setUp({
      statFile: async (file) => {
        if (file.endsWith('b.mov')) {
          between?.();
          between = null;
        }
        return statFile(file);
      },
    });
    await t.rules.start();
    await t.saveRule();
    await t.arrive('a.mov');
    await t.arrive('b.mov');
    const at = (name: string) => path.join(t.downloads, name);
    const heard = (name: string) => {
      for (const one of t.watched) if (one.on) one.changed(name);
    };
    between = () => renameSync(at('b.mov'), at('b2.mov'));
    renameSync(at('a.mov'), at('a2.mov'));
    heard('a.mov');
    await t.settle();
    assert.equal(between, null);
    heard('b.mov');
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['a.mov', 'b.mov']);
  });

  test('a second name of a file the rule put in the Trash isn’t taken', async () => {
    const { statFile } = timeless();
    const t = setUp({ statFile });
    t.runner.state.hold = true;
    await t.rules.start();
    await t.saveRule({ original: 'trash' });
    await t.arrive('a.mov');
    linkSync(path.join(t.downloads, 'a.mov'), path.join(t.downloads, 'z.mov'));
    t.runner.state.held.shift()!();
    await t.settle();
    assert.deepEqual(t.trashed, [path.join(t.downloads, 'a.mov')]);
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['a.mov']);
  });

  /** A rule on such a disk whose recipe is still running on a.mov. */
  const whileRunning = async () => {
    const { numbers, statFile } = timeless();
    const fails = { on: false };
    const t = setUp({
      statFile: async (file) => {
        if (fails.on) throw Object.assign(new Error('read'), { code: 'EIO' });
        return statFile(file);
      },
    });
    numbers.set('a.mov', 7).set('b.mov', 7);
    t.runner.state.hold = true;
    await t.rules.start();
    await t.saveRule();
    await t.arrive('a.mov');
    const at = (name: string) => path.join(t.downloads, name);
    const look = async () => {
      t.rules.lookAgain();
      await t.settle();
    };
    const end = async () => {
      t.runner.state.hold = false;
      t.runner.state.held.shift()!();
      await t.settle();
    };
    return { ...t, at, look, end, fails };
  };

  test('renamed, then edited, during its run, each step seen, it stays known', async () => {
    const t = await whileRunning();
    renameSync(t.at('a.mov'), t.at('b.mov'));
    await t.look();
    writeFileSync(t.at('b.mov'), 'edited since');
    await t.look();
    await t.end();
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['a.mov']);
  });

  for (const how of ['seen', 'heard'] as const) {
    test(`deleted during its run, and ${how} to go, its number is free`, async () => {
      const t = await whileRunning();
      rmSync(t.at('a.mov'));
      if (how === 'seen') await t.look();
      else for (const one of t.watched) if (one.on) one.changed('a.mov');
      await t.settle();
      writeFileSync(t.at('a.mov'), 'another video');
      await t.end();
      // Soon, though nothing more is heard.
      await t.pass(20_000);
      assert.deepEqual(t.runner.state.started, ['a.mov', 'a.mov']);
    });
  }

  test('one a single look couldn’t read during its run stays known', async () => {
    const t = await whileRunning();
    t.fails.on = true;
    await t.look();
    t.fails.on = false;
    await t.end();
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['a.mov']);
  });

  test('nor is it left waiting, if looked at just as its run ends', async () => {
    const { statFile } = timeless();
    const file = { fails: false, slow: null as null | Promise<void> };
    const t = setUp({
      statFile: async (name) => {
        if (file.fails) throw Object.assign(new Error('read'), { code: 'EIO' });
        const { slow } = file;
        file.slow = null;
        await slow;
        return statFile(name);
      },
    });
    t.runner.state.hold = true;
    await t.rules.start();
    const { id } = await t.saveRule();
    await t.arrive('a.mov');
    file.fails = true;
    t.rules.lookAgain();
    await t.settle();
    file.fails = false;
    // As its run ends it is looked for once more, slowly, and the folder is
    // looked at meanwhile.
    let found = () => {};
    file.slow = new Promise((resolve) => {
      found = resolve;
    });
    t.runner.state.held.shift()!();
    while (file.slow) await new Promise((resolve) => setImmediate(resolve));
    t.rules.lookAgain();
    for (let tries = 0; tries < 200; tries += 1) {
      if ((await t.view(id)).pending > 0) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    found();
    await t.pass(HOUR);
    assert.deepEqual(t.runner.state.started, ['a.mov']);
    assert.equal((await t.view(id)).pending, 0);
  });

  test('turned off, no name of what it saw is kept', async () => {
    const t = await doneWithFirst([]);
    await t.rules.flush();
    assert.equal(t.kept.state.rules[0].seenAs?.[0][1], 'first.mov');
    assert.ok((await t.rules.save({ ...t.rule, on: false })).ok);
    await t.rules.flush();
    assert.deepEqual(t.kept.state.rules[0].seen, []);
    assert.equal('seenAs' in t.kept.state.rules[0], false);
  });

  test('files kept by an older Offlane, with no name, stay known', async () => {
    const t = await doneWithFirst([]);
    await t.rules.stop();
    delete t.kept.state.rules[0].seenAs;
    const again = new FolderRules(t.deps);
    await again.start();
    await again.idle();
    await t.pass(HOUR);
    await again.idle();
    assert.deepEqual(t.runner.state.started, ['first.mov']);
    await again.stop();
    // From then on, what it is is known.
    assert.equal(t.kept.state.rules[0].seenAs?.[0][1], 'first.mov');
  });

  test('where the time is kept, a result changed and then moved in isn’t either', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    const made = path.join(t.out, 'clip-small.mov');
    writeFileSync(made, 'changed since');
    renameSync(made, path.join(t.downloads, 'moved.mov'));
    t.rules.lookAgain();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('a rule feeding another is refused, and never feeds it', async () => {
    const t = setUp();
    await t.rules.start();
    // One takes from Out, where the first saves, and saves in Done.
    const other = 'c'.repeat(32);
    t.recipes.set(other, {
      ...t.recipe,
      id: other,
      end: { save: { folder: t.done } },
    });
    const fed = await t.rules.save(t.make({ folder: t.out, recipeId: other }));
    assert.ok(fed.ok);
    const feeder = await t.rules.save(t.make());
    assert.ok(!feeder.ok);
    assert.match(feeder.problem, /another rule watches/);
    // With the fed one off, both can be kept; turned on again, it is
    // refused, and even as it was on, what landed was never taken.
    const off = await t.rules.save({ ...fed.rule, on: false });
    assert.ok(off.ok);
    await t.saveRule();
    const again = await t.rules.save({ ...fed.rule, on: true });
    assert.ok(!again.ok);
    assert.match(again.problem, /Another rule saves/);
  });
});

describe('a rule stops itself', () => {
  test('after five failures in a row, and says why', async () => {
    const t = setUp();
    t.runner.state.fail = () => 'The video couldn’t be read.';
    await t.rules.start();
    const rule = await t.saveRule();
    for (let n = 1; n <= 6; n += 1) await t.arrive(`${n}.mov`);
    assert.equal(t.runner.state.started.length, 5);
    const view = await t.view(rule.id);
    assert.equal(view.state, 'off');
    assert.equal(view.stopped, true);
    assert.match(view.note ?? '', /5 failures in a row/);
    assert.equal(t.told.length, 1);
    assert.equal(
      t.watched.every(({ on }) => !on),
      true,
    );
  });

  test('a success between failures starts the count again', async () => {
    const t = setUp();
    let n = 0;
    t.runner.state.fail = () => ((n += 1) % 4 === 0 ? null : 'Failed.');
    await t.rules.start();
    const rule = await t.saveRule();
    for (let at = 1; at <= 8; at += 1) await t.arrive(`${at}.mov`);
    assert.equal((await t.view(rule.id)).state, 'watching');
  });

  test('500 files at once: 200 are run in the hour, then it stops', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    for (let n = 0; n < 500; n += 1) {
      writeFileSync(path.join(t.downloads, `${n}.mov`), 'video');
    }
    t.rules.lookAgain();
    await t.settle();
    await t.pass(6_000);
    assert.equal(t.runner.state.started.length, 200);
    const view = await t.view(rule.id);
    assert.equal(view.state, 'off');
    assert.match(view.note ?? '', /200 files in an hour/);
    assert.equal(readdirSync(t.out).length, 200);
  });
});

describe('the log, with Undo', () => {
  test('a moved original is put back and not taken again; results go', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule({ original: { moveTo: t.done } });
    await t.arrive('clip.mov');
    assert.ok(existsSync(path.join(t.done, 'clip.mov')));
    assert.equal(existsSync(path.join(t.downloads, 'clip.mov')), false);
    const [action] = (await t.rules.log()).actions;
    assert.equal(action.outcome, 'done');
    assert.equal(action.original, 'moved');
    assert.deepEqual(action.results, [path.join(t.out, 'clip-small.mov')]);

    const undone = await t.rules.undo(action.id);
    assert.deepEqual(undone, {
      moved: 1,
      left: 0,
      restored: true,
      inTrash: false,
    });
    assert.ok(existsSync(path.join(t.downloads, 'clip.mov')));
    assert.deepEqual(t.trashed, [path.join(t.out, 'clip-small.mov')]);
    t.rules.lookAgain();
    await t.pass(60_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
    // Once only.
    assert.equal((await t.rules.undo(action.id)).moved, 0);
  });

  test('a result changed since is left; a binned original is said to be in the Trash', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule({ original: 'trash' });
    await t.arrive('clip.mov');
    assert.deepEqual(t.trashed, [path.join(t.downloads, 'clip.mov')]);
    writeFileSync(path.join(t.out, 'clip-small.mov'), 'changed since');
    const [action] = (await t.rules.log()).actions;
    const undone = await t.rules.undo(action.id);
    assert.equal(undone.moved, 0);
    assert.equal(undone.left, 1);
    assert.equal(undone.inTrash, true);
  });

  test('an original changed while its recipe ran is kept', async () => {
    const t = setUp();
    t.runner.state.hold = true;
    await t.rules.start();
    await t.saveRule({ original: 'trash' });
    await t.arrive('clip.mov');
    writeFileSync(path.join(t.downloads, 'clip.mov'), 'edited meanwhile');
    t.runner.state.held.shift()!();
    await t.settle();
    assert.deepEqual(t.trashed, []);
    const [action] = (await t.rules.log()).actions;
    assert.equal(action.original, 'kept');
    assert.match(action.error ?? '', /changed while/);
  });

  /** One file run twice by a rule, with `between` done to the first
   *  run's result before the second saves under its name: the two
   *  actions, newest first. */
  const twice = async (
    t: ReturnType<typeof setUp>,
    between: (result: string) => void,
  ) => {
    await t.rules.start();
    await t.saveRule();
    const result = path.join(t.out, 'clip-small.mov');
    await t.arrive('clip.mov');
    between(result);
    // The file it ran on is put aside, not deleted, so the one that comes
    // next under its name is surely another file.
    renameSync(
      path.join(t.downloads, 'clip.mov'),
      path.join(t.home, 'first.mov'),
    );
    await t.arrive('clip.mov');
    const { actions } = await t.rules.log();
    assert.deepEqual(
      actions.map(({ results }) => results),
      [[result], [result]],
    );
    return { result, later: actions[0], earlier: actions[1] };
  };

  test('an action saved under the names of an earlier one’s results, gone since, is undone', async () => {
    const t = setUp();
    // Moved away as the Trash takes a file: it is still a file, elsewhere.
    const { result, later } = await twice(t, (made) =>
      renameSync(made, path.join(t.home, 'binned.mov')),
    );
    assert.deepEqual(await t.rules.undo(later.id), {
      moved: 1,
      left: 0,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(t.trashed, [result]);
  });

  test('and with the earlier one’s results replaced since', async () => {
    const t = setUp();
    const { result, later, earlier } = await twice(t, (made) => {
      const other = path.join(t.home, 'other.mov');
      writeFileSync(other, 'put there by hand');
      // The result replaced is kept under another name: its number, let
      // go of, could go to the next file made in the same millisecond,
      // which would then be taken for it.
      linkSync(made, path.join(t.home, 'replaced.mov'));
      renameSync(other, made);
    });
    // The earlier action's result is no longer its own: changed, and not
    // said to be another's.
    assert.deepEqual(await t.rules.undo(earlier.id), {
      moved: 0,
      left: 1,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(await t.rules.undo(later.id), {
      moved: 1,
      left: 0,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(t.trashed, [result]);
  });

  test('never a result another action recorded that is still as both left it', async () => {
    const t = setUp();
    // Both runs leave the very same file: written in place, with the same
    // size and time.
    t.runner.state.stamp = new Date(1_700_000_000_000);
    const { later, earlier } = await twice(t, () => {});
    for (const { id } of [later, earlier]) {
      assert.deepEqual(await t.rules.undo(id), {
        moved: 0,
        left: 1,
        theirs: 1,
        restored: false,
        inTrash: false,
      });
    }
    assert.deepEqual(t.trashed, []);
  });

  /** A rule runs on "clip-small.mov", and then on a file whose result is
   *  saved under that name in the same folder, with `between` done to the
   *  first file before: that later action, and the result. */
  const nameAgain = async (
    t: ReturnType<typeof setUp>,
    between: (file: string) => void,
  ) => {
    await t.rules.start();
    await t.saveRule();
    const file = path.join(t.downloads, 'clip-small.mov');
    await t.arrive('clip-small.mov', 'small');
    between(file);
    t.saveTo.dir = t.downloads;
    await t.arrive('clip.mov');
    const [later] = (await t.rules.log()).actions;
    assert.deepEqual(later.results, [file]);
    return { file, later };
  };

  test('a result saved under the name of a file a rule ran on, gone since, is undone', async () => {
    const t = setUp();
    const { file, later } = await nameAgain(t, (taken) =>
      renameSync(taken, path.join(t.home, 'binned.mov')),
    );
    // What the file was is kept to itself, never listed.
    assert.equal('filePrint' in later, false);
    // And known after a restart.
    await t.rules.flush();
    const again = new FolderRules({
      ...t.deps,
      file: {
        ...t.deps.file,
        read: async () =>
          readState({ v: 1, ...JSON.parse(JSON.stringify(t.kept.state)) }),
      },
    });
    assert.deepEqual(await again.undo(later.id), {
      moved: 1,
      left: 0,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(t.trashed, [file]);
  });

  test('the file an action took is the one there as its run ended', async () => {
    const t = setUp();
    t.runner.state.hold = true;
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    const file = path.join(t.downloads, 'clip.mov');
    renameSync(file, path.join(t.home, 'binned.mov'));
    writeFileSync(file, 'replaced meanwhile');
    t.runner.state.held.shift()!();
    await t.settle();
    await t.rules.flush();
    const [action] = t.kept.state.log;
    assert.equal(action.filePrint?.ino, statSync(file).ino);
    assert.equal(action.filePrint?.size, 'replaced meanwhile'.length);
  });

  test('and is left where an action was logged without its file’s record', async () => {
    const t = setUp();
    const { later } = await nameAgain(t, (taken) =>
      renameSync(taken, path.join(t.home, 'binned.mov')),
    );
    await t.rules.flush();
    for (const action of t.kept.state.log) delete action.filePrint;
    const again = new FolderRules(t.deps);
    assert.deepEqual(await again.undo(later.id), {
      moved: 0,
      left: 1,
      theirs: 1,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(t.trashed, []);
  });

  test('never a file a rule ran on that is still there, unchanged', async () => {
    const t = setUp();
    // Written in place with the same size and time, the result is the very
    // file the rule ran on.
    t.runner.state.stamp = new Date(1_700_000_000_000);
    const { later } = await nameAgain(t, () => {});
    assert.deepEqual(await t.rules.undo(later.id), {
      moved: 0,
      left: 1,
      theirs: 1,
      restored: false,
      inTrash: false,
    });
    assert.deepEqual(t.trashed, []);
  });

  test('keeps the latest thousand, a page at a time', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    for (let n = 0; n < 3; n += 1) await t.arrive(`${n}.mov`);
    const first = await t.rules.log(undefined, 2);
    assert.equal(first.actions.length, 2);
    assert.equal(first.more, true);
    assert.equal(first.actions[0].file, path.join(t.downloads, '2.mov'));
    const next = await t.rules.log(first.actions[1].id, 2);
    assert.deepEqual(
      next.actions.map(({ file }) => path.basename(file)),
      ['0.mov'],
    );
    assert.equal(next.more, false);
  });
});

describe('a folder that can’t be reached', () => {
  test('access refused is said, and nothing is run', async () => {
    const t = setUp({
      look: async (folder) => {
        if (folder.endsWith('Downloads')) {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
        return lookFolder(folder);
      },
    });
    await t.rules.start();
    const saved = await t.rules.save(t.make());
    assert.ok(!saved.ok);
    assert.match(saved.problem, /can’t be read/);
    const dry = await t.rules.dryRun(t.make());
    assert.ok(!dry.ok);
  });

  test('access taken away later puts it aside, and says why without a path', async () => {
    let refuse = false;
    const t = setUp({
      look: async (folder) => {
        if (refuse) throw Object.assign(new Error(folder), { code: 'EACCES' });
        return lookFolder(folder);
      },
    });
    await t.rules.start();
    const rule = await t.saveRule();
    refuse = true;
    await t.arrive('clip.mov');
    const view = await t.view(rule.id);
    assert.equal(view.state, 'refused');
    assert.ok(!view.note?.includes(t.home));
    assert.deepEqual(t.runner.state.started, []);
    refuse = false;
    await t.pass(61_000);
    assert.equal((await t.view(rule.id)).state, 'watching');
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('a disk removed pauses its rule, which carries on once it is back', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    const away = `${t.downloads}-away`;
    renameSync(t.downloads, away);
    t.rules.lookAgain();
    await t.settle();
    assert.equal((await t.view(rule.id)).state, 'away');
    writeFileSync(path.join(away, 'clip.mov'), 'video');
    renameSync(away, t.downloads);
    await t.pass(61_000);
    await t.pass(6_000);
    assert.equal((await t.view(rule.id)).state, 'watching');
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('a recipe deleted since fails each file, and the rule stops', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    t.recipes.clear();
    for (let n = 1; n <= 5; n += 1) await t.arrive(`${n}.mov`);
    const view = await t.view(rule.id);
    assert.equal(view.state, 'off');
    const [action] = (await t.rules.log()).actions;
    assert.equal(action.error, 'That recipe isn’t there any more');
  });

  test('told its recipe was deleted, the rule stops at once, without a notification', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    await t.rules.recipesKept(new Set([RECIPE]));
    assert.equal((await t.view(rule.id)).state, 'watching');
    await t.rules.recipesKept(new Set());
    const view = await t.view(rule.id);
    assert.equal(view.state, 'off');
    assert.equal(view.rule.on, false);
    assert.equal(view.note, RECIPE_DELETED);
    assert.deepEqual(t.told, []);
    await t.arrive('clip.mov');
    assert.deepEqual(t.runner.state.started, []);
  });
});

describe('across a restart, a wake and the day’s limit', () => {
  test('files that arrived while the core was stopped are taken as it starts', async () => {
    const t = setUp();
    writeFileSync(path.join(t.downloads, 'before.mov'), 'video');
    await t.rules.start();
    await t.saveRule();
    await t.rules.stop();
    writeFileSync(path.join(t.downloads, 'meanwhile.mov'), 'video');
    const again = new FolderRules({ ...t.deps, file: t.deps.file });
    // Its clock and timers are the test's, so both are let finish.
    const settleBoth = async () => {
      for (let round = 0; round < 6; round += 1) {
        await again.idle();
        await t.settle();
      }
    };
    await again.start();
    await settleBoth();
    await t.pass(6_000);
    await settleBoth();
    assert.deepEqual(t.runner.state.started, ['meanwhile.mov']);
  });

  test('the Mac waking looks again', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    writeFileSync(path.join(t.downloads, 'clip.mov'), 'video');
    // Nothing heard of it, as the Mac slept.
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, []);
    t.rules.lookAgain();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('a change heard is looked at once the burst is over', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    writeFileSync(path.join(t.downloads, 'clip.mov'), 'video');
    for (const one of t.watched) if (one.on) one.changed();
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  test('today’s free uses gone: it waits for tomorrow, and the file is taken then', async () => {
    const t = setUp();
    let limited = true;
    t.runner.state.fail = () => (limited ? LIMIT_REACHED : null);
    await t.rules.start();
    const rule = await t.saveRule();
    await t.arrive('clip.mov');
    const view = await t.view(rule.id);
    assert.equal(view.state, 'waiting');
    assert.match(view.note ?? '', /tomorrow/);
    assert.equal((await t.rules.log()).actions.length, 0);
    limited = false;
    await t.pass(25 * 60 * 60 * 1000);
    assert.deepEqual(t.runner.state.started, ['clip.mov', 'clip.mov']);
    assert.equal((await t.view(rule.id)).state, 'watching');
  });

  test('paused, nothing is taken; carrying on takes what arrived', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    await t.rules.pause(true);
    await t.arrive('clip.mov');
    assert.deepEqual(t.runner.state.started, []);
    assert.equal((await t.view(rule.id)).state, 'waiting');
    await t.rules.pause(false);
    await t.pass(6_000);
    assert.deepEqual(t.runner.state.started, ['clip.mov']);
  });

  for (const [how, letGo] of [
    ['paused', (t: ReturnType<typeof setUp>) => t.rules.pause(true)],
    ['stopped', (t: ReturnType<typeof setUp>) => t.rules.stop()],
  ] as const) {
    test(`${how} while its folder is read, it watches nothing`, async () => {
      let slow: Promise<void> | null = null;
      const t = setUp({
        look: async (folder) => {
          const found = await lookFolder(folder);
          await slow;
          return found;
        },
      });
      await t.rules.start();
      await t.saveRule();
      assert.equal(t.watched.filter(({ on }) => on).length, 1);
      let go = () => {};
      slow = new Promise((resolve) => {
        go = resolve;
      });
      t.rules.lookAgain();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await letGo(t);
      go();
      await t.settle();
      assert.equal(t.watched.filter(({ on }) => on).length, 0);
    });
  }

  test('erased with the database: nothing is kept, or written again', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    const writes = t.kept.writes;
    t.rules.erase();
    await t.pass(60_000);
    assert.deepEqual((await t.rules.list()).rules, []);
    assert.equal(t.kept.writes, writes);
    assert.equal(
      t.watched.every(({ on }) => !on),
      true,
    );
  });
});

describe('what is written, and when', () => {
  /** A file whose writes wait to be let go, one at a time. */
  function slowFile() {
    const written: RulesState[] = [];
    const waiting: (() => void)[] = [];
    return {
      written,
      waiting,
      file: {
        read: async () => emptyState(),
        write: async (state: RulesState) => {
          await new Promise<void>((resolve) => waiting.push(resolve));
          written.push(structuredClone(state));
        },
      },
    };
  }

  test('a person’s own change at once, with no wait', async () => {
    const t = setUp();
    await t.rules.start();
    const rule = await t.saveRule();
    assert.equal(t.kept.state.rules[0].rule.on, true);
    await t.saveRule({ id: rule.id, match: { name: 'clip' } });
    assert.deepEqual(t.kept.state.rules[0].rule.match, { name: 'clip' });
    await t.saveRule({ id: rule.id, on: false });
    assert.equal(t.kept.state.rules[0].rule.on, false);
    await t.rules.pause(true);
    await t.settle();
    assert.equal(t.kept.state.paused, true);
    await t.rules.remove(rule.id);
    await t.settle();
    assert.deepEqual(t.kept.state.rules, []);
  });

  test('what handling files changes, together, a second later', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    const { writes } = t.kept;
    t.runner.state.hold = true;
    await t.arrive('clip.mov');
    await t.pass(1_000);
    const before = t.kept.writes;
    assert.ok(before > writes);
    t.runner.state.held.shift()!();
    await t.settle();
    assert.equal(t.kept.writes, before);
    await t.pass(1_000);
    assert.equal(t.kept.writes, before + 1);
    assert.equal(t.kept.state.log.length, 1);
  });

  test('stopped, it is written once the write under way and the last are', async () => {
    const slow = slowFile();
    const t = setUp({ file: slow.file });
    await t.rules.start();
    assert.ok((await t.rules.save(t.make())).ok);
    const stopping = t.rules.stop();
    let over = false;
    const written = t.rules.written().then(() => (over = true));
    for (let write = 0; write < 2; write += 1) {
      while (slow.waiting.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(over, false);
      slow.waiting.shift()!();
    }
    await stopping;
    await written;
    assert.equal(slow.written.at(-1)?.rules.length, 1);
  });

  test('what a run that ends as the core stops did is written', async () => {
    const t = setUp();
    t.runner.state.hold = true;
    await t.rules.start();
    await t.saveRule({ original: { moveTo: t.done } });
    await t.arrive('clip.mov');
    await t.rules.stop();
    // It ends after the rules have stopped, as its results are saved.
    t.runner.state.held.shift()!();
    await t.rules.written();
    assert.ok(existsSync(path.join(t.done, 'clip.mov')));
    const [action] = t.kept.state.log;
    assert.equal(action.outcome, 'done');
    assert.equal(action.original, 'moved');
    assert.equal(t.kept.state.rules[0].seen.length, 1);
  });

  test('a run still going as it stops is waited for', async () => {
    const ending: (() => void)[] = [];
    const t = setUp();
    const runs = Object.assign(t.runner, {
      ended: () => new Promise<void>((resolve) => ending.push(resolve)),
    });
    runs.state.hold = true;
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    await t.rules.stop();
    let over = false;
    const written = t.rules.written().then(() => (over = true));
    await t.settle();
    assert.equal(over, false);
    runs.state.held.shift()!();
    ending.shift()!();
    await written;
    assert.equal(t.kept.state.log[0].outcome, 'done');
  });

  test('a run cut short as the core stops is taken at the next start', async () => {
    const t = setUp();
    t.runner.state.hold = true;
    t.runner.state.fail = () => 'Cancelled';
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    await t.rules.stop();
    t.runner.state.held.shift()!();
    await t.rules.written();
    assert.deepEqual(t.kept.state.log, []);
    assert.deepEqual(t.kept.state.rules[0].seen, []);
    assert.equal(t.kept.state.rules[0].failures, 0);
  });

  test('a run that ended well as the core stops is over, whatever it made', async () => {
    const t = setUp();
    Object.assign(t.runner.state, { hold: true, empty: true });
    await t.rules.start();
    await t.saveRule();
    await t.arrive('clip.mov');
    await t.rules.stop();
    t.runner.state.held.shift()!();
    await t.rules.written();
    assert.equal(t.kept.state.log[0].outcome, 'done');
    assert.equal(t.kept.state.rules[0].seen.length, 1);
  });

  test('a file being started on as the core stops isn’t run, or failed', async () => {
    for (const closed of [false, true]) {
      let answer: (() => void) | null = null;
      const t = setUp();
      const { runnable } = t.deps.recipes;
      await t.rules.start();
      await t.saveRule();
      t.deps.recipes.runnable = async (id) => {
        await new Promise<void>((resolve) => (answer = resolve));
        if (closed) throw new Error('Closed');
        return runnable(id);
      };
      writeFileSync(path.join(t.downloads, 'clip.mov'), 'video');
      t.rules.lookAgain();
      await t.settle();
      void t.pass(6_000).catch(() => {});
      while (!answer) await new Promise((resolve) => setImmediate(resolve));
      await t.rules.stop();
      (answer as () => void)();
      await t.rules.written();
      assert.deepEqual(t.runner.state.started, []);
      assert.deepEqual(t.kept.state.log, []);
      assert.deepEqual(t.kept.state.rules[0].seen, []);
    }
  });

  test('stopped before they are read, the rules there are stay', async () => {
    const slow = async (begin: boolean) => {
      const t = setUp();
      await t.rules.start();
      await t.saveRule();
      const { state } = t.kept;
      let answer = () => {};
      const read = new Promise<void>((resolve) => (answer = resolve));
      let writes = 0;
      const next = setUp({
        file: {
          read: () => read.then(() => state),
          write: async () => {
            writes += 1;
          },
        },
      });
      const starting = begin ? next.rules.start() : Promise.resolve();
      await next.rules.stop();
      answer();
      await starting;
      await next.rules.written();
      assert.equal(writes, 0);
      // The start that was still reading them watches nothing either.
      assert.deepEqual(next.watched, []);
    };
    await slow(false);
    await slow(true);
  });

  test('erased as they are read, none come back', async () => {
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    const { state } = t.kept;
    let answer = () => {};
    const read = new Promise<void>((resolve) => (answer = resolve));
    const next = setUp({
      file: { read: () => read.then(() => state), write: async () => {} },
    });
    const starting = next.rules.start();
    next.rules.erase();
    answer();
    await starting;
    assert.deepEqual((await next.rules.list()).rules, []);
  });

  test('erased as a run ends or begins, nothing of it is noted', async () => {
    // As its file is dealt with, and before that.
    for (const late of [false, true]) {
      const t = setUp();
      t.runner.state.hold = true;
      await t.rules.start();
      await t.saveRule({ original: 'trash' });
      await t.arrive('clip.mov');
      const { trash } = t.deps;
      t.deps.trash = async (file) => {
        if (late) t.rules.erase();
        await trash!(file);
      };
      t.runner.state.held.shift()!();
      if (!late) t.rules.erase();
      const { writes } = t.kept;
      await t.pass(2_000);
      await t.rules.written();
      assert.equal(t.kept.writes, writes);
      assert.equal(t.trashed.length, late ? 1 : 0);
    }
    // As its recipe is looked up.
    const t = setUp();
    await t.rules.start();
    await t.saveRule();
    t.deps.recipes.runnable = async () => {
      t.rules.erase();
      throw new Error('Gone');
    };
    const { writes } = t.kept;
    await t.arrive('clip.mov');
    await t.pass(2_000);
    await t.rules.written();
    assert.equal(t.kept.writes, writes);
  });

  test('erased, a write still waiting its turn is let go of', async () => {
    const slow = slowFile();
    const t = setUp({ file: slow.file });
    await t.rules.start();
    await t.rules.save(t.make());
    await t.rules.pause(true);
    while (slow.waiting.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    t.rules.erase();
    slow.waiting.shift()!();
    await t.rules.written();
    // The first was under way, which the file itself lets go of.
    assert.equal(slow.written.length, 1);
    assert.equal(slow.waiting.length, 0);
  });
});

describe('what may be kept', () => {
  test('folders outside the home folder, or that aren’t there, are refused', async () => {
    const t = setUp();
    await t.rules.start();
    for (const [folder, why] of [
      ['/etc', /home folder or on a disk/],
      [path.join(t.home, 'Library'), /Library/],
      [path.join(t.home, 'Missing'), /isn’t there/],
    ] as const) {
      const saved = await t.rules.save(t.make({ folder }));
      assert.ok(!saved.ok);
      assert.match(saved.problem, why);
    }
    const moved = await t.rules.save(
      t.make({ original: { moveTo: path.join(t.home, 'Missing') } }),
    );
    assert.ok(!moved.ok);
  });

  test('a recipe that takes none of what it looks for, or isn’t there', async () => {
    const t = setUp();
    await t.rules.start();
    const pdfs = await t.rules.save(t.make({ match: { kinds: ['pdf'] } }));
    assert.ok(!pdfs.ok);
    const none = await t.rules.save(t.make({ recipeId: 'c'.repeat(32) }));
    assert.ok(!none.ok);
    assert.match(none.problem, /isn’t there/);
  });

  test('an id not kept can’t be changed; a rule deleted is gone', async () => {
    const t = setUp();
    await t.rules.start();
    const missing = await t.rules.save({ ...t.make(), id: 'd'.repeat(32) });
    assert.ok(!missing.ok);
    const rule = await t.saveRule();
    await t.rules.remove(rule.id);
    assert.deepEqual((await t.rules.list()).rules, []);
    await assert.rejects(t.rules.remove(rule.id));
  });

  test('kept before the watcher starts, a rule watches nothing yet', async () => {
    const t = setUp();
    await t.saveRule();
    await t.arrive('clip.mov');
    assert.deepEqual(t.watched, []);
    assert.deepEqual(t.runner.state.started, []);
  });

  test('a rule deleted while its recipe runs still logs what it did', async () => {
    const t = setUp();
    t.runner.state.hold = true;
    await t.rules.start();
    const rule = await t.saveRule();
    await t.arrive('clip.mov');
    await t.rules.remove(rule.id);
    t.runner.state.held.shift()!();
    await t.settle();
    const [action] = (await t.rules.log()).actions;
    assert.equal(action.outcome, 'done');
    assert.equal(action.ruleId, rule.id);
  });

  test('rules that couldn’t be read are never written over', async () => {
    const t = setUp({
      file: {
        read: async () => {
          throw new Error('Folder rules couldn’t be decrypted');
        },
        write: async () => assert.fail('written over'),
      },
    });
    await t.rules.start();
    await assert.rejects(t.rules.save(t.make()), /decrypted/);
    await assert.rejects(t.rules.list(), /decrypted/);
    await t.rules.stop();
  });
});

describe('the Offlane folder’s own part', () => {
  /** A rules watcher beside a made-up Offlane folder in the home folder,
   *  not in use until `use` is called. */
  function withFolder() {
    const inUse = new OfflaneFolderInUse();
    const t = setUp({ inOfflaneSupport: inUse.inSupport });
    const root = path.join(t.home, 'Offlane');
    const support = path.join(root, 'support');
    const scripts = path.join(support, 'scripts');
    const data = path.join(root, 'data');
    for (const dir of [scripts, data]) mkdirSync(dir, { recursive: true });
    const use = () => inUse.use(root, async () => {});
    return { ...t, inUse, root, support, scripts, data, use };
  }

  test('a rule can’t watch it, or move files into it', async () => {
    const t = withFolder();
    await t.use();
    await t.rules.start();
    for (const folder of [t.support, t.scripts]) {
      const saved = await t.rules.save(t.make({ folder }));
      assert.ok(!saved.ok);
      assert.equal(saved.problem, RULE_KEPT_OUT);
    }
    const moved = await t.rules.save(
      t.make({ original: { moveTo: t.scripts } }),
    );
    assert.ok(!moved.ok);
    assert.equal(moved.problem, RULE_KEPT_OUT);
    // Nor through a link that leads there.
    const link = path.join(t.home, 'Scripts link');
    symlinkSync(t.scripts, link);
    const linked = await t.rules.save(t.make({ folder: link }));
    assert.ok(!linked.ok);
    const dry = await t.rules.dryRun(t.make({ folder: t.scripts }));
    assert.ok(!dry.ok);
    // The folder's data part is the person's, and may be watched.
    const results = await t.rules.save(t.make({ folder: t.data }));
    assert.ok(results.ok, JSON.stringify(results));
  });

  test('a rule kept before the folder was chosen stops itself, and takes nothing', async () => {
    const t = withFolder();
    await t.rules.start();
    const rule = await t.saveRule({ folder: t.scripts });
    assert.equal((await t.view(rule.id)).state, 'watching');
    await t.use();
    await t.arrive('clip.mov', 'video', t.scripts);
    const view = await t.view(rule.id);
    assert.equal(view.state, 'off');
    assert.equal(view.rule.on, false);
    assert.equal(view.note, RULE_KEPT_OUT);
    assert.deepEqual(t.runner.state.started, []);
    assert.deepEqual(t.told, [RULE_KEPT_OUT]);
    await assert.rejects(t.rules.runHere(rule.id, ['clip.mov']), {
      message: RULE_KEPT_OUT,
    });
    assert.deepEqual(t.runner.state.started, []);
  });

  test('let go of, the folder keeps nothing out', async () => {
    const t = withFolder();
    await t.use();
    await t.inUse.stopUsing();
    await t.rules.start();
    const saved = await t.rules.save(t.make({ folder: t.scripts }));
    assert.ok(saved.ok, JSON.stringify(saved));
  });
});
