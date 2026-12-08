// SPDX-License-Identifier: GPL-3.0-or-later
// The colour schemes Offlane comes with. The first is the launcher as it has
// always been drawn: its dark set is the launcher's CSS, colour for colour.
// The others share one way of making a set from a few colours, so each stays
// readable. No Electron, Node or React imports.
import {
  type Scheme,
  type SchemeColours,
  type SchemeMode,
  withAlpha,
} from './scheme';

/** The few colours a set is made from. */
interface Base {
  /** The panel's tint, with its alpha, and the opaque ⌘K panel. */
  tint: string;
  menu: string;
  /** What is written, opaque: every softer colour is this, see-through. */
  ink: string;
  /** The tile behind a saved link's chosen icon. */
  tile: string;
}

/** How strong each see-through colour is. On a light ground the softer
 *  ones need more of the ink to be read. */
const STRENGTH: Record<
  SchemeMode,
  Record<'soft' | 'faint' | 'active' | 'bar' | 'line' | 'field', number>
> = {
  dark: {
    soft: 0.6,
    faint: 0.4,
    active: 0.1,
    bar: 0.13,
    line: 0.2,
    field: 0.04,
  },
  light: {
    soft: 0.74,
    faint: 0.52,
    active: 0.09,
    bar: 0.1,
    line: 0.2,
    field: 0.05,
  },
};

/** The colours that say something (wrong, done, to insert, a calculation's
 *  parts): bright on dark, deep on light. */
const SIGNALS: Record<
  SchemeMode,
  Pick<
    SchemeColours,
    | 'error'
    | 'error-soft'
    | 'danger'
    | 'done'
    | 'insert'
    | 'insert-hover'
    | 'calc-unit'
    | 'calc-operator'
  >
> = {
  dark: {
    error: '#ff6467',
    'error-soft': '#ffa2a2',
    danger: '#ff6467',
    done: '#00d492',
    insert: '#c27aff',
    'insert-hover': '#dab2ff',
    'calc-unit': '#74d4ff',
    'calc-operator': '#ffd230',
  },
  light: {
    error: '#b3141b',
    'error-soft': '#9c2a2f',
    danger: '#b3141b',
    done: '#04694d',
    insert: '#7a1fc4',
    'insert-hover': '#5f1799',
    'calc-unit': '#075985',
    'calc-operator': '#8a3c0a',
  },
};

function made(mode: SchemeMode, base: Base): SchemeColours {
  const strength = STRENGTH[mode];
  const ink = (alpha: number) => withAlpha(base.ink, alpha);
  return {
    tint: base.tint,
    ink: base.ink,
    soft: ink(strength.soft),
    faint: ink(strength.faint),
    active: ink(strength.active),
    bar: ink(strength.bar),
    line: ink(strength.line),
    menu: base.menu,
    field: ink(strength.field),
    focus: ink(0.4),
    'focus-edge': ink(0.5),
    'focus-strong': ink(0.7),
    ...SIGNALS[mode],
    'icon-tile': base.tile,
  };
}

const scheme = (id: string, name: string, dark: Base, light: Base): Scheme => ({
  id,
  name,
  light: made('light', light),
  dark: made('dark', dark),
});

/** The scheme a new install has: the launcher's own colours. */
export const DEFAULT_SCHEME_ID = 'offlane';

/** The schemes Offlane comes with, in the order they are listed. */
export const BUILT_IN_SCHEMES: readonly Scheme[] = Object.freeze([
  scheme(
    DEFAULT_SCHEME_ID,
    'Offlane',
    { tint: '#0c0c0c99', menu: '#2e2e2e', ink: '#ffffff', tile: '#615fff' },
    { tint: '#f6f6f6b3', menu: '#ededed', ink: '#1d1d1f', tile: '#615fff' },
  ),
  scheme(
    'midnight',
    'Midnight',
    { tint: '#0a1022a6', menu: '#1b2440', ink: '#e8edff', tile: '#4f7cff' },
    { tint: '#eef2ffb3', menu: '#e1e7fb', ink: '#161d3a', tile: '#3b63e6' },
  ),
  scheme(
    'forest',
    'Forest',
    { tint: '#0a1710a6', menu: '#1b2c21', ink: '#eaf7ee', tile: '#1fa463' },
    { tint: '#eef6f0b3', menu: '#e0eee3', ink: '#12241a', tile: '#178a52' },
  ),
  scheme(
    'ember',
    'Ember',
    { tint: '#1a0e09a6', menu: '#302019', ink: '#fff2ea', tile: '#e5432a' },
    { tint: '#fff5eeb3', menu: '#f8e8dc', ink: '#2b160e', tile: '#d63a22' },
  ),
  scheme(
    'lavender',
    'Lavender',
    { tint: '#130e20a6', menu: '#28203a', ink: '#f2ecff', tile: '#9a6bff' },
    { tint: '#f6f1ffb3', menu: '#ebe3fb', ink: '#211838', tile: '#7c4dea' },
  ),
  scheme(
    'sand',
    'Sand',
    { tint: '#17130da6', menu: '#2c2720', ink: '#f6f0e1', tile: '#c98a2b' },
    { tint: '#f8f2e4b3', menu: '#efe7d4', ink: '#2a2317', tile: '#a86f17' },
  ),
]);

const BUILT_IN_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_SCHEMES.map(({ id }) => id),
);

/** Whether `id` is one Offlane comes with, which can't be changed or
 *  removed. */
export const isBuiltInScheme = (id: string): boolean => BUILT_IN_IDS.has(id);
