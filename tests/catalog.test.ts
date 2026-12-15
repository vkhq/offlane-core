// SPDX-License-Identifier: GPL-3.0-or-later
// The tool catalogue: what the build checks of each tool before listing it,
// that the lists on disk are the ones the build writes now, that what the
// app's pages load through offlane-core/shared stays free of Node, Electron
// and React, and how the core turns the lists into the modules it runs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  checkTools,
  type FoundTool,
  renderAll,
  renderBackends,
  renderCatalog,
  staleFiles,
} from '../scripts/catalog';
import { newToolFiles, nameFromId, readArguments } from '../scripts/new-tool';
import { catalog } from '../shared/tools/catalog';
import { handlers, launches } from '../src/tools/backends';
import { bundledTools, toolModules } from '../src/tools/registry';
import type { ToolHandler } from '../src/tools/queue';

const root = path.resolve(__dirname, '..');

const manifest = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  name: 'Loop Video',
  description: 'Plays a video again and again.',
  icon: 'Video',
  ...more,
});

const found = (folder: string, more: Partial<FoundTool> = {}): FoundTool => ({
  group: 'video',
  folder,
  manifest: manifest(folder),
  hasOptions: true,
  hasHandler: true,
  hasLaunch: false,
  ...more,
});

/** The problems checkTools gives for `tools`, one a line; none if it passes. */
const problemsOf = (tools: FoundTool[]): string[] => {
  try {
    checkTools(tools);
    return [];
  } catch (error) {
    return (error as Error).message.split('\n').slice(1);
  }
};

describe('checking the tools', () => {
  test('a tool in a known group, named as its folder, passes', () => {
    assert.deepEqual(checkTools([found('loop-video')]), [
      {
        group: 'video',
        folder: 'loop-video',
        id: 'loop-video',
        hasOptions: true,
        hasHandler: true,
        hasLaunch: false,
      },
    ]);
  });

  test('a group that isn’t one is refused', () => {
    assert.deepEqual(problemsOf([found('loop-video', { group: 'sound' })]), [
      'tools/sound/loop-video: sound isn’t a group',
    ]);
  });

  test('an id that isn’t its folder’s name is refused', () => {
    assert.deepEqual(
      problemsOf([found('loop-video', { manifest: manifest('trim-video') })]),
      ['tools/video/loop-video: its id is trim-video, not its folder’s name'],
    );
  });

  test('a folder that can’t be a route or a name is refused', () => {
    for (const folder of [
      'Loop',
      'loop_video',
      '1-loop',
      'a-1',
      'loop-',
      '..',
    ]) {
      const problems = problemsOf([
        found(folder, { manifest: manifest(folder) }),
      ]);
      assert.equal(problems.length, 1, folder);
      assert.match(problems[0], /lower-case words/);
    }
  });

  test('one id in two places is refused, wherever the second is', () => {
    const problems = problemsOf([
      found('loop-video'),
      found('loop-video', { group: 'audio' }),
    ]);
    assert.deepEqual(problems, [
      'tools/audio/loop-video: its id is used by tools/video/loop-video too',
    ]);
  });

  test('a folder with no manifest, or not one from defineTool, is refused', () => {
    for (const bad of [undefined, null, 'loop-video', 7]) {
      assert.deepEqual(problemsOf([found('loop-video', { manifest: bad })]), [
        'tools/video/loop-video: its manifest.ts has no default export from defineTool',
      ]);
    }
  });

  test('what a manifest must say, and the words it may use', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: '' }, 'name must be words'],
      [{ name: undefined }, 'name must be words'],
      [{ description: 3 }, 'description must be words'],
      [{ icon: ' ' }, 'icon must be words'],
      [
        { accepts: ['video', 'movie'] },
        'accepts has a word Offlane doesn’t know',
      ],
      [{ accepts: 'video' }, 'accepts has a word Offlane doesn’t know'],
      [
        { requires: ['media', 'everything'] },
        'requires has a word Offlane doesn’t know',
      ],
      [{ needs: ['root'] }, 'needs has a word Offlane doesn’t know'],
      [{ keywords: ['loop', 4] }, 'keywords must be a list of words'],
      [
        { extensions: ['.csv'] },
        'extensions must be lower-case extensions, without the dot',
      ],
      [
        { extensions: ['CSV'] },
        'extensions must be lower-case extensions, without the dot',
      ],
      [
        { extensions: [] },
        'extensions must be lower-case extensions, without the dot',
      ],
      ...[
        { everything: ['csv'] },
        { documents: ['.docx'] },
        { documents: [] },
        { documents: 'docx' },
        ['documents'],
        null,
      ].map((requiresFor): [Record<string, unknown>, string] => [
        { requiresFor },
        'requiresFor must name toolkits Offlane knows, each with lower-case extensions',
      ]),
      [{ enabledBy: 'curl' }, 'enabledBy names a program Offlane doesn’t know'],
      [
        { enabledBy: 'toString' },
        'enabledBy names a program Offlane doesn’t know',
      ],
    ];
    for (const [more, problem] of cases) {
      assert.deepEqual(
        problemsOf([
          found('loop-video', { manifest: manifest('loop-video', more) }),
        ]),
        [`tools/video/loop-video: ${problem}`],
        JSON.stringify(more),
      );
    }
    assert.deepEqual(
      problemsOf([
        found('loop-video', {
          manifest: manifest('loop-video', {
            accepts: ['video', 'file'],
            requires: ['media'],
            requiresFor: { documents: ['docx', 'odt'] },
            needs: ['speech'],
            keywords: ['again'],
            enabledBy: 'ytdlp',
          }),
        }),
      ]),
      [],
    );
  });

  test('every problem is said at once', () => {
    assert.equal(
      problemsOf([
        found('loop-video', { group: 'sound' }),
        found('Trim', { manifest: manifest('Trim', { name: '' }) }),
      ]).length,
      3,
    );
  });

  test('the lists are in order of group, then id, whatever order they were found', () => {
    const tools = checkTools([
      found('trim-video'),
      found('clean-up', { group: 'audio' }),
      found('crop-video'),
    ]);
    assert.deepEqual(
      tools.map(({ id }) => id),
      ['clean-up', 'crop-video', 'trim-video'],
    );
  });
});

describe('the lists written', () => {
  test('a tool without options, a handler or a launch is listed without them', () => {
    const tools = checkTools([
      found('loop-video', { hasOptions: false, hasHandler: false }),
      found('trim-video', { hasLaunch: true }),
    ]);
    const shared = renderCatalog(tools);
    assert.match(shared, /manifest: loopVideoManifest \}/);
    assert.doesNotMatch(shared, /loopVideoOptions/);
    assert.match(shared, /options: trimVideoOptions/);
    const backends = renderBackends(tools);
    assert.doesNotMatch(backends, /loopVideoHandler/);
    assert.match(backends, /\['trim-video', trimVideoHandler\]/);
    assert.match(backends, /\['trim-video', trimVideoLaunch\]/);
  });

  test('the catalogue never imports a handler, a launch or the core’s own code', () => {
    const shared = renderCatalog(
      checkTools([found('trim-video', { hasLaunch: true })]),
    );
    assert.doesNotMatch(shared, /handler|launch|backend|\/src\//);
  });

  test('the files on disk are the ones the build writes now', async () => {
    assert.deepEqual(await staleFiles(root, await renderAll(root)), []);
  });
});

describe('what the app’s pages load', () => {
  /** Every file offlane-core/shared reaches, and every package it names. */
  function reached(entry: string) {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (files.has(file)) continue;
      files.add(file);
      const text = readFileSync(file, 'utf8');
      for (const [, from] of text.matchAll(
        /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'/g,
      )) {
        if (!from.startsWith('.')) {
          packages.add(from);
          continue;
        }
        const base = path.resolve(path.dirname(file), from);
        const next = [`${base}.ts`, path.join(base, 'index.ts')].find(
          (candidate) => {
            try {
              return readFileSync(candidate) !== undefined;
            } catch {
              return false;
            }
          },
        );
        assert.ok(next, `${file} imports ${from}, which isn’t a file`);
        queue.push(next);
      }
    }
    return { files, packages };
  }

  const { files, packages } = reached(path.join(root, 'shared', 'index.ts'));
  const relative = [...files].map((file) => path.relative(root, file));

  test('it reaches every tool’s manifest and options', () => {
    assert.ok(catalog.length > 30);
    for (const { group, manifest } of catalog) {
      const dir = `tools/${group}/${manifest.id}`;
      assert.ok(relative.includes(`${dir}/manifest.ts`), dir);
    }
  });

  test('nothing of the core’s own, and no handler or back end', () => {
    for (const file of relative) {
      assert.ok(/^(shared|tools)\//.test(file), file);
      assert.ok(!/(^|\/)(handler|backend)\.ts$/.test(file), file);
    }
  });

  test('no Node, Electron or React', () => {
    const refused = new Set([
      ...builtinModules,
      'electron',
      'react',
      'react-dom',
    ]);
    for (const name of packages) {
      const bare = name.replace(/^node:/, '').split('/')[0];
      assert.ok(!name.startsWith('node:') && !refused.has(bare), name);
    }
  });
});

describe('the core’s tools', () => {
  const fakeHandler = { options: {}, run: async () => {} } as ToolHandler;
  const entry = (id: string, more: Record<string, unknown> = {}) => ({
    group: 'video',
    manifest: { ...manifest(id), ...more },
  });

  test('each tool’s name, group, toolkits, needs and what it takes', () => {
    const modules = toolModules(
      [
        entry('loop-video', {
          accepts: ['video'],
          requires: ['media'],
          needs: ['speech'],
          oneFile: true,
        }),
        entry('fetch-video', { enabledBy: 'ytdlp' }),
      ],
      [['loop-video', fakeHandler]],
      [],
    );
    assert.equal(modules.names.get('loop-video'), 'Loop Video');
    assert.equal(modules.groups.get('loop-video'), 'video');
    assert.deepEqual(modules.requirements.get('loop-video'), ['media']);
    assert.deepEqual(modules.requirements.get('fetch-video'), []);
    assert.deepEqual(modules.needs.get('loop-video'), ['speech']);
    assert.deepEqual(modules.accepts.get('loop-video'), {
      id: 'loop-video',
      name: 'Loop Video',
      accepts: ['video'],
      oneFile: true,
    });
    assert.deepEqual(modules.readiness, [
      { id: 'loop-video' },
      { id: 'fetch-video', enabledBy: 'ytdlp' },
    ]);
    assert.deepEqual([...modules.handlers.keys()], ['loop-video']);
    assert.equal(modules.options.size, 0);
  });

  test('a handler or launch with no tool, or given twice, is refused', () => {
    const one = [entry('loop-video')];
    assert.throws(() => toolModules(one, [['trim-video', fakeHandler]], []));
    assert.throws(() =>
      toolModules(
        one,
        [
          ['loop-video', fakeHandler],
          ['loop-video', fakeHandler],
        ],
        [],
      ),
    );
    assert.throws(() => toolModules(one, [], [['__proto__', {} as never]]));
    assert.throws(() => toolModules([...one, ...one], [], []));
  });

  test('every tool runs through a handler, unless a program of the person’s runs it', () => {
    const modules = bundledTools();
    assert.equal(modules.names.size, catalog.length);
    assert.equal(handlers.length + 1, catalog.length);
    for (const { manifest } of catalog) {
      assert.equal(
        modules.handlers.has(manifest.id),
        manifest.enabledBy === undefined,
        manifest.id,
      );
    }
    assert.equal(modules.launches.size, launches.length);
    assert.ok(!modules.options.has('download-video'));
    assert.ok(modules.options.has('trim-video'));
  });
});

describe('starting a new tool', () => {
  test('a group, an id and a name, or a name made from the id', () => {
    assert.deepEqual(readArguments(['video', 'loop-video', 'Loop Video']), {
      group: 'video',
      id: 'loop-video',
      name: 'Loop Video',
    });
    assert.deepEqual(readArguments(['pdf', 'stamp-pdf']), {
      group: 'pdf',
      id: 'stamp-pdf',
      name: 'Stamp Pdf',
    });
    assert.equal(nameFromId('video-to-gif'), 'Video To Gif');
  });

  test('what can’t be a tool is refused', () => {
    for (const args of [
      [],
      ['video'],
      ['sound', 'loop-video'],
      ['__proto__', 'loop-video'],
      ['video', '../pdf/x'],
      ['video', 'Loop'],
      ['video', 'loop-video', "Loop' + process.exit() + '"],
      ['video', 'loop-video', 'Loop\\Video'],
      ['video', 'loop-video', 'Loop\nVideo'],
      ['video', 'loop-video', 'A'.repeat(61)],
    ]) {
      assert.ok('problem' in readArguments(args), JSON.stringify(args));
    }
  });

  test('its files are its manifest, options and handler, and pass the checks', () => {
    const files = newToolFiles({
      group: 'video',
      id: 'loop-video',
      name: 'Loop Video',
    });
    assert.deepEqual(
      [...files.keys()],
      ['manifest.ts', 'options.ts', 'handler.ts'],
    );
    const text = files.get('manifest.ts') ?? '';
    assert.match(text, /id: 'loop-video'/);
    assert.match(text, /name: 'Loop Video'/);
    assert.match(text, /icon: 'Video'/);
    for (const file of files.values()) {
      assert.ok(
        file.startsWith('// SPDX-License-Identifier: GPL-3.0-or-later'),
      );
    }
  });
});
