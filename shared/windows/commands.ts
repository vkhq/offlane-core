// SPDX-License-Identifier: GPL-3.0-or-later
// The Window Layouts commands as the launcher lists them: what each is
// called and the words it is found by. Where each puts a window is in
// layout.ts beside this; moving it is the core's. No Electron, Node or
// React imports, so the pages, the core and the unit tests all load it.
import type { LayoutCommand } from './layout';

const PREFIX = 'command:window-';

/** Words every one of them is found by. */
const COMMON = ['window', 'layout', 'resize', 'tile'] as const;

const row = <L extends LayoutCommand>(
  layout: L,
  title: string,
  keywords: readonly string[] = [],
) => ({
  id: `${PREFIX}${layout}` as const,
  title,
  keywords: [...COMMON, ...keywords],
});

export const WINDOW_COMMANDS = [
  row('left-half', 'Left Half', ['1/2', 'side']),
  row('right-half', 'Right Half', ['1/2', 'side']),
  row('top-half', 'Top Half', ['1/2', 'upper']),
  row('bottom-half', 'Bottom Half', ['1/2', 'lower']),
  row('centre-half', 'Centre Half', ['1/2', 'center', 'middle']),
  row('left-third', 'Left Third', ['1/3']),
  row('centre-third', 'Centre Third', ['1/3', 'center', 'middle']),
  row('right-third', 'Right Third', ['1/3']),
  row('left-two-thirds', 'Left Two-Thirds', ['2/3']),
  row('right-two-thirds', 'Right Two-Thirds', ['2/3']),
  row('top-third', 'Top Third', ['1/3', 'upper']),
  row('middle-third', 'Middle Third', ['1/3', 'centre', 'center']),
  row('bottom-third', 'Bottom Third', ['1/3', 'lower']),
  row('top-two-thirds', 'Top Two-Thirds', ['2/3', 'upper']),
  row('bottom-two-thirds', 'Bottom Two-Thirds', ['2/3', 'lower']),
  row('top-left-quarter', 'Top Left Quarter', ['1/4', 'corner']),
  row('top-right-quarter', 'Top Right Quarter', ['1/4', 'corner']),
  row('bottom-left-quarter', 'Bottom Left Quarter', ['1/4', 'corner']),
  row('bottom-right-quarter', 'Bottom Right Quarter', ['1/4', 'corner']),
  row('first-fourth', 'First Fourth', ['1/4', 'column']),
  row('second-fourth', 'Second Fourth', ['1/4', 'column']),
  row('third-fourth', 'Third Fourth', ['1/4', 'column']),
  row('last-fourth', 'Last Fourth', ['1/4', 'column']),
  row('left-three-fourths', 'Left Three-Fourths', ['3/4']),
  row('right-three-fourths', 'Right Three-Fourths', ['3/4']),
  row('top-left-sixth', 'Top Left Sixth', ['1/6']),
  row('top-centre-sixth', 'Top Centre Sixth', ['1/6', 'center', 'middle']),
  row('top-right-sixth', 'Top Right Sixth', ['1/6']),
  row('bottom-left-sixth', 'Bottom Left Sixth', ['1/6']),
  row('bottom-centre-sixth', 'Bottom Centre Sixth', [
    '1/6',
    'center',
    'middle',
  ]),
  row('bottom-right-sixth', 'Bottom Right Sixth', ['1/6']),
  row('fill', 'Fill Screen', ['maximise', 'maximize', 'whole', 'full']),
  row('centre', 'Centre Window', ['center', 'middle']),
  row('reasonable-size', 'Reasonable Size', ['comfortable', 'default']),
  row('fill-height', 'Fill Height', ['maximise', 'maximize', 'tall']),
  row('fill-width', 'Fill Width', ['maximise', 'maximize', 'wide']),
  row('smaller', 'Make Window Smaller', ['shrink']),
  row('larger', 'Make Window Larger', ['grow', 'bigger']),
  row('next-display', 'Move to Next Display', ['screen', 'monitor']),
  row('previous-display', 'Move to Previous Display', ['screen', 'monitor']),
] as const;

export type WindowCommandId = (typeof WINDOW_COMMANDS)[number]['id'];

const ids = new Set<string>(WINDOW_COMMANDS.map(({ id }) => id));

export const isWindowCommand = (id: string): id is WindowCommandId =>
  ids.has(id);

/** The layout a command asks for. */
export const layoutOf = (id: WindowCommandId): LayoutCommand =>
  id.slice(PREFIX.length) as LayoutCommand;

/** The commands that do more than lay out the window in front by a rule:
 *  put it back, give it an exact size, place it on a grid, save every
 *  window's place, and make a command of the person's own. */
export const WINDOW_MORE_COMMANDS = [
  {
    id: 'command:window-restore',
    title: 'Restore Window',
    keywords: [...COMMON, 'undo', 'back', 'previous', 'before'],
  },
  {
    id: 'command:window-exact-size',
    title: 'Exact Window Size…',
    keywords: [...COMMON, 'size', 'width', 'height', 'position', 'pixels'],
  },
  {
    id: 'command:window-grid',
    title: 'Place Window on Grid',
    keywords: [...COMMON, 'grid', 'cells', 'drag', 'arrange', 'area'],
  },
  {
    id: 'command:window-save-layout',
    title: 'Save Window Layout…',
    keywords: [...COMMON, 'arrangement', 'workspace', 'windows', 'remember'],
  },
  {
    id: 'command:window-new-command',
    title: 'Create Window Command…',
    keywords: [...COMMON, 'custom', 'new', 'own', 'fraction'],
  },
] as const;

export type WindowMoreId = (typeof WINDOW_MORE_COMMANDS)[number]['id'];

const more = new Set<string>(WINDOW_MORE_COMMANDS.map(({ id }) => id));

export const isWindowMore = (id: string): id is WindowMoreId => more.has(id);

/** Whether a command is one of Window Layouts', listed under its name. */
export const inWindowLayouts = (id: string): boolean =>
  isWindowCommand(id) || isWindowMore(id);
