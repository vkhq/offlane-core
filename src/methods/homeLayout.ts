// SPDX-License-Identifier: GPL-3.0-or-later
// Home's layout, as methods: the app passes it on as the person changes it,
// so it is kept with this Mac's own settings in the Offlane folder, and
// reads it back, as one taken back from the folder waits for it there. Both
// need `settings`, which only Offlane's own app may hold. The layout is
// checked field by field before anything is kept. No Electron import.
import {
  type HomeLayout,
  readHomeLayout,
} from '../../shared/folder/homeLayout';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { HomeLayoutStore } from '../storage/home-layout';

export type HomeLayoutMethodsDeps = {
  homeLayout: Pick<HomeLayoutStore, 'get' | 'set'>;
};

/** A method that takes nothing still refuses anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 0
  ) {
    throw new Error('Invalid request');
  }
};

/** `{ layout }`, the layout checked as it is kept. */
const layoutParams = (raw: unknown): HomeLayout => {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).some((key) => key !== 'layout')
  ) {
    throw new Error('Invalid request');
  }
  const layout = readHomeLayout((raw as { layout?: unknown }).layout);
  if (!layout) throw new Error('Invalid layout');
  return layout;
};

export function homeLayoutMethods(
  deps: HomeLayoutMethodsDeps,
): Method<unknown, unknown>[] {
  return [
    defineMethod({
      name: 'homeLayout.get',
      scope: 'settings',
      params: none,
      run: (): HomeLayout | null => deps.homeLayout.get(),
    }),
    defineMethod({
      name: 'homeLayout.set',
      scope: 'settings',
      params: layoutParams,
      run: (_ctx, layout): HomeLayout => deps.homeLayout.set(layout),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds Home's layout's methods to `registry`. */
export function addHomeLayoutMethods(
  registry: Registry,
  deps: HomeLayoutMethodsDeps,
): void {
  for (const method of homeLayoutMethods(deps)) registry.add(method);
}
