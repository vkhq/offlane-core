// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's actions in Shortcuts, as methods: Run Recipe, Run Tool and Get
// Text from File, each a task its files are handed to as bytes and its
// results read back from. Every one needs `shortcuts`, which only Offlane's
// own extension for Shortcuts holds: no grant, and not the app, which has
// no use for it. It reaches no file of the person's but those a kept recipe
// saved, and no data but the kept recipes' names.
//
// Every argument is untrusted: each is checked here for its shape, the
// tasks check where a piece goes, and the run checks the recipe or tool and
// its values as any other run is checked. No Electron import.
import type { FileKind } from '../../shared/fileKinds';
import { isRecipeId, MAX_STEPS, type Values } from '../../shared/recipes/types';
import {
  isTaskId,
  READ_PIECE_BYTES,
  WRITE_PIECE_BYTES,
} from '../../shared/shortcuts/files';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { RecipeStore } from '../recipes/store';
import type { ShortcutState, ShortcutTasks } from '../shortcuts/tasks';

export type ShortcutMethodsDeps = {
  tasks: ShortcutTasks;
  recipes: Pick<RecipeStore, 'list'>;
};

/** The longest name a file handed over may be sent with, in characters. */
const MAX_GIVEN_NAME = 1024;

/** The params, with nothing but the names given. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const taskOf = (value: unknown): string => {
  if (!isTaskId(value)) throw new Error('Invalid request');
  return value;
};

const placeOf = (value: unknown, below: number): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error('Invalid request');
  }
  if ((value as number) >= below) throw new Error('Invalid request');
  return value as number;
};

/** A tool's id: short words joined by dashes, as every tool's is. */
const toolOf = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)
  ) {
    throw new Error('Invalid request');
  }
  return value;
};

/** Option values by key, built afresh so a key such as __proto__ is only
 *  ever a key. The run checks each against its tool. */
function valuesOf(raw: unknown): Values {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 64) throw new Error('Invalid request');
  return Object.fromEntries(entries) as Values;
}

function askedOf(raw: unknown): (Values | undefined)[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_STEPS) {
    throw new Error('Invalid request');
  }
  return raw.map((values) =>
    values === null || values === undefined ? undefined : valuesOf(values),
  );
}

/** The longest base64 a piece of WRITE_PIECE_BYTES is written in. */
const MAX_BASE64 = Math.ceil(WRITE_PIECE_BYTES / 3) * 4;

/** A piece's bytes, from strict base64: nothing that isn't, and nothing
 *  that decodes to other bytes than it says. */
function bytesOf(value: unknown): Uint8Array {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_BASE64 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    throw new Error('Invalid request');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('Invalid request');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function shortcutMethods(
  deps: ShortcutMethodsDeps,
): Method<unknown, unknown>[] {
  const { tasks } = deps;
  const methods = [
    // The kept recipes that can run now, for Run Recipe to offer: their
    // names and the kinds of file each takes, nothing of their steps.
    defineMethod({
      name: 'shortcuts.recipes',
      scope: 'shortcuts',
      params: (raw) => fields(raw, []),
      run: async (): Promise<{
        recipes: { id: string; name: string; accepts: FileKind[] }[];
      }> => ({
        recipes: (await deps.recipes.list())
          .filter(({ problem }) => problem === null)
          .map(({ id, name, accepts }) => ({ id, name, accepts })),
      }),
    }),
    // A new task, for one action's files.
    defineMethod({
      name: 'shortcuts.begin',
      scope: 'shortcuts',
      params: (raw) => fields(raw, []),
      run: async () => ({ task: await tasks.begin() }),
    }),
    // Room for one file, by its name and size; its place in the task.
    defineMethod({
      name: 'shortcuts.give',
      scope: 'shortcuts',
      params: (raw) => {
        const { task, name, size } = fields(raw, ['task', 'name', 'size']);
        if (
          typeof name !== 'string' ||
          name.length === 0 ||
          name.length > MAX_GIVEN_NAME ||
          !Number.isSafeInteger(size) ||
          (size as number) < 0
        ) {
          throw new Error('Invalid request');
        }
        return { task: taskOf(task), name, size: size as number };
      },
      run: async (_ctx, { task, name, size }) => ({
        file: await tasks.give(task, name, size),
      }),
    }),
    // The next piece of a file, as base64.
    defineMethod({
      name: 'shortcuts.write',
      scope: 'shortcuts',
      params: (raw) => {
        const { task, file, offset, data } = fields(raw, [
          'task',
          'file',
          'offset',
          'data',
        ]);
        return {
          task: taskOf(task),
          file: placeOf(file, Number.MAX_SAFE_INTEGER),
          offset: placeOf(offset, Number.MAX_SAFE_INTEGER),
          bytes: bytesOf(data),
        };
      },
      run: async (_ctx, { task, file, offset, bytes }) => {
        await tasks.write(task, file, offset, bytes);
        return {};
      },
    }),
    // Run Recipe: a kept recipe, on the files given.
    defineMethod({
      name: 'shortcuts.runRecipe',
      scope: 'shortcuts',
      params: (raw) => {
        const { task, recipe, asked } = fields(raw, [
          'task',
          'recipe',
          'asked',
        ]);
        if (!isRecipeId(recipe)) throw new Error('Invalid request');
        return { task: taskOf(task), recipe, asked: askedOf(asked) };
      },
      run: async (_ctx, { task, recipe, asked }) => {
        await tasks.runRecipe(task, recipe, asked);
        return {};
      },
    }),
    // Run Tool: one tool, with its options, on the files given.
    defineMethod({
      name: 'shortcuts.runTool',
      scope: 'shortcuts',
      params: (raw) => {
        const { task, tool, values } = fields(raw, ['task', 'tool', 'values']);
        return {
          task: taskOf(task),
          tool: toolOf(tool),
          values: valuesOf(values),
        };
      },
      run: async (_ctx, { task, tool, values }) => {
        await tasks.runTool(task, tool, values);
        return {};
      },
    }),
    // Get Text from File: the text read out of the pictures and PDFs given.
    defineMethod({
      name: 'shortcuts.getText',
      scope: 'shortcuts',
      params: (raw) => ({ task: taskOf(fields(raw, ['task']).task) }),
      run: async (_ctx, { task }) => {
        await tasks.getText(task);
        return {};
      },
    }),
    // How the task's run stands. Answered once it has ended, or after a
    // while, when it is asked again: a run of any length is followed so.
    defineMethod({
      name: 'shortcuts.wait',
      scope: 'shortcuts',
      params: (raw) => ({ task: taskOf(fields(raw, ['task']).task) }),
      run: (ctx, { task }): Promise<ShortcutState> =>
        tasks.wait(task, ctx.signal),
    }),
    // A piece of one result, as bytes after the answer.
    defineMethod({
      name: 'shortcuts.read',
      scope: 'shortcuts',
      params: (raw) => {
        const { task, result, start, length } = fields(raw, [
          'task',
          'result',
          'start',
          'length',
        ]);
        return {
          task: taskOf(task),
          result: placeOf(result, Number.MAX_SAFE_INTEGER),
          start:
            start === undefined ? 0 : placeOf(start, Number.MAX_SAFE_INTEGER),
          length:
            length === undefined
              ? READ_PIECE_BYTES
              : placeOf(length, READ_PIECE_BYTES + 1),
        };
      },
      run: async (
        ctx,
        { task, result, start, length },
      ): Promise<{
        binary: true;
        size: number;
        start: number;
        length: number;
      }> => {
        if (!ctx.binary) throw new Error('This needs a binary answer.');
        const piece = await tasks.read(task, result, start, length);
        ctx.binary(piece.bytes);
        return {
          binary: true as const,
          size: piece.size,
          start,
          length: piece.bytes.byteLength,
        };
      },
    }),
    // Done with a task: its files go, and a run still going is stopped.
    defineMethod({
      name: 'shortcuts.end',
      scope: 'shortcuts',
      params: (raw) => ({ task: taskOf(fields(raw, ['task']).task) }),
      run: async (_ctx, { task }) => {
        await tasks.end(task);
        return {};
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addShortcutMethods(
  registry: Registry,
  deps: ShortcutMethodsDeps,
): void {
  for (const method of shortcutMethods(deps)) registry.add(method);
}
