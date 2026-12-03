// The launcher's service, as methods: what its page and Settings › Launcher
// ask of it, each by name (see shared/core/launcherApi.ts). Every one needs
// `launcher`, which only Offlane's own app holds and no grant ever may: the
// launcher keeps clipboard history, snippets and scripts. What a call asks
// the screen to do comes back as effects beside its answer, for whoever
// shows the launcher to carry out. A page's arguments are untrusted: each
// is checked here for its shape, with the checks the service already had,
// and checked again by the service, which alone knows what was listed this
// show. This file imports no Electron, so the core can carry it as it is.
import type {
  LauncherMethodName,
  LauncherMethods,
} from '../../shared/core/launcherApi';
import { checkHoldItems, checkRelease } from '../../shared/launcher/held';
import { isValidAccelerator } from '../../shared/launcher/hotkey';
import { checkTypedRequest } from '../../shared/launcher/params';
import {
  PERMISSIONS,
  type Permission,
} from '../../shared/launcher/permissions';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type {
  LauncherService,
  LauncherSettingsService,
} from '../launcher/service';
import { checkPatch } from '../launcher/service';
import { checkPaths } from '../launcher/service/intake';
import { checkSearch } from '../launcher/service/search';

/** What the methods call: the service's own answers, nothing of its store. */
export type LauncherMethodsService = Pick<
  LauncherService,
  | 'state'
  | 'search'
  | 'cancelSearch'
  | 'searched'
  | 'shown'
  | 'hidden'
  | 'actions'
  | 'run'
  | 'undo'
  | 'icons'
  | 'viewSearch'
  | 'formResolve'
  | 'formSubmit'
  | 'formTool'
  | 'holdItems'
  | 'holdFiles'
  | 'holdLink'
  | 'paste'
  | 'chooseFiles'
  | 'release'
  | 'dragOut'
  | 'typed'
  | 'jobAction'
  | 'menu'
> & {
  settings: Pick<
    LauncherSettingsService,
    | 'state'
    | 'set'
    | 'resetLearning'
    | 'resetDatabase'
    | 'removeBinding'
    | 'removePin'
    | 'addExcludedApp'
    | 'removeExcludedApp'
    | 'requestPermission'
    | 'openScriptsFolder'
    | 'chooseScriptsFolder'
    | 'turnOffScripts'
  >;
};

export type LauncherMethodsDeps = { service: LauncherMethodsService };

/** The longest of a page's short ids (a view's, a run's, a pin's), and of
 *  anything else it sends as text: an item id may hold a file's path. */
const MAX_ID = 1100;
const MAX_TEXT = 4000;

/** Methods that take nothing still refuse anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
const none = (raw: unknown): undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 0
  ) {
    throw new Error('Invalid request');
  }
  return undefined;
};

/** A plain object, as a request must be; anything else is refused. */
function object(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  return raw as Record<string, unknown>;
}

/** A plain object with only these fields, each optional. */
function only(raw: unknown, names: readonly string[]) {
  const given = object(raw);
  if (Object.keys(given).some((name) => !names.includes(name))) {
    throw new Error('Invalid request');
  }
  return given;
}

/** A string of sane length; anything else is refused. */
function text(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string' || value.length > max) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A view's or form's id; the service knows whether one is open. */
const viewIdOf = (value: unknown) => text(value, MAX_ID);

type Params<N extends LauncherMethodName> = LauncherMethods[N]['params'];
type Result<N extends LauncherMethodName> = LauncherMethods[N]['result'];

/** One of the contract's methods, typed by it, under `launcher`. */
function launcherMethod<N extends LauncherMethodName>(
  name: N,
  params: (raw: unknown) => Params<N>,
  run: (params: Params<N>) => Result<N> | Promise<Result<N>>,
): Method<unknown, unknown> {
  return defineMethod({
    name,
    scope: 'launcher',
    params,
    run: (_ctx, checked) => run(checked),
  }) as Method<unknown, unknown>;
}

/** Every method of the launcher's service. */
export function launcherMethods({
  service,
}: LauncherMethodsDeps): Method<unknown, unknown>[] {
  const { settings } = service;
  return [
    launcherMethod('launcher.state', none, () => service.state()),
    launcherMethod('launcher.search', checkSearch, (request) =>
      service.search(request),
    ),
    launcherMethod('launcher.cancel', none, () => service.cancelSearch()),
    launcherMethod(
      'launcher.searched',
      (raw) => ({ text: text(only(raw, ['text']).text) }),
      ({ text: searched }) => service.searched(searched),
    ),
    launcherMethod('launcher.shown', none, () => service.shown()),
    launcherMethod('launcher.hidden', none, () => service.hidden()),
    launcherMethod(
      'launcher.actions',
      (raw) => {
        const request = object(raw);
        text(request.itemId);
        return request as Params<'launcher.actions'>;
      },
      // Checked again against what was listed this show.
      (request) => service.actions(request),
    ),
    launcherMethod(
      'launcher.run',
      (raw) => {
        const request = object(raw);
        text(request.itemId);
        text(request.query);
        return request as unknown as Params<'launcher.run'>;
      },
      // Named only by item id and action; checked again before anything is
      // done (see launcher/service/actions.ts).
      (request) => service.run(request),
    ),
    launcherMethod('launcher.undo', none, () => service.undo()),
    launcherMethod(
      'launcher.icons',
      (raw) => {
        const { keys } = only(raw, ['keys']);
        if (!Array.isArray(keys)) throw new Error('Not a list of icons');
        return { keys: keys as string[] };
      },
      // Each must be an app in the index (see providers/icons.ts).
      ({ keys }) => service.icons(keys),
    ),
    launcherMethod(
      'launcher.viewSearch',
      (raw) => {
        const { viewId, query, filter } = only(raw, [
          'viewId',
          'query',
          'filter',
        ]);
        return {
          viewId: viewIdOf(viewId),
          query: text(query),
          ...(filter !== undefined && { filter: text(filter, MAX_ID) }),
        };
      },
      ({ viewId, query, filter }) =>
        service.viewSearch(
          viewId,
          query,
          filter,
        ) as Result<'launcher.viewSearch'>,
    ),
    launcherMethod(
      'launcher.resolveForm',
      (raw) => {
        const { viewId, text: typed } = only(raw, ['viewId', 'text']);
        return { viewId: viewIdOf(viewId), text: text(typed) };
      },
      ({ viewId, text: typed }) =>
        service.formResolve(viewId, typed) as Promise<
          Result<'launcher.resolveForm'>
        >,
    ),
    launcherMethod(
      'launcher.submitForm',
      (raw) => {
        const { viewId, values } = only(raw, ['viewId', 'values']);
        // What each field may hold is the form's, checked by the service.
        return {
          viewId: viewIdOf(viewId),
          values: object(values) as Params<'launcher.submitForm'>['values'],
        };
      },
      ({ viewId, values }) =>
        service.formSubmit(viewId, values) as Promise<
          Result<'launcher.submitForm'>
        >,
    ),
    launcherMethod(
      'launcher.formTool',
      (raw) => {
        const { viewId, tool } = only(raw, ['viewId', 'tool']);
        return { viewId: viewIdOf(viewId), tool: text(tool, MAX_ID) };
      },
      ({ viewId, tool }) =>
        service.formTool(viewId, tool) as Promise<Result<'launcher.formTool'>>,
    ),
    launcherMethod(
      'launcher.hold',
      (raw) => {
        checkHoldItems(raw);
        return raw as Params<'launcher.hold'>;
      },
      // By the ids of rows listed this show, which the service knows.
      (request) => service.holdItems(request),
    ),
    launcherMethod(
      'launcher.holdFiles',
      (raw) => {
        const { paths, add } = only(raw, ['paths', 'add']);
        if (typeof add !== 'boolean') throw new Error('Invalid request');
        return { paths: checkPaths(paths), add };
      },
      ({ paths, add }) => service.holdFiles(paths, add, 'drop'),
    ),
    launcherMethod(
      'launcher.holdLink',
      (raw) => ({ url: text(only(raw, ['url']).url) }),
      // Only a web link is held (see service/intake.ts).
      ({ url }) => service.holdLink(url),
    ),
    launcherMethod('launcher.paste', none, () => service.paste()),
    launcherMethod('launcher.choose', none, () => service.chooseFiles()),
    launcherMethod(
      'launcher.release',
      (raw) => {
        checkRelease(raw);
        return raw as Params<'launcher.release'>;
      },
      (request) => service.release(request),
    ),
    launcherMethod(
      'launcher.dragOut',
      (raw) => ({ id: text(only(raw, ['id']).id) }),
      // A row listed this show, or the hold, by id: never a path.
      ({ id }) => service.dragOut(id),
    ),
    launcherMethod('launcher.typed', checkTypedRequest, (request) =>
      service.typed(request),
    ),
    launcherMethod(
      'launcher.jobAction',
      (raw) => {
        const { id, action } = only(raw, ['id', 'action']);
        return {
          id: text(id, MAX_ID),
          action: text(
            action,
            MAX_ID,
          ) as Params<'launcher.jobAction'>['action'],
        };
      },
      // Which runs and actions there are is the service's to check.
      ({ id, action }) => service.jobAction(id, action),
    ),
    launcherMethod(
      'launcher.menu',
      (raw) => {
        const { hotkey } = only(raw, ['hotkey']);
        if (hotkey !== null && !isValidAccelerator(hotkey)) {
          throw new Error('Not a hotkey');
        }
        return { hotkey };
      },
      ({ hotkey }) => service.menu(hotkey),
    ),

    launcherMethod('launcher.settings.get', none, () => settings.state()),
    launcherMethod('launcher.settings.set', checkPatch, (patch) =>
      settings.set(patch),
    ),
    launcherMethod('launcher.settings.resetLearning', none, () =>
      settings.resetLearning(),
    ),
    launcherMethod('launcher.settings.resetDatabase', none, () =>
      settings.resetDatabase(),
    ),
    launcherMethod(
      'launcher.bindings.remove',
      (raw) => ({ itemId: text(only(raw, ['itemId']).itemId) }),
      ({ itemId }) => settings.removeBinding(itemId),
    ),
    launcherMethod(
      'launcher.pins.remove',
      (raw) => ({ id: text(only(raw, ['id']).id, MAX_ID) }),
      ({ id }) => settings.removePin(id),
    ),
    launcherMethod('launcher.excludedApps.add', none, () =>
      settings.addExcludedApp(),
    ),
    launcherMethod(
      'launcher.excludedApps.remove',
      (raw) => ({ bundleId: text(only(raw, ['bundleId']).bundleId, 255) }),
      ({ bundleId }) => settings.removeExcludedApp(bundleId),
    ),
    launcherMethod(
      'launcher.permissions.request',
      (raw) => {
        const { name } = only(raw, ['name']);
        const known = PERMISSIONS.find((one) => one === name);
        if (!known) throw new Error('Not a permission');
        return { name: known as Permission };
      },
      ({ name }) => settings.requestPermission(name),
    ),
    launcherMethod('launcher.scripts.openFolder', none, () =>
      settings.openScriptsFolder(),
    ),
    launcherMethod('launcher.scripts.chooseFolder', none, () =>
      settings.chooseScriptsFolder(),
    ),
    launcherMethod('launcher.scripts.turnOff', none, () =>
      settings.turnOffScripts(),
    ),
  ];
}

/** Adds the launcher's methods to `registry`. */
export function addLauncherMethods(
  registry: Registry,
  deps: LauncherMethodsDeps,
): void {
  for (const method of launcherMethods(deps)) registry.add(method);
}
