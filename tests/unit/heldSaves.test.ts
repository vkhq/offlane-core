// SPDX-License-Identifier: GPL-3.0-or-later
// Where a held row's run would save, asked before it runs: by the same
// queue and recipe runner a run from the row starts on, so these are real,
// in folders of their own; only the jobs a recipe would start are faked.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { type FileKind, fileKindOf } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import type { HeldState } from '../../shared/launcher/held';
import type { Launch } from '../../shared/launcher/launch';
import type { Recipe } from '../../shared/recipes/types';
import { Held } from '../../src/launcher/held';
import {
  type HeldSavesDeps,
  heldSaveTargets,
  type ListedSavesDeps,
  listedSaveTargets,
  NOT_TAKEN,
  SAVES_NOTHING,
} from '../../src/launcher/heldRun';
import { RecipeRunner, type RunnerQueue } from '../../src/recipes/runner';
import {
  inFolder,
  isInside,
  type SavePlace,
} from '../../src/tools/outputFolder';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { realTools } from './recipes/tools';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'held-saves-')));
after(() => rmSync(root, { recursive: true, force: true }));

const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
  { id: 'trim-video', name: 'Trim Video', accepts: ['video'], oneFile: true },
];
const launches = new Map<string, Launch>([
  [
    'compress-video',
    {
      kind: 'instant',
      action: 'Compress',
      words: { doing: 'Compressing', done: 'Compressed' },
    },
  ],
  [
    'convert-audio',
    {
      kind: 'choice',
      action: 'Convert',
      words: { doing: 'Converting', done: 'Converted' },
      choices: ['MP3', 'WAV'].map((format) => ({
        id: format.toLowerCase(),
        title: `Convert to ${format}`,
        values: { format },
      })),
    },
  ],
  ['trim-video', { kind: 'editor', action: 'Trim' }],
]);
const toolsFor = (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0);

/** A tool that writes one file for each it is given. */
const echo: ToolHandler = {
  options: {},
  accepts: 'both',
  run: async ({ input, outputPath }) => {
    writeFileSync(outputPath(' done', 'txt'), path.basename(input));
  },
};

/** A recipe runner's queue that is never asked to run anything here. */
function idleQueue(): RunnerQueue {
  const events = new EventEmitter();
  return {
    run: () => assert.fail('nothing is run'),
    cancel: () => assert.fail('nothing is cancelled'),
    remove: () => assert.fail('nothing is taken off'),
    outputsOf: () => [],
    on: (event, listener) => events.on(event, listener),
  };
}

const RECIPE_ID = 'a'.repeat(32);

let made = 0;

/** Files held in folders of their own, the queue and runner a run from a
 *  row would use, and Save Results as Settings says it. */
function world({ place = 'folder' as SavePlace } = {}) {
  made += 1;
  const dir = path.join(root, `world-${made}`);
  const save = path.join(dir, 'Saved');
  const inbox = path.join(dir, 'Inbox');
  const temp = path.join(dir, 'Temp');
  const captures = path.join(dir, 'captures');
  const own = path.join(dir, 'Own');
  for (const folder of [save, inbox, temp, captures, own]) {
    mkdirSync(folder, { recursive: true });
  }
  const setting = { place };
  const temporary = (folder: string) => isInside(folder, temp);
  const cleared = inFolder(captures);
  const queue = new ToolQueue({
    handlers: new Map([
      ['compress-video', echo],
      ['convert-audio', echo],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
    savePlace: () => setting.place,
    temporary,
    cleared,
  });
  const runner = new RecipeRunner({
    queue: idleQueue(),
    tools: realTools,
    workDir: path.join(dir, 'work'),
    saveDir: () => save,
    savePlace: () => setting.place,
    temporary,
    cleared,
    look: async () => null,
    trash: async () => assert.fail('nothing is trashed'),
  });
  // The kept recipe, by its id, as the store would give it.
  const recipe: { end: Recipe['end'] } = { end: { save: 'settings' } };
  const kept = (): Recipe => ({
    v: 1,
    id: RECIPE_ID,
    name: 'Small Clips',
    accepts: ['video'],
    steps: [{ toolId: 'compress-video', values: {} }],
    end: recipe.end,
  });
  const pushed: (HeldState | null)[] = [];
  let next = 0;
  const held = new Held({
    toolsFor,
    launchOf: (id) => launches.get(id),
    push: (state) => pushed.push(state),
    newId: () => `h${++next}`,
    recipesFor: (kinds) =>
      kinds.every((kind) => kind === 'video')
        ? [{ id: RECIPE_ID, name: 'Small Clips', detail: '', typed: false }]
        : [],
    stat: async () => {},
  });
  const deps: HeldSavesDeps = {
    held,
    // As the launcher works it out: the place Settings doesn't say.
    get elsewhere(): SavePlace {
      return setting.place === 'beside' ? 'folder' : 'beside';
    },
    toolSavesTo: (paths, toolId, at) =>
      queue.savesTo(paths, toolId, at && { place: at }),
    recipeSavesTo: async (id, paths) => {
      if (id !== RECIPE_ID) throw new Error('That recipe isn’t there any more');
      return runner.savesTo(kept(), paths);
    },
  };
  const file = (folder: string, name: string) => {
    const at = path.join(folder, name);
    writeFileSync(at, name);
    return at;
  };
  const row = (title: string) => {
    const found = held.state()?.rows.find((one) => one.title === title);
    assert.ok(found, title);
    return found.id;
  };
  const ask = (id: string, elsewhere = false) =>
    heldSaveTargets(id, elsewhere, deps);
  // The rows listed this show, by id, as main keeps them; a kind looked
  // at may be told to wait (`look`).
  const listed = new Map<string, { path: string; folder: boolean }>();
  const look: { wait?: Promise<void> } = {};
  const listedDeps: ListedSavesDeps = {
    fileOf: (itemId) => listed.get(itemId),
    kindsOf: async (paths) => {
      await look.wait;
      return paths.map((one) => fileKindOf(path.basename(one)));
    },
    rows: { toolsFor, launchOf: (id) => launches.get(id) },
    get elsewhere(): SavePlace {
      return deps.elsewhere;
    },
    toolSavesTo: deps.toolSavesTo,
  };
  /** Lists a file, as a search for a tool's files would, and gives its
   *  row's id. */
  const list = (at: string, source: 'file' | 'output' = 'file') => {
    const id = `${source}:${at}`;
    listed.set(id, { path: at, folder: false });
    return id;
  };
  const askListed = (tool: string, id: string, elsewhere = false) =>
    listedSaveTargets(tool, id, elsewhere, listedDeps);
  return {
    listed,
    look,
    list,
    askListed,
    listedDeps,
    dir,
    save,
    inbox,
    temp,
    captures,
    own,
    setting,
    recipe,
    queue,
    held,
    pushed,
    file,
    row,
    ask,
  };
}

describe('where a held row’s run would save', () => {
  test('a tool’s row: as Save Results says, each file named without its path', async () => {
    const w = world();
    w.held.hold([w.file(w.inbox, 'a.mov'), w.file(w.inbox, 'b.mov')], 'drop');
    const id = w.row('Compress Video');
    assert.deepEqual(await w.ask(id), {
      items: [
        {
          input: { held: 0, name: 'a.mov' },
          to: 'download-folder',
          why: 'setting',
        },
        {
          input: { held: 1, name: 'b.mov' },
          to: 'download-folder',
          why: 'setting',
        },
      ],
      summary: 'download-folder',
    });
    w.setting.place = 'beside';
    assert.deepEqual(await w.ask(id), {
      items: [
        { input: { held: 0, name: 'a.mov' }, to: 'beside' },
        { input: { held: 1, name: 'b.mov' }, to: 'beside' },
      ],
      summary: 'beside',
    });
    // Nothing in what is answered is a path.
    assert.ok(!JSON.stringify(await w.ask(id)).includes(w.dir));
  });

  test('a choice’s row, for the files of its kind among several', async () => {
    const w = world({ place: 'beside' });
    w.held.hold(
      [
        w.file(w.inbox, 'clip.mov'),
        w.file(w.temp, 'voice.m4a'),
        w.file(w.inbox, 'song.m4a'),
      ],
      'drop',
    );
    // Its title says which files ("Convert the 2 sounds to MP3"); its id
    // which choice, and of which kind.
    const id = w.held
      .state()
      ?.rows.find((one) => one.id.endsWith(':convert-audio:mp3@audio'))?.id;
    assert.ok(id);
    assert.deepEqual(await w.ask(id), {
      items: [
        // Kept only a while: a recording, by its kind.
        {
          input: { held: 1, name: 'voice.m4a' },
          to: 'download-folder',
          why: 'recording',
        },
        { input: { held: 2, name: 'song.m4a' }, to: 'beside' },
      ],
      summary: 'mixed',
    });
  });

  test('⌘K’s saving the other way once, either way Settings says', async () => {
    const w = world();
    w.held.hold([w.file(w.inbox, 'a.mov')], 'drop');
    const id = w.row('Compress Video');
    assert.deepEqual(await w.ask(id, true), {
      items: [{ input: { held: 0, name: 'a.mov' }, to: 'beside' }],
      summary: 'beside',
    });
    w.setting.place = 'beside';
    assert.deepEqual(await w.ask(id, true), {
      items: [
        {
          input: { held: 0, name: 'a.mov' },
          to: 'download-folder',
          why: 'setting',
        },
      ],
      summary: 'download-folder',
    });
    // Asked without it, it is as ↵ runs it again.
    assert.equal((await w.ask(id)).summary, 'beside');
  });

  test('a recipe’s row, by each of its Results choices', async () => {
    const w = world();
    w.held.hold([w.file(w.inbox, 'a.mov')], 'drop');
    const id = w.row('Small Clips');
    const asked = async (end: Recipe['end'], elsewhere = false) => {
      w.recipe.end = end;
      return (await w.ask(id, elsewhere)).items;
    };
    const input = { held: 0, name: 'a.mov' };
    assert.deepEqual(await asked({ save: 'settings' }), [
      { input, to: 'download-folder', why: 'setting' },
    ]);
    assert.deepEqual(await asked({ save: 'beside' }), [
      { input, to: 'beside' },
    ]);
    assert.deepEqual(await asked({ save: { folder: w.own } }), [
      { input, to: 'recipe-folder' },
    ]);
    w.setting.place = 'beside';
    assert.deepEqual(await asked({ save: 'settings' }), [
      { input, to: 'beside' },
    ]);
    // A recipe saves as it says whichever key runs it: ⌘K's once is a
    // tool's.
    assert.deepEqual(await asked({ save: 'settings' }, true), [
      { input, to: 'beside' },
    ]);
    // Its folder gone, it is refused as its run would be.
    w.recipe.end = { save: { folder: path.join(w.own, 'Gone') } };
    await assert.rejects(w.ask(id), /folder isn’t there/);
  });

  test('a file kept a while, or a capture, is never saved beside', async () => {
    const w = world({ place: 'beside' });
    w.held.hold(
      [w.file(w.temp, 'pasted.mov'), w.file(w.captures, 'screen.mov')],
      'drop',
    );
    const answer = await w.ask(w.row('Compress Video'));
    assert.deepEqual(answer.items, [
      {
        input: { held: 0, name: 'pasted.mov' },
        to: 'download-folder',
        why: 'recording',
      },
      {
        input: { held: 1, name: 'screen.mov' },
        to: 'download-folder',
        why: 'recording',
      },
    ]);
  });

  test('a row of an earlier hold is refused', async () => {
    const w = world();
    w.held.hold([w.file(w.inbox, 'a.mov')], 'drop');
    const tool = w.row('Compress Video');
    const recipe = w.row('Small Clips');
    w.held.hold([w.file(w.inbox, 'b.mov')], 'drop');
    for (const id of [tool, recipe]) {
      await assert.rejects(w.ask(id), /That isn’t offered any more/);
    }
    // And once nothing is held.
    const now = w.row('Compress Video');
    w.held.release();
    await assert.rejects(w.ask(now), /That isn’t offered any more/);
  });

  test('an unknown row is refused, and one that saves nothing says so', async () => {
    const w = world();
    w.held.hold([w.file(w.inbox, 'a.mov')], 'drop');
    for (const id of [
      'held:h1:merge-videos',
      'held:h9:compress-video',
      'held:h1:convert-audio:mp3',
      `held:h1:recipe-${'b'.repeat(32)}`,
      'not a row',
    ]) {
      await assert.rejects(w.ask(id), /That isn’t offered any more/, id);
    }
    // Trim opens its tool, whose page says where it saves; a File row
    // saves nothing.
    await assert.rejects(w.ask(w.row('Trim Video')), {
      message: SAVES_NOTHING,
    });
    await assert.rejects(w.ask(w.row('Reveal in Finder')), {
      message: SAVES_NOTHING,
    });
  });

  test('asking changes nothing: nothing runs, is made, or is let go', async () => {
    const w = world({ place: 'beside' });
    const files = [w.file(w.inbox, 'a.mov'), w.file(w.temp, 'b.mov')];
    w.held.hold(files, 'drop');
    const before = w.held.state();
    const told = w.pushed.length;
    const listed = () =>
      readdirSync(w.dir, { recursive: true }).map(String).sort();
    const there = listed();
    for (const title of ['Compress Video', 'Small Clips']) {
      await w.ask(w.row(title));
      await w.ask(w.row(title), true);
    }
    assert.equal(w.held.state(), before);
    assert.deepEqual(w.held.paths(), files);
    assert.equal(w.pushed.length, told);
    assert.deepEqual(w.queue.list(), []);
    assert.deepEqual(listed(), there);
    // Not claimed either: ↵ on the row can still take it.
    assert.ok(w.held.claim(w.row('Compress Video')));
  });
});

describe('where a file listed for a tool picked first would save', () => {
  test('as the tool’s row says once the file is held, without holding it', async () => {
    const w = world();
    const at = w.file(w.inbox, 'a.mov');
    const id = w.list(at);
    const asked = await w.askListed('compress-video', id);
    assert.deepEqual(asked, {
      items: [
        {
          input: { held: 0, name: 'a.mov' },
          to: 'download-folder',
          why: 'setting',
        },
      ],
      summary: 'download-folder',
    });
    // Nothing was held to answer, and nothing answered is a path.
    assert.equal(w.held.state(), null);
    assert.deepEqual(w.pushed, []);
    assert.ok(!JSON.stringify(asked).includes(w.dir));
    // ↵ holds the file alone and does the tool's row: the same answer.
    w.held.hold([at], 'search');
    assert.deepEqual(await w.ask(w.row('Compress Video')), asked);
    w.setting.place = 'beside';
    assert.deepEqual(await w.askListed('compress-video', id), {
      items: [{ input: { held: 0, name: 'a.mov' }, to: 'beside' }],
      summary: 'beside',
    });
  });

  test('saving the other way once, and a file Offlane made', async () => {
    const w = world();
    const id = w.list(w.file(w.inbox, 'a small.mov'), 'output');
    assert.deepEqual(await w.askListed('compress-video', id, true), {
      items: [{ input: { held: 0, name: 'a small.mov' }, to: 'beside' }],
      summary: 'beside',
    });
    w.setting.place = 'beside';
    assert.deepEqual(await w.askListed('compress-video', id, true), {
      items: [
        {
          input: { held: 0, name: 'a small.mov' },
          to: 'download-folder',
          why: 'setting',
        },
      ],
      summary: 'download-folder',
    });
  });

  test('why not beside it, where it is kept only a while', async () => {
    const w = world({ place: 'beside' });
    const id = w.list(w.file(w.temp, 'clip.mov'));
    assert.deepEqual(await w.askListed('compress-video', id), {
      items: [
        {
          input: { held: 0, name: 'clip.mov' },
          to: 'download-folder',
          why: 'recording',
        },
      ],
      summary: 'download-folder',
    });
  });

  test('a tool ↵ wouldn’t run as it is saves nothing from here', async () => {
    const w = world();
    const clip = w.list(w.file(w.inbox, 'a.mov'));
    const song = w.list(w.file(w.inbox, 'song.m4a'));
    // One that opens its page, and one that lists its choices: those are
    // held rows by then, asked of by their own ids.
    await assert.rejects(w.askListed('trim-video', clip), {
      message: SAVES_NOTHING,
    });
    await assert.rejects(w.askListed('convert-audio', song), {
      message: SAVES_NOTHING,
    });
    assert.equal(w.held.state(), null);
  });

  test('a tool that doesn’t take the file, or isn’t one, is refused', async () => {
    const w = world();
    const clip = w.list(w.file(w.inbox, 'a.mov'));
    await assert.rejects(w.askListed('convert-audio', clip), {
      message: NOT_TAKEN,
    });
    await assert.rejects(w.askListed('no-such-tool', clip), {
      message: NOT_TAKEN,
    });
    // A folder is taken by none.
    w.listed.set('file:/folder', { path: w.inbox, folder: true });
    await assert.rejects(w.askListed('compress-video', 'file:/folder'), {
      message: NOT_TAKEN,
    });
  });

  test('a package is one file no tool takes, as it is once held', async () => {
    const w = world();
    // Found as a file, not a folder, and offered to a tool that takes any
    // file and runs as it is.
    const at = w.file(w.inbox, 'Holiday.photoslibrary');
    const id = w.list(at);
    const anyFile = {
      ...w.listedDeps,
      rows: {
        ...w.listedDeps.rows,
        toolsFor: (): ToolInfo[] => [
          { id: 'compress-video', name: 'Compress Video', accepts: ['file'] },
        ],
      },
    };
    await assert.rejects(
      listedSaveTargets('compress-video', id, false, anyFile),
      { message: NOT_TAKEN },
    );
    // ↵ holds it and finds no row of any tool to do.
    w.held.hold([at], 'search');
    assert.deepEqual(
      w.held.state()?.rows.filter((row) => row.toolId),
      [],
    );
  });

  test('a row that isn’t listed is refused, whatever path its id holds', async () => {
    const w = world();
    const at = w.file(w.inbox, 'a.mov');
    await assert.rejects(w.askListed('compress-video', `file:${at}`), {
      message: 'That isn’t offered any more',
    });
    // Listed as it was asked, and gone before its kind was looked at.
    const id = w.list(at);
    let looked = () => {};
    w.look.wait = new Promise((resolve) => {
      looked = resolve;
    });
    const asking = w.askListed('compress-video', id);
    w.listed.clear();
    looked();
    await assert.rejects(asking, { message: 'That isn’t offered any more' });
  });
});
