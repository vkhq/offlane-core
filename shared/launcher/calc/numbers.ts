// SPDX-License-Identifier: GPL-3.0-or-later
// How the calculator writes numbers: with a decimal comma or a decimal point,
// as the Mac's Region has it unless the person chose one. The same choice
// reads what is typed and writes what is shown and copied. No Electron, Node
// or React imports.
import { numberFormat, type Separators, separatorsOf } from './nl';

/** The decimal sign the calculator uses: the Region's, or one chosen. */
export type DecimalSetting = 'system' | 'comma' | 'point';

export const DECIMAL_SETTINGS: readonly DecimalSetting[] = [
  'system',
  'comma',
  'point',
];

export const isDecimalSetting = (value: unknown): value is DecimalSetting =>
  DECIMAL_SETTINGS.includes(value as DecimalSetting);

/** The signs numbers are read and written with, and the locale whose way of
 *  grouping digits is kept. */
export interface NumberStyle extends Separators {
  locale?: string;
}

/**
 * The signs for a setting. The Region's own are kept where its decimal sign
 * is the one chosen. Where it isn't, digits are still grouped as the Region
 * groups them, unless its grouping sign is the decimal sign chosen: then the
 * two change places, so that "1.234,5" and "1,234.5" each mean one thing.
 */
export function numberStyle(
  setting: DecimalSetting,
  locale: string | undefined,
): NumberStyle {
  const own = separatorsOf(locale);
  const decimal =
    setting === 'system' ? own.decimal : setting === 'comma' ? ',' : '.';
  if (decimal === own.decimal) return { ...own, locale };
  const group = own.group === decimal ? own.decimal : own.group;
  // A Region that writes neither sign has nothing to change places with.
  const other = decimal === ',' ? '.' : ',';
  return { decimal, group: group === decimal ? other : group, locale };
}

/** A number written with a style's signs, in Latin digits. */
export function writeNumber(
  value: number,
  { decimal, group, locale }: NumberStyle,
  options: Intl.NumberFormatOptions = {},
): string {
  return numberFormat(locale, options)
    .formatToParts(value)
    .map((part) =>
      part.type === 'decimal'
        ? decimal
        : part.type === 'group'
          ? group
          : part.value,
    )
    .join('');
}
